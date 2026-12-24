import type { OrcaWorkerApi } from 'orca/worker'
import { createAccountService, type AccountTransport } from './accounts'
import { readQuotaPreferences } from './preferences'
import { createQuotaActions, type TerminalMailTransport, type WarningJournal } from './quota-actions'
import { createQuotaHistory, type QuotaHistoryStore } from './quota-history'
import type { AccountsState } from './protocol'

const empty: AccountsState = { accounts: [], activeAccountId: null, updatedAt: null, error: null }

export function createWorker(
  transport: AccountTransport,
  openPanel: () => Promise<void>,
  mail?: TerminalMailTransport,
  quotaContext?: { profile: string; journal: WarningJournal; history?: QuotaHistoryStore }
) {
  const controller = new AbortController()
  const subscriptions: { dispose(): void }[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let resumeTimer: ReturnType<typeof setTimeout> | undefined
  let quotaRevision = 0
  let quota: ReturnType<typeof createQuotaActions> | undefined
  let pending: Promise<AccountsState> | undefined
  let queue: Promise<void> = Promise.resolve()
  const service = createAccountService(transport)
  const history = quotaContext?.history ?? createQuotaHistory()
  let state = empty

  return {
    async default(orca: OrcaWorkerApi) {
      const settings = (await orca.settings.get()) as Record<string, unknown>
      if (controller.signal.aborted) {
        return
      }
      const autoRefresh = settings.autoRefresh !== false
      const seconds = typeof settings.refreshSeconds === 'number' ? settings.refreshSeconds : 120
      const preferences = readQuotaPreferences(settings)
      if (mail) quota = createQuotaActions(mail, preferences, { ...quotaContext, history })
      let postedHistory: number | undefined

      function postHistory() {
        if (postedHistory === history.revision()) return
        postedHistory = history.revision()
        orca.panels.post('quota.history.changed', history.snapshot())
      }

      function scheduleResumeCheck(checkOverdue = false) {
        clearTimeout(resumeTimer)
        const due = quota?.nextResumeCheck(checkOverdue)
        if (due == null || controller.signal.aborted) return
        const revision = quotaRevision
        resumeTimer = setTimeout(() => {
          void (async () => {
            // Don't race a manual/periodic refresh. If it hasn't published yet, it
            // will observe quota and schedule the next check itself.
            await pending?.catch(() => undefined)
            if (revision !== quotaRevision || controller.signal.aborted) return
            await refresh()
          })().catch(() => {
            orca.log('Unable to check whether the ChatGPT quota has reset.')
            if (revision === quotaRevision) scheduleResumeCheck()
          })
        }, Math.min(2 ** 31 - 1, Math.max(1, due - Date.now())))
        resumeTimer.unref?.()
      }

      function observeQuota(next: AccountsState) {
        if (!quota) return
        clearTimeout(resumeTimer)
        const revision = ++quotaRevision
        void quota.observe(next).catch(() => {
          orca.log('Unable to check ChatGPT quota messages.')
        }).finally(() => {
          if (revision !== quotaRevision || controller.signal.aborted) return
          scheduleResumeCheck()
          postHistory()
        })
      }

      async function publish(next: AccountsState): Promise<AccountsState> {
        if (controller.signal.aborted) {
          return state
        }
        state = next
        observeQuota(next)
        const active = state.accounts.find((account) => account.id === state.activeAccountId)
        const windows = active?.windows ?? []
        const summary = windows
          .map((window) => `${window.name} ${Math.round(window.usedPercent)}%`)
          .join(' · ')
        const unavailable = state.error || active?.error
        await orca.host.call('statusBar.update', {
          id: 'usage',
          text: `OC ${unavailable ? 'unavailable' : summary || (active ? 'usage unavailable' : 'no account')}`.slice(
            0,
            64
          ),
          tooltip:
            `${active?.label ?? 'OpenCode ChatGPT'}${summary ? ` — ${summary} used` : ''}${unavailable ? ` — ${unavailable}` : ''}${autoRefresh ? '' : ' — auto-refresh paused'}. Open accounts.`.slice(
              0,
              256
            ),
          tone: unavailable ? 'warning' : 'neutral'
        })
        if (controller.signal.aborted) {
          return state
        }
        orca.panels.post('accounts.changed', state)
        return state
      }

      function run(operation: () => Promise<AccountsState>): Promise<AccountsState> {
        const next = queue.then(() => (controller.signal.aborted ? state : operation()))
        queue = next.then(
          () => undefined,
          () => undefined
        )
        return next
      }

      function refresh(): Promise<AccountsState> {
        if (!pending) {
          pending = run(async () => publish(await service.refresh(controller.signal))).finally(
            () => {
              pending = undefined
            }
          )
        }
        return pending
      }

      async function poll(): Promise<void> {
        try {
          await refresh()
        } catch {
          orca.log('Unable to update the ChatGPT usage indicator.')
        }
        if (!controller.signal.aborted && autoRefresh) {
          timer = setTimeout(
            () => {
              void poll()
            },
            Math.max(60, seconds) * 1000
          )
          timer.unref?.()
        }
      }

      subscriptions.push(
        orca.panels.handle('accounts.get', async () => {
          if (pending) {
            return pending
          }
          if (autoRefresh && state.updatedAt === null) {
            return refresh()
          }
          return state
        }),
        orca.panels.handle('accounts.refresh', refresh),
        orca.panels.handle('quota.history', () => history.snapshot()),
        orca.panels.handle('accounts.select', async (input) => {
          const id = (input as { accountId?: unknown } | null)?.accountId
          if (typeof id !== 'string' || !id || id.length > 1024) {
            throw new Error('Invalid account selection.')
          }
          return run(async () => {
            quotaRevision++
            clearTimeout(resumeTimer)
            void quota?.cancel()
            return publish(await service.select(id, controller.signal))
          })
        }),
        orca.commands.register('accounts.open', openPanel)
      )
      await run(async () => {
        orca.panels.post('accounts.changed', empty)
        await orca.host.call('statusBar.update', {
          id: 'usage',
          text: autoRefresh ? 'OC loading' : 'OC paused',
          tooltip: autoRefresh
            ? 'OpenCode ChatGPT — loading usage.'
            : 'OpenCode ChatGPT — auto-refresh paused. Open accounts to refresh.',
          tone: 'neutral'
        })
        return state
      })
      if (autoRefresh) {
        void poll()
      } else {
        scheduleResumeCheck(true)
      }
      if (!controller.signal.aborted) postHistory()
    },
    async deactivate() {
      controller.abort()
      clearTimeout(timer)
      clearTimeout(resumeTimer)
      for (const subscription of subscriptions) {
        subscription.dispose()
      }
      await Promise.all([queue, quota?.cancel(), mail?.dispose?.()])
    }
  }
}
