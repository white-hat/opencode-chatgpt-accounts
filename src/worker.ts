import type { OrcaWorkerApi } from 'orca/worker'
import { createWorker } from './usage-worker'
import { nativeTransport, openAccountsPanel, orcaProgram, quotaProfile } from './native-cli'
import type { WarningJournal } from './quota-actions'
import { createQuotaHistory } from './quota-history'
import { terminalMailTransport } from './terminal-transport'

export { runTerminalSender } from './terminal-sender'

let current: ReturnType<typeof createWorker> | undefined
let settingsSubscription: { dispose(): void } | undefined
let revision = 0
let stopping: Promise<void> = Promise.resolve()
const warningJournal: WarningJournal = new Map()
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
    const mail = (process.platform === 'darwin' || process.platform === 'linux') &&
      orca.host.has('terminal.create') && orca.host.has('terminal.close') ? terminalMailTransport(
        orcaProgram(settings), import.meta.url,
        async (workspaceId, command) => (await orca.host.call('terminal.create', {
          workspaceId, title: 'OpenCode quota sender', command
        })).terminalId,
        async (terminalId) => { await orca.host.call('terminal.close', { terminalId }) }
      ) : undefined
    current = createWorker(
      nativeTransport(settings),
      () => openAccountsPanel(settings),
      mail,
      { profile: quotaProfile(settings), journal: warningJournal, history: quotaHistory }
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
