# Proteus uTLS bridge

`utls-bridge.exe` is built from `../utls-bridge`:

```powershell
cd utls-bridge
go build -o ../bin/utls-bridge.exe .
```

The plugin starts it lazily on 127.0.0.1 with a random port when a stream bridge entry has a `tlsProfile`.
