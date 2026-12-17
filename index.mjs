// Proteus — a private, expanded fork of the MIT-licensed
// @magpie-community/page-ua-switcher (v0.1.1). It switches the User-Agent and
// companion identity headers Magpie sends upstream, with built-in profiles for
// a broad library of coding-agent harnesses (Codex, Claude Code, Gemini CLI,
// DeepSeek Harness, opencode, pi, ZCode, Qwen Code, Kimi Code, Cursor, ...)
// plus arbitrary user-defined profiles.
//
// This fork intentionally removes the upstream registry's Claude Code
// restrictions; it is meant for private/local use and is NOT intended for the
// magpie-community registry. See README.md for the upstream review history.
//
// Switching is done from a tiny local web page (default
// http://127.0.0.1:3456), by curl, or by editing
// ~/.config/magpie/harness-chameleon.json — all hot, no Magpie restart needed.
// Native providers: rewrites `headers` in providers.json and restores them on
// "off"/shutdown; plugin-host providers: per-request `chat.headers` hook when a
// provider is explicitly named in providerOverrides.
//
// Known limits: chat.headers can add and override headers, not remove them;
// headers/metadata only — system prompt or instructions are not rewritten.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { execFileSync, spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { DEFAULT_VERSIONS, CODEX_SESSION_ID, OPENCODE_SESSION_ID, builtinProfiles } from "./profiles.mjs"
import { createClientShapeReader, applyCapturedClientShapes } from "./client-shapes.mjs"
import {
  adoptLegacy,
  configPath,
  magpieDir,
  providersPath,
  useMagpieDir,
  versionsPath,
} from "./paths.mjs"

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_META = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"))
  } catch {
    return {}
  }
})()
const PKG_NAME = typeof PKG_META.name === "string" && PKG_META.name ? PKG_META.name : "magpie-harness-chameleon"
const PKG_VERSION = typeof PKG_META.version === "string" && PKG_META.version ? PKG_META.version : "0.0.0"

let CONFIG_PATH = configPath()
let PROVIDERS_PATH = providersPath()
let VERSIONS_PATH = versionsPath()

let cache = { mtime: -1, cfg: null }
let versionsCache = { mtime: -1, data: null }
let providersUiCache = { mtime: -1, list: null, error: null } // read-only once cached
let skippedUserHeaders = Object.create(null)

function refreshPaths() {
  const nextCfg = configPath()
  const nextProv = providersPath()
  const nextVer = versionsPath()
  if (nextCfg !== CONFIG_PATH || nextProv !== PROVIDERS_PATH || nextVer !== VERSIONS_PATH) {
    CONFIG_PATH = nextCfg
    PROVIDERS_PATH = nextProv
    VERSIONS_PATH = nextVer
    cache = { mtime: -1, cfg: DEFAULTS }
    versionsCache = { mtime: -1, data: null }
    providersUiCache = { mtime: -1, list: null, error: null }
    skippedUserHeaders = Object.create(null)
  }
}

const DEFAULT_PORT = 3456

// Client versions the UA strings name. Built-ins are the floor; codex refreshes
// itself from npm in the background (see fetchLatestVersions); "versions" in the
// config pins any key by hand — a pin always beats a fetched value.

const NPM_PACKAGES = {
  codex: "@openai/codex",
}
const VERSION_NPM_LABELS = {
  ...NPM_PACKAGES,
}
const REGISTRIES = ["https://registry.npmjs.org", "https://registry.npmmirror.com"]


const DEFAULTS = {
  profile: "off",
  excludeProviders: ["zcode"],
  providerOverrides: {},
  overwriteUserHeaders: false,
  // Refuse to apply ua-only profiles; only full (UA + companion headers) ones.
  strictIdentity: false,
  port: DEFAULT_PORT,
  log: "change",
  profiles: {},
  versions: {},
  applied: {},
  appliedHeaders: {},
  appliedUrls: {},
  // { "<providerId>": { upstream: "https://relay.example.com/v1" } }
  // Native providers listed here get their `responses`/`chat` URL fields
  // pointed at this plugin's built-in loopback stream bridge while a profile is
  // active, and restored when switched to off / stopped.
  streamBridges: {},
  sessionIds: {},
  autoVersions: true,
  updateEveryHours: 24,
  registry: null, // extra npm registry tried first, e.g. https://registry.npmmirror.com
}

// ---- config -----------------------------------------------------------------

let reqNonce = 0

function safeWriteJsonSync(targetPath, dataObj, defaultMode = 0o600) {
  let target = targetPath
  try {
    target = fs.realpathSync(targetPath)
  } catch {}
  let mode = defaultMode
  try {
    const st = fs.statSync(target)
    if (st.mode & 0o777) mode = st.mode & 0o777
  } catch {}

  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${++reqNonce}.tmp`
  const content = JSON.stringify(dataObj, null, 2) + "\n"
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode })
    try {
      fs.chmodSync(tmp, mode)
    } catch {}
    for (let i = 0; i < 3; i++) {
      try {
        fs.renameSync(tmp, target)
        return
      } catch (e) {
        if (i === 2 || (e?.code !== "EPERM" && e?.code !== "EACCES" && e?.code !== "EBUSY")) {
          try {
            fs.copyFileSync(tmp, target)
            try { fs.chmodSync(target, mode) } catch {}
            return
          } catch {}
          throw e
        }
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
    } catch {}
  }
}

function normalize(raw) {
  const c = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) }
  c.excludeProviders = Array.isArray(c.excludeProviders) ? c.excludeProviders.map(String) : [...DEFAULTS.excludeProviders]
  c.providerOverrides = c.providerOverrides && typeof c.providerOverrides === "object" && !Array.isArray(c.providerOverrides) ? c.providerOverrides : {}
  c.overwriteUserHeaders = c.overwriteUserHeaders === true
  c.strictIdentity = c.strictIdentity === true
  const rawProfiles = raw && typeof raw === "object" && raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles) ? raw.profiles : null
  c.profiles = sanitizeProfilesFromConfig(c.profiles)
  c.port = Number.isInteger(c.port) && c.port >= 0 && c.port <= 65535 ? c.port : DEFAULT_PORT
  c.log = ["always", "change", "off"].includes(c.log) ? c.log : "change"
  c.profile = typeof c.profile === "string" ? c.profile : "off"
  if (rawProfiles && Object.hasOwn(rawProfiles, c.profile) && !Object.hasOwn(c.profiles, c.profile)) c.profile = "off"
  if (rawProfiles) {
    for (const [provId, profName] of Object.entries(c.providerOverrides)) {
      if (Object.hasOwn(rawProfiles, profName) && !Object.hasOwn(c.profiles, profName)) delete c.providerOverrides[provId]
    }
  }
  c.applied = c.applied && typeof c.applied === "object" && !Array.isArray(c.applied) ? c.applied : {}
  c.appliedHeaders = c.appliedHeaders && typeof c.appliedHeaders === "object" && !Array.isArray(c.appliedHeaders) ? c.appliedHeaders : {}
  c.appliedUrls = c.appliedUrls && typeof c.appliedUrls === "object" && !Array.isArray(c.appliedUrls) ? c.appliedUrls : {}
  {
    const rawBridges = raw && typeof raw === "object" && raw.streamBridges && typeof raw.streamBridges === "object" && !Array.isArray(raw.streamBridges) ? raw.streamBridges : {}
    const bridges = {}
    for (const [id, value] of Object.entries(rawBridges)) {
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) continue
      const upstream = typeof value === "string" ? value : value && typeof value === "object" ? value.upstream : ""
      if (typeof upstream !== "string" || !/^https?:\/\//i.test(upstream)) continue
      try {
        const u = new URL(upstream)
        if (u.protocol !== "http:" && u.protocol !== "https:") continue
        const bridge = { upstream: upstream.replace(/\/+$/, "") }
        if (Array.isArray(value?.fields)) {
          const fields = value.fields.filter((f) => f === "responses" || f === "chat")
          if (fields.length) bridge.fields = [...new Set(fields)]
        }
        if (value && typeof value === "object" && typeof value.tlsProfile === "string") {
          const tp = value.tlsProfile.trim().toLowerCase()
          if (UTLS_PROFILES.has(tp)) bridge.tlsProfile = tp
        }
        bridges[id] = bridge
      } catch {}
    }
    c.streamBridges = bridges
  }
  const sessionIds = c.sessionIds ?? {}
  c.sessionIds = {}
  if (typeof sessionIds.codex === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionIds.codex)) c.sessionIds.codex = sessionIds.codex
  if (typeof sessionIds.opencode === "string" && /^ses_[0-9a-f]{64}$/.test(sessionIds.opencode)) c.sessionIds.opencode = sessionIds.opencode
  c.versions =
    c.versions && typeof c.versions === "object" && !Array.isArray(c.versions)
      ? Object.fromEntries(Object.entries(c.versions).filter(([, v]) => typeof v === "string"))
      : {}
  c.autoVersions = c.autoVersions !== false
  const hours = Number(c.updateEveryHours)
  c.updateEveryHours = Number.isFinite(hours) && hours > 0 ? hours : 24
  c.registry = typeof c.registry === "string" && /^https?:\/\//.test(c.registry) ? c.registry : null
  return c
}

function loadCfg() {
  refreshPaths()
  let st
  try {
    st = fs.statSync(CONFIG_PATH)
  } catch {
    cache = { mtime: -1, cfg: DEFAULTS }
    return cache.cfg
  }
  if (st.mtimeMs === cache.mtime) return cache.cfg
  try {
    cache = { mtime: st.mtimeMs, cfg: normalize(JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"))) }
  } catch (e) {
    // a broken file must not send garbage headers: act as off until fixed
    cache = { mtime: st.mtimeMs, cfg: normalize({ profile: "off" }) }
    note(`config unreadable (${e?.message ?? e}); acting as off`, "error")
  }
  return cache.cfg
}

function saveCfg(patch) {
  const next = normalize({ ...loadCfg(), ...patch })
  safeWriteJsonSync(CONFIG_PATH, next)
  cache = { mtime: fs.statSync(CONFIG_PATH).mtimeMs, cfg: next }
  return next
}

// ---- versions -------------------------------------------------------------------

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,24})?$/

function loadFetchedVersions() {
  refreshPaths()
  try {
    const st = fs.statSync(VERSIONS_PATH)
    if (st.mtimeMs === versionsCache.mtime) return versionsCache.data
    const d = JSON.parse(fs.readFileSync(VERSIONS_PATH, "utf8"))
    const out = { fetched: Number(d.fetched) || 0, versions: {} }
    for (const [k, v] of Object.entries(d.versions ?? {}))
      if (typeof v === "string" && VERSION_RE.test(v)) out.versions[k] = v
    versionsCache = { mtime: st.mtimeMs, data: out }
    return out
  } catch {
    return { fetched: 0, versions: {} }
  }
}

function saveFetchedVersions(versions) {
  refreshPaths()
  const data = { fetched: Date.now(), versions }
  try {
    safeWriteJsonSync(VERSIONS_PATH, data)
    versionsCache = { mtime: fs.statSync(VERSIONS_PATH).mtimeMs, data }
  } catch (e) {
    note(`cannot write ${path.basename(VERSIONS_PATH)}: ${e?.message ?? e}`, "error")
  }
  return data
}

let detectedCliCache = { at: 0, values: {} }

// The installed CLI's own --version is the best version source we have; ask
// each command at most every 30 s. Failures simply leave the default in place.
function detectInstalledClientVersions() {
  if (Date.now() - detectedCliCache.at < 30000) return detectedCliCache.values
  const values = {}
  const probes = [
    ["claudeCode", "claude", ["--version"]],
    ["codex", "codex", ["--version"]],
    ["vscode", "code", ["--version"]],
    ["orca", "orca", ["--version"]],
  ]
  for (const [key, cmd, args] of probes) {
    try {
      const text = execFileSync(cmd, args, { encoding: "utf8", timeout: 1500, windowsHide: true }).trim()
      const m = /(\d+\.\d+\.\d+)/.exec(text)
      if (m && VERSION_RE.test(m[1])) values[key] = m[1]
    } catch {}
  }
  detectedCliCache = { at: Date.now(), values }
  return values
}

// precedence: a hand pin in the config > the installed CLI / local Antigravity
// install > the last value fetched from npm > built-in
function versionsOf(cfg) {
  const out = { ...DEFAULT_VERSIONS }
  const fetched = loadFetchedVersions().versions
  const detected = { ...detectInstalledClientVersions(), antigravity: detectAntigravityVersion() }
  for (const k of Object.keys(DEFAULT_VERSIONS)) {
    if (typeof cfg?.versions?.[k] === "string" && VERSION_RE.test(cfg.versions[k])) out[k] = cfg.versions[k]
    else if (typeof detected[k] === "string") out[k] = detected[k]
    else if (typeof fetched[k] === "string") out[k] = fetched[k]
  }
  return out
}

// ---- local Antigravity install ------------------------------------------------

// Antigravity's Hub release lives in the app.asar root package.json
// ("version", e.g. 2.26.0 — the same value the running language server gets as
// --override_ide_version). Reading it keeps the profile's UA in step with a
// client upgrade without any network call. Any failure means "unknown" and the
// built-in / pinned version wins.
function readAsarPackageVersion(asarPath) {
  let fd
  try {
    fd = fs.openSync(asarPath, "r")
    const hdr = Buffer.alloc(16)
    if (fs.readSync(fd, hdr, 0, 16, 0) !== 16) return null
    const headerSize = hdr.readUInt32LE(4)
    let jsonLen = hdr.readUInt32LE(12)
    let jsonOff = 16
    const sane = (n) => n > 1 && n < 64 * 1024 * 1024
    if (!sane(headerSize)) return null
    if (!sane(jsonLen)) {
      // older asar layout: length sits at offset 8, JSON starts at 12
      jsonLen = hdr.readUInt32LE(8)
      jsonOff = 12
      if (!sane(jsonLen)) return null
    }
    const raw = Buffer.alloc(jsonLen)
    if (fs.readSync(fd, raw, 0, jsonLen, jsonOff) !== jsonLen) return null
    const header = JSON.parse(raw.toString("utf8"))
    const entry = header?.files?.["package.json"]
    const entrySize = Number(entry?.size)
    const entryOffset = Number(entry?.offset)
    if (
      !entry ||
      typeof entry.offset !== "string" ||
      !Number.isFinite(entrySize) ||
      entrySize <= 0 ||
      entrySize > 1024 * 1024 ||
      !Number.isFinite(entryOffset) ||
      entryOffset < 0
    )
      return null
    let base = 8 + headerSize
    if (base % 4) base += 4 - (base % 4)
    const data = Buffer.alloc(entrySize)
    fs.readSync(fd, data, 0, data.length, base + entryOffset)
    const pkg = JSON.parse(data.toString("utf8"))
    if (typeof pkg?.version === "string" && VERSION_RE.test(pkg.version)) return pkg.version
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch {}
  }
}

const ANTIGRAVITY_ASARS = [
  path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Antigravity", "resources", "app.asar"),
  "/Applications/Antigravity.app/Contents/Resources/app.asar",
  "/usr/share/antigravity/resources/app.asar",
  "/opt/antigravity/resources/app.asar",
  path.join(os.homedir(), ".local", "share", "antigravity", "resources", "app.asar"),
]
let detectedCache = { path: null, mtime: -1, version: null }

function detectAntigravityVersion() {
  for (const p of ANTIGRAVITY_ASARS) {
    if (!p) continue
    try {
      const st = fs.statSync(p)
      if (detectedCache.path === p && detectedCache.mtime === st.mtimeMs) return detectedCache.version
      const v = readAsarPackageVersion(p)
      detectedCache = { path: p, mtime: st.mtimeMs, version: v }
      if (v) return v
    } catch {}
  }
  return null
}

// ---- auto-update from npm -------------------------------------------------------

async function fetchLatestVersions(force = false) {
  const cfg = loadCfg()
  if (!cfg.autoVersions && !force) return { ok: false, reason: "disabled" }
  const cache = loadFetchedVersions()
  const everyMs = cfg.updateEveryHours * 3600_000
  const missingAutoKey = Object.keys(NPM_PACKAGES).some((k) => !cache.versions[k])
  if (!force && !missingAutoKey && Date.now() - cache.fetched < everyMs) return { ok: true, cached: true }

  const registries = cfg.registry ? [cfg.registry, ...REGISTRIES] : REGISTRIES
  const got = {}
  for (const [key, pkg] of Object.entries(NPM_PACKAGES)) {
    for (const reg of registries) {
      try {
        const r = await fetch(`${reg}/${pkg}/latest`, { signal: AbortSignal.timeout(8000) })
        if (!r.ok) continue
        const j = await r.json()
        const v = typeof j?.version === "string" ? j.version.trim() : ""
        if (VERSION_RE.test(v)) {
          got[key] = v
          break
        }
      } catch {}
    }
  }

  const merged = { ...cache.versions, ...got }
  saveFetchedVersions(merged)
  const changed = Object.keys(merged).filter((k) => merged[k] !== cache.versions[k])
  if (changed.length) {
    note(`updated client versions from npm: ${changed.map((k) => `${k}=${merged[k]}`).join(", ")}`)
    try {
      providersApply(loadCfg())
    } catch {}
  }
  return { ok: true, fetched: got, changed }
}

function versionState(cfg) {
  const inUse = versionsOf(cfg)
  const fetched = loadFetchedVersions()
  const pins = cfg.versions ?? {}
  const detected = { ...detectInstalledClientVersions(), antigravity: detectAntigravityVersion() }
  const values = {}
  for (const k of Object.keys(DEFAULT_VERSIONS)) {
    if (!inUse[k] && !pins[k] && !fetched.versions[k] && !detected[k]) continue
    let source = "builtin"
    if (typeof pins[k] === "string" && pins[k]) source = "pinned"
    else if (typeof detected[k] === "string" && detected[k]) source = "detected"
    else if (typeof fetched.versions[k] === "string" && fetched.versions[k]) source = "fetched"
    values[k] = {
      inUse: inUse[k],
      source,
      npm: VERSION_NPM_LABELS[k] ?? null,
      default: DEFAULT_VERSIONS[k],
    }
  }
  return {
    autoVersions: cfg.autoVersions,
    updateEveryHours: cfg.updateEveryHours,
    fetchedAt: fetched.fetched,
    values,
  }
}

// ---- profile resolution ---------------------------------------------------------

const readClientShapes = createClientShapeReader()

function effectiveProfiles(cfg) {
  const out = Object.assign(Object.create(null), builtinProfiles(versionsOf(cfg), cfg.sessionIds))
  for (const [id, p] of Object.entries(cfg.profiles ?? {})) {
    if (!p || typeof p !== "object") continue
    const ok = typeof p.ua === "string" || (p.forms && typeof p.forms === "object")
    if (ok) out[id] = p
  }
  return applyCapturedClientShapes(out, readClientShapes(path.join(path.dirname(PROVIDERS_PATH), "client-shapes.json")))
}

function wantedProfile(cfg, providerID) {
  return Object.hasOwn(cfg.providerOverrides, providerID) ? cfg.providerOverrides[providerID] : cfg.profile
}

function putHeader(headers, name, value) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) delete headers[key]
  }
  headers[name] = value
}

function formHeaders(h, protocol) {
  if (!h || typeof h !== "object") return {}
  const any = h.any && typeof h.any === "object" ? h.any : {}
  const specific =
    protocol === "anthropic"
      ? h.anthropic && typeof h.anthropic === "object"
        ? h.anthropic
        : {}
      : protocol === "openai"
        ? h.openai && typeof h.openai === "object"
          ? h.openai
          : {}
        : {}
  return { ...any, ...specific }
}

function resolveForm(p, protocol) {
  if (!p) return null
  if (p.forms && typeof p.forms === "object") {
    const f = p.forms[protocol] ?? p.forms.default
    if (!f || typeof f !== "object" || typeof f.ua !== "string") return null
    return { ua: f.ua, headers: formHeaders(f.headers, protocol) }
  }
  if (typeof p.ua !== "string") return null
  return { ua: p.ua, headers: formHeaders(p.headers, protocol) }
}

function profileHasCompanionHeaders(p) {
  if (!p || typeof p !== "object") return false
  if (p.forms && typeof p.forms === "object") {
    return Object.values(p.forms).some((f) => f && f.headers && ["any", "anthropic", "openai"].some((g) => f.headers[g] && Object.keys(f.headers[g]).length > 0))
  }
  return Boolean(p.headers && ["any", "anthropic", "openai"].some((g) => p.headers[g] && Object.keys(p.headers[g]).length > 0))
}

function protocolOf(msg) {
  const npm = String(msg?.model?.api?.npm ?? msg?.provider?.info?.npm ?? "")
  if (npm.includes("anthropic")) return "anthropic"
  if (npm.includes("openai")) return "openai"
  return "other"
}

// providers.json's wire field: "anthropic" for Messages API, "openai" for
// responses API endpoints. This picks the right headers group so anthropic
// headers never leak to OpenAI upstreams and vice versa, even when the same
// headers the user set themselves survive an "off".
//
// One fix, nothing else: what the user declared as the provider's base API
// wins over which endpoint fields happen to be filled in, because magpie's
// editor saves `chat` / `responses` / `anthropic` / `gemini` beside `baseAPI`
// (internal/gui/providers.go:80, :91) and a Messages relay can carry a
// responses URL. Everything else keeps v1.7.0's order exactly: this function
// decides header groups for every profile, so a wider reordering would be a
// silent behavior change for people who never asked for one. `messagesWire`
// below is where the wider Messages question lives.
function wireOf(p) {
  if (!p || typeof p !== "object") return "other"
  if (p.baseAPI === "anthropic") return "anthropic"
  if (p.baseAPI === "responses" || (typeof p.responses === "string" && p.responses.trim() !== "")) return "openai"
  if (/anthropic/i.test(String(p.baseURL ?? ""))) return "anthropic"
  return "other"
}

function providersApply(cfg, opts = {}) {
  refreshPaths()
  const preserveRouting = opts?.preserveRouting === true
  for (let attempt = 0; attempt < 2; attempt++) {
    let beforeStat
    let raw
    try {
      beforeStat = fs.statSync(PROVIDERS_PATH)
      raw = fs.readFileSync(PROVIDERS_PATH, "utf8")
    } catch (e) {
      const error = e?.code === "ENOENT" ? "not found" : String(e?.message ?? e)
      note(`cannot read ${PROVIDERS_PATH}: ${error}`, "warn")
      return false
    }
    let json
    try {
      json = JSON.parse(raw)
    } catch {
      note("providers.json unreadable; native providers left untouched", "error")
      return false
    }
    if (!json || !Array.isArray(json.providers)) return false
    const profiles = effectiveProfiles(cfg)
    const applied = Object.assign(Object.create(null), cfg.applied)
    const appliedHeaders = Object.assign(Object.create(null), cfg.appliedHeaders)
    const appliedUrls = Object.assign(Object.create(null), cfg.appliedUrls)
    const nextAppliedUrls = Object.create(null)
    const bridgeOwner = Boolean(server && typeof server === "object")
    const nextSkipped = Object.create(null)
    let changed = false
    for (const p of json.providers) {
      if (!p || typeof p !== "object" || typeof p.id !== "string") continue
      const beforeRecord = JSON.stringify({ h: p.headers ?? null, r: p.responses ?? null, c: p.chat ?? null })
      let name =
        cfg.excludeProviders.includes(p.id) ? "off" : wantedProfile(cfg, p.id)
      if (name && name !== "off" && cfg.strictIdentity === true && !profileHasCompanionHeaders(profiles[name])) {
        note(`strictIdentity: skipped ua-only profile "${name}" for ${p.id}`, "warn")
        name = "off"
      }
      const headers = {}
      if (name && name !== "off") {
        const form = resolveForm(profiles[name], wireOf(p))
        if (form && form.ua) {
          putHeader(headers, "User-Agent", form.ua)
          for (const [k, v] of Object.entries(form.headers || {})) putHeader(headers, k, String(v))
        }
      }
      const merged = { ...(p.headers ?? {}) }
      const previous = Object.hasOwn(appliedHeaders, p.id) ? appliedHeaders[p.id] : {}
      for (const [hName, record] of Object.entries(previous ?? {})) {
        const aliases = Object.keys(merged).filter((k) => k.toLowerCase() === hName.toLowerCase())
        // Remove owned aliases; a later manual alias wins over the saved original.
        const owned = aliases.filter((k) => merged[k] === record.value)
        if (owned.length) {
          for (const k of owned) delete merged[k]
          if (owned.length === aliases.length) Object.assign(merged, record.before)
        }
      }
      // Legacy keys are already ours, so never capture their values as originals.
      // Untracked aliases remain available to the new restoration ledger.
      const legacy = Object.hasOwn(applied, p.id) && Array.isArray(applied[p.id]) ? applied[p.id] : []
      if (!Object.hasOwn(appliedHeaders, p.id)) {
        for (const k of legacy) delete merged[k]
      }
      const isExplicitOverride =
        !preserveRouting &&
        Boolean(cfg.providerOverrides && Object.hasOwn(cfg.providerOverrides, p.id) && cfg.providerOverrides[p.id] !== "off")
      const colliding = Object.keys(headers).filter((k) =>
        Object.keys(merged).some((ek) => ek.toLowerCase() === k.toLowerCase()),
      )
      const written = {}
      let appliedForProvider = false
      if (colliding.length && !isExplicitOverride && cfg.overwriteUserHeaders !== true) {
        nextSkipped[p.id] = colliding
        note(`${p.id}: preserved user-configured header(s) (${colliding.join(", ")}); use per-provider override to replace`, "warn")
      } else {
        for (const [k, v] of Object.entries(headers)) {
          const before = Object.fromEntries(Object.entries(merged).filter(([n]) => n.toLowerCase() === k.toLowerCase()))
          putHeader(merged, k, v)
          written[k] = { value: v, before }
        }
        appliedForProvider = Object.keys(headers).length > 0
      }
      if (Object.keys(merged).length) p.headers = merged
      else delete p.headers
      if (appliedForProvider) {
        applied[p.id] = Object.keys(headers)
        appliedHeaders[p.id] = written
      } else {
        delete applied[p.id]
        delete appliedHeaders[p.id]
      }
      // Optional stream bridge: point native provider URL fields at this
      // plugin's built-in loopback bridge, keeping a restoration ledger.
      const prevUrls = Object.hasOwn(appliedUrls, p.id) ? appliedUrls[p.id] : null
      if (prevUrls) {
        for (const [field, rec] of Object.entries(prevUrls)) {
          if (p[field] === rec.value) {
            if (rec.before === undefined) delete p[field]
            else p[field] = rec.before
          }
        }
      }
      const bridgeSpec = cfg.streamBridges && Object.hasOwn(cfg.streamBridges, p.id) ? cfg.streamBridges[p.id] : null
      if (!preserveRouting && name !== "off" && bridgeSpec && bridgeOwner && bridgeSpec.upstream) {
        const bridgeUrl = `http://127.0.0.1:${server.port}/bridge/${uiCapability}/${p.id}`
        const records = {}
        let fields = Array.isArray(bridgeSpec.fields) && bridgeSpec.fields.length
          ? bridgeSpec.fields.filter((f) => f === "responses" || f === "chat")
          : ["responses", "chat"]
        fields = fields.filter((field) => typeof p[field] === "string" && /^https?:\/\//i.test(p[field]))
        // Default: rewrite the primary wire field only. A responses provider's
        // `chat` field may be an unused/odd value; only include both when the
        // bridge explicitly names both in `fields`.
        if (!(Array.isArray(bridgeSpec.fields) && bridgeSpec.fields.length) && fields.includes("responses")) fields = ["responses"]
        for (const field of fields) {
          const cur = p[field]
          records[field] = { value: bridgeUrl, before: cur }
          p[field] = bridgeUrl
        }
        if (Object.keys(records).length > 0) nextAppliedUrls[p.id] = records
      }
      if (JSON.stringify({ h: p.headers ?? null, r: p.responses ?? null, c: p.chat ?? null }) !== beforeRecord) changed = true
    }
    if (changed) {
      try {
        const nowStat = fs.statSync(PROVIDERS_PATH)
        if ((nowStat.mtimeMs !== beforeStat.mtimeMs || nowStat.size !== beforeStat.size) && attempt === 0) {
          continue
        }
      } catch {}
      try {
        safeWriteJsonSync(PROVIDERS_PATH, json)
        note(`rewrote native provider headers/URLs per profile "${preserveRouting ? "off" : cfg.profile}"`)
      } catch (e) {
        note(`cannot write providers.json: ${e?.message ?? e}`, "error")
        return false
      }
    }
    skippedUserHeaders = nextSkipped
    const ledgersChanged =
      JSON.stringify(applied) !== JSON.stringify(cfg.applied ?? {}) ||
      JSON.stringify(appliedHeaders) !== JSON.stringify(cfg.appliedHeaders ?? {}) ||
      JSON.stringify(nextAppliedUrls) !== JSON.stringify(cfg.appliedUrls ?? {})
    if (ledgersChanged) saveCfg({ applied, appliedHeaders, appliedUrls: nextAppliedUrls })
    return changed
  }
  return false
}

function restoreNativeProvidersSync() {
  const cfg = loadCfg()
  const hasApplied =
    Object.keys(cfg.applied || {}).length > 0 ||
    Object.keys(cfg.appliedHeaders || {}).length > 0 ||
    Object.keys(cfg.appliedUrls || {}).length > 0
  if (!hasApplied) return false
  return providersApply(
    { ...cfg, profile: "off", providerOverrides: {}, excludeProviders: [] },
    { preserveRouting: true },
  )
}

// ---- logging ------------------------------------------------------------------

let appLog = null // (message, level) => void via client.app.log RPC; never stdout
const noted = new Set()
const recentEvents = [] // { ts: string, level: string, text: string }

function pushEvent(text, level = "info") {
  recentEvents.push({ ts: new Date().toISOString(), level, text: String(text) })
  if (recentEvents.length > 60) recentEvents.shift()
}

function note(message, level = "info", once = true) {
  if (once) {
    if (noted.has(message)) return
    if (noted.size > 500) noted.clear()
    noted.add(message)
  }
  pushEvent(message, level)
  try {
    if (appLog) appLog(message, level)
    else console.error(`harness-chameleon: ${message}`)
  } catch {
    try {
      console.error(`harness-chameleon: ${message}`)
    } catch {}
  }
}

// ---- the hook -------------------------------------------------------------------

const seen = new Map() // providerID -> last applied tag, for log:"change"

async function chatHeaders(msg, out) {
  try {
    if (!out || typeof out !== "object") return
    if (!out.headers || typeof out.headers !== "object") out.headers = {}
    const cfg = loadCfg()
    // watchdog: when no instance of ours holds the switcher port (a deferred-to
    // sibling died, or the bind kept failing), re-attempt at most once every 30s
    if ((server === null || server === "external") && Date.now() - lastBindTry > 30000) {
      try {
        bindAttempt(false)
      } catch {}
    }
    const providerID = String(msg?.message?.model?.providerID ?? msg?.model?.providerID ?? msg?.provider?.info?.id ?? msg?.provider?.id ?? "")
    if (!providerID || cfg.excludeProviders.includes(providerID)) return
    // Global profile covers native providers only; plugin-served providers
    // keep their vendor identity unless explicitly named in providerOverrides.
    if (!Object.hasOwn(cfg.providerOverrides, providerID)) {
      if (cfg.log === "always") note(`${providerID}: untouched (plugin-host provider requires explicit override)`, "info", false)
      return
    }
    const wanted = cfg.providerOverrides[providerID]
    if (!wanted || wanted === "off") {
      if (cfg.log === "always") note(`${providerID}: off (magpie default UA)`, "info", false)
      return
    }
    const profile = effectiveProfiles(cfg)[wanted]
    if (!profile) {
      note(`unknown profile "${wanted}" — acting as off`, "error")
      return
    }
    const protocol = protocolOf(msg)
    const form = resolveForm(profile, protocol)
    if (!form || !form.ua) return
    if (cfg.strictIdentity === true && !profileHasCompanionHeaders(profile)) {
      note(`strictIdentity: skipped ua-only profile "${wanted}" for ${providerID}`, "warn")
      return
    }
    putHeader(out.headers, "User-Agent", form.ua)
    for (const [k, v] of Object.entries(form.headers || {})) putHeader(out.headers, k, String(v))
    if (cfg.log !== "off") {
      const tag = `${providerID || "?"} ← ${wanted} [${protocol}]`
      if (cfg.log === "always" || seen.get(providerID) !== tag) {
        if (seen.size > 200) seen.clear()
        seen.set(providerID, tag)
        note(`${tag} ${form.ua}`, "info", false)
      }
    }
  } catch {}
}

// ---- the web switcher -------------------------------------------------------------

let server = null // Bun server, or "external" while another healthy instance holds the port
let lastBindTry = 0

// ---- /config validation ----------------------------------------------------------

const ID_RE = /^[A-Za-z0-9_.-]{1,40}$/
const HEADER_KEY_RE = /^[A-Za-z0-9!#$%&'*+._\x60|^~-]{1,64}$/ // RFC 7230 token, pragmatic (no range between . and ^)
const CTL_RE = /[\r\n\0]/
const FORBIDDEN_HEADERS = new Set([
  "host",
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "content-length",
  "transfer-encoding",
  "connection",
])
const RESERVED_PROFILE_IDS = new Set(["off", "__proto__", "constructor", "prototype"])

function sanitizeProfilesFromConfig(rawProfiles) {
  if (!rawProfiles || typeof rawProfiles !== "object" || Array.isArray(rawProfiles)) return {}
  const out = {}
  for (const [id, p] of Object.entries(rawProfiles)) {
    try {
      Object.assign(out, cleanProfiles({ [id]: p }))
    } catch {}
  }
  return out
}

function cleanExcludes(v) {
  if (!Array.isArray(v)) throw new Error("excludeProviders 必须是数组")
  const out = []
  for (const x of v) {
    if (typeof x !== "string" || !ID_RE.test(x)) throw new Error(`无效的 provider id：${JSON.stringify(x)}`)
    if (!out.includes(x)) out.push(x)
  }
  return out
}

function cleanOverrides(v, profiles) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("providerOverrides 必须是对象")
  const out = {}
  for (const [id, prof] of Object.entries(v)) {
    if (!ID_RE.test(id)) throw new Error(`无效的 provider id：${id}`)
    if (typeof prof !== "string" || (prof !== "off" && !Object.hasOwn(profiles, prof))) throw new Error(`providerOverrides.${id} 引用了不存在的档案：${prof}`)
    Object.defineProperty(out, id, { value: prof, enumerable: true, configurable: true, writable: true })
  }
  return out
}

function cleanPins(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("versions 必须是对象")
  const out = {}
  for (const [k, val] of Object.entries(v)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_VERSIONS, k)) throw new Error(`未知的版本键：${k}`)
    if (val === "" || val == null) continue // an empty value clears the pin
    if (typeof val !== "string" || !VERSION_RE.test(val) || val.length > 32)
      throw new Error(`versions.${k} 不是合法版本号：${JSON.stringify(val)}`)
    out[k] = val
  }
  return out
}

const UTLS_PROFILES = new Set(["chrome", "chrome-120", "chrome-133", "firefox", "firefox-120", "safari", "ios", "android", "edge", "randomized", "golang"])

function cleanStreamBridges(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("streamBridges 必须是对象")
  const out = {}
  for (const [id, val] of Object.entries(v)) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) throw new Error(`无效的 provider id：${JSON.stringify(id)}`)
    const upstream = typeof val === "string" ? val : val && typeof val === "object" ? val.upstream : undefined
    if (typeof upstream !== "string" || !/^https?:\/\//i.test(upstream)) {
      throw new Error(`streamBridges.${id} 必须是 http(s) 上游地址（或其 upstream 字段）`)
    }
    let parsed
    try {
      parsed = new URL(upstream)
    } catch {
      throw new Error(`streamBridges.${id} 不是合法 URL：${JSON.stringify(upstream)}`)
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`streamBridges.${id} 只支持 http/https`)
    const bridge = { upstream: upstream.replace(/\/+$/, "") }
    if (Array.isArray(val?.fields)) {
      const fields = val.fields.filter((f) => f === "responses" || f === "chat")
      if (fields.length) bridge.fields = [...new Set(fields)]
    }
    if (val && typeof val === "object" && val.tlsProfile != null) {
      const tp = String(val.tlsProfile).trim().toLowerCase()
      if (!UTLS_PROFILES.has(tp)) throw new Error(`streamBridges.${id}.tlsProfile 未知：${JSON.stringify(val.tlsProfile)}`)
      if (tp) bridge.tlsProfile = tp
    }
    out[id] = bridge
  }
  return out
}

function cleanHeadersGroup(v, where) {
  const out = {}
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${where} 必须是对象`)
  for (const [k, val] of Object.entries(v)) {
    if (!HEADER_KEY_RE.test(k) || k.includes(":")) throw new Error(`${where} 含非法头字段名：${JSON.stringify(k)}`)
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) throw new Error(`${where} 禁止覆盖受保护的请求头：${k}`)
    if (typeof val !== "string" || !val.length || val.length > 512 || CTL_RE.test(val))
      throw new Error(`${where}.${k} 的值必须是 1–512 字符且不含控制字符`)
    out[k] = val
  }
  return out
}

function cleanProfileForm(f, where) {
  if (!f || typeof f !== "object") throw new Error(`${where} 必须是对象`)
  const out = {}
  if (f.ua != null) {
    if (typeof f.ua !== "string" || !f.ua.length || f.ua.length > 512 || CTL_RE.test(f.ua)) throw new Error(`${where}.ua 必须是 1–512 字符且不含控制字符`)
    out.ua = f.ua
  }
  if (f.headers) {
    const g = {}
    for (const proto of ["any", "anthropic", "openai"]) if (f.headers[proto]) g[proto] = cleanHeadersGroup(f.headers[proto], `${where}.headers.${proto}`)
    if (Object.keys(g).length) out.headers = g
  }
  return out
}

function cleanProfiles(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("profiles 必须是对象")
  const out = {}
  for (const [id, p] of Object.entries(v)) {
    if (!ID_RE.test(id)) throw new Error(`无效的档案 id：${JSON.stringify(id)}`)
    if (RESERVED_PROFILE_IDS.has(id.toLowerCase())) throw new Error(`档案 ID "${id}" 为系统保留名称，不可自定义`)
    if (!p || typeof p !== "object") throw new Error(`档案 ${id} 必须是对象`)
    const one = {}
    if (typeof p.label === "string" && p.label.trim()) one.label = p.label.trim().slice(0, 60)
    if (p.forms) {
      if (typeof p.forms !== "object" || Array.isArray(p.forms)) throw new Error(`档案 ${id} 的 forms 必须是对象`)
      const forms = {}
      for (const [proto, f] of Object.entries(p.forms)) {
        if (!["anthropic", "openai", "default"].includes(proto)) throw new Error(`档案 ${id}.forms 含未知协议：${proto}`)
        forms[proto] = cleanProfileForm(f, `档案 ${id}.forms.${proto}`)
      }
      one.forms = forms
    } else {
      if (typeof p.ua !== "string" || !p.ua.length || p.ua.length > 512 || CTL_RE.test(p.ua)) throw new Error(`档案 ${id} 的 ua 必须是 1–512 字符且不含控制字符`)
      one.ua = p.ua
      if (p.headers) {
        const g = {}
        for (const proto of ["any", "anthropic", "openai"]) if (p.headers[proto]) g[proto] = cleanHeadersGroup(p.headers[proto], `档案 ${id}.headers.${proto}`)
        if (Object.keys(g).length) one.headers = g
      }
    }
    out[id] = one
  }
  return out
}

// providersForUi lists what the provider sections of the page offer: every
// native entry of providers.json plus the plugin-declared zcode provider.
function providersForUi() {
  refreshPaths()
  // The page polls /state every 3s and this was the only part of that call that
  // re-read a file every time; the config, the npm cache and the ASAR probe all
  // key off mtime already. Treat providers.json the same way.
  let st = null
  try {
    st = fs.statSync(PROVIDERS_PATH)
  } catch {}
  if (st && st.mtimeMs === providersUiCache.mtime && providersUiCache.list) {
    return { list: providersUiCache.list, error: providersUiCache.error }
  }
  const out = []
  let error = null
  try {
    const j = JSON.parse(fs.readFileSync(PROVIDERS_PATH, "utf8"))
    for (const p of j.providers ?? []) {
      if (!p || typeof p !== "object" || typeof p.id !== "string" || p.hidden === true) continue
      if (!out.some((q) => q.id === p.id))
        out.push({ id: p.id, name: String(p.name ?? p.id), off: p.off === true, wire: wireOf(p) })
    }
  } catch (e) {
    error = e?.code === "ENOENT" ? "not found" : String(e?.message ?? e)
    note(`cannot read ${PROVIDERS_PATH}: ${error}`, "warn")
  }
  // a file we could not stat is not cached: the next call tries again
  providersUiCache = st ? { mtime: st.mtimeMs, list: out, error } : { mtime: -1, list: null, error: null }
  return { list: out, error }
}

function state() {
  const cfg = loadCfg()
  const profiles = effectiveProfiles(cfg)
  const resolvedProfiles = {}
  for (const [id, p] of Object.entries(profiles)) {
    const anthro = resolveForm(p, "anthropic")
    const oai = resolveForm(p, "openai")
    const def = resolveForm(p, "other")
    const headers = {
      any: (p.headers && p.headers.any) || (p.forms && p.forms.default && p.forms.default.headers && p.forms.default.headers.any) || {},
      anthropic: anthro?.headers || {},
      openai: oai?.headers || {},
    }
    const headerCount =
      Object.keys(headers.any).length + Object.keys(headers.anthropic).length + Object.keys(headers.openai).length
    resolvedProfiles[id] = {
      ua: p.forms
        ? [anthro?.ua && `${anthro.ua} (Anthropic)`, oai?.ua && `${oai.ua} (OpenAI)`].filter(Boolean).join(" | ") || def?.ua || ""
        : anthro?.ua || oai?.ua || def?.ua || "",
      isDual: Boolean(p.forms),
      headers,
      // full = UA + at least one confirmed companion header; ua-only = UA only.
      strength: headerCount > 0 ? "full" : "ua-only",
      headerCount,
    }
  }
  const prov = providersForUi()
  return {
    plugin: "harness-chameleon",
    version: PKG_VERSION,
    profile: cfg.profile,
    excludeProviders: cfg.excludeProviders,
    providerOverrides: cfg.providerOverrides,
    streamBridges: cfg.streamBridges,
    utls: { available: fs.existsSync(utlsBridgeExePath()), running: Boolean(utlsPort), profiles: [...UTLS_PROFILES] },
    overwriteUserHeaders: cfg.overwriteUserHeaders === true,
    strictIdentity: cfg.strictIdentity === true,
    skippedUserHeaders: { ...skippedUserHeaders },
    autoVersions: cfg.autoVersions !== false,
    port: server && typeof server === "object" ? server.port : cfg.port,
    configPath: CONFIG_PATH,
    providersPath: PROVIDERS_PATH,
    providers: prov.list,
    providersError: prov.error,
    versions: versionState(cfg),
    pins: cfg.versions ?? {},
    resolvedProfiles,
    events: recentEvents.slice().reverse(),
    customProfiles: Object.fromEntries(
      Object.entries(cfg.profiles).map(([id, p]) => [
        id,
        {
          label: p.label || id,
          ua: typeof p.ua === "string" ? p.ua : "",
          headers: p.headers && typeof p.headers === "object" && !Array.isArray(p.headers) ? p.headers : {},
          forms: p.forms ? true : undefined,
          raw: p, // handed back untouched when the page saves other profiles
        },
      ]),
    ),
    profiles: [
      { id: "off", label: "关闭 · magpie 默认" },
      ...Object.entries(profiles).map(([id, p]) => ({ id, label: p.label || id })),
    ],
  }
}

// fileURLToPath, not URL.pathname: a pathname keeps a space as %20 and a
// Windows path as /C:/..., so under Node in such a folder ui.html was never found (#2046).
const UI_HTML_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui.html")
let uiHtmlCache = { mtime: -1, html: "" }
let uiCapability = randomBytes(24).toString("hex")

function page() {
  try {
    const st = fs.statSync(UI_HTML_PATH)
    if (st.mtimeMs === uiHtmlCache.mtime && uiHtmlCache.html) return uiHtmlCache.html
    const html = fs.readFileSync(UI_HTML_PATH, "utf8")
    uiHtmlCache = { mtime: st.mtimeMs, html }
    return html
  } catch (e) {
    return `<!doctype html><html><meta charset="utf-8"><body style="background:#09090b;color:#f4f4f5;font-family:sans-serif;padding:24px"><h1>magpie UA 切换器</h1><p>无法加载 ui.html: ${String(e?.message ?? e)}</p></body></html>`
  }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

function actualServerPort(url) {
  if (server && typeof server === "object" && server.port) return server.port
  return url.port ? Number(url.port) : 80
}

function isLoopbackHostHeader(hostHeader, expectedPort) {
  if (!hostHeader) return true
  const h = hostHeader.trim().toLowerCase()
  if (h === `127.0.0.1:${expectedPort}` || h === `localhost:${expectedPort}`) return true
  if (expectedPort === 80 && (h === "127.0.0.1" || h === "localhost")) return true
  return false
}

function magpieGatewayPort() {
  try {
    const raw = fs.readFileSync(path.join(path.dirname(PROVIDERS_PATH), "settings.json"), "utf8")
    const p = JSON.parse(raw)?.port
    if (Number.isInteger(p) && p > 0 && p <= 65535) return p
  } catch {}
  return 3425
}

function embeddedFrameAncestors() {
  const mp = magpieGatewayPort()
  const origins = [
    "'self'",
    "wails://localhost",
    "http://wails.localhost",
    `http://127.0.0.1:${mp}`,
    `http://localhost:${mp}`,
  ]
  if (mp !== 3425) origins.push("http://127.0.0.1:3425", "http://localhost:3425")
  return origins.join(" ")
}

function isSameOriginRequest(req, url) {
  const port = actualServerPort(url)
  if (!isLoopbackHostHeader(req.headers.get("host"), port)) return false
  const secSite = (req.headers.get("sec-fetch-site") || "").toLowerCase()
  if (secSite && secSite !== "same-origin" && secSite !== "none") return false
  const origin = req.headers.get("origin")
  if (origin) {
    try {
      const u = new URL(origin)
      if (u.protocol !== "http:") return false
      const origHost = u.hostname.toLowerCase()
      if (origHost !== "127.0.0.1" && origHost !== "localhost") return false
      const origPort = u.port ? Number(u.port) : 80
      if (origPort !== port) return false
    } catch {
      return false
    }
  }
  return true
}

// ---- built-in stream bridge ----------------------------------------------------
// Some relays reject non-streaming requests outright with a 403. For
// providers listed in cfg.streamBridges the plugin
// points Magpie's URL field here; the bridge asks the upstream streamed, then
// gathers the SSE into the whole JSON reply the original client expects.

function* parseBridgeSSE(text) {
  const normalized = String(text || "").replace(/\r\n/g, "\n")
  for (const block of normalized.split("\n\n")) {
    let event = ""
    const dataLines = []
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim()
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
    }
    if (dataLines.length === 0) continue
    const data = dataLines.join("\n")
    if (data === "[DONE]") { yield { event, done: true }; continue }
    let json = null
    try { json = JSON.parse(data) } catch {}
    yield { event, data, json }
  }
}

function gatherBridgeResponses(text) {
  let completed = null
  let error = null
  let deltas = ""
  let meta = {}
  for (const ev of parseBridgeSSE(text)) {
    if (!ev.json) continue
    const j = ev.json
    const type = j.type || ev.event
    const resp = j.response && typeof j.response === "object" ? j.response : (j.object === "response" ? j : null)
    if (type === "response.created" && resp) meta = { id: resp.id, model: resp.model, created_at: resp.created_at }
    if (type === "response.output_text.delta" && typeof j.delta === "string") deltas += j.delta
    if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") completed = resp || j
    else if (resp && resp.status && ["completed", "incomplete", "failed"].includes(resp.status)) completed = resp
    if (type === "error" || (j.error && type !== "response.failed")) error = j.error || j
  }
  if (completed) {
    if (completed.status === "failed") return { ok: false, status: 502, error: completed.error || { message: "upstream response failed" } }
    return { ok: true, body: completed }
  }
  if (error) return { ok: false, status: 502, error }
  if (deltas) {
    return {
      ok: true,
      body: {
        id: meta.id || "resp_proxy_gathered", object: "response", created_at: meta.created_at || Math.floor(Date.now() / 1000),
        status: "completed", model: meta.model || "",
        output: [{ type: "message", id: "msg_proxy_gathered", role: "assistant", status: "completed", content: [{ type: "output_text", text: deltas, annotations: [] }] }],
      },
    }
  }
  return { ok: false, status: 502, error: { message: "upstream SSE ended without response.completed or text deltas", raw: String(text).slice(0, 500) } }
}

function gatherBridgeChat(text) {
  const choices = new Map()
  let id = "chatcmpl_proxy_gathered"
  let model = ""
  let created = Math.floor(Date.now() / 1000)
  let systemFingerprint
  let usage = null
  let error = null
  for (const ev of parseBridgeSSE(text)) {
    if (ev.done) break
    const j = ev.json
    if (!j) continue
    if (j.error) { error = j.error; continue }
    if (j.id) id = j.id
    if (j.model) model = j.model
    if (j.created) created = j.created
    if (j.system_fingerprint) systemFingerprint = j.system_fingerprint
    if (j.usage) usage = j.usage
    for (const c of j.choices || []) {
      const idx = c.index ?? 0
      if (!choices.has(idx)) choices.set(idx, { role: "assistant", content: "", reasoning: "", toolCalls: new Map(), finish: null })
      const st = choices.get(idx)
      const d = c.delta || c.message || {}
      if (d.role) st.role = d.role
      if (typeof d.content === "string") st.content += d.content
      else if (Array.isArray(d.content)) for (const part of d.content) if (part && typeof part.text === "string") st.content += part.text
      if (typeof d.reasoning_content === "string") st.reasoning += d.reasoning_content
      if (typeof d.reasoning === "string") st.reasoning += d.reasoning
      for (const tc of d.tool_calls || []) {
        const ti = tc.index ?? 0
        if (!st.toolCalls.has(ti)) st.toolCalls.set(ti, { id: "", type: "function", function: { name: "", arguments: "" } })
        const t = st.toolCalls.get(ti)
        if (tc.id) t.id = tc.id
        if (tc.type) t.type = tc.type
        if (tc.function) {
          if (tc.function.name) t.function.name += tc.function.name
          if (typeof tc.function.arguments === "string") t.function.arguments += tc.function.arguments
        }
      }
      if (c.finish_reason !== undefined && c.finish_reason !== null) st.finish = c.finish_reason
    }
  }
  if (choices.size === 0) return { ok: false, status: 502, error: error || { message: "upstream chat SSE had no choices", raw: String(text).slice(0, 500) } }
  const outChoices = [...choices.entries()].sort((a, b) => a[0] - b[0]).map(([index, st]) => {
    const message = { role: st.role || "assistant", content: st.content.length > 0 ? st.content : null }
    if (st.reasoning.length > 0) message.reasoning_content = st.reasoning
    if (st.toolCalls.size > 0) message.tool_calls = [...st.toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t)
    return { index, message, logprobs: null, finish_reason: st.finish || "stop" }
  })
  const out = { id, object: "chat.completion", created, model, choices: outChoices }
  if (systemFingerprint) out.system_fingerprint = systemFingerprint
  if (usage) out.usage = usage
  return { ok: true, body: out }
}

function bridgeTarget(upstream, restPath, search) {
  const base = new URL(upstream)
  let p = restPath || "/"
  const basePath = base.pathname.replace(/\/+$/, "")
  if (basePath.endsWith("/v1") && (p === "/v1" || p.startsWith("/v1/"))) p = p.slice(3) || "/"
  if (!basePath && !/^\/v1(?:\/|$)/.test(p)) p = "/v1" + (p.startsWith("/") ? p : "/" + p)
  return `${base.origin}${basePath}${p}${search || ""}`
}

let utlsProc = null
let utlsPort = 0
let utlsStarting = null

function utlsBridgeExePath() {
  return path.join(PLUGIN_DIR, "bin", process.platform === "win32" ? "utls-bridge.exe" : "utls-bridge")
}

// Start the uTLS helper lazily, on the first bridge that names a tlsProfile.
// It binds a random localhost port and prints UTLS_LISTEN_PORT=<port>.
function ensureUtlsForwarder() {
  if (utlsPort) return Promise.resolve(utlsPort)
  if (utlsStarting) return utlsStarting
  const exe = utlsBridgeExePath()
  const p = new Promise((resolve) => {
    if (!fs.existsSync(exe)) {
      note(`utls bridge binary missing: ${exe}`, "warn")
      resolve(0)
      return
    }
    let proc
    try {
      proc = spawn(exe, ["-listen", "127.0.0.1:0"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
    } catch (e) {
      note(`utls bridge spawn failed: ${e?.message ?? e}`, "error")
      resolve(0)
      return
    }
    utlsProc = proc
    let buf = ""
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { proc.kill() } catch {}
      note("utls bridge did not report a port", "warn")
      resolve(0)
    }, 15000)
    proc.stdout.on("data", (d) => {
      buf += String(d)
      const m = /UTLS_LISTEN_PORT=(\d+)/.exec(buf)
      if (m && !done) {
        done = true
        clearTimeout(timer)
        utlsPort = Number(m[1])
        note(`utls bridge ready on 127.0.0.1:${utlsPort}`, "info")
        resolve(utlsPort)
      }
    })
    proc.on("exit", () => {
      utlsProc = null
      utlsPort = 0
      utlsStarting = null
    })
    proc.on("error", (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      note(`utls bridge error: ${e?.message ?? e}`, "error")
      resolve(0)
    })
  })
  utlsStarting = p
  p.then((port) => { if (!port) utlsStarting = null })
  return p
}

function stopUtlsForwarder() {
  if (utlsProc) {
    try { utlsProc.kill() } catch {}
  }
  utlsProc = null
  utlsPort = 0
  utlsStarting = null
}

async function handleBridge(req, url, providerId, restPath) {
  const cfg = loadCfg()
  const spec = cfg.streamBridges && Object.hasOwn(cfg.streamBridges, providerId) ? cfg.streamBridges[providerId] : null
  if (!spec || !spec.upstream) return json({ error: { type: "bridge_not_configured", message: `no stream bridge configured for provider ${providerId}` } }, 404)
  if (req.method !== "POST") return json({ error: { type: "bridge_method_not_allowed", message: "POST only" } }, 405)
  let target
  try {
    target = bridgeTarget(spec.upstream, restPath, url.search)
  } catch (e) {
    return json({ error: { type: "bridge_bad_upstream", message: e?.message || String(e) } }, 500)
  }
  const headers = new Headers()
  for (const [k, v] of req.headers) {
    const lk = k.toLowerCase()
    if (["host", "content-length", "connection", "transfer-encoding", "upgrade", "accept-encoding", "proxy-connection", "keep-alive"].includes(lk)) continue
    headers.set(k, v)
  }
  headers.set("accept-encoding", "identity")
  let bodyBuf = null
  let wantsStream = false
  try {
    const ab = await req.arrayBuffer()
    if (ab.byteLength > 0) {
      bodyBuf = Buffer.from(ab)
      if (/json/i.test(headers.get("content-type") || "")) {
        try {
          const parsed = JSON.parse(bodyBuf.toString("utf8"))
          if (parsed && typeof parsed === "object") {
            wantsStream = parsed.stream === true
            if (!wantsStream && (parsed.input !== undefined || Array.isArray(parsed.messages))) {
              parsed.stream = true
              bodyBuf = Buffer.from(JSON.stringify(parsed), "utf8")
            }
          }
        } catch {}
      }
    }
  } catch (e) {
    return json({ error: { type: "bridge_bad_request", message: e?.message || String(e) } }, 400)
  }
  let upstreamRes
  try {
    if (spec.tlsProfile) {
      const utlsPortNow = await ensureUtlsForwarder()
      if (!utlsPortNow) return json({ error: { type: "bridge_utls_unavailable", message: "uTLS forwarder is not available" } }, 502)
      const forwarded = `http://127.0.0.1:${utlsPortNow}/forward?url=${encodeURIComponent(target)}&profile=${encodeURIComponent(spec.tlsProfile)}`
      upstreamRes = await fetch(forwarded, { method: "POST", headers, body: bodyBuf && bodyBuf.length ? bodyBuf : undefined })
    } else {
      upstreamRes = await fetch(target, { method: "POST", headers, body: bodyBuf && bodyBuf.length ? bodyBuf : undefined })
    }
  } catch (e) {
    note(`stream bridge ${providerId} upstream error: ${e?.message ?? e}`, "error", false)
    return json({ error: { type: "bridge_upstream_error", message: e?.message || String(e) } }, 502)
  }
  if (!upstreamRes.ok) {
    const text = await upstreamRes.text()
    return new Response(text, { status: upstreamRes.status, headers: { "content-type": upstreamRes.headers.get("content-type") || "application/json; charset=utf-8" } })
  }
  const contentType = String(upstreamRes.headers.get("content-type") || "")
  if (wantsStream) {
    return new Response(upstreamRes.body, { status: upstreamRes.status, headers: { "content-type": contentType || "text/event-stream", "cache-control": "no-cache" } })
  }
  if (!contentType.includes("text/event-stream")) {
    const buf = await upstreamRes.arrayBuffer()
    return new Response(buf, { status: upstreamRes.status, headers: { "content-type": contentType || "application/json; charset=utf-8" } })
  }
  const text = await upstreamRes.text()
  const result = /\/chat\/completions\/?$/.test(target.split("?")[0]) ? gatherBridgeChat(text) : gatherBridgeResponses(text)
  if (!result.ok) {
    note(`stream bridge ${providerId}: failed to gather SSE: ${result.error?.message || "unknown"}`, "error", false)
    return json({ error: { type: "bridge_gather_error", message: result.error?.message || "failed to gather upstream SSE", detail: result.error } }, result.status || 502)
  }
  note(`stream bridge ${providerId}: gathered streamed upstream reply into a JSON response`, "info", true)
  return new Response(JSON.stringify(result.body), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })
}

async function handle(req) {
  const url = new URL(req.url)
  // Icon files are public, same-machine assets: serve them before the
  // same-origin gate (a WebView's cross-origin subresource fetch carries
  // sec-fetch-site: cross-site and would otherwise get a 403).
  if (url.pathname.startsWith("/icons/") && req.method === "GET") {
    const m = /^\/icons\/([a-z0-9-]+)\.(svg|png)$/.exec(url.pathname)
    if (!m) return new Response("not found", { status: 404 })
    try {
      const buf = fs.readFileSync(path.join(PLUGIN_DIR, "icons", m[1] + "." + m[2]))
      return new Response(buf, {
        headers: { "content-type": m[2] === "svg" ? "image/svg+xml" : "image/png", "cache-control": "public, max-age=86400" },
      })
    } catch {
      return new Response("not found", { status: 404 })
    }
  }
  const port = actualServerPort(url)
  const hostOk = isLoopbackHostHeader(req.headers.get("host"), port)
  const origin = req.headers.get("origin")
  const embeddedOrigin = hostOk && (!origin || origin === "null")
  const uiRoute = /^\/_ua_ui\/([0-9a-f]{48})\/(.*)$/.exec(url.pathname)
  const cors = response => {
    const headers = new Headers(response.headers)
    headers.set("cache-control", "no-store")
    headers.set("referrer-policy", "no-referrer")
    if (origin === "null") {
      headers.set("access-control-allow-origin", "null")
      headers.set("access-control-allow-methods", "GET, POST, OPTIONS")
      headers.set("access-control-allow-headers", "content-type")
      headers.set("vary", "Origin")
    }
    return new Response(response.body, { status: response.status, headers })
  }
  if (url.pathname === "/" && url.searchParams.get("embedded") === "1" && req.method === "GET") {
    if (!embeddedOrigin) return json({ error: "invalid embedded origin" }, 403)
    // Navigation only. No CORS on bootstrap: an arbitrary opaque-origin
    // script cannot fetch the control capability from a public URL.
    return new Response(null, {
      status: 302,
      headers: {
        location: `/_ua_ui/${uiCapability}/`,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "Content-Security-Policy": `frame-ancestors ${embeddedFrameAncestors()}`,
      },
    })
  }
  if (uiRoute) {
    if (!embeddedOrigin) return json({ error: "invalid embedded origin" }, 403)
    if (uiRoute[1] !== uiCapability) {
      if (req.method === "GET" && uiRoute[2] === "") return new Response(null, { status: 302, headers: { location: "../../?embedded=1", "cache-control": "no-store" } })
      return cors(json({ error: "expired embedded page; reopen the page" }, 404))
    }
    if (req.method === "OPTIONS") return cors(new Response(null, { status: 204 }))
    url.pathname = "/" + uiRoute[2]
    return cors(await handleUI(req, url, true))
  }
  const bridgeRoute = /^\/bridge\/([0-9a-f]{48})\/([A-Za-z0-9_.-]{1,64})(\/.*)?$/.exec(url.pathname)
  if (bridgeRoute) {
    if (!hostOk) return json({ error: "invalid host" }, 403)
    if (bridgeRoute[1] !== uiCapability) return json({ error: "invalid bridge capability" }, 403)
    return handleBridge(req, url, bridgeRoute[2], bridgeRoute[3] || "/")
  }
  if (!isSameOriginRequest(req, url)) {
    return json({ ok: false, error: "forbidden cross-origin or invalid host request" }, 403)
  }
  return handleUI(req, url, false)
}

function methodNotAllowed() {
  return new Response(JSON.stringify({ ok: false, error: "method not allowed; use POST with Content-Type: application/json" }, null, 2) + "\n", {
    status: 405,
    headers: { "content-type": "application/json; charset=utf-8", Allow: "POST" },
  })
}

function requireJsonPost(req) {
  if (req.method !== "POST") return methodNotAllowed()
  const ct = req.headers.get("content-type") || ""
  if (!ct.toLowerCase().includes("application/json")) {
    return json({ ok: false, error: "Content-Type must be application/json" }, 415)
  }
  return null
}

async function handleUI(req, url, embedded) {
  if (url.pathname === "/" && req.method === "GET") {
    return new Response(page(), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        ...(embedded ? { "referrer-policy": "no-referrer" } : { "X-Frame-Options": "DENY" }),
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'" +
          (embedded ? ` ${url.origin}; frame-ancestors ${embeddedFrameAncestors()}` : "; frame-ancestors 'none'"),
      },
    })
  }
  if (url.pathname === "/state" && req.method === "GET") return json(state())
  if (url.pathname === "/versions" && req.method === "GET") return json(versionState(loadCfg()))
  if (url.pathname === "/versions/refresh" || url.pathname === "/fetch-versions") {
    const bad = requireJsonPost(req)
    if (bad) return bad
    const r = await fetchLatestVersions(true)
    return json(r, r.ok ? 200 : 502)
  }
  if (url.pathname === "/config") {
    const bad = requireJsonPost(req)
    if (bad) return bad
    let body
    try {
      body = await req.json()
    } catch {
      return json({ ok: false, error: "请求体不是合法 JSON" }, 400)
    }
    const patch = {}
    try {
      const incomingProfiles = "profiles" in body ? cleanProfiles(body.profiles) : null
      // overrides validate against the built-ins plus the incoming customs together
      const profiles = incomingProfiles
        ? { ...builtinProfiles(versionsOf(loadCfg())), ...incomingProfiles }
        : effectiveProfiles(loadCfg())
      if ("excludeProviders" in body) patch.excludeProviders = cleanExcludes(body.excludeProviders)
      if ("providerOverrides" in body) patch.providerOverrides = cleanOverrides(body.providerOverrides, profiles)
      if ("streamBridges" in body) patch.streamBridges = cleanStreamBridges(body.streamBridges)
      if ("overwriteUserHeaders" in body) {
        if (typeof body.overwriteUserHeaders !== "boolean") throw new Error("overwriteUserHeaders 必须是布尔值")
        patch.overwriteUserHeaders = body.overwriteUserHeaders
      }
      if ("strictIdentity" in body) {
        if (typeof body.strictIdentity !== "boolean") throw new Error("strictIdentity 必须是布尔值")
        patch.strictIdentity = body.strictIdentity
      }
      if ("versions" in body) patch.versions = cleanPins(body.versions)
      if ("autoVersions" in body) {
        if (typeof body.autoVersions !== "boolean") throw new Error("autoVersions 必须是布尔值")
        patch.autoVersions = body.autoVersions
      }
      if (incomingProfiles) patch.profiles = incomingProfiles
    } catch (e) {
      return json({ ok: false, error: e?.message ?? String(e) }, 400)
    }
    const cfg = saveCfg(patch)
    try {
      providersApply(cfg)
    } catch {}
    return json({ ok: true, state: state() })
  }
  const m = url.pathname.match(/^\/set\/([A-Za-z0-9._-]+)$/)
  if (m) {
    const bad = requireJsonPost(req)
    if (bad) return bad
    const name = m[1]
    const cfg = loadCfg()
    const profiles = effectiveProfiles(cfg)
    const ok = name === "off" || Object.hasOwn(profiles, name)
    if (!ok) return json({ ok: false, error: `unknown profile: ${name}` }, 400)
    if (name !== "off" && cfg.strictIdentity === true && !profileHasCompanionHeaders(profiles[name]))
      return json({ ok: false, error: `strictIdentity: profile "${name}" has no companion headers` }, 409)
    const next = saveCfg({ profile: name })
    try {
      providersApply(next)
    } catch {}
    return json({ ok: true, profile: next.profile })
  }
  if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 })
  return json({ error: "not found" }, 404)
}

let bindRetryTimers = []
let lifecycleHooked = false

function clearBindRetries() {
  while (bindRetryTimers.length) clearTimeout(bindRetryTimers.pop())
}

function detachLifecycleHooks() {
  if (!lifecycleHooked) return
  lifecycleHooked = false
  process.removeListener("exit", onProcessExit)
}

function stop({ restore = false } = {}) {
  clearBindRetries()
  detachLifecycleHooks()
  try { stopUtlsForwarder() } catch {}
  const wasOwner = Boolean(server && typeof server === "object")
  if (wasOwner) {
    try {
      server.stop(true)
    } catch {}
  }
  if (globalThis.__uaSwitcherServer === server) {
    delete globalThis.__uaSwitcherServer
  }
  server = null
  if (restore && wasOwner) {
    try {
      restoreNativeProvidersSync()
    } catch {}
  }
}

function onProcessExit() {
  stop({ restore: true })
}

function attachLifecycleHooks() {
  if (lifecycleHooked) return
  lifecycleHooked = true
  process.on("exit", onProcessExit)
}

function scheduleStartupBindRetries() {
  clearBindRetries()
  for (const delay of [300, 800, 2000, 5000]) {
    const t = setTimeout(() => {
      if (server === "external" || server === null) {
        try { bindAttempt(false) } catch {}
      }
    }, delay)
    t.unref?.()
    bindRetryTimers.push(t)
  }
}

function bindAttempt(scheduleRetries = true) {
  lastBindTry = Date.now()
  const cfg = loadCfg()
  if (server && typeof server === "object") return true
  try {
    server = Bun.serve({
      port: cfg.port,
      hostname: "127.0.0.1",
      idleTimeout: 0, // Magpie owns turn timeouts; model streams may pause >10s.
      fetch: handle,
    })
    globalThis.__uaSwitcherServer = server
    clearBindRetries()
    attachLifecycleHooks()
    note(`web switcher ready at http://127.0.0.1:${server.port}`)
    providersApply(loadCfg())
    return true
  } catch (e) {
    const isAddrInUse = e?.code === "EADDRINUSE" || /EADDRINUSE|address already in use|Failed to listen/i.test(e?.message ?? "")
    if (isAddrInUse) {
      server = "external"
      if (scheduleRetries) scheduleStartupBindRetries()
    } else {
      note(`cannot bind web UI port ${cfg.port}: ${e?.message ?? e}`, "error")
    }
    return false
  }
}

function startServer() {
  stop({ restore: false })
  uiCapability = randomBytes(24).toString("hex")
  bindAttempt(true)
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535
}

function escRe(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isOwnPluginSpec(spec, pluginDir) {
  if (typeof spec !== "string" || !spec) return false
  const names = Array.from(new Set([PKG_NAME, "magpie-harness-chameleon"]))
  for (const name of names) {
    if (new RegExp(`^${escRe(name)}(?:@[^/]+)?$`).test(spec)) return true
  }
  let target = spec
  if (spec.startsWith("file://")) {
    try {
      target = fileURLToPath(spec)
    } catch {
      return false
    }
  }
  try {
    const realTarget = fs.realpathSync(target)
    const realEntry = fs.realpathSync(path.join(pluginDir, "index.mjs"))
    if (process.platform === "win32") {
      return realTarget.toLowerCase() === pluginDir.toLowerCase() || realTarget.toLowerCase() === realEntry.toLowerCase()
    }
    return realTarget === pluginDir || realTarget === realEntry
  } catch {
    return false
  }
}

function persistedPagePort() {
  const listPath = path.join(path.dirname(PROVIDERS_PATH), "plugins.json")
  let raw
  try {
    raw = fs.readFileSync(listPath, "utf8")
  } catch {
    return { found: false, port: null, fileExists: false }
  }
  try {
    const entries = JSON.parse(raw).plugins
    if (!Array.isArray(entries)) return { found: false, port: null, fileExists: true }
    let pluginDir = PLUGIN_DIR
    try {
      pluginDir = fs.realpathSync(PLUGIN_DIR)
    } catch {}
    for (const entry of entries) {
      if (entry?.off || typeof entry?.spec !== "string") continue
      if (isOwnPluginSpec(entry.spec, pluginDir)) {
        return {
          found: true,
          port: validPort(entry.options?.port) ? entry.options.port : DEFAULT_PORT,
          fileExists: true,
        }
      }
    }
  } catch {}
  return { found: false, port: null, fileExists: true }
}

// ---- entry ------------------------------------------------------------------------

async function HarnessChameleonPlugin(input, options = {}) {
  const opts = options && typeof options === "object" ? options : {}
  const client = input?.client ?? input
  if (client?.app?.log) {
    appLog = (message, level) => {
      try {
      client.app.log({ level: level || "info", service: "harness-chameleon", message: `harness-chameleon: ${message}` })
      } catch {}
    }
  }
  useMagpieDir(input?.directory)
  refreshPaths()
  if (!process.env.HARNESS_CHAMELEON_CONFIG) {
    const from =
      adoptLegacy(CONFIG_PATH) ||
      adoptLegacy(VERSIONS_PATH)
    if (from) note(`adopted existing config from ${from} into ${magpieDir()}`)
  }
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true })
      const seed = typeof opts.profile === "string" ? opts.profile : "off"
      safeWriteJsonSync(CONFIG_PATH, normalize({ profile: seed }))
    }
    const cfg = loadCfg()
    if (!cfg.sessionIds?.codex || !cfg.sessionIds?.opencode) {
      JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) // Preserve an unreadable config rather than overwrite it.
      saveCfg({ sessionIds: { codex: cfg.sessionIds?.codex ?? CODEX_SESSION_ID, opencode: cfg.sessionIds?.opencode ?? OPENCODE_SESSION_ID } })
    }
  } catch (e) {
    note(`cannot write config: ${e?.message ?? e}`, "error")
  }
  try {
    const persisted = persistedPagePort()
    if (persisted.found) {
      if (persisted.port !== loadCfg().port) saveCfg({ port: persisted.port })
    } else if (!persisted.fileExists && validPort(opts.port)) {
      if (opts.port !== loadCfg().port) saveCfg({ port: opts.port })
    }
  } catch {}
  // Non-page CLI hosts receive a random service port from Magpie. They must
  // neither take over the canonical listener nor retarget native providers.
  if (validPort(opts.port) && opts.port !== loadCfg().port) {
    server = "auxiliary"
  } else {
    startServer()
    if (server === "external") {
      try {
        providersApply(loadCfg())
      } catch {}
    }
  }
  fetchLatestVersions().catch(() => {}) // stale-cache check; rewrites on change
  return { "chat.headers": chatHeaders }
}

export const _internal = {
  readAsarPackageVersion,
  stop,
  restoreNativeProviders: restoreNativeProvidersSync,
  persistedPagePort,
  isSameOriginRequest,
  embeddedFrameAncestors,
  page,
}

export default { id: "harness-chameleon", server: HarnessChameleonPlugin }
