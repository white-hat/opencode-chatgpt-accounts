import type { OrcaWorkerApi } from 'orca/worker'
import { createWorker } from './usage-worker'
import { nativeChatTransport, nativeTransport, openAccountsPanel, quotaProfile } from './native-cli'
import type { WarningJournal } from './quota-actions'

let current: ReturnType<typeof createWorker> | undefined
let settingsSubscription: { dispose(): void } | undefined
let revision = 0
let stopping: Promise<void> = Promise.resolve()
const warningJournal: WarningJournal = new Map()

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
    current = createWorker(
      nativeTransport(settings),
      () => openAccountsPanel(settings),
      nativeChatTransport(settings),
      { profile: quotaProfile(settings), journal: warningJournal }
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
