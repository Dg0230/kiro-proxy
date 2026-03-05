// Kiro Proxy Server - 独立运行入口
import fs from 'fs'
import path from 'path'
import os from 'os'
import { ProxyServer } from './proxyServer'
import { proxyLogger } from './logger'
import type { ProxyAccount, ProxyConfig, ProxyServerEvents } from './types'

// 配置文件路径
function getConfigPath(): string {
  const platform = os.platform()
  if (platform === 'win32') {
    return path.join(process.env.APPDATA || os.homedir(), 'kiro-proxy', 'config.json')
  } else if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'kiro-proxy', 'config.json')
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
    return path.join(xdgConfig, 'kiro-proxy', 'config.json')
  }
}

// 账号文件路径
function getAccountsPath(): string {
  const platform = os.platform()
  if (platform === 'win32') {
    return path.join(process.env.APPDATA || os.homedir(), 'kiro-proxy', 'accounts.json')
  } else if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'kiro-proxy', 'accounts.json')
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
    return path.join(xdgConfig, 'kiro-proxy', 'accounts.json')
  }
}

// 默认配置
const DEFAULT_CONFIG: ProxyConfig = {
  enabled: true,
  port: 15580,
  host: '127.0.0.1',
  enableMultiAccount: true,
  selectedAccountIds: [],
  logRequests: true,
  maxConcurrent: 10,
  maxRetries: 3,
  retryDelayMs: 1000,
  tokenRefreshBeforeExpiry: 300,
  autoStart: true,
  autoContinueRounds: 5,
  thinkingOutputFormat: 'reasoning_content'
}

// 加载配置
function loadConfig(): ProxyConfig {
  const configPath = getConfigPath()

  try {
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, 'utf-8')
      const config = JSON.parse(content)
      console.log(`[Config] Loaded from ${configPath}`)
      return { ...DEFAULT_CONFIG, ...config }
    }
  } catch (error) {
    console.error(`[Config] Failed to load config: ${error}`)
  }

  console.log('[Config] Using default configuration')
  return { ...DEFAULT_CONFIG }
}

// 保存配置
function saveConfig(config: ProxyConfig): void {
  const configPath = getConfigPath()
  const configDir = path.dirname(configPath)

  try {
    if (!fs.existsSync(configDir)) {
      fs.mkdirSync(configDir, { recursive: true })
    }
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2))
    console.log(`[Config] Saved to ${configPath}`)
  } catch (error) {
    console.error(`[Config] Failed to save config: ${error}`)
  }
}

// 加载账号
function loadAccounts(): ProxyAccount[] {
  const accountsPath = getAccountsPath()

  try {
    if (fs.existsSync(accountsPath)) {
      const content = fs.readFileSync(accountsPath, 'utf-8')
      const accounts = JSON.parse(content)
      console.log(`[Accounts] Loaded ${accounts.length} accounts from ${accountsPath}`)
      return accounts
    }
  } catch (error) {
    console.error(`[Accounts] Failed to load accounts: ${error}`)
  }

  console.log('[Accounts] No accounts found')
  return []
}

// 保存账号
function saveAccounts(accounts: ProxyAccount[]): void {
  const accountsPath = getAccountsPath()
  const accountsDir = path.dirname(accountsPath)

  try {
    if (!fs.existsSync(accountsDir)) {
      fs.mkdirSync(accountsDir, { recursive: true })
    }
    // 不保存运行时状态
    const accountsToSave = accounts.map(acc => ({
      id: acc.id,
      email: acc.email,
      accessToken: acc.accessToken,
      refreshToken: acc.refreshToken,
      region: acc.region,
      authMethod: acc.authMethod,
      profileArn: acc.profileArn,
      machineId: acc.machineId,
      expiresAt: acc.expiresAt
    }))
    fs.writeFileSync(accountsPath, JSON.stringify(accountsToSave, null, 2))
    console.log(`[Accounts] Saved ${accounts.length} accounts to ${accountsPath}`)
  } catch (error) {
    console.error(`[Accounts] Failed to save accounts: ${error}`)
  }
}

// Token 刷新实现
async function refreshToken(account: ProxyAccount): Promise<{
  success: boolean
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  error?: string
}> {
  console.log(`[TokenRefresh] Refreshing token for ${account.email || account.id}`)

  // 这里需要根据你的认证方式实现 Token 刷新
  // 以下是 Social 认证的刷新逻辑示例

  if (!account.refreshToken) {
    return { success: false, error: 'No refresh token available' }
  }

  try {
    // Social 认证刷新端点
    const refreshUrl = 'https://api.kiro.dev/v1/auth/refresh'

    const response = await fetch(refreshUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        refresh_token: account.refreshToken
      })
    })

    if (!response.ok) {
      const errorText = await response.text()
      return { success: false, error: `Refresh failed: ${response.status} - ${errorText}` }
    }

    const data = await response.json()

    return {
      success: true,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || account.refreshToken,
      expiresAt: Date.now() + (data.expires_in * 1000)
    }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
}

// 主函数
async function main() {
  console.log('='.repeat(50))
  console.log('  Kiro Proxy Server - Standalone')
  console.log('  OpenAI/Claude Compatible API Proxy')
  console.log('='.repeat(50))
  console.log()

  // 加载配置
  const config = loadConfig()

  // 配置日志
  proxyLogger.configure({
    enabled: true,
    logToConsole: true
  })

  // 加载账号
  const accounts = loadAccounts()

  if (accounts.length === 0) {
    console.log('')
    console.log('⚠️  No accounts configured!')
    console.log('')
    console.log('Please add accounts to: ' + getAccountsPath())
    console.log('')
    console.log('Account file format:')
    console.log(JSON.stringify([
      {
        id: 'account-1',
        email: 'user@example.com',
        accessToken: 'your-access-token',
        refreshToken: 'your-refresh-token',
        region: 'us-east-1',
        authMethod: 'social',
        machineId: 'optional-64-char-hex-string'
      }
    ], null, 2))
    console.log('')
    console.log('You can also set the KIRO_ACCOUNTS environment variable:')
    console.log('  export KIRO_ACCOUNTS=\'[{"id":"1","accessToken":"xxx",...}]\'')
    console.log('')
  }

  // 服务器事件
  const events: ProxyServerEvents = {
    onTokenRefresh: refreshToken,
    onAccountUpdate: (account) => {
      console.log(`[AccountUpdate] ${account.email || account.id}`)
      // 保存更新后的账号
      const allAccounts = server.getAccountPool().getAllAccounts()
      saveAccounts(allAccounts)
    },
    onStatusChange: (running, port) => {
      if (running) {
        console.log(`✅ Server started on http://${config.host}:${port}`)
        console.log('')
        console.log('Endpoints:')
        console.log(`  OpenAI: http://127.0.0.1:${port}/v1/chat/completions`)
        console.log(`  Claude: http://127.0.0.1:${port}/v1/messages`)
        console.log(`  Models: http://127.0.0.1:${port}/v1/models`)
        console.log(`  Health: http://127.0.0.1:${port}/health`)
        console.log(`  Stats:  http://127.0.0.1:${port}/admin/stats`)
        console.log('')
      } else {
        console.log('Server stopped')
      }
    },
    onError: (error) => {
      console.error('[Error]', error.message)
    },
    onConfigChanged: (newConfig) => {
      saveConfig(newConfig)
    }
  }

  // 创建服务器
  const server = new ProxyServer(config, events)

  // 添加账号
  for (const account of accounts) {
    server.getAccountPool().addAccount(account)
  }

  // 启动服务器
  try {
    await server.start()
  } catch (error) {
    console.error('Failed to start server:', error)
    process.exit(1)
  }

  // 优雅关闭
  process.on('SIGINT', async () => {
    console.log('\nShutting down...')
    await server.stop()

    // 保存账号状态
    const allAccounts = server.getAccountPool().getAllAccounts()
    saveAccounts(allAccounts)

    process.exit(0)
  })

  process.on('SIGTERM', async () => {
    console.log('\nShutting down...')
    await server.stop()

    const allAccounts = server.getAccountPool().getAllAccounts()
    saveAccounts(allAccounts)

    process.exit(0)
  })
}

// 导出
export { ProxyServer }
export * from './types'

// 运行
main().catch(console.error)
