# 安装与使用

把本机已登录的 DevEco Code CLI 免费模型接到 DSH 的模型选择器里。

插件只复用这台电脑上 DevEco Code 的登录，不提供账号，也不绕过实名或限流。推理在华为云端完成，对话、系统提示和工具定义会发送到 `cn.devecostudio.huawei.com`。

## 准备

- DSH `^0.3.0-rc.5` 或 `^0.4.0-rc.1`（已验证 `0.4.0-rc.1`）
- Node.js 22+
- 中国大陆地区的华为账号

## 1. 安装并登录 DevEco Code CLI

```powershell
npm install -g @deveco/deveco-code
deveco auth login
deveco models
```

`deveco models` 能列出 `deveco/...` 模型就可以继续。

提示找不到 `deveco` 命令时，把 npm 全局 bin 目录（`npm config get prefix`）加入 PATH，再重开终端。

## 2. 安装插件

插件已发布在 GitHub，直接从线上安装：

```powershell
dsh plugin --profile desktop add github:1ibo/dsh-deveco-free-model
```

- `desktop` 是 DSH 桌面应用使用的 profile；用 `dsh web` 时改成 `web`。
- 也可以写完整仓库地址：`https://github.com/1ibo/dsh-deveco-free-model`。
- 要固定到某个版本时，在地址后加 `#<commit>`，例如 `github:1ibo/dsh-deveco-free-model#432c2763b8b7c3eecb90947a88700bcbaa85a31b`（0.1.1）。
- 以后要更新，重新执行同一条命令即可。

也可以在 DSH 的插件市场里搜索 `dsh-deveco-free-model` 安装。该项目已收录到 awesome-dsh-plugin。

装完到 DSH 的插件页确认 `dsh-deveco-free-model` 已启用。状态还是未生效就重启一次 DSH。

## 3. 选模型

刷新 DSH 页面，或新开一个会话。在输入框的模型选择器里找到 **DevEco Code** 分组，选一个模型即可，名字以本机 `deveco models` 的输出为准（例如 `DeepSeek-V4.1-Flash-1214`）。

推理强度可选 Low / High / Max，默认 High。

模型列表为空或提示登录失效时，在终端重新运行 `deveco auth login`，再刷新 DSH 页面。

## 4. 本地接口

插件启用后会自动在 `127.0.0.1:18901` 启动一个本地接口，其他本机程序可以按 OpenAI 或 Anthropic 协议调用同一份 DevEco 登录。

接口只绑定回环地址，仅本机可访问，每次请求都要带密钥。地址和密钥写在：

| 文件 | 内容 |
| --- | --- |
| `%DSH_HOME%\deveco-free-model\gateway.json` | `url`、`key`、`openaiBaseURL`、`anthropicBaseURL` |
| `%DSH_HOME%\deveco-free-model\gateway-key` | 纯文本密钥 |

读取方式：

```powershell
$cfg = Get-Content -Raw "$env:DSH_HOME\deveco-free-model\gateway.json" | ConvertFrom-Json
$cfg | Select-Object url, openaiBaseURL, anthropicBaseURL, key
```

密钥等同于账号使用权，不要提交到仓库或发到公开对话里。

### 接口

| 接口 | 说明 | 需要密钥 |
| --- | --- | --- |
| `GET /health` | 存活检查 | 否 |
| `GET /`、`GET /v1` | 发现端点，返回服务名和 base URL | 否 |
| `GET /v1/models` | OpenAI 模型列表 | 是 |
| `POST /v1/chat/completions` | OpenAI Chat Completions，支持流式、工具调用、`reasoning_content` | 是 |
| `POST /v1/messages` | Anthropic Messages，支持流式、`thinking`、`tool_use` | 是 |

密钥放在 `Authorization: Bearer <key>`、`x-api-key: <key>` 或查询参数 `?key=<key>` 都可以。

### 接入其他程序

OpenAI 兼容客户端（Cline、Continue、OpenCode 等）填：

```text
Base URL: http://127.0.0.1:18901/v1
API Key:  gateway.json 里的 key
Model:    deveco models 里看到的模型名，如 DeepSeek-V4.1-Flash-1214
```

Anthropic 兼容客户端（Claude Code 等）填：

```text
ANTHROPIC_BASE_URL=http://127.0.0.1:18901
ANTHROPIC_AUTH_TOKEN=<gateway.json 里的 key>
ANTHROPIC_MODEL=DeepSeek-V4.1-Flash-1214
```

连通性检查：

```powershell
curl.exe -s http://127.0.0.1:18901/health
curl.exe -s http://127.0.0.1:18901/v1/models -H "Authorization: Bearer $($cfg.key)"
```

### 关闭本地接口

在 profile 的 `cordis.patch.yml` 里覆盖这一行（整份 `config` 会被替换）：

```yaml
- id: deveco-free-model
  name: dsh-deveco-free-model
  config:
    gateway:
      enabled: false
```

保存后重新启用该插件行。关闭后模型选择器照常可用。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 模型列表为空 | 运行 `deveco auth login`，刷新 DSH 页面 |
| 提示登录失效 | 重新 `deveco auth login` |
| 本地接口返回 401 | 没带密钥或密钥不对，从 `gateway.json` 重新读取 |
| 18901 端口被占用 | 改 `gateway.port` 后重新启用插件行 |
| 提示 “New session request rate exceeded” | 这是账号级的“新建会话”频率限制。插件会先自动重试；仍失败就复用当前会话，稍后再试 |

## 边界

- 非华为官方插件，与华为没有隶属或背书关系。
- 只支持文本输入；图片、音频、视频不会被发送。
- 模型可用性、额度、并发和地区限制由 DevEco / 华为控制。
- 插件依赖 DevEco CLI 当前的登录格式和接口，DevEco 升级后可能需要插件更新。
