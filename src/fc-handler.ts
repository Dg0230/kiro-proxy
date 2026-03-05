// 阿里云函数计算 HTTP Handler
import http from 'http'
import type { IncomingMessage, ServerResponse } from 'http'
import { ProxyServer } from './proxyServer'
import type { ProxyAccount, ProxyConfig, ProxyServerEvents } from './types'

let server: ProxyServer | null = null
let isInitialized = false

// 配置
const config: ProxyConfig = {
  enabled: true,
  port: 15580,
  host: '0.0.0.0',
  enableMultiAccount: true,
  selectedAccountIds: [],
  logRequests: false,  // 函数环境减少日志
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
      return JSON.parse(accountsJson)
    }
  } catch (error) {
    console.error('[FC] Failed to load accounts:', error)
  }
  return []
}

// Token 刷新（函数环境通常不需要，因为函数是无状态的）
async function refreshToken(account: ProxyAccount): Promise<{
  success: boolean
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  error?: string
}> {
  // 函数计算环境是无状态的，建议使用长期有效的 token
  console.log('[FC] Token refresh not supported in serverless environment')
  return { success: false, error: 'Token refresh not supported in serverless environment' }
}

// 初始化服务器
function initServer(): ProxyServer {
  if (server && isInitialized) {
    return server
  }

  const accounts = loadAccounts()
  console.log(`[FC] Loading ${accounts.length} accounts`)

  const events: ProxyServerEvents = {
    onTokenRefresh: refreshToken,
    onError: (error) => {
      console.error('[FC] Error:', error.message)
    }
  }

  server = new ProxyServer(config, events)

  // 添加账号
  for (const account of accounts) {
    server.getAccountPool().addAccount(account)
  }

  isInitialized = true
  console.log('[FC] Server initialized')
  return server
}

// HTTP Handler for Alibaba Cloud Function Compute
export async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const proxyServer = initServer()

  return new Promise((resolve, reject) => {
    // 创建模拟的 HTTP 服务器处理
    const mockReq = req
    const mockRes = res

    // 处理请求
    handleRequest(proxyServer, mockReq, mockRes)
      .then(resolve)
      .catch((error) => {
        console.error('[FC] Request error:', error)
        res.statusCode = 500
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: { message: error.message } }))
        resolve()
      })
  })
}

// 请求处理逻辑（从 ProxyServer 提取）
async function handleRequest(
  proxyServer: ProxyServer,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const path = req.url || '/'
  const method = req.method || 'GET'

  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Key, anthropic-version, anthropic-beta')

  if (method === 'OPTIONS') {
    res.statusCode = 204
    res.end()
    return
  }

  // 读取请求体
  const body = await readBody(req)

  // 路由
  const pathWithoutQuery = path.split('?')[0]

  if (pathWithoutQuery === '/health' || pathWithoutQuery === '/') {
    handleHealth(proxyServer, res)
  } else if (pathWithoutQuery === '/v1/models') {
    await handleModels(proxyServer, res)
  } else if (pathWithoutQuery === '/v1/chat/completions') {
    await handleChatCompletions(proxyServer, req, res, body)
  } else if (pathWithoutQuery === '/v1/messages') {
    await handleMessages(proxyServer, req, res, body)
  } else {
    res.statusCode = 404
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ error: { message: 'Not Found' } }))
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', chunk => body += chunk)
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function handleHealth(proxyServer: ProxyServer, res: ServerResponse): void {
  const pool = proxyServer.getAccountPool()
  res.statusCode = 200
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({
    status: 'ok',
    version: '1.0.0-fc',
    accounts: pool.size,
    availableAccounts: pool.availableCount
  }))
}

async function handleModels(proxyServer: ProxyServer, res: ServerResponse): Promise<void> {
  const models = [
    { id: 'auto', object: 'model', owned_by: 'kiro-proxy' },
    { id: 'claude-sonnet-4.5', object: 'model', owned_by: 'kiro-api' },
    { id: 'claude-sonnet-4', object: 'model', owned_by: 'kiro-api' },
    { id: 'claude-haiku-4.5', object: 'model', owned_by: 'kiro-api' },
    { id: 'claude-opus-4.5', object: 'model', owned_by: 'kiro-api' },
    { id: 'gpt-4o', object: 'model', owned_by: 'kiro-proxy' },
    { id: 'gpt-4', object: 'model', owned_by: 'kiro-proxy' },
    { id: 'gpt-4-turbo', object: 'model', owned_by: 'kiro-proxy' },
    { id: 'gpt-3.5-turbo', object: 'model', owned_by: 'kiro-proxy' }
  ]

  res.statusCode = 200
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ object: 'list', data: models }))
}

async function handleChatCompletions(
  proxyServer: ProxyServer,
  req: IncomingMessage,
  res: ServerResponse,
  body: string
): Promise<void> {
  const pool = proxyServer.getAccountPool()
  const account = pool.getNextAccount()

  if (!account) {
    res.statusCode = 503
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ error: { message: 'No available accounts' } }))
    return
  }

  try {
    const request = JSON.parse(body)

    // 动态导入避免循环依赖
    const { openaiToKiro } = await import('./translator.js')
    const { callKiroApiStream, callKiroApi } = await import('./kiroApi.js')
    const { kiroToOpenaiResponse, createOpenaiStreamChunk } = await import('./translator.js')

    const kiroPayload = openaiToKiro(request, account.profileArn)

    if (request.stream) {
      await handleStreamResponse(req, res, account, kiroPayload, request.model, callKiroApiStream, createOpenaiStreamChunk)
    } else {
      const result = await callKiroApi(account, kiroPayload)
      const response = kiroToOpenaiResponse(result.content, result.toolUses, result.usage, request.model)

      pool.recordSuccess(account.id, result.usage.inputTokens + result.usage.outputTokens)

      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(response))
    }
  } catch (error) {
    console.error('[FC] Chat completion error:', error)
    pool.recordError(account.id, false)

    res.statusCode = 500
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ error: { message: (error as Error).message } }))
  }
}

async function handleMessages(
  proxyServer: ProxyServer,
  req: IncomingMessage,
  res: ServerResponse,
  body: string
): Promise<void> {
  const pool = proxyServer.getAccountPool()
  const account = pool.getNextAccount()

  if (!account) {
    res.statusCode = 503
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ error: { message: 'No available accounts' } }))
    return
  }

  try {
    const request = JSON.parse(body)

    const { claudeToKiro } = await import('./translator.js')
    const { callKiroApiStream, callKiroApi } = await import('./kiroApi.js')
    const { kiroToClaudeResponse, createClaudeStreamEvent } = await import('./translator.js')

    const kiroPayload = claudeToKiro(request, account.profileArn)

    if (request.stream) {
      await handleClaudeStreamResponse(res, account, kiroPayload, request.model, callKiroApiStream, createClaudeStreamEvent)
    } else {
      const result = await callKiroApi(account, kiroPayload)
      const response = kiroToClaudeResponse(result.content, result.toolUses, result.usage, request.model)

      pool.recordSuccess(account.id, result.usage.inputTokens + result.usage.outputTokens)

      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(response))
    }
  } catch (error) {
    console.error('[FC] Messages error:', error)
    pool.recordError(account.id, false)

    res.statusCode = 500
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ error: { message: (error as Error).message } }))
  }
}

async function handleStreamResponse(
  req: IncomingMessage,
  res: ServerResponse,
  account: ProxyAccount,
  kiroPayload: any,
  model: string,
  callKiroApiStream: any,
  createOpenaiStreamChunk: any
): Promise<void> {
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')

  const id = `chatcmpl-${Date.now()}`
  let content = ''

  // 发送初始 chunk
  const initialChunk = createOpenaiStreamChunk(id, model, { role: 'assistant' })
  res.write(`data: ${JSON.stringify(initialChunk)}\n\n`)

  return new Promise((resolve) => {
    callKiroApiStream(
      account,
      kiroPayload,
      (text: string) => {
        content += text
        const chunk = createOpenaiStreamChunk(id, model, { content: text })
        res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      },
      (usage: any) => {
        const finalChunk = createOpenaiStreamChunk(id, model, {}, 'stop', {
          prompt_tokens: usage.inputTokens,
          completion_tokens: usage.outputTokens,
          total_tokens: usage.inputTokens + usage.outputTokens
        })
        res.write(`data: ${JSON.stringify(finalChunk)}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        resolve()
      },
      (error: Error) => {
        res.write(`data: ${JSON.stringify({ error: { message: error.message } })}\n\n`)
        res.end()
        resolve()
      }
    )
  })
}

async function handleClaudeStreamResponse(
  res: ServerResponse,
  account: ProxyAccount,
  kiroPayload: any,
  model: string,
  callKiroApiStream: any,
  createClaudeStreamEvent: any
): Promise<void> {
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')

  const id = `msg_${Date.now()}`
  let content = ''

  // 发送 message_start
  const messageStart = createClaudeStreamEvent('message_start', {
    message: {
      id,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null
    }
  })
  res.write(`event: message_start\ndata: ${JSON.stringify(messageStart)}\n\n`)

  // 发送 content_block_start
  const blockStart = createClaudeStreamEvent('content_block_start', {
    index: 0,
    content_block: { type: 'text', text: '' }
  })
  res.write(`event: content_block_start\ndata: ${JSON.stringify(blockStart)}\n\n`)

  return new Promise((resolve) => {
    callKiroApiStream(
      account,
      kiroPayload,
      (text: string) => {
        content += text
        const delta = createClaudeStreamEvent('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text }
        })
        res.write(`event: content_block_delta\ndata: ${JSON.stringify(delta)}\n\n`)
      },
      (usage: any) => {
        // content_block_stop
        const blockStop = createClaudeStreamEvent('content_block_stop', { index: 0 })
        res.write(`event: content_block_stop\ndata: ${JSON.stringify(blockStop)}\n\n`)

        // message_delta
        const messageDelta = createClaudeStreamEvent('message_delta', {
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: usage.outputTokens }
        })
        res.write(`event: message_delta\ndata: ${JSON.stringify(messageDelta)}\n\n`)

        // message_stop
        const messageStop = createClaudeStreamEvent('message_stop')
        res.write(`event: message_stop\ndata: ${JSON.stringify(messageStop)}\n\n`)
        res.end()
        resolve()
      },
      (error: Error) => {
        const errorEvent = createClaudeStreamEvent('error', {
          error: { type: 'api_error', message: error.message }
        })
        res.write(`event: error\ndata: ${JSON.stringify(errorEvent)}\n\n`)
        res.end()
        resolve()
      }
    )
  })
}

// 默认导出（兼容不同的导入方式）
export default handler
