import type { AccountsState, ChatGPTAccount, UsageWindow } from './protocol'

export type Credential = {
  id: string
  label: string
  active: boolean
  access: string
  expires: number | null
  accountID: string | null
}

export type AccountTransport = {
  api(method: 'get' | 'post', path: string, signal?: AbortSignal, body?: { id: string }): Promise<unknown>
  usage(credential: Credential, signal?: AbortSignal): Promise<unknown>
}

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

function credentials(response: unknown): Credential[] {
  const data = object(response)?.data
  if (!Array.isArray(data)) {
    throw new Error('Invalid roster')
  }
  return data.flatMap((item): Credential[] => {
    const entry = object(item)
    const value = object(entry?.value)
    if (
      entry?.integrationID !== 'openai' ||
      value?.type !== 'oauth' ||
      !['chatgpt-browser', 'chatgpt-headless', 'chatgpt-token-sharing'].includes(
        String(value.methodID)
      )
    ) {
      return []
    }
    if (
      typeof entry.id !== 'string' ||
      !entry.id ||
      typeof entry.label !== 'string' ||
      typeof entry.active !== 'boolean'
    ) {
      throw new Error('Invalid roster')
    }
    const metadata = object(value.metadata)
    return [
      {
        id: entry.id,
        label: entry.label,
        active: entry.active,
        access: typeof value.access === 'string' ? value.access : '',
        expires:
          typeof value.expires === 'number' && Number.isFinite(value.expires)
            ? value.expires
            : null,
        accountID: typeof metadata?.accountID === 'string' ? metadata.accountID : null
      }
    ]
  })
}

export function isActiveChatGPTAccount(response: unknown, accountId: string): boolean {
  return credentials(response).some(({ id, active }) => id === accountId && active)
}

function usageWindows(response: unknown): UsageWindow[] {
  const rateLimit = object(object(response)?.rate_limit)
  if (!rateLimit) {
    throw new Error('Invalid usage')
  }
  const windows: UsageWindow[] = []
  for (const key of ['primary_window', 'secondary_window']) {
    const raw = rateLimit[key]
    if (raw == null) {
      continue
    }
    const window = object(raw)
    const percent = window?.used_percent
    const duration = window?.limit_window_seconds
    const reset = window?.reset_at
    if (
      typeof percent !== 'number' ||
      !Number.isFinite(percent) ||
      percent < 0 ||
      percent > 100 ||
      typeof duration !== 'number' ||
      !Number.isFinite(duration) ||
      duration <= 0
    ) {
      throw new Error('Invalid usage')
    }
    const name =
      duration % 86400 === 0
        ? `${duration / 86400}d`
        : duration % 3600 === 0
          ? `${duration / 3600}h`
          : `${duration}s`
    windows.push({
      name,
      usedPercent: percent,
      resetsAt:
        typeof reset === 'number' && Number.isFinite(reset) && Number.isFinite(reset * 1000)
          ? reset * 1000
          : null
    })
  }
  return windows
}

export function createAccountService(transport: AccountTransport) {
  let state: AccountsState = { accounts: [], activeAccountId: null, updatedAt: null, error: null }
  let queue: Promise<void> = Promise.resolve()
  const snapshot = () => structuredClone(state)
  const run = (operation: () => Promise<AccountsState>) => {
    const result = queue.then(operation)
    queue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  const list = async (signal?: AbortSignal) =>
    credentials(await transport.api('get', '/api/credential', signal))
  const publish = async (roster: Credential[], signal?: AbortSignal) => {
    const accounts: ChatGPTAccount[] = await Promise.all(
      roster.map(async (credential) => {
        const account: ChatGPTAccount = {
          id: credential.id,
          label: credential.label,
          active: credential.active,
          windows: [],
          error: null
        }
        if (
          !credential.access ||
          (credential.expires !== null && credential.expires <= Date.now())
        ) {
          account.error = 'Use this account in OpenCode to refresh its sign-in.'
        } else {
          try {
            account.windows = usageWindows(await transport.usage(credential, signal))
          } catch {
            account.error = 'Unable to load usage for this account.'
          }
        }
        return account
      })
    )
    if (!signal?.aborted) {
      state = {
        accounts,
        activeAccountId: accounts.find((account) => account.active)?.id ?? null,
        updatedAt: Date.now(),
        error: null
      }
    }
    return snapshot()
  }
  const refresh = (signal?: AbortSignal) =>
    run(async () => {
      if (signal?.aborted) {
        return snapshot()
      }
      try {
        return await publish(await list(signal), signal)
      } catch {
        if (!signal?.aborted) {
          state = { ...state, error: 'Unable to load ChatGPT accounts.' }
        }
        return snapshot()
      }
    })
  const select = (id: string, signal?: AbortSignal) =>
    run(async () => {
      if (signal?.aborted) {
        return snapshot()
      }
      try {
        const roster = await list(signal)
        if (signal?.aborted) {
          return snapshot()
        }
        if (!roster.some((credential) => credential.id === id)) {
          state = { ...state, error: 'ChatGPT account not found.' }
          return snapshot()
        }
        await transport.api('post', `/api/credential/${encodeURIComponent(id)}/activate`, signal)
        if (signal?.aborted) {
          return snapshot()
        }
        const verified = await list(signal)
        if (!verified.some((credential) => credential.id === id && credential.active)) {
          throw new Error('Activation not verified')
        }
        return await publish(verified, signal)
      } catch {
        if (!signal?.aborted) {
          state = { ...state, error: 'Unable to activate ChatGPT account.' }
        }
        return snapshot()
      }
    })
  return { snapshot, refresh, select }
}
