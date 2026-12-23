/* oxlint-disable typescript/consistent-type-definitions -- SDK augmentation requires mergeable interfaces. */
export type UsageWindow = {
  name: string
  usedPercent: number
  resetsAt: number | null
}

export type ChatGPTAccount = {
  id: string
  label: string
  active: boolean
  windows: UsageWindow[]
  usageStartedAt?: number
  error: string | null
}

export type AccountsState = {
  accounts: ChatGPTAccount[]
  activeAccountId: string | null
  updatedAt: number | null
  error: string | null
}

export type QuotaMessage = {
  id: number
  session: string
  kind: 'compaction' | 'keep-alive' | 'resume'
  at: number
  delivery: 'accepted' | 'held' | 'unknown'
}

export type QuotaHistory = { messages: QuotaMessage[] }

declare module 'orca' {
  interface PluginRequests {
    'accounts.get': { output: AccountsState }
    'accounts.refresh': { output: AccountsState }
    'accounts.select': { input: { accountId: string }; output: AccountsState }
    'quota.history': { output: QuotaHistory }
  }
  interface PluginPanelEvents {
    'accounts.changed': AccountsState
    'quota.history.changed': QuotaHistory
  }
}
