// Built-in identity profiles. Kept separate from the HTTP host so profile
// data and UA construction can be tested without starting the service.
import os from "node:os"
import { randomBytes, randomUUID } from "node:crypto"

const DEFAULT_VERSIONS = {
  codex: "0.178.0",
  claudeCode: "2.1.348",
  geminiCli: "0.30.0",
  dsh: "0.3.0-rc.2",
  pi: "1.9.1",
  opencode: "2.4.2",
  zcode: "3.16.3",
  aiSdk: "3.0.81",
  antigravity: "2.26.0",
  qwenCode: "0.12.0",
  kimiCode: "2.4.1",
  ohMyPi: "",
  cline: "3.0.37",
  cursor: "3.2.0",
  copilot: "1.0.105",
  droid: "0.50.0",
  goose: "",
  crush: "0.1.0",
  mistralVibe: "",
  zed: "",
  "workbuddy": "",
  "workbuddy-ai": "",
  "codebuddy": "",
  "kimi-code-desktop": "",
  "kettu": "",
  "hindsight": "",
  "alma": "",
  "atomcode": "",
  "cindy": "",
  "commandcode": "",
  "copilot-app": "",
  "hanako": "",
  "hermes": "",
  "lody": "",
  "minimax-code": "",
  "morph": "",
  "muse": "",
  "nanobot": "",
  "ocr": "",
  "orca": "1.4.311",
  "paimon": "",
  "pi-desktop": "",
  "popagent": "",
  "reasonix": "",
  "shelley": "",
  "stepcode": "",
  "tinycast": "",
  "wox": "",
  "grok": "",
  "vscode": "1.151.0",
  "lobehub": "",
  "flowdown": "",
  "bob": "",
  "dimcode": "",
}


// codex and pi build their UA's OS segment from the machine they run on, so
// the switcher does the same instead of naming one fixed machine. codex is
// Rust and names arches the Rust way (x64 → x86_64).
// opencode v2 identifies as `opencode/<channel>/<version>/<client>` alongside its
// session headers; persist the session id across host reloads so cache
// notification does not trigger another header rewrite.
function newOpencodeSessionId() {
  try {
    return `ses_${randomBytes(32).toString("hex")}`
  } catch {
    let s = ""
    while (s.length < 64) s += Math.floor(Math.random() * 16).toString(16)
    return `ses_${s}`
  }
}
const OPENCODE_SESSION_ID = newOpencodeSessionId()

// Official codex_cli_rs generates an ephemeral window UUID on start and sends
// companion fingerprint headers (x-codex-window-id, session-id). Strict upstream
// gateways (such as Sub2API with codex_cli_only enabled) check this fingerprint gate.
function newCodexSessionId() {
  try {
    return randomUUID()
  } catch {
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16)
    })
  }
}
const CODEX_SESSION_ID = newCodexSessionId()

// Antigravity Hub build changelists, as published with each release. A version
// missing here omits cl= entirely — claiming another build's CL would be a lie
// the real manifests never tell.
const ANTIGRAVITY_CL = {
  "2.23.0": "998057262",
  "2.23.1": "998881661",
  "2.24.0": "1000335682",
}
// The Hub names its runtime platform the Go way (runtime.GOOS/GOARCH).
const ANTI_OS = { win32: "windows", darwin: "darwin", linux: "linux" }[os.platform()] ?? os.platform()
const ANTI_ARCH = { x64: "amd64", arm64: "arm64", ia32: "386" }[os.arch()] ?? os.arch()
const ANTIGRAVITY_PLATFORM = `os_type=${ANTI_OS}; arch=${ANTI_ARCH}`

const OS_TYPE = { Windows_NT: "Windows", Darwin: "macOS", Linux: "Linux" }[os.type()] ?? os.type()
const RUST_ARCH = { x64: "x86_64", arm64: "aarch64", ia32: "x86" }[process.arch] ?? process.arch
const CODEX_OS_SEG = `${OS_TYPE} ${os.release()}; ${RUST_ARCH}`
const TERMINAL =
  process.env.TERM_PROGRAM ||
  (process.env.WT_SESSION ? "WindowsTerminal" : os.platform() === "win32" ? "WindowsTerminal" : "xterm-256color")
const GEMINI_PLATFORM = `${os.platform()}; ${os.arch()}`

// Header sets matching the real clients. Built per call from the effective
// versions, so a background version refresh changes the UA without a reload.
function versioned(name, version) {
  return version ? `${name}/${version}` : name
}

function builtinProfiles(V, sessionIds = {}) {
  const profiles = {
    codex: {
      label: "Codex CLI",
      ua: `codex_cli_rs/${V.codex} (${CODEX_OS_SEG}) ${TERMINAL}`,
      headers: {
        any: {
          originator: "codex_cli_rs",
          version: V.codex,
          "x-codex-window-id": sessionIds.codex ?? CODEX_SESSION_ID,
          "session-id": sessionIds.codex ?? CODEX_SESSION_ID,
        },
        openai: { "OpenAI-Beta": "responses=experimental" },
      },
    },
    pi: {
      label: "pi",
      forms: {
        openai: {
          ua: `pi/${V.pi} (${os.platform()}; node/v22.14.0; ${os.arch()})`,
          headers: {
            any: { originator: "pi" },
            openai: { "OpenAI-Beta": "responses=experimental" },
          },
        },
        default: {
          ua: `pi/${V.pi} (${os.platform()}; node/v22.14.0; ${os.arch()})`,
          headers: { any: { originator: "pi" } },
        },
      },
    },
    opencode: {
      label: "opencode",
      ua: `opencode/latest/${V.opencode}/cli`,
      headers: {
        // The real client only injects X-Title/HTTP-Referer/X-Source on a
        // handful of official providers; on custom baseURLs the v2 UA and
        // session headers ride along. We send all of them so relays can recognize us.
        any: (() => {
          const sid = sessionIds.opencode ?? OPENCODE_SESSION_ID
          return {
            "HTTP-Referer": "https://opencode.ai/",
            "X-Title": "opencode",
            "X-Source": "opencode",
            "x-opencode-session-id": sid,
            "x-opencode-session": sid,
            "x-opencode-client": "cli",
            "X-Session-Id": sid,
            "x-session-affinity": sid,
          }
        })(),
      },
    },
    antigravity: {
      label: "Antigravity Hub",
      ua: (() => {
        const cl = ANTIGRAVITY_CL[V.antigravity]
        return `antigravity/hub/${V.antigravity} (aidev_client; ${ANTIGRAVITY_PLATFORM}${cl ? `; cl=${cl}` : ""})`
      })(),
      // The Hub sends no companion headers — its User-Agent alone is the identity.
    },
    zcode: {
      label: "ZCode 客户端",
      ua: `ZCode/${V.zcode} ai-sdk/anthropic/${V.aiSdk}`,
      headers: {
        anthropic: {
          "HTTP-Referer": "https://zcode.z.ai",
          "X-ZCode-App-Version": V.zcode,
          "X-Title": "Z Code@cli",
          "X-Release-Channel": "production",
          "X-ZCode-Agent": "glm",
          "X-Platform": `${os.platform()}-${os.arch()}`,
          "X-Os-Category": ANTI_OS,
        },
      },
    },
    "claude-code": {
      label: "Claude Code",
      ua: `claude-cli/${V.claudeCode} (external, cli)`,
      headers: {
        any: {
          "x-app": "cli",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        anthropic: {
          "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
        },
      },
    },
    "gemini-cli": {
      label: "Gemini CLI",
      ua: `GeminiCLI/${V.geminiCli} (${GEMINI_PLATFORM})`,
    },
    "deepseek-harness": {
      label: "DeepSeek Harness",
      ua: `deepseek-harness/${V.dsh} (+https://github.com/deepseek-ai/deepseek-harness)`,
    },
    "qwen-code": {
      label: "Qwen Code",
      ua: `QwenCode/${V.qwenCode}`,
    },
    "kimi-code": {
      label: "Kimi Code",
      ua: `kimi-code-cli/${V.kimiCode}`,
    },
    "oh-my-pi": {
      label: "Oh My Pi (omp)",
      ua: versioned("oh-my-pi", V.ohMyPi),
    },
    cline: {
      label: "Cline",
      ua: `cline ai-sdk/openai-compatible/${V.cline}`,
    },
    cursor: {
      label: "Cursor",
      ua: `Cursor/${V.cursor}`,
    },
    copilot: {
      label: "GitHub Copilot CLI",
      ua: `copilot/${V.copilot}`,
    },
    droid: {
      label: "Droid (Factory)",
      ua: `factory-cli/${V.droid}`,
    },
    goose: {
      label: "Goose",
      ua: versioned("goose", V.goose),
    },
    crush: {
      label: "Crush",
      ua: versioned("crush", V.crush),
    },
    "mistral-vibe": {
      label: "Mistral Vibe",
      ua: versioned("Mistral-Vibe", V.mistralVibe),
    },
    zed: {
      label: "Zed",
      ua: versioned("Zed", V.zed),
    },
    "workbuddy": { label: "WorkBuddy", ua: V["workbuddy"] ? `CLI/${V["workbuddy"]} WorkBuddy/${V["workbuddy"]}` : "WorkBuddy" },
    "workbuddy-ai": { label: "WorkBuddy AI", ua: V["workbuddy-ai"] ? `CLI/${V["workbuddy-ai"]} WorkBuddy/${V["workbuddy-ai"]}` : "WorkBuddy" },
    "codebuddy": { label: "CodeBuddy", ua: versioned("codebuddy", V["codebuddy"]) },
    "kimi-code-desktop": { label: "Kimi Code Desktop", ua: versioned("kimi-code-desktop", V["kimi-code-desktop"]) },
    "kettu": { label: "Kettu", ua: versioned("kettu", V["kettu"]) },
    "hindsight": { label: "Hindsight", ua: versioned("hindsight", V["hindsight"]) },
    "alma": { label: "Alma", ua: versioned("alma", V["alma"]) },
    "atomcode": { label: "AtomCode", ua: versioned("atomcode", V["atomcode"]) },
    "cindy": { label: "Cindy", ua: versioned("cindy", V["cindy"]) },
    "commandcode": { label: "Command Code", ua: versioned("command-code", V["commandcode"]) },
    "copilot-app": { label: "GitHub Copilot App", ua: versioned("github-app", V["copilot-app"]) },
    "hanako": { label: "OpenHanako", ua: versioned("hanaagent", V["hanako"]) },
    "hermes": { label: "Hermes Agent", ua: versioned("hermes-agent", V["hermes"]) },
    "lody": { label: "Lody", ua: versioned("lody", V["lody"]) },
    "minimax-code": { label: "MiniMax Code", ua: versioned("minimax-code", V["minimax-code"]) },
    "morph": { label: "Mister Morph", ua: versioned("mistermorph", V["morph"]) },
    "muse": { label: "Muse Code", ua: versioned("muse-code", V["muse"]) },
    "nanobot": { label: "nanobot", ua: versioned("nanobot", V["nanobot"]) },
    "ocr": { label: "Open Code Review", ua: versioned("open-code-review", V["ocr"]) },
    "orca": { label: "Orca", ua: versioned("orca_desktop", V["orca"]) },
    "paimon": { label: "Paimon", ua: versioned("paimon", V["paimon"]) },
    "pi-desktop": { label: "PI-Desktop", ua: versioned("pi-desktop", V["pi-desktop"]) },
    "popagent": { label: "PopAgent", ua: versioned("popagent", V["popagent"]) },
    "reasonix": { label: "Reasonix Studio", ua: versioned("reasonix", V["reasonix"]) },
    "shelley": { label: "Shelley", ua: versioned("shelley", V["shelley"]) },
    "stepcode": { label: "StepCode", ua: versioned("stepcode", V["stepcode"]) },
    "tinycast": { label: "Tinycast", ua: versioned("tinycast", V["tinycast"]) },
    "wox": { label: "Wox", ua: versioned("wox", V["wox"]) },
    "grok": { label: "Grok Build CLI", ua: versioned("grok-shell", V["grok"]) },
    "vscode": { label: "VS Code Chat", ua: versioned("GitHubCopilotChat", V["vscode"]) },
    "lobehub": { label: "LobeHub", ua: versioned("lobehub", V["lobehub"]) },
    "flowdown": { label: "FlowDown", ua: versioned("FlowDown", V["flowdown"]) },
    "bob": { label: "Bob", ua: versioned("bob", V["bob"]) },
    "dimcode": { label: "DimCode", ua: versioned("DimCode", V["dimcode"]) },
  }
  return profiles
}


export { DEFAULT_VERSIONS, CODEX_SESSION_ID, OPENCODE_SESSION_ID, builtinProfiles }
