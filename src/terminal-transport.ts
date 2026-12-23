import { discoverTerminalTargets } from './terminal-mail'
import { openTerminalSender, SenderLaunchError } from './terminal-sender'
import { RESUME_MESSAGE, type TerminalMailTransport } from './quota-actions'

export function terminalMailTransport(
  program: string,
  moduleUrl: string,
  create: (workspaceId: string, command: string) => Promise<string>,
  close: (handle: string) => Promise<void>,
  discover = discoverTerminalTargets,
  open = openTerminalSender,
  now = Date.now
): TerminalMailTransport {
  const life = new AbortController()
  let opening: ReturnType<typeof openTerminalSender> | undefined
  let retryAt = 0
  const reads = new WeakMap<AbortSignal, ReturnType<typeof discoverTerminalTargets>>()
  function current(signal: AbortSignal) {
    const existing = reads.get(signal)
    if (existing) return existing
    const next = discover(program, process.env, AbortSignal.any([signal, life.signal]))
      .finally(() => reads.delete(signal))
    reads.set(signal, next)
    return next
  }
  return {
    async list(signal) {
      const targets = await current(signal)
      if (!targets.length || signal.aborted || life.signal.aborted) return []
      if (now() < retryAt) return []
      // Don't retry an identity/handshake failure; transient create failures can retry after
      // cleanup, on a later quota refresh, without opening repeated tabs in the same scan.
      opening ??= open((script) => create(targets[0].workspaceId, script), close, moduleUrl, program, life.signal)
        .catch((error: unknown) => {
          if (error instanceof SenderLaunchError && !life.signal.aborted) {
            retryAt = now() + 120_000
            opening = undefined
          }
          throw error
        })
      const sender = await opening
      return signal.aborted || !sender.isOpen() ? [] : targets
    },
    async send(id, text, signal, canDispatch) {
      const sender = await opening
      if (!sender || signal.aborted || life.signal.aborted) return 'refused'
      // The Orca handle can outlive an agent or conversation. Do not deliver on an old row.
      const targets = await current(signal).catch(() => undefined)
      const target = targets?.find((entry) => entry.id === id)
      if (!target || (!target.idle && !target.busy) ||
          (text === RESUME_MESSAGE && !target.sessionId?.trim()) ||
          signal.aborted || life.signal.aborted || canDispatch?.() === false) return 'refused'
      return sender.send(target.handle, text, AbortSignal.any([signal, life.signal]))
    },
    async dispose() {
      life.abort()
      await (await opening?.catch(() => undefined))?.close()
    }
  }
}
