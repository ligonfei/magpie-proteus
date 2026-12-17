# Proteus

Proteus 是一个给 [Magpie](https://github.com/yetone/magpie) 用的插件，用来切换 Magpie 发往上游时的客户端身份。它改的是 `User-Agent` 和配套的请求头，不改请求正文，也不碰 Agent 发给 Magpie 的请求。

这不是 Magpie 官方插件。当前版本 `0.4.0` 在 Windows、Magpie 0.1.6632 上测试过。

## 它能做什么

- 一键切换全局客户端身份，也可以只为某一个 Provider 单独指定。
- 内置 53 个客户端档案，另外保留 `off` 用来关闭改写、恢复原值。
- 每个档案标明强度：带配套请求头的（`full`）还是只改 User-Agent 的（`ua-only`）；页面卡片和选择弹层都会显示 `仅 UA` 提示。
- “仅完整请求头”开关（`strictIdentity`）：开启后，只有带配套请求头的身份可以生效，其余会被跳过并在界面禁选。
- 自动读取 Magpie 记录的真实客户端请求头（`client-shapes.json`），以及本机已安装客户端的版本号（`claude` / `codex` / `code` / `orca` / Antigravity）。
- 身份选择弹层支持分组折叠和“最近使用”。
- 支持自定义档案：User-Agent 加上 `any`、`anthropic`、`openai` 三组请求头。
- 通过 Magpie 的 `chat.headers` 接口，为插件提供的 Provider 单独改写请求头。
- 自带一个本地桥接，专门处理只接受 `stream: true` 的中转。
- 自带一个本地控制页，主题跟随系统，可以在自动、浅色、深色之间切换。

## 安装

需要先装好 Magpie 和 Git。插件没有构建步骤，也没有第三方 npm 依赖。

```powershell
git clone https://github.com/ligonfei/magpie-proteus.git
magpie plugin add ./magpie-proteus
```

如果 `magpie` 不在 `PATH` 里，把第二条命令换成可执行文件的完整路径，例如：

```powershell
& 'C:\Program Files\magpie\magpie.exe' plugin add ./magpie-proteus
```

装好后，Magpie 侧边栏会多出一个 **Proteus** 页面，也可以直接打开 <http://127.0.0.1:3456>。端口可以在插件选项里修改。

## 快速上手

1. 打开 **Proteus** 页面。
2. 在“全局身份”里选一个档案。点一下卡片就会保存，不用重启 Magpie。
3. 如果只想让某一个 Provider 使用某个身份，在“Provider 路由”里找到它，把下拉改成对应的“锁定”项。
4. 其他两个选项是：

   - **跟随全局**：使用上面的全局身份。
   - **排除（保持 Magpie 原生）**：永远不会被这个插件改写。

常见的做法是全局保持“关闭”，只把需要伪装的那个 Provider 锁定成 `codex` 或 `claude-code`。这样不会影响其他线路。

页面上的“关闭 · magpie 默认”表示停止改写，并还原插件之前写过的请求头和地址。已经在 Provider 设置里手动写过的请求头不会被执行覆盖；如果要覆盖，可以在路由表里为它单独选择锁定档案，或者把配置里的 `overwriteUserHeaders` 改成 `true`。

## 内置档案

带配套请求头的档案（5 个，页面按实际的 `headers` 判定 `strength: full`）：

| ID | 用途 |
|---|---|
| `codex` | Codex CLI 的 UA、`originator`、`version`、会话头和 Responses beta 头 |
| `claude-code` | Claude Code 的 UA、`x-app: cli`、Anthropic beta 头 |
| `pi` | pi 的 UA 和 `originator` |
| `opencode` | OpenCode v2 的 UA、来源头和会话头 |
| `zcode` | ZCode 的 UA 和 Anthropic 请求头 |

只改 User-Agent 的档案（`strength: ua-only`）：

`antigravity`、`gemini-cli`、`deepseek-harness`、`qwen-code`、`kimi-code`、`oh-my-pi`、`cline`、`cursor`、`copilot`、`droid`、`goose`、`crush`、`mistral-vibe`、`zed`、`workbuddy`、`workbuddy-ai`、`codebuddy`、`kimi-code-desktop`、`kettu`、`hindsight`、`alma`、`atomcode`、`cindy`、`commandcode`、`copilot-app`、`hanako`、`hermes`、`lody`、`minimax-code`、`morph`、`muse`、`nanobot`、`ocr`、`orca`、`paimon`、`pi-desktop`、`popagent`、`reasonix`、`shelley`、`stepcode`、`tinycast`、`wox`、`grok`、`vscode`、`lobehub`、`flowdown`、`bob`、`dimcode`。

不同线路对客户端版本的要求可能不一样。页面里的“客户端版本”表格可以手动固定版本，也可以点“从 npm 刷新”更新 Codex 的版本。其余档案的版本号只是默认值，不一定是最新官方版本。

## 只接受流式请求的中转

有些中转在 `stream: false` 时会直接返回错误，例如提示只支持 `stream: true`。这时可以让 Proteus 接管该 Provider 的地址：插件收到非流式请求后，会向上游发流式请求，再把 SSE 聚合成普通 JSON 返回给客户端；流式请求则原样转发。

在页面调用配置接口，或在 `harness-chameleon.json` 的 `streamBridges` 里写入：

```powershell
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3456/config' -ContentType 'application/json' `
  -Body '{"streamBridges":{"my-relay":{"upstream":"https://relay.example.com/v1"}}}'
```

把 `my-relay` 换成 `providers.json` 里的 Provider ID，`upstream` 换成真实的上游地址。该 Provider 还需要有一个生效的档案（全局档案，或者在路由表里锁定/覆盖的档案），否则插件不会接管它的地址。

默认只改写主协议字段（有 `responses` 就改 `responses`，否则改 `chat`）。需要同时改写两者时，可以写成：

```json
{
  "streamBridges": {
    "my-relay": {
      "upstream": "https://relay.example.com/v1",
      "fields": ["responses", "chat"]
    }
  }
}
```

切回“关闭”或正常停用插件时，插件会按记录把原地址还原。插件异常退出时不一定来得及还原，可以先检查 Provider 的地址设置。

### uTLS ClientHello 指纹（`tlsProfile`）

`streamBridges` 的条目可以加 `tlsProfile`：桥接会交给插件自带的 `bin/utls-bridge.exe` 转发，TLS ClientHello（JA3/JA4）改用该客户端的指纹，而不是 Bun 的默认 TLS。

```json
{
  "streamBridges": {
    "my-relay": { "upstream": "https://relay.example.com/v1", "tlsProfile": "chrome" }
  }
}
```

可选：`chrome`、`chrome-120`、`chrome-133`、`firefox`、`firefox-120`、`safari`、`ios`、`android`、`edge`、`randomized`、`golang`。没有 `tlsProfile` 的桥接保持原来的 Bun fetch 转发。helper 在第一次用到时由插件自动拉起，绑定 127.0.0.1 的随机端口，插件停时关闭。源码在 `utls-bridge/`，重编：`cd utls-bridge && go build -o ../bin/utls-bridge.exe .`。

限制：只改 TLS 层（ClientHello/ALPN），HTTP/2 的 SETTINGS/帧序仍是 Go 的默认指纹；出口 IP、请求体与节奏也不改。

## 自定义档案

在页面的“自定义预设”里新建，或者直接调用配置接口：

```powershell
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3456/config' -ContentType 'application/json' -Body @'
{
  "profiles": {
    "my-harness": {
      "label": "My Harness",
      "ua": "my-harness/1.2.3 (custom; cli)",
      "headers": {
        "any": { "x-client": "my-harness" },
        "anthropic": { "anthropic-beta": "some-beta-2026-01-01" },
        "openai": { "OpenAI-Beta": "responses=experimental" }
      }
    }
  },
  "providerOverrides": { "my-relay": "my-harness" }
}
'@
```

`authorization`、`x-api-key`、`host`、`content-length` 这类请求头不通过插件填写，插件会直接拒绝。

## HTTP 接口

控制页默认监听 `127.0.0.1:3456`，只接受本机请求。

| 请求 | 作用 |
|---|---|
| `GET /state` | 查看当前档案、Provider 列表、路由、版本和事件 |
| `POST /set/<档案 ID>` | 切换全局档案，例如 `POST /set/codex` |
| `POST /config` | 修改配置，例如 `providerOverrides`、`versions`、`profiles`、`streamBridges` |
| `POST /fetch-versions` | 从 npm 刷新 Codex 版本 |

修改类请求需要使用 `Content-Type: application/json`，并带上 `{}` 之类的合法 JSON 作为请求体。

示例：

```powershell
# 切换全局档案
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3456/set/codex' -ContentType 'application/json' -Body '{}'

# 只给某个 Provider 锁定档案
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3456/config' -ContentType 'application/json' `
  -Body '{"providerOverrides":{"my-relay":"codex"}}'

# 固定 Codex 版本
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3456/config' -ContentType 'application/json' `
  -Body '{"versions":{"codex":"0.178.0"}}'

# 查看状态
Invoke-RestMethod 'http://127.0.0.1:3456/state' | ConvertTo-Json -Depth 6
```

## 配置文件

默认位置是 `~/.config/magpie/harness-chameleon.json`，Windows 上对应 `%USERPROFILE%\.config\magpie\harness-chameleon.json`。

常用字段：

| 字段 | 说明 |
|---|---|
| `profile` | 全局档案，默认 `off` |
| `excludeProviders` | 永远不改写的 Provider，默认 `["zcode"]` |
| `providerOverrides` | 单个 Provider 的档案，例如 `{"my-relay":"codex"}` |
| `overwriteUserHeaders` | 设为 `true` 时，全局档案也会覆盖用户已有的同名请求头 |
| `strictIdentity` | 设为 `true` 时跳过所有 `ua-only` 档案（只允许有配套请求头的档案），默认 `false` |
| `versions` | 固定客户端版本，例如 `{"codex":"0.178.0"}` |
| `profiles` | 自定义档案 |
| `streamBridges` | 流式桥接配置，见上文 |
| `port` | 控制页端口，默认 `3456` |
| `autoVersions` | 是否定期检查 `@openai/codex` 的版本，默认 `true` |
| `log` | `change`、`always` 或 `off`，默认 `change` |

`applied`、`appliedHeaders`、`appliedUrls`、`sessionIds` 是插件维护的内部记录，用来还原被覆盖的值，不建议手动修改。

可以用环境变量改路径：`HARNESS_CHAMELEON_CONFIG`、`HARNESS_CHAMELEON_PROVIDERS`、`HARNESS_CHAMELEON_MAGPIE_DIR`。

## 测试

测试使用 Bun 运行，不需要 Node。Magpie 第一次加载插件时会下载自己的 Bun；如果 `bun` 不在 `PATH` 里，可以用 Magpie 缓存目录里的 Bun 可执行文件，或者自行安装 Bun。以下命令在本机用 Bun 1.4.5 跑过。

```powershell
bun test harness-chameleon.test.mjs
```

当前版本有 13 个测试用例、154 个断言，覆盖档案切换、请求头保留和还原、自定义档案、内置流式桥接、uTLS tlsProfile 校验、端口选项、安全校验、页面加载、未知版本号省略、严格模式、图标静态资源和页面脚本语法。全部通过。测试中模拟的是上游行为，不代表每个中转的实际风控规则。

## 已知限制

- 插件只改 Magpie 发给上游的 HTTP 请求头。要改系统提示词、工具定义或请求正文，需要另外写 gateway middleware，或者在 Magpie 前面放一个本地代理。
- 不会改变 TLS 指纹、出口 IP 或账号权限。中转如果按这些信息做判断，改请求头没有用。
- `chat.headers` 只能新增或覆盖请求头，不能删除 Magpie 已经带上的请求头。
- 插件会直接读写 Magpie 的 `providers.json`。和 Magpie 同时编辑同一个文件时，仍有很小的概率发生写入竞争。
- 内置版本号可能过时。遇到要求最新版本的中转，请先在页面里改成合适的版本。
- 这个分支移除了上游社区版对 Claude Code 冒充的限制。上游社区 registry 不接受这类功能。请根据线路规则和账号风险决定是否使用。

## 卸载

先把档案切到“关闭”，确认 Provider 的地址和请求头已经还原，再在 Magpie 插件管理里停用或移除 Proteus。也可以使用 `magpie plugin` 命令查看已安装插件后按名称或路径移除。

## 许可与致谢

本项目使用 MIT 许可，见 [LICENSE](LICENSE)。

界面和部分实现基于 [magpie-community/plugins](https://github.com/magpie-community/plugins/tree/main/packages/ua-switcher) 中的 `page-ua-switcher`（v0.1.1，MIT）。上游版本不允许冒充 Claude Code；Proteus 是独立分支，不代表上游项目，也不适合原样提交到上游 registry。
