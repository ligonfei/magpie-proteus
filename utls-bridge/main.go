// Proteus uTLS forwarder.
//
// A tiny localhost-only HTTP service the Proteus plugin calls when a stream
// bridge has a tlsProfile. It makes the upstream request through uTLS so the
// TLS ClientHello (JA3/JA4 inputs), ALPN and cipher order are the chosen
// client's rather than Go's default.
//
// Usage: utls-bridge.exe -listen 127.0.0.1:0
// It prints "UTLS_LISTEN_PORT=<port>" on stdout when ready.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	utls "github.com/refraction-networking/utls"
	"golang.org/x/net/http2"
)

var profiles = map[string]utls.ClientHelloID{
	"chrome":      utls.HelloChrome_Auto,
	"chrome-120":  utls.HelloChrome_120,
	"chrome-133":  utls.HelloChrome_133,
	"firefox":     utls.HelloFirefox_Auto,
	"firefox-120": utls.HelloFirefox_120,
	"safari":      utls.HelloSafari_Auto,
	"ios":         utls.HelloIOS_Auto,
	"android":     utls.HelloAndroid_11_OkHttp,
	"edge":        utls.HelloEdge_Auto,
	"randomized":  utls.HelloRandomizedALPN,
	"golang":      utls.HelloGolang,
}

func profileID(name string) (utls.ClientHelloID, bool) {
	id, ok := profiles[strings.ToLower(strings.TrimSpace(name))]
	return id, ok
}

// newTransport returns a Transport whose TLS connection is a uTLS UConn using
// the requested ClientHello. ForceAttemptHTTP2 keeps HTTP/2 working even
// though DialTLSContext is custom.
func newTransport(id utls.ClientHelloID, serverName string) *http.Transport {
	return &http.Transport{
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   20 * time.Second,
		ResponseHeaderTimeout: 120 * time.Second,
		DisableCompression:    true,
		DialTLSContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			d := &net.Dialer{Timeout: 15 * time.Second}
			raw, err := d.DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			cfg := &utls.Config{
				ServerName: serverName,
				MinVersion: tls.VersionTLS12,
				NextProtos: []string{"h2", "http/1.1"},
			}
			u := utls.UClient(raw, cfg, id)
			if err := u.HandshakeContext(ctx); err != nil {
				raw.Close()
				return nil, err
			}
			return u, nil
		},
	}
}

// newHTTP2Transport is the HTTP/2 half: when a server negotiates h2, the
// standard Transport with a custom DialTLSContext does not switch to HTTP/2
// on its own, so use x/net/http2 for HTTPS targets.
func newHTTP2Transport(id utls.ClientHelloID, serverName string) *http2.Transport {
	return &http2.Transport{
		DialTLSContext: func(ctx context.Context, network, addr string, _ *tls.Config) (net.Conn, error) {
			d := &net.Dialer{Timeout: 15 * time.Second}
			raw, err := d.DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			cfg := &utls.Config{
				ServerName: serverName,
				MinVersion: tls.VersionTLS12,
				NextProtos: []string{"h2"},
			}
			u := utls.UClient(raw, cfg, id)
			if err := u.HandshakeContext(ctx); err != nil {
				raw.Close()
				return nil, err
			}
			if u.ConnectionState().NegotiatedProtocol != "h2" {
				raw.Close()
				return nil, errors.New("upstream did not negotiate h2")
			}
			return u, nil
		},
	}
}

func copyHeader(dst, src http.Header) {
	for k, vv := range src {
		for _, v := range vv {
			dst.Add(k, v)
		}
	}
}

func hopByHop(k string) bool {
	switch strings.ToLower(k) {
	case "connection", "proxy-connection", "keep-alive", "transfer-encoding", "upgrade", "te":
		return true
	}
	return false
}

func forward(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	target := r.URL.Query().Get("url")
	profile := r.URL.Query().Get("profile")
	if target == "" {
		http.Error(w, "missing url", http.StatusBadRequest)
		return
	}
	id, ok := profileID(profile)
	if !ok {
		http.Error(w, "unknown tls profile: "+profile, http.StatusBadRequest)
		return
	}
	u, err := url.Parse(target)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") {
		http.Error(w, "bad target url", http.StatusBadRequest)
		return
	}

	body, berr := io.ReadAll(r.Body)
	if berr != nil {
		http.Error(w, "read request body: "+berr.Error(), http.StatusBadRequest)
		return
	}
	req, err := http.NewRequestWithContext(r.Context(), r.Method, target, bytes.NewReader(body))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	copyHeader(req.Header, r.Header)
	for k := range req.Header {
		if hopByHop(k) {
			req.Header.Del(k)
		}
	}
	req.Host = u.Host

	var rt http.RoundTripper
	if u.Scheme == "https" {
		rt = newHTTP2Transport(id, u.Hostname())
	} else {
		tr := newTransport(id, u.Hostname())
		defer tr.CloseIdleConnections()
		rt = tr
	}
	client := &http.Client{Transport: rt, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		http.Error(w, "utls upstream error: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	for k, vv := range resp.Header {
		if hopByHop(k) {
			continue
		}
		for _, v := range vv {
			w.Header().Add(k, v)
		}
	}
	w.Header().Set("X-Proteus-Utls", profile)
	w.WriteHeader(resp.StatusCode)
	fl, _ := w.(http.Flusher)
	buf := make([]byte, 32*1024)
	for {
		n, er := resp.Body.Read(buf)
		if n > 0 {
			if _, ew := w.Write(buf[:n]); ew != nil {
				return
			}
			if fl != nil {
				fl.Flush()
			}
		}
		if er != nil {
			if !errors.Is(er, io.EOF) {
				// Headers are already sent; just close.
			}
			return
		}
	}
}

func main() {
	listen := flag.String("listen", "127.0.0.1:0", "listen address")
	flag.Parse()
	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		fmt.Fprintln(os.Stderr, "listen:", err)
		os.Exit(1)
	}
	if addr, ok := ln.Addr().(*net.TCPAddr); ok {
		fmt.Print("UTLS_LISTEN_PORT=" + strconv.Itoa(addr.Port) + "\n")
		os.Stdout.Sync()
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "application/json")
		fmt.Fprint(w, `{"ok":true,"profiles":["chrome","chrome-120","chrome-133","firefox","firefox-120","safari","ios","android","edge","randomized","golang"]}`)
	})
	mux.HandleFunc("/forward", forward)
	srv := &http.Server{Handler: mux}
	_ = srv.Serve(ln)
}
