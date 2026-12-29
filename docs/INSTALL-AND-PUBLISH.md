# 从零到可调用：安装 DevEco Code、在 DSH 里配置 dsh-deveco-free-model、发布本地接口

这份教程把三件事串成一条可复现的路径：装好本机的 DevEco Code 并登录、让 DeepSeek Harness（DSH）的模型选择器里出现 DevEco 的免费模型、再把它发布成一个本机 HTTP 接口给别的 agent 用。每一步都给出验证命令，做到最后一步时，你应当能用一个 `curl` 拿到模型回答。

> **先读这条边界**：插件只复用**本机 DevEco Code CLI 已获得的登录**，它不提供账号、不绕过实名、不限流。模型推理在**华为云端**完成，系统提示、对话正文和工具定义会发往 `cn.devecostudio.huawei.com`。这是非华为官方插件。

## 整体链路

理解这张图，后面的排障就有据可依：DSH 进程内同时挂着一个「模型 provider」和一个「本地网关」，两者共用同一个 adapter 和同一份登录。

```mermaid
flowchart LR
  picker["DSH 模型选择器"] --> provider
  other["其他本机 agent<br/>Claude Code / Cline / OpenCode"] -->|"OpenAI 或 Anthropic"| gateway["本地网关<br/>127.0.0.1:18901"]
  gateway -->|"Bearer 密钥"| provider
  provider["dsh-deveco-free-model<br/>Provider + Adapter"] --> creds["DevEco Code CLI 登录凭据<br/>本机加密存储"]
  provider -->|HTTPS| huawei["cn.devecostudio.huawei.com<br/>模型目录 / 令牌刷新 / 推理"]
```

## 前置条件

| 项目 | 要求 | 检查命令 |
| --- | --- | --- |
| Node.js | 22 或更高 | `node -v` |
| DSH | `^0.3.0-rc.5` 或 `^0.4.0-rc.1`（`0.4.0-rc.1` 已验证） | 设置 → 关于，或 `dsh --version` |
| 华为账号 | 中国大陆地区账号 | 登录阶段会验证 |
| DevEco Studio | 可选，仅编译构建/真机调试需要 | — |
| 磁盘 | DevEco Code 运行时约 200 MB | — |

## 第一步：安装 DevEco Code CLI

DevEco Code 通过 npm 分发，装完会得到一个 `deveco` 命令。它基于 OpenCode 扩展，保留了终端交互、Provider、MCP、Skill 等能力。

### 安装 CLI

```powershell
npm install -g @deveco/deveco-code
```

如果公司镜像同步滞后，改用官方源：

```powershell
npm install -g @deveco/deveco-code --registry https://registry.npmjs.org/
```

### 确认命令可用

```powershell
deveco --version
# 本教程写作时的版本：0.3.1-stable
```

如果提示找不到命令，说明 npm 全局 bin 目录不在 PATH 里。运行 `npm config get prefix` 查看前缀，把该前缀（Windows 通常是 `%APPDATA%\npm`）加入 PATH 后重开终端。

## 第二步：用华为账号登录

模型通道需要登录后才可用。首次运行 `deveco` 会在终端里引导登录，也可以直接执行登录命令。

### 发起登录

```powershell
deveco auth login
```

会自动打开浏览器进入华为授权页，确认是**你本人**的账号后点允许。回调地址是本机 `127.0.0.1:10101`，所以别关掉终端。

### 验证登录与模型清单

```powershell
deveco models
```

应当看到类似输出。能看到 `deveco/` 开头的模型，说明登录和模型目录都通了：

```text
deveco/DeepSeek-V4.1-Flash-1017
```

### （可选）直接试一轮对话

```powershell
deveco run --format json -m deveco/DeepSeek-V4.1-Flash-1017 "只回复四个字：登录成功"
```

能返回 `"type":"text"` 的事件并且文本正确，就证明整条上游链路可用。这一步消耗一次免费调用。

> **凭据位置**：登录凭据保存在两处，插件会复用它们：`~/.config/deveco`（`token.dek`、`keys/kek-*.bin`、`token.enc`）和 `~/.local/share/deveco/auth.json`。两者都用本机 AES-256-GCM 封装，明文令牌不会落进插件数据或日志。目录遵循 `XDG_CONFIG_HOME` / `XDG_DATA_HOME`。

## 第三步：把插件装进 DSH

插件是 Host-only 的 bundle，没有客户端代码，也没有构建步骤。

### 方式 A：插件管理器（推荐）

打开 DSH 的 **设置 → 插件**，选择「添加本地插件目录」，指向插件目录。插件管理器会写入 profile 的依赖并记录 bundle 行。

### 方式 B：命令行

```powershell
dsh plugin --profile desktop add "C:\Users\Lenovo\OneDrive\文档\deepseek-harness\default-workspace\dsh-deveco-free-model"
```

把 `desktop` 换成你实际用的 profile 名。`DSH_PROFILE` 环境变量里就是当前值。

### 确认插件行已启用

在插件列表里应出现 `dsh-deveco-free-model`，状态为已启用（active）。安装成功会有类似反馈：

```json
{"application":"applied","enabled":true,"bundle":"dsh-deveco-free-model","version":"0.1.0"}
```

`application: applied` 才代表已生效；若返回 `restart-required`，重启 DSH 一次。

## 第四步：在 DSH 里用这个模型

### 刷新界面

Web GUI 按 `F5` 刷新，或新开一个会话。模型目录是按 Host 世代缓存的，不刷新可能还看不到。

### 选择模型

在输入框的模型选择器里找到 **DevEco Code** 分组，选择 `DeepSeek-V4.1-Flash-1017`。行上会带一个「免费」标记。

### 按需选推理强度

模型声明了 `Low / High / Max` 三档，默认 `High`。写代码这类任务建议至少 High；只是闲聊或简单改字，Low 更快也更省。

### 验证一轮

发一句「你好」，能看到流式回答即成功。如果报登录错误，回到第二步重新 `deveco auth login`，然后重新加载 DSH 窗口——模型选择器没有单独的「刷新列表」按钮。

## 第五步：确认本地接口已自动发布（其他 agent 可直接用）

DSH 自己的浏览器服务不能直接给别的 agent 用：那些路由要 DSH 的会话 Cookie。所以插件另起一个**独立的回环监听**，独立端口、独立 Bearer 密钥。

**插件激活时就会自动发布本地接口，不需要单独启停**：bundle 自带的默认配置已经开启网关（`gateway.enabled: true`，`host: 127.0.0.1`，`port: 18901`）。所以第三步安装完成、插件变为 active 之后，同一个 DSH 进程内就已经在监听 `127.0.0.1:18901`，同时把地址和密钥写到了下文两个文件里。**不需要**再执行任何「发布」命令，也不需要重启插件；本教程的第五步只需确认它已经起来。

> **说明**：这是 DSH 进程内插件监听一个本机端口，不是把服务发布到互联网或局域网。接口只绑回环地址，只有本机能访问。

先确认监听和端口：

```powershell
Test-NetConnection 127.0.0.1 -Port 18901
# TcpTestSucceeded : True

curl.exe -s http://127.0.0.1:18901/health
# {"ok":true,"service":"dsh-deveco-free-model",...}
```

如果端口没在听（例如被别的程序占用，或你曾把网关关掉），检查 DSH 日志里的 `deveco-free-model: local gateway listening on ...` 或警告信息。要显式控制时，在 profile 的 `cordis.patch.yml` 里覆盖这一行（注意是**整份 `config` 替换**，只写你要改的字段）：

```yaml
- id: deveco-free-model
  name: dsh-deveco-free-model
  config:
    gateway:
      enabled: true
      host: 127.0.0.1
      port: 18901
```

保存后重新启用该插件行使配置重载。想彻底关掉本地接口、只保留模型选择器，就把 `enabled` 改成 `false`；密钥文件仍会保留以便下次启用。

### 拿密钥与地址

插件会把接口地址和密钥写到两个只读权限的文件里：

| 文件 | 内容 |
| --- | --- |
| `%DSH_HOME%\deveco-free-model\gateway-key` | 纯文本密钥，形如 `dfm-...` |
| `%DSH_HOME%\deveco-free-model\gateway.json` | `url`、`key`、`openaiBaseURL`、`anthropicBaseURL` |

```powershell
$cfg = Get-Content -Raw "$env:DSH_HOME\deveco-free-model\gateway.json" | ConvertFrom-Json
$cfg | Select-Object url, openaiBaseURL, anthropicBaseURL, key
```

> **警告**：密钥等同账号使用权。不要把它写进仓库、粘贴到公开对话、或放进会共享的脚本。它只对回环地址有效，泄露的影响面限于本机，但仍应像对待密码一样对待。

### 接口一览

| 接口 | 说明 | 需要密钥 |
| --- | --- | --- |
| `GET /`、`GET /v1` | 发现/可用性探测，返回服务名、两条 base URL 与线协议 | 否 |
| `GET /health` | 存活检查 | 否 |
| `GET /v1/models` | OpenAI 模型列表 | 是 |
| `POST /v1/chat/completions` | OpenAI Chat Completions，支持流式、工具调用、`reasoning_content` | 是 |
| `POST /v1/messages` | Anthropic Messages，支持流式、`thinking`、`tool_use` | 是 |

三种带密钥的方式任选其一：`Authorization: Bearer <key>`、`x-api-key: <key>`、或查询参数 `?key=<key>`。模型名可写裸名，也可带 `deveco-free-model/` 或 `deveco/` 前缀。

### 先做一次自检

```powershell
# 1) 发现端点（不需密钥）
curl.exe -s http://127.0.0.1:18901/v1

# 2) 不带密钥应被拒绝
curl.exe -s -o NUL -w "%{http_code}`n" http://127.0.0.1:18901/v1/models

# 3) 带密钥列模型
curl.exe -s http://127.0.0.1:18901/v1/models `
  -H "Authorization: Bearer $($cfg.key)"
```

第 2 步应输出 `401`，第 3 步应返回含 `DeepSeek-V4.1-Flash-1017` 的 JSON。

### 真正跑一次对话

```powershell
$body = @{
  model = 'DeepSeek-V4.1-Flash-1017'
  reasoning_effort = 'low'
  max_tokens = 512
  messages = @(
    @{ role = 'system'; content = 'Reply with exactly what is asked.' },
    @{ role = 'user';   content = '只回复四个字：接口正常' }
  )
} | ConvertTo-Json -Depth 6 -Compress

curl.exe -s http://127.0.0.1:18901/v1/chat/completions `
  -H "Authorization: Bearer $($cfg.key)" `
  -H "content-type: application/json" `
  --data-binary $body
```

成功时能看到 `"content":"接口正常"` 以及 `usage` 里的 token 计数。

## 接入其他 agent

绝大多数客户端只需要三项：Base URL、API Key、模型名。

### OpenAI 兼容客户端

Cline、Continue、OpenCode、另一个 DSH profile、或你自己的脚本：

```text
Base URL: http://127.0.0.1:18901/v1
API Key:  gateway.json 里的 key
Model:    DeepSeek-V4.1-Flash-1017
```

Base URL 填根地址 `http://127.0.0.1:18901` 也能用：`GET /` 与 `GET /v1` 都会返回 200 和服务信息，不会因为探测失败被判成不可用端点。

### Anthropic 兼容客户端

Claude Code 或任何 Anthropic SDK：

```powershell
$env:ANTHROPIC_BASE_URL   = "http://127.0.0.1:18901"
$env:ANTHROPIC_AUTH_TOKEN = $cfg.key
$env:ANTHROPIC_MODEL      = "DeepSeek-V4.1-Flash-1017"
```

### 流式与工具调用

两条线协议都支持流式：OpenAI 侧把 `stream` 设为 `true`（要 usage 就再加 `stream_options.include_usage`）；Anthropic 侧同样设 `stream: true`，会收到 `message_start` → `content_block_*` → `message_delta` → `message_stop` 的标准事件序列。思考内容分别以 `reasoning_content` 和 `thinking` 下发，工具调用分别以 `tool_calls` 和 `tool_use` 下发。

## 排障

### 「New session request rate exceeded」

这是**华为账号级的「新建会话」频率限制**，不是额度用完，也不是模型容量不足。它把 403 写在 HTTP 200 响应的流内错误帧里，所以容易被误判成权限问题。

插件的处理：先按 2 秒、5 秒、10 秒的梯度自行重试（最多 3 次，遵守上游 `Retry-After`），且只在本轮还没输出任何内容时重试，避免重复答案；仍失败才交给 DSH，并在消息里给出说明。

**最有效的规避是不要短时间内连续新开很多对话**，复用当前会话。DSH 每开一个新会话就算一次上游建会话，而官方 CLI 长期停留在同一会话里，所以很少撞到这个限制。

### 其他常见错误

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 模型列表为空 | 未登录，或登录已过期 | `deveco auth login` 后重新加载 DSH 窗口 |
| 报 `INVALID_CREDENTIAL` | 刷新后仍被上游拒绝 | 重新登录；错误消息里已写明步骤 |
| `The server is busy` | 上游限流或排队 | 插件会退避重试；仍失败则稍候 |
| 接口返回 401 | 没带密钥或密钥不对 | 从 `gateway.json` 重新读取 |
| 端口被占用 | 18901 已被别的程序占用 | 改 `gateway.port` 后重新启用插件行；插件只记警告不会崩 |
| `no route for ...` | 请求了不存在的路径 | 对照接口一览；发现端点用 `GET /` 或 `GET /v1` |
| 非中国大陆账号 | 内置模型限地区 | 以 DevEco 自身提示为准，插件会返回明确错误 |

## 安全与边界

- 网关**只绑回环地址**。把它配成 `0.0.0.0` 或局域网地址会被直接拒绝，不会监听，也不存在「不小心开在公网」的路径。
- 每个请求都要校验密钥，比较用常时算法；`/health` 与发现端点不需要密钥，且不泄露任何机密。
- 当前只把**文本输入**映射给上游。图片、音频、视频没有声明在模型能力里，也不会被发送。
- 插件不实现账号聚合、路由链、用量面板或设置页面。它只做一件事：把本机 DevEco 登录的模型变成 DSH provider，并可选地暴露成本地接口。
- 依赖 DevEco Code CLI 当前的登录格式、私有模型目录接口和请求头契约。DevEco 升级后可能需要更新 `clientVersion` 或适配。

## 验收清单

全部勾上，就说明这条链路是通的：

- [x] `deveco --version` 有输出
- [x] `deveco models` 能看到 `deveco/DeepSeek-V4.1-Flash-1017`
- [x] DSH 插件列表里 `dsh-deveco-free-model` 已启用
- [x] 模型选择器出现 DevEco Code 分组，发消息能得到流式回答
- [x] `GET /v1` 返回 200 与服务信息
- [x] 不带密钥访问 `/v1/models` 返回 401
- [x] 带密钥 `POST /v1/chat/completions` 能拿到回答与 usage

## 附：插件配置项

| 配置 | 默认 | 作用 |
| --- | --- | --- |
| `endpoint` | `https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2` | 推理网关地址 |
| `authOrigin` | `https://cn.devecostudio.huawei.com` | 模型目录与令牌刷新 |
| `clientVersion` | `0.3.1-stable` | 发给上游的客户端标识 |
| `catalogTtlMs` | `300000` | 模型目录内存缓存 |
| `requestTimeoutMs` | `0` | 0 表示交由 DSH 取消信号控制 |
| `rateLimitDelaysMs` | `[2000,5000,10000]` | 流内限流的退避梯度 |
| `rateLimitRetries` | `3` | 限流重试次数；设 0 可让宿主立刻看到错误 |
| `gateway.enabled` | `true` | 关掉只停监听，模型选择器照常可用 |
| `gateway.host` | `127.0.0.1` | 只接受回环地址 |
| `gateway.port` | `18901` | 本地接口端口 |
