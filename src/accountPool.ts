// 多账号轮询管理器
import type { ProxyAccount, AccountStats } from './types'

export interface AccountPoolConfig {
  cooldownMs: number
  maxErrorCount: number
  quotaResetMs: number
}

const DEFAULT_CONFIG: AccountPoolConfig = {
  cooldownMs: 60000,
  maxErrorCount: 3,
  quotaResetMs: 3600000
}

export class AccountPool {
  private accounts: Map<string, ProxyAccount> = new Map()
  private accountStats: Map<string, AccountStats> = new Map()
  private currentIndex: number = 0
  private config: AccountPoolConfig

  constructor(config: Partial<AccountPoolConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config }
  }

  addAccount(account: ProxyAccount): void {
    this.accounts.set(account.id, {
      ...account,
      isAvailable: true,
      requestCount: 0,
      errorCount: 0,
      lastUsed: 0
    })
    this.accountStats.set(account.id, {
      requests: 0,
      tokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      errors: 0,
      lastUsed: 0,
      avgResponseTime: 0,
      totalResponseTime: 0
    })
    console.log(`[AccountPool] Added account: ${account.email || account.id}`)
  }

  removeAccount(accountId: string): void {
    this.accounts.delete(accountId)
    this.accountStats.delete(accountId)
    console.log(`[AccountPool] Removed account: ${accountId}`)
  }

  updateAccount(accountId: string, updates: Partial<ProxyAccount>): void {
    const account = this.accounts.get(accountId)
    if (account) {
      this.accounts.set(accountId, { ...account, ...updates })
    }
  }

  getNextAccount(): ProxyAccount | null {
    const accountList = Array.from(this.accounts.values())
    if (accountList.length === 0) {
      return null
    }

    const now = Date.now()
    let attempts = 0
    const maxAttempts = accountList.length

    while (attempts < maxAttempts) {
      const account = accountList[this.currentIndex]
      this.currentIndex = (this.currentIndex + 1) % accountList.length

      if (this.isAccountAvailable(account, now)) {
        return account
      }

      attempts++
    }

    return this.getAccountWithShortestCooldown(accountList, now)
  }

  getAccount(accountId: string): ProxyAccount | null {
    return this.accounts.get(accountId) || null
  }

  getNextAvailableAccount(excludeAccountId: string): ProxyAccount | null {
    const accountList = Array.from(this.accounts.values())
    if (accountList.length <= 1) {
      return null
    }

    const now = Date.now()

    for (const account of accountList) {
      if (account.id !== excludeAccountId && this.isAccountAvailable(account, now)) {
        return account
      }
    }

    const otherAccounts = accountList.filter(a => a.id !== excludeAccountId)
    return this.getAccountWithShortestCooldown(otherAccounts, now)
  }

  getAllAccounts(): ProxyAccount[] {
    return Array.from(this.accounts.values())
  }

  private isAccountAvailable(account: ProxyAccount, now: number): boolean {
    if (account.cooldownUntil && account.cooldownUntil > now) {
      return false
    }

    if ((account.errorCount || 0) >= this.config.maxErrorCount) {
      return false
    }

    if (account.expiresAt && account.expiresAt < now) {
      return false
    }

    return account.isAvailable !== false
  }

  private getAccountWithShortestCooldown(accounts: ProxyAccount[], now: number): ProxyAccount | null {
    let bestAccount: ProxyAccount | null = null
    let shortestWait = Infinity

    for (const account of accounts) {
      const cooldownUntil = account.cooldownUntil || 0
      const wait = Math.max(0, cooldownUntil - now)

      if (wait < shortestWait) {
        shortestWait = wait
        bestAccount = account
      }
    }

    return bestAccount
  }

  recordSuccess(accountId: string, tokens: number = 0): void {
    const account = this.accounts.get(accountId)
    if (account) {
      this.accounts.set(accountId, {
        ...account,
        requestCount: (account.requestCount || 0) + 1,
        errorCount: 0,
        lastUsed: Date.now(),
        isAvailable: true
      })
    }

    const stats = this.accountStats.get(accountId)
    if (stats) {
      this.accountStats.set(accountId, {
        ...stats,
        requests: stats.requests + 1,
        tokens: stats.tokens + tokens,
        lastUsed: Date.now()
      })
    }
  }

  recordError(accountId: string, isQuotaError: boolean = false): void {
    const account = this.accounts.get(accountId)
    if (!account) return

    const errorCount = (account.errorCount || 0) + 1
    const now = Date.now()

    let cooldownUntil = account.cooldownUntil || 0
    let isAvailable = account.isAvailable !== false

    if (isQuotaError) {
      cooldownUntil = now + this.config.quotaResetMs
      console.log(`[AccountPool] Account ${account.email || accountId} quota exhausted, cooldown until ${new Date(cooldownUntil).toISOString()}`)
    } else if (errorCount >= this.config.maxErrorCount) {
      cooldownUntil = now + this.config.cooldownMs
      console.log(`[AccountPool] Account ${account.email || accountId} too many errors, cooldown until ${new Date(cooldownUntil).toISOString()}`)
    }

    this.accounts.set(accountId, {
      ...account,
      errorCount,
      cooldownUntil,
      isAvailable,
      lastUsed: now
    })

    const stats = this.accountStats.get(accountId)
    if (stats) {
      this.accountStats.set(accountId, {
        ...stats,
        errors: stats.errors + 1,
        lastUsed: now
      })
    }
  }

  markNeedsRefresh(accountId: string): void {
    const account = this.accounts.get(accountId)
    if (account) {
      this.accounts.set(accountId, {
        ...account,
        isAvailable: false
      })
    }
  }

  getStats(): { accounts: Map<string, AccountStats>; total: { requests: number; tokens: number; errors: number } } {
    let totalRequests = 0
    let totalTokens = 0
    let totalErrors = 0

    for (const stats of this.accountStats.values()) {
      totalRequests += stats.requests
      totalTokens += stats.tokens
      totalErrors += stats.errors
    }

    return {
      accounts: new Map(this.accountStats),
      total: {
        requests: totalRequests,
        tokens: totalTokens,
        errors: totalErrors
      }
    }
  }

  reset(): void {
    for (const [id, account] of this.accounts) {
      this.accounts.set(id, {
        ...account,
        isAvailable: true,
        errorCount: 0,
        cooldownUntil: undefined
      })
    }
    this.currentIndex = 0
  }

  clear(): void {
    this.accounts.clear()
    this.accountStats.clear()
    this.currentIndex = 0
  }

  get size(): number {
    return this.accounts.size
  }

  get availableCount(): number {
    const now = Date.now()
    let count = 0
    for (const account of this.accounts.values()) {
      if (this.isAccountAvailable(account, now)) {
        count++
      }
    }
    return count
  }
}
