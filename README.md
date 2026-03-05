# Kiro Proxy Server - 独立版本

OpenAI/Claude 兼容的 Kiro API 代理服务器，可脱离 Electron 独立运行。

## 功能特性

- **OpenAI 兼容**: 支持 `/v1/chat/completions` 端点
- **Claude 兼容**: 支持 `/v1/messages` 端点
- **多账号轮询**: 自动在多个账号间轮换
- **Token 自动刷新**: 检测并刷新即将过期的 Token
- **流式响应**: 完整支持 SSE 流式输出
- **Thinking 模式**: 支持 Claude thinking/reasoning 模式
- **工具调用**: 支持函数调用和自动继续
- **API Key 管理**: 多 API Key 和额度限制
- **模型映射**: 灵活的模型名称映射规则

## 安装

```bash
cd kiro-proxy-standalone
npm install
```

## 运行

### 开发模式

```bash
npm run dev
```

### 生产模式

```bash
npm run build
npm start
```

## 配置

### 环境变量

```bash
# 设置账号（JSON 格式）
export KIRO_ACCOUNTS='[{"id":"1","accessToken":"xxx","refreshToken":"xxx","email":"user@example.com"}]'

# 可选：设置监听端口
export PORT=5580
```

### 配置文件

配置文件位于：
- Windows: `%APPDATA%/kiro-proxy/config.json`
- macOS: `~/Library/Application Support/kiro-proxy/config.json`
- Linux: `~/.config/kiro-proxy/config.json`

```json
{
  "port": 5580,
  "host": "127.0.0.1",
  "enableMultiAccount": true,
  "logRequests": true,
  "maxRetries": 3,
  "tokenRefreshBeforeExpiry": 300,
  "autoContinueRounds": 5,
  "thinkingOutputFormat": "reasoning_content"
}
```

### 账号配置

账号文件位于：
- Windows: `%APPDATA%/kiro-proxy/accounts.json`
- macOS: `~/Library/Application Support/kiro-proxy/accounts.json`
- Linux: `~/.config/kiro-proxy/accounts.json`

```json
[
  {
    "id": "account-1",
    "email": "user@example.com",
    "accessToken": "your-access-token",
    "refreshToken": "your-refresh-token",
    "region": "us-east-1",
    "authMethod": "social",
    "profileArn": "optional-profile-arn",
    "machineId": "optional-64-char-hex-string",
    "expiresAt": 1700000000000
  }
]
```

## API 端点

| 端点 | 方法 | 描述 |
|------|------|------|
| `/v1/models` | GET | 获取可用模型列表 |
| `/v1/chat/completions` | POST | OpenAI 格式聊天 API |
| `/v1/messages` | POST | Claude 格式消息 API |
| `/v1/messages/count_tokens` | POST | Token 计数 |
| `/health` | GET | 健康检查 |
| `/admin/stats` | GET | 详细统计 |
| `/admin/accounts` | GET | 账号列表 |
| `/admin/config` | GET/POST | 配置管理 |

## 使用示例

### OpenAI 格式

```bash
curl http://127.0.0.1:5580/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer your-api-key" \
  -d '{
    "model": "claude-sonnet-4.5",
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": true
  }'
```

### Claude 格式

```bash
curl http://127.0.0.1:5580/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: your-api-key" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "claude-sonnet-4.5",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": true
  }'
```

## 在 IDE 中使用

### Cursor

设置 → Models → OpenAI API Key:
- Base URL: `http://127.0.0.1:5580/v1`
- API Key: `your-api-key`

### Continue

```json
{
  "models": [{
    "title": "Kiro Proxy",
    "provider": "openai",
    "model": "claude-sonnet-4.5",
    "apiBase": "http://127.0.0.1:5580/v1",
    "apiKey": "your-api-key"
  }]
}
```

### Cline

设置 → API Provider → OpenAI Compatible:
- Base URL: `http://127.0.0.1:5580/v1`
- API Key: `your-api-key`
- Model ID: `claude-sonnet-4.5`

## Token 刷新

服务器会自动检测即将过期的 Token（默认提前 5 分钟）并调用刷新接口。

你需要在 `src/index.ts` 中实现 `refreshToken` 函数，根据你的认证方式：

### Social 认证（默认）

```typescript
const refreshUrl = 'https://api.kiro.dev/v1/auth/refresh'
```

### IDC/Enterprise 认证

需要实现 SSO OIDC 刷新逻辑。

## 模型映射

在配置中添加模型映射规则：

```json
{
  "modelMappings": [
    {
      "id": "rule-1",
      "name": "GPT-4 to Claude",
      "enabled": true,
      "type": "replace",
      "sourceModel": "gpt-4*",
      "targetModels": ["claude-sonnet-4.5"],
      "priority": 1
    },
    {
      "id": "rule-2",
      "name": "Load Balance",
      "enabled": true,
      "type": "loadbalance",
      "sourceModel": "auto",
      "targetModels": ["claude-sonnet-4.5", "claude-haiku-4.5"],
      "weights": [0.7, 0.3],
      "priority": 2
    }
  ]
}
```

## TLS/HTTPS

启用 HTTPS：

```json
{
  "tls": {
    "enabled": true,
    "certPath": "/path/to/cert.pem",
    "keyPath": "/path/to/key.pem"
  }
}
```

## 日志

日志目录：
- Windows: `%APPDATA%/kiro-proxy/logs/`
- macOS: `~/Library/Logs/kiro-proxy/`
- Linux: `~/.local/share/kiro-proxy/logs/`

## 许可证

MIT
