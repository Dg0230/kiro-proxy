// Kiro Proxy HTTP/HTTPS 服务器（独立版本）
import http from 'http'
import https from 'https'
import fs from 'fs'
import { v4 as uuidv4 } from 'uuid'
import type {
  OpenAIChatRequest,
  ClaudeRequest,
  ProxyConfig,
  ProxyStats,
  ProxyAccount,
  TokenRefreshCallback,
  ProxyServerEvents,
  ApiKey
} from './types'
import { AccountPool } from './accountPool'
import { callKiroApiStream, callKiroApi, fetchKiroModels, type KiroModel } from './kiroApi'
import { proxyLogger } from './logger'
import {
  openaiToKiro,
  claudeToKiro,
  kiroToOpenaiResponse,
  kiroToClaudeResponse,
  createOpenaiStreamChunk,
  createClaudeStreamEvent
} from './translator'

const KIRO_MAX_TOOL_DESC_LEN = 10237

export class ProxyServer {
  private server: http.Server | https.Server | null = null
  private accountPool: AccountPool
  private config: ProxyConfig
  private stats: ProxyStats
  private sessionStats: { totalRequests: number; successRequests: number; failedRequests: number; startTime: number }
  private events: ProxyServerEvents
  private refreshingTokens: Set<string> = new Set()
  private isHttps: boolean = false
  private modelCache: { models: KiroModel[]; timestamp: number } | null = null
  private readonly MODEL_CACHE_TTL = 5 * 60 * 1000

  constructor(config: Partial<ProxyConfig> = {}, events: ProxyServerEvents = {}) {
    this.config = {
      enabled: false,
      port: 15580,
      host: '127.0.0.1',
      enableMultiAccount: true,
      selectedAccountIds: [],
      logRequests: true,
      maxConcurrent: 10,
      maxRetries: 3,
      retryDelayMs: 1000,
      tokenRefreshBeforeExpiry: 300,
      autoStart: false,
      ...config
    }
    this.accountPool = new AccountPool()
    this.stats = {
      totalRequests: 0,
      successRequests: 0,
      failedRequests: 0,
      totalTokens: 0,
      totalCredits: 0,
      inputTokens: 0,
      outputTokens: 0,
      startTime: Date.now(),
      accountStats: new Map(),
      endpointStats: new Map(),
      modelStats: new Map(),
      recentRequests: []
    }
    this.sessionStats = {
      totalRequests: 0,
      successRequests: 0,
      failedRequests: 0,
      startTime: 0
    }
    this.events = events
  }

  async start(): Promise<void> {
    if (this.server) {
      console.log('[ProxyServer] Server already running')
      return
    }

    return new Promise((resolve, reject) => {
      const requestHandler = (req: http.IncomingMessage, res: http.ServerResponse) =>
        this.handleRequest(req, res)

      if (this.config.tls?.enabled) {
        try {
          const tlsOptions = this.getTlsOptions()
          this.server = https.createServer(tlsOptions, requestHandler)
          this.isHttps = true
        } catch (error) {
          reject(new Error(`TLS configuration error: ${(error as Error).message}`))
          return
        }
      } else {
        this.server = http.createServer(requestHandler)
        this.isHttps = false
      }

      this.server.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') {
          console.error(`[ProxyServer] Port ${this.config.port} is already in use`)
          reject(new Error(`Port ${this.config.port} is already in use`))
        } else {
          console.error('[ProxyServer] Server error:', error)
          reject(error)
        }
        this.events.onError?.(error)
      })

      this.server.on('close', () => {
        if (this.config.autoStart && this.config.enabled) {
          console.log('[ProxyServer] Server closed unexpectedly, attempting restart in 3s...')
          setTimeout(() => {
            if (this.config.autoStart && !this.isRunning()) {
              console.log('[ProxyServer] Auto-restarting...')
              this.start().catch(err => {
                console.error('[ProxyServer] Auto-restart failed:', err)
              })
            }
          }, 3000)
        }
      })

      const protocol = this.isHttps ? 'https' : 'http'
      this.server.listen(this.config.port, this.config.host, () => {
        proxyLogger.info('ProxyServer', `Started on ${protocol}://${this.config.host}:${this.config.port}`)
        this.stats.startTime = Date.now()
        this.sessionStats = {
          totalRequests: 0,
          successRequests: 0,
          failedRequests: 0,
          startTime: Date.now()
        }
        this.events.onStatusChange?.(true, this.config.port)
        resolve()
      })
    })
  }

  private getTlsOptions(): https.ServerOptions {
    const tls = this.config.tls!

    let cert: string
    let key: string

    if (tls.cert && tls.key) {
      cert = tls.cert
      key = tls.key
    } else if (tls.certPath && tls.keyPath) {
      cert = fs.readFileSync(tls.certPath, 'utf8')
      key = fs.readFileSync(tls.keyPath, 'utf8')
    } else {
      throw new Error('TLS enabled but no certificate/key provided')
    }

    return { cert, key }
  }

  async stop(): Promise<void> {
    if (!this.server) {
      return
    }

    return new Promise((resolve) => {
      this.server!.close(() => {
        proxyLogger.info('ProxyServer', 'Stopped')
        this.server = null
        this.events.onStatusChange?.(false, this.config.port)
        resolve()
      })
    })
  }

  updateConfig(config: Partial<ProxyConfig>): void {
    this.config = { ...this.config, ...config }
  }

  getConfig(): ProxyConfig {
    return { ...this.config }
  }

  getStats(): ProxyStats {
    return {
      totalRequests: this.stats.totalRequests,
      successRequests: this.stats.successRequests,
      failedRequests: this.stats.failedRequests,
      totalTokens: this.stats.totalTokens,
      totalCredits: this.stats.totalCredits,
      inputTokens: this.stats.inputTokens,
      outputTokens: this.stats.outputTokens,
      startTime: this.stats.startTime,
      accountStats: this.stats.accountStats,
      endpointStats: this.stats.endpointStats,
      modelStats: this.stats.modelStats,
      recentRequests: this.stats.recentRequests
    }
  }

  getAccountPool(): AccountPool {
    return this.accountPool
  }

  setTotalCredits(credits: number): void {
    this.stats.totalCredits = credits
  }

  isRunning(): boolean {
    return this.server !== null
  }

  clearModelCache(): void {
    this.modelCache = null
    console.log('[ProxyServer] Model cache cleared')
  }

  async getAvailableModels(): Promise<{ models: Array<{ id: string; name: string; description: string }>; fromCache: boolean }> {
    const now = Date.now()

    if (this.modelCache && (now - this.modelCache.timestamp) < this.MODEL_CACHE_TTL) {
      return {
        models: this.modelCache.models.map(m => ({
          id: m.modelId,
          name: m.modelName,
          description: m.description
        })),
        fromCache: true
      }
    }

    const account = await this.getAvailableAccount()
    if (!account) {
      return { models: [], fromCache: false }
    }

    try {
      const kiroModels = await fetchKiroModels(account)
      if (kiroModels.length > 0) {
        this.modelCache = { models: kiroModels, timestamp: now }
      }
      return {
        models: kiroModels.map(m => ({
          id: m.modelId,
          name: m.modelName,
          description: m.description
        })),
        fromCache: false
      }
    } catch (error) {
      console.error('[ProxyServer] Failed to fetch models:', error)
      return { models: [], fromCache: false }
    }
  }

  private isTokenExpiringSoon(account: ProxyAccount): boolean {
    if (!account.expiresAt) return false
    const refreshBeforeMs = (this.config.tokenRefreshBeforeExpiry || 300) * 1000
    return Date.now() + refreshBeforeMs >= account.expiresAt
  }

  private async refreshToken(account: ProxyAccount): Promise<boolean> {
    if (!this.events.onTokenRefresh) {
      console.warn('[ProxyServer] No token refresh callback configured')
      return false
    }

    if (this.refreshingTokens.has(account.id)) {
      console.log(`[ProxyServer] Token refresh already in progress for ${account.email || account.id}`)
      await new Promise(resolve => setTimeout(resolve, 1000))
      return !this.isTokenExpiringSoon(this.accountPool.getAccount(account.id) || account)
    }

    this.refreshingTokens.add(account.id)
    console.log(`[ProxyServer] Refreshing token for ${account.email || account.id}`)

    try {
      const result = await this.events.onTokenRefresh(account)
      if (result.success && result.accessToken) {
        this.accountPool.updateAccount(account.id, {
          accessToken: result.accessToken,
          refreshToken: result.refreshToken || account.refreshToken,
          expiresAt: result.expiresAt
        })
        this.events.onAccountUpdate?.({
          ...account,
          accessToken: result.accessToken,
          refreshToken: result.refreshToken || account.refreshToken,
          expiresAt: result.expiresAt
        })
        console.log(`[ProxyServer] Token refreshed for ${account.email || account.id}`)
        return true
      } else {
        console.error(`[ProxyServer] Token refresh failed for ${account.email || account.id}: ${result.error}`)
        this.accountPool.markNeedsRefresh(account.id)
        return false
      }
    } catch (error) {
      console.error(`[ProxyServer] Token refresh error for ${account.email || account.id}:`, error)
      this.accountPool.markNeedsRefresh(account.id)
      return false
    } finally {
      this.refreshingTokens.delete(account.id)
    }
  }

  private async getAvailableAccount(): Promise<ProxyAccount | null> {
    let account: ProxyAccount | null

    if (this.config.enableMultiAccount) {
      account = this.accountPool.getNextAccount()
    } else {
      if (this.config.selectedAccountIds && this.config.selectedAccountIds.length > 0) {
        account = this.accountPool.getAccount(this.config.selectedAccountIds[0])
        if (!account) {
          console.log(`[ProxyServer] Selected account ${this.config.selectedAccountIds[0]} not found, using first available`)
          const allAccounts = this.accountPool.getAllAccounts()
          account = allAccounts.length > 0 ? allAccounts[0] : null
        }
      } else {
        const allAccounts = this.accountPool.getAllAccounts()
        account = allAccounts.length > 0 ? allAccounts[0] : null
      }
    }

    if (!account) return null

    if (this.isTokenExpiringSoon(account)) {
      const refreshed = await this.refreshToken(account)
      if (!refreshed) {
        if (this.config.enableMultiAccount) {
          return this.accountPool.getNextAccount()
        }
        return null
      }
      return this.accountPool.getAccount(account.id)
    }

    return account
  }

  private async callWithRetry<T>(
    account: ProxyAccount,
    apiCall: (acc: ProxyAccount, endpointIndex: number) => Promise<T>,
    _path: string
  ): Promise<{ result: T; account: ProxyAccount }> {
    const maxRetries = this.config.maxRetries || 3
    const retryDelay = this.config.retryDelayMs || 1000
    let lastError: Error | null = null
    let currentAccount = account
    let endpointIndex = 0

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const result = await apiCall(currentAccount, endpointIndex)
        return { result, account: currentAccount }
      } catch (error) {
        lastError = error as Error
        const errMsg = lastError.message || ''

        console.log(`[ProxyServer] API call failed (attempt ${attempt + 1}/${maxRetries}): ${errMsg}`)

        if (errMsg.includes('401') || errMsg.includes('403') || errMsg.includes('Auth')) {
          console.log('[ProxyServer] Auth error, attempting token refresh')
          const refreshed = await this.refreshToken(currentAccount)
          if (refreshed) {
            currentAccount = this.accountPool.getAccount(currentAccount.id) || currentAccount
            continue
          }
          if (this.config.enableMultiAccount) {
            const nextAccount = this.accountPool.getNextAccount()
            if (nextAccount && nextAccount.id !== currentAccount.id) {
              currentAccount = nextAccount
              continue
            }
          }
        }

        if (errMsg.includes('402') || errMsg.includes('429') || errMsg.includes('quota') || errMsg.includes('ThrottlingException') || errMsg.includes('reached the limit')) {
          console.log('[ProxyServer] Quota/throttle error, switching endpoint or account')
          this.accountPool.recordError(currentAccount.id, true)
          endpointIndex = (endpointIndex + 1) % 2
          if (endpointIndex === 0) {
            if (this.config.enableMultiAccount) {
              const nextAccount = this.accountPool.getNextAccount()
              if (nextAccount && nextAccount.id !== currentAccount.id) {
                currentAccount = nextAccount
              }
            } else if (this.config.autoSwitchOnQuotaExhausted) {
              const nextAccount = this.accountPool.getNextAvailableAccount(currentAccount.id)
              if (nextAccount && nextAccount.id !== currentAccount.id) {
                console.log(`[ProxyServer] Auto-switching from ${currentAccount.id} to ${nextAccount.id} due to quota exhausted`)
                currentAccount = nextAccount
                this.config.selectedAccountIds = [nextAccount.id]
                this.events.onAccountUpdate?.(nextAccount)
              }
            }
          }
          continue
        }

        if (errMsg.includes('500') || errMsg.includes('502') || errMsg.includes('503') || errMsg.includes('504')) {
          console.log('[ProxyServer] Server error, retrying')
          await new Promise(resolve => setTimeout(resolve, retryDelay * (attempt + 1)))
          continue
        }

        break
      }
    }

    throw lastError || new Error('Unknown error')
  }

  private validateApiKey(req: http.IncomingMessage): { valid: boolean; apiKey?: ApiKey; reason?: string } {
    const hasApiKeys = this.config.apiKeys && this.config.apiKeys.length > 0
    const hasLegacyKey = !!this.config.apiKey
    if (!hasApiKeys && !hasLegacyKey) return { valid: true }

    const authHeader = req.headers['authorization'] || ''
    const apiKeyHeader = (req.headers['x-api-key'] as string) || ''

    let providedKey = ''
    if (authHeader.startsWith('Bearer ')) {
      providedKey = authHeader.slice(7)
    }
    if (!providedKey && apiKeyHeader) {
      providedKey = apiKeyHeader
    }

    if (!providedKey) return { valid: false }

    if (hasApiKeys) {
      const matchedKey = this.config.apiKeys!.find(k => k.enabled && k.key === providedKey)
      if (matchedKey) {
        if (matchedKey.creditsLimit && matchedKey.usage.totalCredits >= matchedKey.creditsLimit) {
          return { valid: false, reason: 'Credits limit exceeded' }
        }
        return { valid: true, apiKey: matchedKey }
      }
    }

    if (hasLegacyKey && providedKey === this.config.apiKey) {
      return { valid: true }
    }

    return { valid: false }
  }

  recordApiKeyUsage(apiKeyId: string, credits: number, inputTokens: number, outputTokens: number, model?: string, path?: string): void {
    if (!this.config.apiKeys) return
    const apiKey = this.config.apiKeys.find(k => k.id === apiKeyId)
    if (!apiKey) return

    const today = new Date().toISOString().split('T')[0]
    const now = Date.now()

    apiKey.usage.totalRequests++
    apiKey.usage.totalCredits += credits
    apiKey.usage.totalInputTokens += inputTokens
    apiKey.usage.totalOutputTokens += outputTokens
    apiKey.lastUsedAt = now

    if (!apiKey.usage.daily[today]) {
      apiKey.usage.daily[today] = { requests: 0, credits: 0, inputTokens: 0, outputTokens: 0 }
    }
    apiKey.usage.daily[today].requests++
    apiKey.usage.daily[today].credits += credits
    apiKey.usage.daily[today].inputTokens += inputTokens
    apiKey.usage.daily[today].outputTokens += outputTokens

    if (model) {
      if (!apiKey.usage.byModel) {
        apiKey.usage.byModel = {}
      }
      if (!apiKey.usage.byModel[model]) {
        apiKey.usage.byModel[model] = { requests: 0, credits: 0, inputTokens: 0, outputTokens: 0 }
      }
      apiKey.usage.byModel[model].requests++
      apiKey.usage.byModel[model].credits += credits
      apiKey.usage.byModel[model].inputTokens += inputTokens
      apiKey.usage.byModel[model].outputTokens += outputTokens
    }

    this.events.onConfigChanged?.(this.config)
  }

  private applyModelMapping(requestedModel: string, apiKeyId?: string): string {
    const mappings = this.config.modelMappings
    if (!mappings || mappings.length === 0) return requestedModel

    const sortedMappings = [...mappings].sort((a, b) => a.priority - b.priority)

    for (const rule of sortedMappings) {
      if (!rule.enabled) continue

      if (rule.apiKeyIds && rule.apiKeyIds.length > 0 && apiKeyId) {
        if (!rule.apiKeyIds.includes(apiKeyId)) continue
      }

      const sourcePattern = rule.sourceModel.replace(/\*/g, '.*')
      const regex = new RegExp(`^${sourcePattern}$`, 'i')
      if (!regex.test(requestedModel)) continue

      const validTargets = rule.targetModels.filter(t => t.trim())
      if (validTargets.length === 0) continue

      let targetModel: string

      if (rule.type === 'loadbalance' && validTargets.length > 1) {
        const weights = rule.weights || validTargets.map(() => 1)
        const totalWeight = weights.reduce((a, b) => a + b, 0)
        let random = Math.random() * totalWeight
        let selectedIndex = 0
        for (let i = 0; i < weights.length; i++) {
          random -= weights[i]
          if (random <= 0) {
            selectedIndex = i
            break
          }
        }
        targetModel = validTargets[selectedIndex]
      } else {
        targetModel = validTargets[0]
      }

      proxyLogger.info('ProxyServer', `Model mapping applied: ${requestedModel} -> ${targetModel} (rule: ${rule.name}, type: ${rule.type})`)
      return targetModel
    }

    return requestedModel
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = req.url || '/'
    const method = req.method || 'GET'

    if (method === 'OPTIONS') {
      this.setCorsHeaders(res)
      res.writeHead(204)
      res.end()
      return
    }

    this.setCorsHeaders(res)

    if (path !== '/health' && path !== '/') {
      const authResult = this.validateApiKey(req)
      if (!authResult.valid) {
        const errorMsg = authResult.reason || 'Invalid or missing API key'
        const statusCode = authResult.reason === 'Credits limit exceeded' ? 429 : 401
        this.sendError(res, statusCode, errorMsg)
        return
      }
      ; (req as unknown as { matchedApiKey?: ApiKey }).matchedApiKey = authResult.apiKey
    }

    if (this.config.logRequests) {
      proxyLogger.info('ProxyServer', `${method} ${path}`)
    }

    try {
      const pathWithoutQuery = path.split('?')[0]

      if (pathWithoutQuery === '/v1/models' || pathWithoutQuery === '/models') {
        await this.handleModels(res)
      } else if (pathWithoutQuery === '/v1/chat/completions' || pathWithoutQuery === '/chat/completions') {
        await this.handleOpenAIChat(req, res)
      } else if (pathWithoutQuery === '/v1/messages' || pathWithoutQuery === '/messages' || pathWithoutQuery === '/anthropic/v1/messages') {
        await this.handleClaudeMessages(req, res)
      } else if (pathWithoutQuery === '/v1/messages/count_tokens' || pathWithoutQuery === '/messages/count_tokens') {
        this.handleCountTokens(req, res)
      } else if (pathWithoutQuery === '/health' || pathWithoutQuery === '/') {
        this.handleHealth(res)
      } else if (pathWithoutQuery.startsWith('/admin/')) {
        await this.handleAdminApi(req, res, pathWithoutQuery)
      } else {
        console.log(`[ProxyServer] Unknown path: ${path} (method: ${method})`)
        this.sendError(res, 404, `Not Found: ${pathWithoutQuery}`)
      }
    } catch (error) {
      console.error('[ProxyServer] Request error:', error)
      this.sendError(res, 500, (error as Error).message)
      this.events.onError?.(error as Error)
    }
  }

  private async handleAdminApi(req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<void> {
    const method = req.method || 'GET'

    const authResult = this.validateApiKey(req)
    if (!authResult.valid) {
      this.sendError(res, 401, 'Admin API requires authentication')
      return
    }

    if (path === '/admin/stats' && method === 'GET') {
      this.handleAdminStats(res)
    } else if (path === '/admin/accounts' && method === 'GET') {
      this.handleAdminAccounts(res)
    } else if (path === '/admin/config' && method === 'GET') {
      this.handleAdminConfig(res)
    } else if (path === '/admin/config' && method === 'POST') {
      const body = await this.readBody(req)
      const newConfig = JSON.parse(body)
      this.updateConfig(newConfig)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, config: this.getConfig() }))
    } else {
      this.sendError(res, 404, 'Admin endpoint not found')
    }
  }

  private handleAdminStats(res: http.ServerResponse): void {
    const stats = this.getStats()
    const accountStats: Record<string, unknown> = {}
    stats.accountStats.forEach((v, k) => { accountStats[k] = v })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      totalRequests: stats.totalRequests,
      successRequests: stats.successRequests,
      failedRequests: stats.failedRequests,
      totalTokens: stats.totalTokens,
      inputTokens: stats.inputTokens,
      outputTokens: stats.outputTokens,
      uptime: Date.now() - stats.startTime,
      startTime: stats.startTime,
      accountStats,
      recentRequests: stats.recentRequests.slice(-50)
    }))
  }

  private handleAdminAccounts(res: http.ServerResponse): void {
    const accounts = this.accountPool.getAllAccounts().map(acc => ({
      id: acc.id,
      email: acc.email,
      isAvailable: acc.isAvailable !== false,
      lastUsed: acc.lastUsed,
      requestCount: acc.requestCount || 0,
      errorCount: acc.errorCount || 0,
      expiresAt: acc.expiresAt,
      authMethod: acc.authMethod
    }))

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      total: accounts.length,
      available: accounts.filter(a => a.isAvailable).length,
      accounts
    }))
  }

  private handleAdminConfig(res: http.ServerResponse): void {
    const config = this.getConfig()
    const safeConfig = {
      ...config,
      apiKey: config.apiKey ? '***' : undefined,
      tls: config.tls ? { enabled: config.tls.enabled } : undefined
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(safeConfig))
  }

  private setCorsHeaders(res: http.ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Key, anthropic-version, anthropic-beta')
  }

  private handleHealth(res: http.ServerResponse): void {
    const stats = this.getStats()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      status: 'ok',
      version: '1.0.0',
      accounts: this.accountPool.size,
      availableAccounts: this.accountPool.availableCount,
      stats: {
        totalRequests: stats.totalRequests,
        successRequests: stats.successRequests,
        failedRequests: stats.failedRequests,
        totalTokens: stats.totalTokens,
        uptime: Date.now() - stats.startTime
      }
    }))
  }

  private async handleCountTokens(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const body = await this.readBody(req)
      const request = JSON.parse(body)
      let totalChars = 0
      if (request.messages) {
        for (const msg of request.messages) {
          if (typeof msg.content === 'string') {
            totalChars += msg.content.length
          } else if (Array.isArray(msg.content)) {
            for (const part of msg.content) {
              if (part.type === 'text' && part.text) {
                totalChars += part.text.length
              }
            }
          }
        }
      }
      if (request.system) {
        totalChars += typeof request.system === 'string' ? request.system.length : JSON.stringify(request.system).length
      }
      const estimatedTokens = Math.ceil(totalChars / 4)

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: estimatedTokens }))
    } catch {
      this.sendError(res, 400, 'Invalid request body')
    }
  }

  private async handleModels(res: http.ServerResponse): Promise<void> {
    const now = Date.now()

    const kiroOfficialModels = [
      { id: 'auto', object: 'model', created: now, owned_by: 'kiro-api', description: 'Auto select best model' },
      { id: 'claude-sonnet-4.5', object: 'model', created: now, owned_by: 'kiro-api', description: 'The latest Claude Sonnet model' },
      { id: 'claude-sonnet-4', object: 'model', created: now, owned_by: 'kiro-api', description: 'Hybrid reasoning and coding' },
      { id: 'claude-haiku-4.5', object: 'model', created: now, owned_by: 'kiro-api', description: 'The latest Claude Haiku model' },
      { id: 'claude-opus-4.5', object: 'model', created: now, owned_by: 'kiro-api', description: 'The most powerful model' }
    ]

    const presetModels = [
      { id: 'gpt-4o', object: 'model', created: now, owned_by: 'kiro-proxy' },
      { id: 'gpt-4', object: 'model', created: now, owned_by: 'kiro-proxy' },
      { id: 'gpt-4-turbo', object: 'model', created: now, owned_by: 'kiro-proxy' },
      { id: 'gpt-3.5-turbo', object: 'model', created: now, owned_by: 'kiro-proxy' }
    ]

    let kiroModels: KiroModel[] = []

    if (this.modelCache && (now - this.modelCache.timestamp) < this.MODEL_CACHE_TTL) {
      kiroModels = this.modelCache.models
    } else {
      const account = this.accountPool.getNextAccount()
      if (account) {
        try {
          kiroModels = await fetchKiroModels(account)
          if (kiroModels.length > 0) {
            this.modelCache = { models: kiroModels, timestamp: now }
            proxyLogger.info('ProxyServer', `Fetched ${kiroModels.length} models from Kiro API`)
          }
        } catch (error) {
          console.error('[ProxyServer] Failed to fetch Kiro models:', error)
        }
      }
    }

    const dynamicModels = kiroModels.map(m => ({
      id: m.modelId,
      object: 'model' as const,
      created: now,
      owned_by: 'kiro-api',
      description: m.description,
      model_name: m.modelName
    }))

    const modelIds = new Set<string>()
    const allModels: Array<{ id: string; object: string; created: number; owned_by: string; description?: string; model_name?: string }> = []

    for (const m of kiroOfficialModels) {
      if (!modelIds.has(m.id)) {
        modelIds.add(m.id)
        allModels.push(m)
      }
    }

    for (const m of dynamicModels) {
      if (!modelIds.has(m.id)) {
        modelIds.add(m.id)
        allModels.push(m)
      }
    }

    for (const m of presetModels) {
      if (!modelIds.has(m.id)) {
        modelIds.add(m.id)
        allModels.push(m)
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: allModels }))
  }

  private async handleOpenAIChat(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req)
    const request: OpenAIChatRequest = JSON.parse(body)
    const matchedApiKey = (req as unknown as { matchedApiKey?: ApiKey }).matchedApiKey

    request.model = this.applyModelMapping(request.model, matchedApiKey?.id)

    const modelThinkingEnabled = this.config.modelThinkingMode?.[request.model]
    const thinkingEnabled = modelThinkingEnabled || (req.headers['anthropic-beta'] as string || '').toLowerCase().includes('thinking')

    this.stats.totalRequests++
    this.sessionStats.totalRequests++
    this.events.onRequest?.({ path: '/v1/chat/completions', method: 'POST' })

    const account = await this.getAvailableAccount()
    if (!account) {
      this.stats.failedRequests++
      this.sessionStats.failedRequests++
      this.sendError(res, 503, 'No available accounts')
      this.events.onResponse?.({ path: '/v1/chat/completions', model: request.model, status: 503, error: 'No available accounts' })
      return
    }

    this.events.onRequest?.({ path: '/v1/chat/completions', method: 'POST', accountId: account.id })
    const startTime = Date.now()

    try {
      const processedRequest = this.config.disableTools
        ? { ...request, tools: undefined, tool_choice: undefined }
        : request

      let kiroPayload = openaiToKiro(processedRequest, account.profileArn)

      if (thinkingEnabled) {
        const thinkingPrompt = `<thinking_mode>enabled</thinking_mode>\n<max_thinking_length>200000</max_thinking_length>\n\n`
        const currentMessage = kiroPayload.conversationState?.currentMessage?.userInputMessage
        if (currentMessage && typeof currentMessage.content === 'string') {
          currentMessage.content = thinkingPrompt + currentMessage.content
        }
        proxyLogger.info('ProxyServer', 'Thinking mode enabled for request')
      }

      if (this.config.logRequests) {
        const userInput = kiroPayload.conversationState.currentMessage?.userInputMessage
        const contentLength = typeof userInput?.content === 'string' ? userInput.content.length : 0
        const toolsCount = userInput?.userInputMessageContext?.tools?.length || 0
        const historyLength = kiroPayload.conversationState.history?.length || 0

        proxyLogger.info('ProxyServer', `OpenAI API: ${request.model}`, {
          model: request.model,
          stream: request.stream,
          contentLength,
          toolsCount,
          historyLength,
          accountId: account.id
        })
      }

      if (request.stream) {
        await this.handleOpenAIStream(res, account, kiroPayload, request.model, startTime, 0, undefined, false, matchedApiKey)
      } else {
        const { result, account: usedAccount } = await this.callWithRetry(
          account,
          async (acc) => callKiroApi(acc, openaiToKiro(processedRequest, acc.profileArn)),
          '/v1/chat/completions'
        )
        const response = kiroToOpenaiResponse(result.content, result.toolUses, result.usage, request.model)

        this.stats.successRequests++
        this.sessionStats.successRequests++
        this.stats.totalTokens += result.usage.inputTokens + result.usage.outputTokens
        this.stats.inputTokens += result.usage.inputTokens
        this.stats.outputTokens += result.usage.outputTokens
        this.accountPool.recordSuccess(usedAccount.id, result.usage.inputTokens + result.usage.outputTokens)

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(response))
        this.events.onResponse?.({ path: '/v1/chat/completions', model: request.model, status: 200, tokens: result.usage.inputTokens + result.usage.outputTokens, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens })
        this.recordRequest({ path: '/v1/chat/completions', model: request.model, accountId: usedAccount.id, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, responseTime: Date.now() - startTime, success: true })

        if (matchedApiKey) {
          this.recordApiKeyUsage(matchedApiKey.id, result.usage.credits || 0, result.usage.inputTokens, result.usage.outputTokens, request.model, '/v1/chat/completions')
        }
      }
    } catch (error) {
      this.handleApiError(res, account, error as Error, '/v1/chat/completions', request.model, startTime)
    }
  }

  private async handleOpenAIStream(
    res: http.ServerResponse,
    account: { id: string; accessToken: string; profileArn?: string },
    kiroPayload: ReturnType<typeof openaiToKiro>,
    model: string,
    startTime: number,
    currentRound: number = 0,
    streamId?: string,
    headersSent: boolean = false,
    matchedApiKey?: ApiKey
  ): Promise<void> {
    if (!headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      })
    }

    const id = streamId || `chatcmpl-${uuidv4()}`
    let toolCallIndex = 0
    const pendingToolCalls: Map<string, { index: number; name: string; arguments: string }> = new Map()
    let collectedContent = ''
    let textBuffer = ''
    let inThinkingBlock = false

    if (currentRound === 0) {
      const initialChunk = createOpenaiStreamChunk(id, model, { role: 'assistant' })
      res.write(`data: ${JSON.stringify(initialChunk)}\n\n`)
    }

    const processText = (text: string, forceFlush = false) => {
      const format = this.config.thinkingOutputFormat || 'reasoning_content'
      textBuffer += text

      while (true) {
        if (!inThinkingBlock) {
          const thinkingStart = textBuffer.indexOf('<thinking>')
          if (thinkingStart !== -1) {
            if (thinkingStart > 0) {
              const beforeThinking = textBuffer.substring(0, thinkingStart)
              collectedContent += beforeThinking
              const chunk = createOpenaiStreamChunk(id, model, { content: beforeThinking })
              res.write(`data: ${JSON.stringify(chunk)}\n\n`)
            }
            textBuffer = textBuffer.substring(thinkingStart + 10)
            inThinkingBlock = true
          } else if (forceFlush || textBuffer.length > 50) {
            const safeLength = forceFlush ? textBuffer.length : Math.max(0, textBuffer.length - 15)
            if (safeLength > 0) {
              const safeText = textBuffer.substring(0, safeLength)
              collectedContent += safeText
              const chunk = createOpenaiStreamChunk(id, model, { content: safeText })
              res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              textBuffer = textBuffer.substring(safeLength)
            }
            break
          } else {
            break
          }
        } else {
          const thinkingEnd = textBuffer.indexOf('</thinking>')
          if (thinkingEnd !== -1) {
            const thinkingContent = textBuffer.substring(0, thinkingEnd)
            if (thinkingContent) {
              if (format === 'thinking') {
                const chunk = createOpenaiStreamChunk(id, model, { content: `<thinking>${thinkingContent}</thinking>` })
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              } else if (format === 'think') {
                const chunk = createOpenaiStreamChunk(id, model, { content: `🗋${thinkingContent}.setOnAction` })
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              } else {
                const chunk = createOpenaiStreamChunk(id, model, { reasoning_content: thinkingContent })
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              }
            }
            textBuffer = textBuffer.substring(thinkingEnd + 11)
            inThinkingBlock = false
          } else if (forceFlush) {
            if (textBuffer) {
              if (format === 'thinking') {
                const chunk = createOpenaiStreamChunk(id, model, { content: `<thinking>${textBuffer}</thinking>` })
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              } else if (format === 'think') {
                const chunk = createOpenaiStreamChunk(id, model, { content: `ॴ${textBuffer}.Failure` })
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              } else {
                const chunk = createOpenaiStreamChunk(id, model, { reasoning_content: textBuffer })
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              }
              textBuffer = ''
            }
            break
          } else {
            break
          }
        }
      }
    }

    return new Promise((resolve) => {
      callKiroApiStream(
        account as ProxyAccount,
        kiroPayload,
        (text, toolUse, isThinking) => {
          if (text) {
            if (isThinking) {
              const format = this.config.thinkingOutputFormat || 'reasoning_content'
              if (format === 'thinking') {
                const chunk = createOpenaiStreamChunk(id, model, { content: `<thinking>${text}</thinking>` })
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              } else if (format === 'think') {
                const chunk = createOpenaiStreamChunk(id, model, { content: `ॣ${text} logically` })
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              } else {
                const chunk = createOpenaiStreamChunk(id, model, { reasoning_content: text })
                res.write(`data: ${JSON.stringify(chunk)}\n\n`)
              }
            } else {
              processText(text)
            }
          }
          if (toolUse) {
            const idx = toolCallIndex++
            pendingToolCalls.set(toolUse.toolUseId, {
              index: idx,
              name: toolUse.name,
              arguments: JSON.stringify(toolUse.input)
            })
            const toolChunk = createOpenaiStreamChunk(id, model, {
              tool_calls: [{
                index: idx,
                id: toolUse.toolUseId,
                type: 'function',
                function: {
                  name: toolUse.name,
                  arguments: JSON.stringify(toolUse.input)
                }
              }]
            })
            res.write(`data: ${JSON.stringify(toolChunk)}\n\n`)
          }
        },
        async (usage) => {
          processText('', true)

          this.stats.successRequests++
          this.sessionStats.successRequests++
          this.stats.totalTokens += usage.inputTokens + usage.outputTokens
          this.stats.inputTokens += usage.inputTokens
          this.stats.outputTokens += usage.outputTokens
          this.stats.totalCredits += usage.credits || 0
          this.accountPool.recordSuccess(account.id, usage.inputTokens + usage.outputTokens)
          this.events.onResponse?.({ path: '/v1/chat/completions', model, status: 200, tokens: usage.inputTokens + usage.outputTokens, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, credits: usage.credits })
          this.recordRequest({ path: '/v1/chat/completions', model, accountId: account.id, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, credits: usage.credits, responseTime: Date.now() - startTime, success: true })

          if (matchedApiKey) {
            this.recordApiKeyUsage(matchedApiKey.id, usage.credits || 0, usage.inputTokens, usage.outputTokens, model, '/v1/chat/completions')
          }

          const maxRounds = this.config.autoContinueRounds || 0
          const hasToolCalls = pendingToolCalls.size > 0
          const shouldContinue = hasToolCalls && maxRounds > 0 && currentRound < maxRounds

          if (shouldContinue) {
            console.log(`[ProxyServer] Auto-continue round ${currentRound + 1}/${maxRounds}`)

            const toolResults = Array.from(pendingToolCalls.entries()).map(([toolId]) => ({
              toolUseId: toolId,
              content: [{ text: 'Done. Continue with the next step.' }]
            }))

            const originalMsg = kiroPayload.conversationState?.currentMessage?.userInputMessage
            const modelId = originalMsg?.modelId || 'anthropic.claude-sonnet-4-20250514-v1:0'
            const origin = originalMsg?.origin || 'CHAT'

            const continuePayload = {
              ...kiroPayload,
              conversationState: {
                ...kiroPayload.conversationState,
                currentMessage: {
                  userInputMessage: {
                    content: 'Continue.',
                    userInputMessageContext: {},
                    modelId,
                    origin
                  }
                },
                history: [
                  ...(kiroPayload.conversationState?.history || []),
                  {
                    assistantResponseMessage: {
                      content: collectedContent || 'I will continue with the task.',
                      ...(pendingToolCalls.size > 0 ? {
                        toolUses: Array.from(pendingToolCalls.entries()).map(([toolId, toolData]) => ({
                          toolUseId: toolId,
                          name: toolData.name,
                          input: JSON.parse(toolData.arguments)
                        }))
                      } : {})
                    }
                  },
                  ...(toolResults.length > 0 ? [{
                    userInputMessage: {
                      content: 'Tool results provided.',
                      modelId,
                      origin,
                      userInputMessageContext: {
                        toolResults
                      }
                    }
                  }] : [])
                ]
              }
            } as typeof kiroPayload

            try {
              await this.handleOpenAIStream(res, account, continuePayload, model, startTime, currentRound + 1, id, true)
            } catch (error) {
              console.error('[ProxyServer] Auto-continue error:', error)
            }
            resolve()
          } else {
            const finishReason = hasToolCalls ? 'tool_calls' : 'stop'
            const finalChunk = createOpenaiStreamChunk(id, model, {}, finishReason, {
              prompt_tokens: usage.inputTokens,
              completion_tokens: usage.outputTokens,
              total_tokens: usage.inputTokens + usage.outputTokens
            })
            res.write(`data: ${JSON.stringify(finalChunk)}\n\n`)
            res.write('data: [DONE]\n\n')
            res.end()
            resolve()
          }
        },
        (error) => {
          console.error('[ProxyServer] Stream error:', error)
          res.write(`data: ${JSON.stringify({ error: { message: error.message } })}\n\n`)
          res.end()

          this.stats.failedRequests++
          this.sessionStats.failedRequests++
          const isQuotaError = error.message.includes('429') || error.message.includes('quota')
          this.accountPool.recordError(account.id, isQuotaError)
          this.events.onResponse?.({ path: '/v1/chat/completions', model, status: 500, error: error.message })
          this.recordRequest({ path: '/v1/chat/completions', model, accountId: account.id, responseTime: Date.now() - startTime, success: false, error: error.message })
          resolve()
        }
      )
    })
  }

  private async handleClaudeMessages(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readBody(req)
    const request: ClaudeRequest = JSON.parse(body)
    const matchedApiKey = (req as unknown as { matchedApiKey?: ApiKey }).matchedApiKey

    request.model = this.applyModelMapping(request.model, matchedApiKey?.id)

    const modelThinkingEnabled = this.config.modelThinkingMode?.[request.model]
    const thinkingEnabled = modelThinkingEnabled || (req.headers['anthropic-beta'] as string || '').toLowerCase().includes('thinking')

    this.stats.totalRequests++
    this.sessionStats.totalRequests++
    this.events.onRequest?.({ path: '/v1/messages', method: 'POST' })

    const account = await this.getAvailableAccount()
    if (!account) {
      this.stats.failedRequests++
      this.sessionStats.failedRequests++
      this.sendError(res, 503, 'No available accounts')
      this.events.onResponse?.({ path: '/v1/messages', model: request.model, status: 503, error: 'No available accounts' })
      return
    }

    this.events.onRequest?.({ path: '/v1/messages', method: 'POST', accountId: account.id })
    const startTime = Date.now()

    try {
      let kiroPayload = claudeToKiro(request, account.profileArn)

      if (thinkingEnabled) {
        const thinkingPrompt = `<thinking_mode>enabled</thinking_mode>\n<max_thinking_length>200000</max_thinking_length>\n\n`
        const currentMessage = kiroPayload.conversationState?.currentMessage?.userInputMessage
        if (currentMessage && typeof currentMessage.content === 'string') {
          currentMessage.content = thinkingPrompt + currentMessage.content
        }
        proxyLogger.info('ProxyServer', 'Thinking mode enabled for Claude request')
      }

      if (request.stream) {
        await this.handleClaudeStream(res, account, kiroPayload, request.model, startTime, 0, undefined, false, 0, matchedApiKey)
      } else {
        const { result, account: usedAccount } = await this.callWithRetry(
          account,
          async (acc) => callKiroApi(acc, claudeToKiro(request, acc.profileArn)),
          '/v1/messages'
        )
        const response = kiroToClaudeResponse(result.content, result.toolUses, result.usage, request.model)

        this.stats.successRequests++
        this.sessionStats.successRequests++
        this.stats.totalTokens += result.usage.inputTokens + result.usage.outputTokens
        this.stats.inputTokens += result.usage.inputTokens
        this.stats.outputTokens += result.usage.outputTokens
        this.accountPool.recordSuccess(usedAccount.id, result.usage.inputTokens + result.usage.outputTokens)

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(response))
        this.events.onResponse?.({ path: '/v1/messages', model: request.model, status: 200, tokens: result.usage.inputTokens + result.usage.outputTokens, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens })
      }
    } catch (error) {
      this.handleApiError(res, account, error as Error, '/v1/messages', request.model, startTime)
    }
  }

  private async handleClaudeStream(
    res: http.ServerResponse,
    account: { id: string; accessToken: string; profileArn?: string },
    kiroPayload: ReturnType<typeof claudeToKiro>,
    model: string,
    startTime: number,
    currentRound: number = 0,
    msgId?: string,
    headersSent: boolean = false,
    contentBlockIndex: number = 0,
    matchedApiKey?: ApiKey
  ): Promise<void> {
    if (!headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      })
    }

    const id = msgId || `msg_${uuidv4()}`
    let currentBlockIndex = contentBlockIndex
    let hasStartedTextBlock = false
    let collectedContent = ''
    const pendingToolCalls: Map<string, { name: string; input: Record<string, unknown> }> = new Map()

    const estimatedInputTokens = Math.max(1, Math.round(JSON.stringify(kiroPayload).length / 3))

    if (currentRound === 0) {
      const messageStart = createClaudeStreamEvent('message_start', {
        message: {
          id,
          type: 'message',
          role: 'assistant',
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: estimatedInputTokens, output_tokens: 0 }
        }
      })
      res.write(`event: message_start\ndata: ${JSON.stringify(messageStart)}\n\n`)
    }

    return new Promise((resolve) => {
      callKiroApiStream(
        account as ProxyAccount,
        kiroPayload,
        (text, toolUse, _isThinking) => {
          if (text) {
            if (!hasStartedTextBlock) {
              const blockStart = createClaudeStreamEvent('content_block_start', {
                index: currentBlockIndex,
                content_block: { type: 'text', text: '' }
              })
              res.write(`event: content_block_start\ndata: ${JSON.stringify(blockStart)}\n\n`)
              hasStartedTextBlock = true
            }
            collectedContent += text
            const delta = createClaudeStreamEvent('content_block_delta', {
              index: currentBlockIndex,
              delta: { type: 'text_delta', text }
            })
            res.write(`event: content_block_delta\ndata: ${JSON.stringify(delta)}\n\n`)
          }
          if (toolUse) {
            if (hasStartedTextBlock) {
              const blockStop = createClaudeStreamEvent('content_block_stop', { index: currentBlockIndex })
              res.write(`event: content_block_stop\ndata: ${JSON.stringify(blockStop)}\n\n`)
              currentBlockIndex++
              hasStartedTextBlock = false
            }
            pendingToolCalls.set(toolUse.toolUseId, { name: toolUse.name, input: toolUse.input })
            const toolBlockStart = createClaudeStreamEvent('content_block_start', {
              index: currentBlockIndex,
              content_block: { type: 'tool_use', id: toolUse.toolUseId, name: toolUse.name, input: {} }
            })
            res.write(`event: content_block_start\ndata: ${JSON.stringify(toolBlockStart)}\n\n`)
            const toolDelta = createClaudeStreamEvent('content_block_delta', {
              index: currentBlockIndex,
              delta: { type: 'input_json_delta', partial_json: JSON.stringify(toolUse.input) }
            })
            res.write(`event: content_block_delta\ndata: ${JSON.stringify(toolDelta)}\n\n`)
            const toolBlockStop = createClaudeStreamEvent('content_block_stop', { index: currentBlockIndex })
            res.write(`event: content_block_stop\ndata: ${JSON.stringify(toolBlockStop)}\n\n`)
            currentBlockIndex++
          }
        },
        async (usage) => {
          if (hasStartedTextBlock) {
            const blockStop = createClaudeStreamEvent('content_block_stop', { index: currentBlockIndex })
            res.write(`event: content_block_stop\ndata: ${JSON.stringify(blockStop)}\n\n`)
            currentBlockIndex++
          }

          this.stats.successRequests++
          this.sessionStats.successRequests++
          this.stats.totalTokens += usage.inputTokens + usage.outputTokens
          this.stats.inputTokens += usage.inputTokens
          this.stats.outputTokens += usage.outputTokens
          this.stats.totalCredits += usage.credits || 0
          this.accountPool.recordSuccess(account.id, usage.inputTokens + usage.outputTokens)
          this.events.onResponse?.({ path: '/v1/messages', model, status: 200, tokens: usage.inputTokens + usage.outputTokens, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, credits: usage.credits })

          if (matchedApiKey) {
            this.recordApiKeyUsage(matchedApiKey.id, usage.credits || 0, usage.inputTokens, usage.outputTokens, model, '/v1/messages')
          }

          const maxRounds = this.config.autoContinueRounds || 0
          const hasToolCalls = pendingToolCalls.size > 0
          const shouldContinue = hasToolCalls && maxRounds > 0 && currentRound < maxRounds

          if (shouldContinue) {
            console.log(`[ProxyServer] Claude auto-continue round ${currentRound + 1}/${maxRounds}`)

            const toolResults = Array.from(pendingToolCalls.entries()).map(([toolId]) => ({
              toolUseId: toolId,
              content: [{ text: 'Done. Continue with the next step.' }],
              status: 'success' as const
            }))

            const originalMsg = kiroPayload.conversationState?.currentMessage?.userInputMessage
            const modelId = originalMsg?.modelId || 'anthropic.claude-sonnet-4-20250514-v1:0'
            const origin = originalMsg?.origin || 'CHAT'

            const continuePayload = {
              ...kiroPayload,
              conversationState: {
                ...kiroPayload.conversationState,
                currentMessage: {
                  userInputMessage: {
                    content: 'Continue.',
                    userInputMessageContext: {
                      toolResults
                    },
                    modelId,
                    origin
                  }
                },
                history: [
                  ...(kiroPayload.conversationState?.history || []),
                  {
                    assistantResponseMessage: {
                      content: collectedContent || 'I will continue with the task.',
                      ...(pendingToolCalls.size > 0 ? {
                        toolUses: Array.from(pendingToolCalls.entries()).map(([toolId, toolData]) => ({
                          toolUseId: toolId,
                          name: toolData.name,
                          input: toolData.input
                        }))
                      } : {})
                    }
                  }
                ]
              }
            } as typeof kiroPayload

            try {
              await this.handleClaudeStream(res, account, continuePayload, model, startTime, currentRound + 1, id, true, currentBlockIndex, matchedApiKey)
            } catch (error) {
              console.error('[ProxyServer] Claude auto-continue error:', error)
            }
            resolve()
          } else {
            const stopReason = hasToolCalls ? 'tool_use' : 'end_turn'
            const messageDelta = createClaudeStreamEvent('message_delta', {
              delta: { type: 'stop_reason', stop_reason: stopReason, stop_sequence: null },
              usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens }
            })
            res.write(`event: message_delta\ndata: ${JSON.stringify(messageDelta)}\n\n`)
            const messageStop = createClaudeStreamEvent('message_stop')
            res.write(`event: message_stop\ndata: ${JSON.stringify(messageStop)}\n\n`)
            res.end()
            resolve()
          }
        },
        (error) => {
          console.error('[ProxyServer] Stream error:', error)
          const errorEvent = createClaudeStreamEvent('error', {
            error: { type: 'api_error', message: error.message }
          })
          res.write(`event: error\ndata: ${JSON.stringify(errorEvent)}\n\n`)
          res.end()

          this.stats.failedRequests++
          this.sessionStats.failedRequests++
          const isQuotaError = error.message.includes('429') || error.message.includes('quota')
          this.accountPool.recordError(account.id, isQuotaError)
          this.events.onResponse?.({ path: '/v1/messages', model, status: 500, error: error.message })
          resolve()
        }
      )
    })
  }

  private handleApiError(res: http.ServerResponse, account: { id: string }, error: Error, path: string, model?: string, startTime?: number): void {
    this.stats.failedRequests++
    this.sessionStats.failedRequests++
    const isQuotaError = error.message.includes('429') || error.message.includes('quota')
    const isAuthError = error.message.includes('401') || error.message.includes('403') || error.message.includes('Auth')

    this.accountPool.recordError(account.id, isQuotaError)

    let statusCode = 500
    if (isQuotaError) statusCode = 429
    if (isAuthError) statusCode = 401

    this.sendError(res, statusCode, error.message)
    this.events.onResponse?.({ path, status: statusCode, error: error.message })
    this.recordRequest({ path, model, accountId: account.id, responseTime: startTime ? Date.now() - startTime : 0, success: false, error: error.message })
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let body = ''
      req.on('data', chunk => body += chunk)
      req.on('end', () => resolve(body))
      req.on('error', reject)
    })
  }

  private sendError(res: http.ServerResponse, status: number, message: string): void {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message, type: 'error', code: status } }))
  }

  private recordRequest(log: {
    path: string
    model?: string
    accountId?: string
    inputTokens?: number
    outputTokens?: number
    credits?: number
    responseTime?: number
    success: boolean
    error?: string
  }): void {
    this.stats.recentRequests.push({
      timestamp: Date.now(),
      path: log.path,
      model: log.model || 'unknown',
      accountId: log.accountId || 'unknown',
      inputTokens: log.inputTokens || 0,
      outputTokens: log.outputTokens || 0,
      credits: log.credits,
      responseTime: log.responseTime || 0,
      success: log.success,
      error: log.error
    })
    if (this.stats.recentRequests.length > 100) {
      this.stats.recentRequests = this.stats.recentRequests.slice(-100)
    }
  }
}
