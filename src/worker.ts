import type { OrcaWorkerApi } from 'orca/worker'
import { createWorker } from './usage-worker'
import {
  canCompact, compactionApiSupported, liveLocalTerminals, nativeTransport, openAccountsPanel, quotaProfile
} from './native-cli'
import { listCompactionTargets } from './compaction-targets'
import { createQuotaHistory } from './quota-actions'

let current: ReturnType<typeof createWorker> | undefined
let settingsSubscription: { dispose(): void } | undefined
let revision = 0
let stopping: Promise<void> = Promise.resolve()
const compactionJournal = new Map<string, number>()
const quotaHistory = createQuotaHistory()

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  async function start(): Promise<void> {
    const version = ++revision
    if (current) {
      stopping = current.deactivate()
      current = undefined
    }
    await stopping
    const settings = (await orca.settings.get()) as Record<string, unknown>
    if (version !== revision) {
      return
    }
    const unavailable = orca.api.minor < 10 ? 'Automatic compaction requires Orca host API 1.10 (Orca 1.4.321).' :
      !canCompact(settings) ? 'Automatic compaction requires the default OpenCode shared service.' : undefined
    quotaHistory.setNotice(settings.autoCompaction === true ? unavailable : undefined)
    const transport = nativeTransport(settings)
    current = createWorker(
      transport,
      () => openAccountsPanel(settings),
      {
        listTargets: async (signal, workspaceIds) => {
          if (unavailable || signal.aborted) return []
          if (!workspaceIds && !compactionApiSupported(await transport.api('get', '/api/info', signal))) {
            if (!signal.aborted) quotaHistory.setNotice('Automatic compaction requires OpenCode 2.6 or newer.')
            return []
          }
          const live = await liveLocalTerminals(settings, signal)
          const result = await listCompactionTargets(orca, signal, live.handles, workspaceIds)
          if (!signal.aborted && (!workspaceIds || live.incomplete || result.incomplete)) {
            quotaHistory.setNotice(live.incomplete || result.incomplete ?
              'Orca returned an incomplete session list. Some sessions could not be checked.' : undefined)
          }
          return result.targets
        },
        profile: quotaProfile(settings), journal: compactionJournal, history: quotaHistory
      }
    )
    await current.default(orca)
  }
  settingsSubscription = orca.settings.onDidChange(() => {
    void start().catch(() => orca.log('Unable to apply ChatGPT plugin settings.'))
  })
  await start()
}

export async function deactivate(): Promise<void> {
  revision++
  settingsSubscription?.dispose()
  if (current) {
    stopping = current.deactivate()
    current = undefined
  }
  await stopping
}
