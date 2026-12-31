# dsh-deveco-free-model

一个 **DeepSeek Harness（DSH）Host 插件**：把本机已登录的 [DevEco Code](https://developer.huawei.com/consumer/cn/deveco-studio/) CLI 的免费模型接到 DSH 的模型选择器里。

它不是模型服务，不提供账号，也不绕过 DevEco 的登录、实名或限流。插件只复用**这台电脑上 `deveco` 已经获得的登录状态**，并直接调用 DevEco Code 使用的模型网关。

> 非华为官方插件，与华为没有隶属、授权或背书关系。上游是第三方在线模型服务，使用前请自行确认账号协议与数据合规要求。

## English

A **Host-only DeepSeek Harness plugin** that lets DSH's model picker use the free model exposed by the locally signed-in DevEco Code CLI. It is not a model service and is not affiliated with Huawei. **Inference runs in Huawei's cloud:** DSH sends the system prompt, conversation, and tool schemas to `cn.devecostudio.huawei.com`. Only the sign-in is local. When the access token nears expiry, the plugin refreshes it through DevEco's auth endpoint and writes the refreshed credential back to DevEco's existing encrypted store; it creates no separate plaintext token store. Streaming responses, reasoning content, and native DSH tool calls are supported for text input.

Requirements: DSH `^0.3.0-rc.5` or `^0.4.0-rc.1` (`0.4.0-rc.1` verified), Node 22+, and an installed, signed-in DevEco Code CLI (`deveco auth login`; verify with `deveco models`). Install from GitHub with `dsh plugin --profile desktop add github:1ibo/dsh-deveco-free-model` (change `desktop` to your profile name). After installation, open the composer's model picker, choose **DevEco Code → DeepSeek-V4.1-Flash-1017**, optionally select Low/High/Max reasoning effort, and chat. If the catalog is empty or a request reports an auth error, run `deveco auth login` in a terminal, then reload the DSH window (F5 in the Web GUI) or reopen the DSH app. The picker has no separate refresh-list button.

Limits: text input only; model availability, quota, concurrency, and account/region eligibility are controlled by DevEco/Huawei. This is an unofficial integration and may need updates after DevEco changes. See the Chinese sections below for architecture, configuration, privacy destinations, and test coverage.

## 能做什么

- 在 DSH 模型选择器的 **DevEco Code** 分组中出现 `DeepSeek-V4.1-Flash-1017`（实际清单由你的 DevEco 账号实时返回）。
- 流式回答；保留模型的思考内容（`reasoning_content`）并映射为 DSH 推理块。
- 原生工具调用：把 DSH 的工具定义发给上游，把流式 `tool_calls` 还原为 DSH 的 `tool-call` 块；工具结果可进入下一轮。
- 将模型声明的推理强度档位接到 DSH：当前模型可选 `Low` / `High` / `Max`，默认 `High`。
- 模型元数据来自 DevEco 的 `modelConfig` 接口（上下文 1,048,576，最大输出 131,072，以实际返回为准）；接口临时不可达时，退回 DevEco CLI 自己的模型缓存。
- 30 分钟有效的 access token 到期时，使用 DevEco 的 JWT 刷新接口续期，并把新凭据按 DevEco 原有加密格式写回。

## 环境要求

> 完整安装步骤（装 DevEco Code → 安装插件 → 选模型 → 使用本地接口）见 [docs/INSTALL-AND-PUBLISH.md](docs/INSTALL-AND-PUBLISH.md)。

- DSH `^0.3.0-rc.5` 或 `^0.4.0-rc.1`（`engines.dsh: ^0.3.0-rc.5 || ^0.4.0-rc.1`；`0.4.0-rc.1` 已验证），Node.js 22+。
- 本机已安装 `@deveco/deveco-code`（`deveco` 命令可用），并已用自己的华为账号完成登录：

  ```powershell
  deveco auth login
  deveco models
  ```

  第二条命令应能看到 `deveco/...` 模型。插件不会代替你登录。

## 使用

1. 从线上安装插件：`dsh plugin --profile desktop add github:1ibo/dsh-deveco-free-model`（`desktop` 换成你实际使用的 profile；也可以写完整仓库地址 `https://github.com/1ibo/dsh-deveco-free-model`，或在 DSH 插件市场搜索 `dsh-deveco-free-model` 安装）。
2. 启用插件并刷新/新开 DSH 页面。模型选择器会出现 **DevEco Code** 分组。
   **本地接口默认随插件激活自动发布**：插件行处于 active 时，同一进程即监听 `127.0.0.1:18901`（OpenAI 兼容 `/v1`、Anthropic 兼容 `/v1/messages`），并写出 `gateway.json` / `gateway-key`，无需手动「发布」步骤；把 `gateway.enabled` 设为 `false` 可关掉监听而保留模型选择器。
3. 选择 `DeepSeek-V4.1-Flash-1017`，需要思考强度时在模型选项里选 `Low` / `High` / `Max`。
4. 开始对话。工具调用和工具结果续写都由 DSH 自己的 Agent 执行，不会偷偷运行 DevEco 的 Agent 或修改工作区。

如果模型列表为空或首轮报登录错误，请在终端重新运行 `deveco auth login`，然后重新加载 DSH 窗口（Web GUI 可按 F5）或关闭并重开 DSH 应用。模型选择器没有单独的“刷新列表”按钮。

## 工作原理

```
DSH Agent
  └─ ctx.llm.registerAdapter(['deveco-free-model'], DevecoAdapter)
       ├─ DevecoAuth    读取/刷新本机 DevEco 的 OAuth 凭据
       ├─ DevecoCatalog 读取 DevEco 实时模型清单（必要时用 CLI 缓存兜底）
       └─ OpenAI Chat Completions 流 → DSH StreamChunk
            ↓  HTTPS
       cn.devecostudio.huawei.com /sse/codeGenie/maas/v2
```

- **模板参考**：[`dsh-our-free-model`](https://github.com/Ebony-Vinyl/dsh-our-free-model)（Host-only `LlmAdapter` 接缝、消息投影、SSE 块协议、工具调用映射与模型元数据的实现思路）。本插件是独立编写的精简实现，没有携带或依赖 OFM 的代码、UI 或本地网关。
- **登录来源**：`~/.config/deveco`（`token.dek`、`keys/kek-*.bin`、`token.enc`）与 `~/.local/share/deveco/auth.json`，目录也遵循 `XDG_CONFIG_HOME` / `XDG_DATA_HOME`。登录 envelope 与 DevEco CLI 使用同一套本机 AES-256-GCM 封装；插件只在内存中解密，不把明文令牌写入插件数据、日志或会话。
- **刷新**：access token 距到期不足 60 秒时，用本机 JWT 请求 DevEco 的 `authrouter/auth/api/jwToken/check`（`refresh: true`），成功后原子写回 `auth.json`。写回前会检查是否已有别的 DevEco 进程先刷新，避免覆盖更新的令牌。刷新失败会提示重新 `deveco auth login`。
- **网络目的地**：只有 `cn.devecostudio.huawei.com`（模型目录、登录刷新与推理网关）。对话正文、系统提示和工具定义会发送给该服务，这与使用 DevEco Code 官方客户端的模型请求等价；插件不向其它服务器回传内容或凭据。
- **请求身份**：与 DevEco Code 自己的请求相同，附带 `Chat-Id`、`Session-Id`、`x-deveco-session`、`x-deveco-task`、`x-deveco-client` 等请求头；`User-Agent` 使用 DSH 的 attribution 标识（模块解析不到时退回 DSH 0.4.0-rc.1 的标识）。

## 配置

`cordis.patch.yml` 默认开启本地网关。需要排障时，可在自己的 profile patch 中覆盖这一行（覆盖时会替换整份 `config`）：

```yaml
- id: deveco-free-model
  name: dsh-deveco-free-model
  config:
    endpoint: https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2
    authOrigin: https://cn.devecostudio.huawei.com
    clientVersion: 0.3.1-stable
    catalogTtlMs: 300000
    requestTimeoutMs: 0
    toolImprovementEnabled: true
    rateLimitDelaysMs: [2000, 5000, 10000]
    rateLimitRetries: 3
    gateway:
      enabled: true
      host: 127.0.0.1
      port: 18901
```

- `endpoint` / `authOrigin`：默认如上；仅用于兼容上游地址变更或本地代理测试。
- `clientVersion`：发送给 DevEco 的客户端标识版本，默认 `0.3.1-stable`，升级 DevEco 后可改。
- `catalogTtlMs`：模型目录内存缓存毫秒数，默认 5 分钟。
- `requestTimeoutMs`：0 表示不额外设置整体超时，由 DSH 的取消信号控制。
- `toolImprovementEnabled`：默认读取 DevEco CLI 自身设置，未设置时为 `true`；对应 `X-DevEco-Improvement-Enabled` 请求头。
- `rateLimitDelaysMs` / `rateLimitRetries`：流内限流时的退避梯度与重试次数（只在本轮尚未输出任何内容时重试）。设为 `rateLimitRetries: 0` 可让宿主直接看到错误。
- `gateway`：本地接口，见下一节。`enabled: false` 只关闭接口，模型选择器照常可用。

## 本地接口（给其他 agent 用）

插件可以在**回环地址**上再起一个自己的 HTTP 监听，把同一份 DevEco 登录暴露成两种事实标准线协议。DSH 自己的浏览器服务不能直接复用：那些路由要 DSH 的会话 Cookie，别的 agent 拿不到；所以这里是一个独立端口、独立 Bearer 密钥的监听，和参考插件的 forward 监听同理。

| 接口 | 说明 |
| --- | --- |
| `GET /`、`GET /v1` | 发现/可用性探测（不需密钥）；返回服务名、两条 base URL 与支持的线协议。很多客户端在信任一个 Base URL 前会先探这两个路径 |
| `POST /v1/chat/completions` | OpenAI Chat Completions；`stream: true` 时按 SSE 流式返回，支持工具调用、`reasoning_content`、`stream_options.include_usage` |
| `GET /v1/models` | OpenAI 模型列表 |
| `POST /v1/messages` | Anthropic Messages；`stream: true` 时按 Anthropic 事件流返回，支持 `thinking` 与 `tool_use` |
| `GET /health` | 存活检查，不需要密钥 |

`/v1` 可省略（`/chat/completions`、`/messages` 等价）。模型名可写 `DeepSeek-V4.1-Flash-1017`，也可带前缀 `deveco-free-model/...` 或 `deveco/...`。

如果把 Base URL 填成根地址 `http://127.0.0.1:18901`，`GET /` 与 `GET /v1` 都会返回 200 和服务信息，不会因为探测失败被判成不可用端点。

**密钥与地址**同时写在两个文件里（都为 0600，且插件不把密钥写进日志或会话）：

- `%DSH_HOME%\deveco-free-model\gateway-key` —— 纯文本密钥，形如 `dfm-...`
- `%DSH_HOME%\deveco-free-model\gateway.json` —— `url`、`key`、`openaiBaseURL`、`anthropicBaseURL`

请求时用 `Authorization: Bearer <key>`、`x-api-key: <key>` 或 `?key=<key>` 任意一种即可；缺密钥一律 `401`，不做任何模型调用。

### 接入其他 agent

OpenAI 兼容客户端（Cline、Continue、OpenCode、另一个 DSH profile、脚本）通常只需三项：

```text
Base URL: http://127.0.0.1:18901/v1
API Key:  <gateway.json 里的 key>
Model:    DeepSeek-V4.1-Flash-1017
```

Anthropic 兼容客户端（Claude Code、任何 Anthropic SDK）：

```text
ANTHROPIC_BASE_URL=http://127.0.0.1:18901
ANTHROPIC_AUTH_TOKEN=<gateway.json 里的 key>
ANTHROPIC_MODEL=DeepSeek-V4.1-Flash-1017
```

命令行自测：

```powershell
$cfg = Get-Content -Raw "$env:DSH_HOME\deveco-free-model\gateway.json" | ConvertFrom-Json
curl.exe -s "$($cfg.url)/v1/chat/completions" `
  -H "Authorization: Bearer $($cfg.key)" -H "content-type: application/json" `
  -d '{"model":"DeepSeek-V4.1-Flash-1017","messages":[{"role":"user","content":"你好"}]}'
```

端口被占用时插件只记录一条警告、不会崩；改 `gateway.port` 后重新启用该插件行即可。只想自己用模型选择器就设 `gateway.enabled: false`。

## 已知边界

- 依赖 DevEco Code CLI 当前的登录格式、私有模型目录接口和网关请求头契约；DevEco 升级后可能需要更新 `clientVersion` 或适配。插件按“现状”提供，不保证上游接口不变。
- 当前只把**文本输入**（以及 DSH 工具返回的文本）映射给上游；图片、视频、音频输入没有在 DSH 模型元数据里声明，也不会被发送或转成其它内容。
- 不实现 OFM 那样的账号聚合、路由链、本地 OpenAI 网关、设置页面或用量面板。它只做一件事：把本机 DevEco CLI 登录的模型变成 DSH provider。
- 这是 Host-only provider，只出现在会话的模型选择器里；设置 → 模型页面不会单独列出它。
- 免费额度、限流、并发与账号地区限制由 DevEco/Huawei 决定。**`UserSessionLimitExceeded`（New session request rate exceeded）是账号级“新建会话”频率限制**，不是额度或容量不足：它把 403 写在 200 响应的流内错误帧里。插件会先按退避梯度自行重试（仅在本轮尚未输出内容时），仍失败才把错误交给 DSH，并在消息里说明“稍等并复用当前对话”。连续快速新开很多对话最容易触发。
- `ModelServiceRateLimit`（The server is busy）与排队通知（`You are now in position N of the queue`）同样按限流处理并退避重试。
- 模型目录响应的 `blacklist` 会被过滤：DevEco 把它用于内部辅助模型，它们不是可选模型。
- 非华语/非中国大陆账号的可用性以 DevEco 本身为准；刷新接口返回非 CN 地区时会给出明确错误。

## 验证

40 项离线测试覆盖消息投影、工具配对修复、流式 SSE（推理/文本/拆分工具参数/Usage/错误包）、模型目录过滤与认证失败传播、凭据解密与刷新写回、401 重试与重新登录提示、限流分类与退避重试，以及本地网关的鉴权、两种线协议（流式/非流式）、工具调用、错误映射与端口发布：

```powershell
node --test
```

另外已用本机真实 DevEco 登录做过端到端冒烟：模型枚举、纯文本、工具调用、工具结果续写、`High` 推理及 Usage 均被正确映射成 DSH 的 block/usage/finish 协议；本地网关也跑通了 OpenAI 与 Anthropic 两条线的流式/非流式、工具调用与 401/404 错误路径。真实请求会消耗账号的免费模型频次；测试时不打印或写入任何明文令牌。

## 许可证

MIT。见 [LICENSE](LICENSE)。`DevEco Code` 名称和商标属于其各自权利人。
