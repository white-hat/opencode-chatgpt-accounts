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
  error: string | null
}

export type AccountsState = {
  accounts: ChatGPTAccount[]
  activeAccountId: string | null
  updatedAt: number | null
  error: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'accounts.get': { output: AccountsState }
    'accounts.refresh': { output: AccountsState }
    'accounts.select': { input: { accountId: string }; output: AccountsState }
  }
  interface PluginPanelEvents {
    'accounts.changed': AccountsState
  }
}
