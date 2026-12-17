import { afterEach, expect, test } from "bun:test"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import vm from "node:vm"
import plugin, { _internal } from "./index.mjs"
import * as paths from "./paths.mjs"
import { resetMagpieDir } from "./paths.mjs"

const ENV_KEYS = [
  "HARNESS_CHAMELEON_CONFIG",
  "HARNESS_CHAMELEON_PROVIDERS",
  "HARNESS_CHAMELEON_MAGPIE_DIR",
]
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
const tempDirs = []

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address()
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function makeEnv({ cfg = {}, providers = [], settings = null, pluginsJson = null, clientShapes = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-chameleon-pkg-"))
  tempDirs.push(dir)
  const cfgPath = path.join(dir, "harness-chameleon.json")
  const provPath = path.join(dir, "providers.json")
  fs.writeFileSync(cfgPath, JSON.stringify({ profile: "off", port: 0, autoVersions: false, ...cfg }))
  fs.writeFileSync(provPath, JSON.stringify({ providers }))
  if (clientShapes) fs.writeFileSync(path.join(dir, "client-shapes.json"), JSON.stringify(clientShapes))
  if (settings) fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings))
  if (pluginsJson) fs.writeFileSync(path.join(dir, "plugins.json"), JSON.stringify(pluginsJson))
  process.env.HARNESS_CHAMELEON_CONFIG = cfgPath
  process.env.HARNESS_CHAMELEON_PROVIDERS = provPath
  process.env.HARNESS_CHAMELEON_MAGPIE_DIR = dir
  resetMagpieDir()
  return { dir, cfgPath, provPath }
}

const jsonPost = (url, body = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })

afterEach(() => {
  _internal.stop({ restore: false })
  resetMagpieDir()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

test("OpenCode v1 export loads, exposes Claude Code, and serves chat.headers", async () => {
  const { dir } = makeEnv()
  expect(typeof plugin.server).toBe("function")
  const hooks = await plugin.server(
    { client: { app: { log: async () => {} } }, directory: dir },
    {},
  )
  expect(typeof hooks["chat.headers"]).toBe("function")
  const base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`

  expect((await jsonPost(`${base}/set/claude-code`)).status).toBe(200)
  expect((await jsonPost(`${base}/set/pi`)).status).toBe(200)

  // Global profile must leave plugin-host providers untouched unless explicitly overridden
  for (const provId of ["kiro", "cursor", "opencode-go", "any"]) {
    const untouched = { headers: {} }
    await hooks["chat.headers"](
      {
        model: { providerID: provId, api: { npm: "@ai-sdk/anthropic" } },
        provider: { id: provId },
        sessionID: "s1",
      },
      untouched,
    )
    expect(untouched.headers).toEqual({})
  }

  expect((await jsonPost(`${base}/config`, { providerOverrides: { any: "pi" } })).status).toBe(200)
  const out = { headers: {} }
  await hooks["chat.headers"](
    {
      model: { providerID: "any", api: { npm: "@ai-sdk/anthropic" } },
      provider: { id: "any" },
      sessionID: "s1",
    },
    out,
  )
  expect(out.headers["User-Agent"] ?? "").toMatch(/^pi\//)
  expect(out.headers["User-Agent"] ?? "").not.toContain("claude-cli")
  expect("anthropic-beta" in out.headers).toBe(false)

  for (const provId of ["kiro", "cursor", "opencode-go"]) {
    const stillUntouched = { headers: {} }
    await hooks["chat.headers"](
      {
        model: { providerID: provId, api: { npm: "@ai-sdk/anthropic" } },
        provider: { id: provId },
        sessionID: "s1",
      },
      stillUntouched,
    )
    expect(stillUntouched.headers).toEqual({})
  }

  const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"))
  const state = await (await fetch(`${base}/state`)).json()
  expect(state.version).toBe(pkg.version)
})

test("preserves user headers on global switch, supports override, and restores on shutdown", async () => {
  const { dir, cfgPath, provPath } = makeEnv({
    providers: [
      { id: "mine", baseAPI: "openai", headers: { "User-Agent": "mine/1.0", "X-Keep": "1" } },
      { id: "relay", baseAPI: "openai", headers: { "X-Keep": "2" } },
    ],
    pluginsJson: { installed: {} },
  })
  const pluginsPath = path.join(dir, "plugins.json")
  const pluginsMtimeBefore = fs.statSync(pluginsPath).mtimeMs

  const hooks = await plugin.server(
    { client: { app: { log: async () => {} } }, directory: dir },
    {},
  )
  const base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`

  expect((await jsonPost(`${base}/set/codex`)).status).toBe(200)
  let providers = JSON.parse(fs.readFileSync(provPath, "utf8")).providers
  expect(providers.find((p) => p.id === "mine").headers["User-Agent"]).toBe("mine/1.0")
  expect(providers.find((p) => p.id === "relay").headers["User-Agent"]).toContain("codex_cli_rs/")
  expect(fs.statSync(pluginsPath).mtimeMs).toBe(pluginsMtimeBefore)

  const state = await (await fetch(`${base}/state`)).json()
  expect(state.skippedUserHeaders.mine).toContain("User-Agent")

  // chat.headers hook must never rewrite providers.json
  const provMtime = fs.statSync(provPath).mtimeMs
  await hooks["chat.headers"](
    { model: { providerID: "ext", api: { npm: "@ai-sdk/openai" } }, provider: { id: "ext" }, sessionID: "s2" },
    { headers: {} },
  )
  expect(fs.statSync(provPath).mtimeMs).toBe(provMtime)

  // Explicit override replaces user header and shutdown restores original headers
  expect((await jsonPost(`${base}/config`, { providerOverrides: { mine: "codex" } })).status).toBe(200)
  providers = JSON.parse(fs.readFileSync(provPath, "utf8")).providers
  expect(providers.find((p) => p.id === "mine").headers["User-Agent"]).toContain("codex_cli_rs/")

  _internal.stop({ restore: true })
  providers = JSON.parse(fs.readFileSync(provPath, "utf8")).providers
  expect(providers.find((p) => p.id === "mine").headers["User-Agent"]).toBe("mine/1.0")
  expect("User-Agent" in (providers.find((p) => p.id === "relay").headers ?? {})).toBe(false)
  expect(JSON.parse(fs.readFileSync(cfgPath, "utf8")).profile).toBe("codex")
})

test("options.port overrides persisted port and persistedPagePort recognizes community package", async () => {
  const port1 = await freePort()
  const env1 = makeEnv({ cfg: { port: 3426 } })
  await plugin.server(
    { client: { app: { log: async () => {} } }, directory: env1.dir },
    { port: port1 },
  )
  expect(globalThis.__uaSwitcherServer.port).toBe(port1)
  const resp1 = await fetch(`http://127.0.0.1:${port1}/state`)
  expect(resp1.status).toBe(200)
  expect((await resp1.json()).port).toBe(port1)

  _internal.stop({ restore: false })

  const port2 = await freePort()
  const env2 = makeEnv({
    cfg: { port: 3426 },
    pluginsJson: {
      plugins: [
        { spec: "magpie-harness-chameleon", options: { port: port2 } },
      ],
    },
  })
  await plugin.server(
    { client: { app: { log: async () => {} } }, directory: env2.dir },
    { port: port2 },
  )
  expect(_internal.persistedPagePort()).toEqual({
    found: true,
    port: port2,
    fileExists: true,
  })
  expect(globalThis.__uaSwitcherServer.port).toBe(port2)
  const resp2 = await fetch(`http://127.0.0.1:${port2}/state`)
  expect(resp2.status).toBe(200)
  expect((await resp2.json()).port).toBe(port2)
})

test("enforces POST + JSON, strict port origin check, and embedded frame-ancestors CSP", async () => {
  const { dir } = makeEnv({ settings: { port: 4321 } })
  await plugin.server(
    { client: { app: { log: async () => {} } }, directory: dir },
    {},
  )
  const port = globalThis.__uaSwitcherServer.port
  const base = `http://127.0.0.1:${port}`

  expect((await fetch(`${base}/set/codex`)).status).toBe(405)
  expect((await fetch(`${base}/set/codex`, { method: "POST" })).status).toBe(415)
  expect(
    (await fetch(`${base}/set/codex`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:9999" },
      body: "{}",
    })).status,
  ).toBe(403)
  expect(
    (await fetch(`${base}/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:9999" },
      body: JSON.stringify({ profile: "codex" }),
    })).status,
  ).toBe(403)

  const embedded = await fetch(`${base}/?embedded=1`)
  const csp = embedded.headers.get("content-security-policy") || ""
  expect(csp).toContain("frame-ancestors 'self' wails://localhost http://wails.localhost http://127.0.0.1:4321 http://localhost:4321")
})

test("accepts Claude Code and the expanded harness library (built-in + custom)", async () => {
  const { dir, provPath } = makeEnv({
    clientShapes: {
      "claude-code": {
        "Anthropic-Version": ["2023-06-01"],
        "X-Stainless-Runtime": ["node"],
        "User-Agent": ["claude-cli/2.1.347 (external, sdk-cli)"],
      },
    },
    providers: [
      { id: "p-anthropic", baseAPI: "anthropic", headers: {} },
      { id: "p-openai", baseAPI: "responses", headers: {} },
    ],
  })
  const hooks = await plugin.server(
    { client: { app: { log: async () => {} } }, directory: dir },
    {},
  )
  const base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`

  // Built-in Claude Code profile: full anthropic identity, no anthropic-only beta on an OpenAI wire.
  expect((await jsonPost(`${base}/set/claude-code`)).status).toBe(200)
  let providers = JSON.parse(fs.readFileSync(provPath, "utf8")).providers
  let headers = providers.find((p) => p.id === "p-anthropic").headers
  expect(headers["User-Agent"]).toMatch(/^claude-cli\/\d+\.\d+\.\d+ \(external, cli\)$/)
  expect(headers["x-app"]).toBe("cli")
  expect(headers["anthropic-beta"]).toContain("claude-code-20250219")
  expect(headers["anthropic-beta"]).toContain("oauth-2025-04-20")
  expect(headers["anthropic-version"]).toBe("2023-06-01")
  expect(headers["x-stainless-runtime"]).toBe("node")
  headers = providers.find((p) => p.id === "p-openai").headers
  expect(headers["User-Agent"]).toMatch(/^claude-cli\//)
  expect("anthropic-beta" in headers).toBe(false)

  // Plugin-host providers: only explicit overrides get rewritten, through chat.headers.
  expect((await jsonPost(`${base}/config`, { providerOverrides: { ext: "claude-code" } })).status).toBe(200)
  const out = { headers: {} }
  await hooks["chat.headers"](
    { model: { providerID: "ext", api: { npm: "@ai-sdk/anthropic" } }, provider: { id: "ext" }, sessionID: "s1" },
    out,
  )
  expect(out.headers["User-Agent"]).toMatch(/^claude-cli\/\d+\.\d+\.\d+ \(external, cli\)$/)
  expect(out.headers["x-app"]).toBe("cli")
  expect(out.headers["anthropic-beta"]).toBe("claude-code-20250219,oauth-2025-04-20")

  // Custom profiles with Claude Code UA / beta / billing headers are now accepted.
  const customCfg = {
    profiles: {
      "my-cc": {
        ua: "claude-cli/9.9.9 (external, cli)",
        headers: { anthropic: { "x-anthropic-billing-header": "cc_version=9.9.9; cc_entrypoint=cli;" } },
      },
    },
    providerOverrides: { "p-anthropic": "my-cc" },
  }
  expect((await jsonPost(`${base}/config`, customCfg)).status).toBe(200)
  providers = JSON.parse(fs.readFileSync(provPath, "utf8")).providers
  headers = providers.find((p) => p.id === "p-anthropic").headers
  expect(headers["User-Agent"]).toBe("claude-cli/9.9.9 (external, cli)")
  expect(headers["x-anthropic-billing-header"]).toContain("cc_version=9.9.9")

  const state = await (await fetch(`${base}/state`)).json()
  expect(state.customProfiles["my-cc"].ua).toContain("claude-cli/9.9.9")
  for (const id of [
    "claude-code",
    "gemini-cli",
    "deepseek-harness",
    "qwen-code",
    "kimi-code",
    "oh-my-pi",
    "cline",
    "cursor",
    "copilot",
    "droid",
    "goose",
    "crush",
    "mistral-vibe",
    "zed",
    "workbuddy",
    "workbuddy-ai",
    "codebuddy",
    "kimi-code-desktop",
    "kettu",
    "hindsight",
    "alma",
    "atomcode",
    "cindy",
    "commandcode",
    "copilot-app",
    "hanako",
    "hermes",
    "lody",
    "minimax-code",
    "morph",
    "muse",
    "nanobot",
    "ocr",
    "orca",
    "paimon",
    "pi-desktop",
    "popagent",
    "reasonix",
    "shelley",
    "stepcode",
    "tinycast",
    "wox",
    "grok",
    "vscode",
    "lobehub",
    "flowdown",
    "bob",
    "dimcode",
  ]) {
    expect(Boolean(state.resolvedProfiles[id]?.ua)).toBe(true)
  }
  expect(state.resolvedProfiles.codex.strength).toBe("full")
  expect(state.resolvedProfiles.antigravity.strength).toBe("ua-only")
  expect(state.resolvedProfiles.workbuddy.strength).toBe("ua-only")
})

test("omits zcode X-Device-Mid, avoids SIGINT/SIGTERM listeners, and omits removed legacy paths", async () => {
  const sigintBefore = process.listenerCount("SIGINT")
  const sigtermBefore = process.listenerCount("SIGTERM")
  const { dir, provPath } = makeEnv({
    providers: [{ id: "p-anthropic", baseAPI: "anthropic", headers: {} }],
  })
  fs.writeFileSync(path.join(dir, "zcode-device-mid"), "secret-device-mid-123\n")

  const hooks = await plugin.server(
    { client: { app: { log: async () => {} } }, directory: dir },
    {},
  )
  expect(process.listenerCount("SIGINT")).toBe(sigintBefore)
  expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore)

  const base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`
  expect((await jsonPost(`${base}/set/zcode`)).status).toBe(200)
  expect((await jsonPost(`${base}/config`, { providerOverrides: { other: "zcode" } })).status).toBe(200)

  const out = { headers: {} }
  await hooks["chat.headers"](
    { model: { providerID: "other", api: { npm: "@ai-sdk/anthropic" } }, provider: { id: "other" }, sessionID: "s1" },
    out,
  )
  expect(out.headers["User-Agent"]).toMatch(/^ZCode\//)
  expect("X-Device-Mid" in out.headers).toBe(false)

  const providers = JSON.parse(fs.readFileSync(provPath, "utf8")).providers
  const pHeaders = providers.find((p) => p.id === "p-anthropic").headers
  expect(pHeaders["User-Agent"]).toMatch(/^ZCode\//)
  expect("X-Device-Mid" in pHeaders).toBe(false)

  expect("useridPath" in paths).toBe(false)
  expect("toolsLogPath" in paths).toBe(false)
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ua-switcher-home-"))
  tempDirs.push(fakeHome)
  const legacyDir = path.join(fakeHome, ".config", "magpie")
  fs.mkdirSync(legacyDir, { recursive: true })
  fs.writeFileSync(path.join(legacyDir, "ua-switcher-userid.json"), "{}")
  expect(paths.adoptLegacy(path.join(dir, "ua-switcher-userid.json"), () => fakeHome)).toBe("")
})

test("built-in stream bridge forces upstream stream, gathers JSON, and restores URL on shutdown", async () => {
  const seen = []
  const mock = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const u = new URL(request.url)
      const body = await request.json()
      seen.push({ path: u.pathname, stream: body.stream, authorization: request.headers.get("authorization"), ua: request.headers.get("user-agent") })
      // Like a stream-only relay: refuse a whole (non-streaming) request.
      if (body.stream !== true) return Response.json({ error: { code: "batch_processing_not_allowed" } }, { status: 403 })
      const sse = [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","object":"response","status":"in_progress","model":"gpt-test"}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"po"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ng"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","object":"response","status":"completed","model":"gpt-test","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"pong"}]}]}}\n\n',
      ].join("")
      return new Response(sse, { headers: { "content-type": "text/event-stream" } })
    },
  })
  try {
    const { dir, provPath } = makeEnv({
      cfg: {
        profile: "codex",
        streamBridges: { relay: { upstream: `http://127.0.0.1:${mock.port}/v1` } },
      },
      providers: [{ id: "relay", baseAPI: "responses", responses: `http://127.0.0.1:${mock.port}`, headers: {} }],
    })
    const hooks = await plugin.server({ client: { app: { log: async () => {} } }, directory: dir }, {})
    const uiPort = globalThis.__uaSwitcherServer.port
    expect(typeof hooks["chat.headers"]).toBe("function")

    let providers = JSON.parse(fs.readFileSync(provPath, "utf8")).providers
    const bridgedUrl = providers.find((p) => p.id === "relay").responses
    expect(bridgedUrl).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${uiPort}/bridge/[0-9a-f]{48}/relay$`))

    // Non-stream client: bridge forces stream:true upstream and returns one JSON body.
    const nonStream = await fetch(`${bridgedUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "authorization": "Bearer test-key", "user-agent": "deepseek-harness/9.9.9" },
      body: JSON.stringify({ model: "gpt-test", input: "hi", stream: false }),
    })
    expect(nonStream.status).toBe(200)
    expect(nonStream.headers.get("content-type") || "").toContain("application/json")
    const gathered = await nonStream.json()
    expect(gathered.object).toBe("response")
    expect(gathered.status).toBe("completed")
    expect(gathered.output[0].content[0].text).toBe("pong")
    expect(seen[0]).toMatchObject({ path: "/v1/responses", stream: true, authorization: "Bearer test-key", ua: "deepseek-harness/9.9.9" })

    // Streaming client: pass SSE through untouched.
    const streaming = await fetch(`${bridgedUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "authorization": "Bearer test-key" },
      body: JSON.stringify({ model: "gpt-test", input: "hi", stream: true }),
    })
    expect(streaming.status).toBe(200)
    expect(streaming.headers.get("content-type") || "").toContain("text/event-stream")
    expect(await streaming.text()).toContain("response.completed")
    expect(seen[1]).toMatchObject({ path: "/v1/responses", stream: true })

    // Off/shutdown restores the original URL from the ledger.
    _internal.stop({ restore: true })
    providers = JSON.parse(fs.readFileSync(provPath, "utf8")).providers
    expect(providers.find((p) => p.id === "relay").responses).toBe(`http://127.0.0.1:${mock.port}`)
  } finally {
    mock.stop(true)
  }
})

// #2046: ui.html's path must work when the package sits in a folder with a
// space. (The upstream test spawns `node` as a grandchild; confined sandboxes
// can deny that with EPERM, so this port verifies the same path in-process.)
test("finds ui.html when the package sits in a folder with a space", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ua-switcher-space-"))
  tempDirs.push(root)
  const pkgDir = path.join(root, "John Smith", "harness-chameleon")
  fs.mkdirSync(pkgDir, { recursive: true })
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "package.json"), "utf8"))
  for (const f of ["package.json", ...pkg.files]) {
    const source = path.join(import.meta.dir, f)
    if (fs.statSync(source).isDirectory()) fs.cpSync(source, path.join(pkgDir, f), { recursive: true })
    else fs.copyFileSync(source, path.join(pkgDir, f))
  }
  const copied = await import(`${pathToFileURL(path.join(pkgDir, "index.mjs")).href}?space-test=${Date.now()}`)
  const html = copied._internal.page()
  expect(html).toContain("Proteus")
  expect(html).toBe(fs.readFileSync(path.join(import.meta.dir, "ui.html"), "utf8"))
})

test("unknown client versions are omitted instead of inventing 1.0.0", async () => {
  const { dir } = makeEnv()
  await plugin.server({ client: { app: { log: async () => {} } }, directory: dir }, {})
  const base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`
  const state = await (await fetch(`${base}/state`)).json()
  expect(state.resolvedProfiles.workbuddy.ua).toBe("WorkBuddy")
  expect(state.resolvedProfiles.codebuddy.ua).toBe("codebuddy")
  expect(state.versions.values.workbuddy).toBeUndefined()
  expect(state.versions.values.codebuddy).toBeUndefined()
})

test("strictIdentity rejects ua-only profiles and native application skips them", async () => {
  const { dir, provPath } = makeEnv({
    cfg: { strictIdentity: true },
    providers: [{ id: "relay", baseAPI: "anthropic", headers: {} }],
  })
  await plugin.server({ client: { app: { log: async () => {} } }, directory: dir }, {})
  const base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`
  expect((await jsonPost(`${base}/set/workbuddy`)).status).toBe(409)
  expect((await jsonPost(`${base}/config`, { providerOverrides: { relay: "workbuddy" } })).status).toBe(200)
  const provider = JSON.parse(fs.readFileSync(provPath, "utf8")).providers[0]
  expect(provider.headers?.["User-Agent"]).toBeUndefined()

  expect((await jsonPost(`${base}/config`, { strictIdentity: false })).status).toBe(200)
  expect((await jsonPost(`${base}/set/workbuddy`)).status).toBe(200)
  const applied = JSON.parse(fs.readFileSync(provPath, "utf8")).providers[0]
  expect(applied.headers["User-Agent"]).toBe("WorkBuddy")
})

test("icon assets remain available to cross-site WebView subresource requests", async () => {
  const { dir } = makeEnv()
  await plugin.server({ client: { app: { log: async () => {} } }, directory: dir }, {})
  const base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`
  const response = await fetch(`${base}/icons/workbuddy.svg`, { headers: { "sec-fetch-site": "cross-site" } })
  expect(response.status).toBe(200)
  expect(response.headers.get("content-type")).toContain("image/svg+xml")
  expect((await response.text()).length).toBeGreaterThan(100)
})

test("stream bridge accepts a tlsProfile and state exposes the uTLS helper", async () => {
  const { dir } = makeEnv()
  await plugin.server({ client: { app: { log: async () => {} } }, directory: dir }, {})
  const base = `http://127.0.0.1:${globalThis.__uaSwitcherServer.port}`
  expect((await jsonPost(`${base}/config`, { streamBridges: { relay: { upstream: "https://example.com/v1", tlsProfile: "chrome" } } })).status).toBe(200)
  const state = await (await fetch(`${base}/state`)).json()
  expect(state.streamBridges.relay.tlsProfile).toBe("chrome")
  expect(state.utls.available).toBe(true)
  expect(state.utls.profiles).toContain("chrome")
  expect((await jsonPost(`${base}/config`, { streamBridges: { relay: { upstream: "https://example.com/v1", tlsProfile: "nope" } } })).status).toBe(400)
})

test("ui.html inline scripts are syntactically valid", () => {
  const html = fs.readFileSync(path.join(import.meta.dir, "ui.html"), "utf8")
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim())
  expect(scripts.length).toBeGreaterThan(0)
  for (const script of scripts) expect(() => new vm.Script(script)).not.toThrow()
})
