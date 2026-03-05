// 阿里云函数计算 Web Server 模式入口
// 函数计算会在容器启动时运行此文件，并期望在端口 15580 上有 HTTP 服务

import http from 'http'
import { ProxyServer } from './proxyServer.js'
import type { ProxyAccount, ProxyConfig, ProxyServerEvents } from './types.js'

// 使用 undici 的 fetch 确保兼容性
import { fetch, FormData, Headers, Request, Response } from 'undici'

if (!globalThis.fetch) {
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch
  globalThis.FormData = FormData as unknown as typeof globalThis.FormData
  globalThis.Headers = Headers as unknown as typeof globalThis.Headers
  globalThis.Request = Request as unknown as typeof globalThis.Request
  globalThis.Response = Response as unknown as typeof globalThis.Response
}

// 全局异常处理 - 防止进程崩溃
process.on('uncaughtException', (error) => {
  console.error('[FC] Uncaught Exception:', error)
  // 不退出进程，让服务器继续运行
})

process.on('unhandledRejection', (reason, promise) => {
  console.error('[FC] Unhandled Rejection at:', promise, 'reason:', reason)
  // 不退出进程，让服务器继续运行
})

// 配置
const config: ProxyConfig = {
  enabled: true,
  port: parseInt(process.env.FC_SERVER_PORT || '15580'),
  host: '0.0.0.0',
  enableMultiAccount: true,
  selectedAccountIds: [],
  logRequests: false,
  maxConcurrent: 10,
  maxRetries: 3,
  retryDelayMs: 1000,
  tokenRefreshBeforeExpiry: 300,
  autoStart: false,
  autoContinueRounds: 5,
  thinkingOutputFormat: 'reasoning_content'
}

// 从环境变量加载账号
function loadAccounts(): ProxyAccount[] {
  try {
    const accountsJson = process.env.KIRO_ACCOUNTS
    if (accountsJson) {
      const accounts = JSON.parse(accountsJson)
      console.log(`[FC] Loaded ${accounts.length} accounts from environment`)
      return accounts
    }
  } catch (error) {
    console.error('[FC] Failed to load accounts:', error)
  }
  console.log('[FC] No accounts configured')
  return []
}

// Token 刷新
async function refreshToken(account: ProxyAccount): Promise<{
  success: boolean
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  error?: string
}> {
  console.log('[FC] Token refresh not supported in serverless environment')
  return { success: false, error: 'Token refresh not supported in serverless environment' }
}

// 创建并启动服务器
async function main() {
  console.log('[FC] Starting Kiro Proxy Server...')
  console.log(`[FC] Port: ${config.port}`)
  console.log(`[FC] Node version: ${process.version}`)

  const accounts = loadAccounts()

  const events: ProxyServerEvents = {
    onTokenRefresh: refreshToken,
    onError: (error) => {
      console.error('[FC] Error:', error.message)
    },
    onStatusChange: (running, port) => {
      console.log(`[FC] Server status: ${running ? 'running' : 'stopped'} on port ${port}`)
    }
  }

  const server = new ProxyServer(config, events)

  // 添加账号
  for (const account of accounts) {
    server.getAccountPool().addAccount(account)
  }

  console.log(`[FC] Accounts in pool: ${server.getAccountPool().size}`)
  console.log(`[FC] Available accounts: ${server.getAccountPool().availableCount}`)

  try {
    await server.start()
    console.log('[FC] Server started successfully!')

    // 输出健康检查端点
    console.log(`[FC] Health check: http://0.0.0.0:${config.port}/health`)
  } catch (error) {
    console.error('[FC] Failed to start server:', error)
    process.exit(1)
  }

  // 优雅关闭
  process.on('SIGTERM', async () => {
    console.log('[FC] Received SIGTERM, shutting down...')
    await server.stop()
    process.exit(0)
  })

  process.on('SIGINT', async () => {
    console.log('[FC] Received SIGINT, shutting down...')
    await server.stop()
    process.exit(0)
  })
}

// 启动
main().catch((error) => {
  console.error('[FC] Fatal error:', error)
  process.exit(1)
})
