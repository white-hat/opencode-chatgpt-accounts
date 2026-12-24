import { mkdtemp, rmdir } from 'node:fs/promises'
import { createConnection, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { command } from './native-cli'
import type { MailAdmission } from './quota-actions'
import { record, sendTerminalMail, terminalHandle } from './terminal-mail'

type Launch = (script: string) => Promise<string>
type Close = (handle: string) => Promise<void>
type Sender = {
  isOpen(): boolean
  send(handle: string, body: string, signal: AbortSignal): Promise<MailAdmission>
  close(): Promise<void>
}
export class SenderLaunchError extends Error {}
const readyTimeout = 12_000
const maxFrame = 4096
const maxPending = 4

function frames(socket: Socket, accept: (frame: Record<string, unknown>) => void) {
  let buffered = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buffered += chunk
    let end: number
    while ((end = buffered.indexOf('\n')) >= 0) {
      if (end > maxFrame) { socket.destroy(); return }
      const line = buffered.slice(0, end)
      buffered = buffered.slice(end + 1)
      try {
        const frame = record(JSON.parse(line))
        if (!frame) throw new Error('Invalid sender frame')
        accept(frame)
      } catch {
        socket.destroy()
        return
      }
    }
    if (buffered.length > maxFrame) socket.destroy()
  })
  socket.on('error', () => socket.destroy())
}

const write = (socket: Socket, frame: object) => {
  if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`)
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export async function openTerminalSender(
  launch: Launch, close: Close, moduleUrl: string, program: string, life: AbortSignal
): Promise<Sender> {
  // The private socket is only reachable by the local OS user. No ports or shared inbox files.
  const directory = await mkdtemp(join(tmpdir(), 'orca-quota-'))
  const path = join(directory, 'mail')
  const server = createServer()
  let socket: Socket | undefined
  let ownedHandle: string | undefined
  let ready = false
  let sequence = 0
  let closing: Promise<void> | undefined
  let launched: Promise<string> | undefined
  const pending = new Map<number, (result: MailAdmission) => void>()
  let identify: (handle: string) => void = () => {}
  let disconnected: (error: Error) => void = () => {}
  const handshake = new Promise<string>((resolve, reject) => { identify = resolve; disconnected = reject })
  // A connection may fail before terminal.create has returned its handle.
  void handshake.catch(() => undefined)
  const stop = () => closing ??= (async () => {
    socket?.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    // Do not finish disposal before an in-flight terminal.create reports and closes its handle.
    await launched?.catch(() => undefined)
    await Promise.all([
      rmdir(directory).catch(() => undefined),
      ownedHandle ? close(ownedHandle).catch(() => undefined) : undefined
    ])
  })()
  server.on('connection', (client) => {
    if (socket || life.aborted) { client.destroy(); return }
    socket = client
    frames(client, (frame) => {
      if (!ready) {
        if (!terminalHandle(frame.hello)) { client.destroy(); return }
        identify(frame.hello)
        return
      }
      if (typeof frame.n === 'number' &&
          ['accepted', 'held', 'refused', 'unknown'].includes(String(frame.result))) {
        pending.get(frame.n)?.(frame.result as MailAdmission)
      }
    })
    client.once('close', () => {
      disconnected(new Error('Orca quota sender disconnected'))
      for (const done of pending.values()) done('unknown')
    })
  })
  server.on('error', (error) => disconnected(error))
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, resolve)
    })
    life.throwIfAborted()
    // No settings, paths, or mail are interpolated as shell syntax. Only base64url crosses
    // Orca's startup command boundary; native commands from the sender use argument vectors.
    const arg = Buffer.from(JSON.stringify([moduleUrl, path, program, process.env.ORCA_USER_DATA_PATH])).toString('base64url')
    const boot = 'const [url,...args] = JSON.parse(Buffer.from(process.argv[1],"base64url")); await (await import(url)).runTerminalSender(...args);'
    const timeout = AbortSignal.any([life, AbortSignal.timeout(readyTimeout)])
    launched = launch(`exec node --input-type=module -e '${boot}' -- ${arg}`).catch(() => {
      throw new SenderLaunchError('Orca could not create the quota sender terminal')
    }).then(async (id) => {
      if (!terminalHandle(id)) throw new Error('No Orca quota sender handle')
      if (timeout.aborted || closing) {
        await close(id).catch(() => undefined)
        throw new Error('Orca quota sender launch expired')
      }
      ownedHandle = id
      return id
    })
    const [expected, actual] = await waitFor(Promise.all([launched, handshake]), timeout)
    if (expected !== actual || !socket || socket.destroyed) throw new Error('Wrong Orca quota sender')
    ready = true
    return {
      isOpen: () => socket?.destroyed === false && !life.aborted,
      send(handle, body, signal) {
        const client = socket
        if (!client || client.destroyed || signal.aborted || life.aborted || pending.size >= maxPending ||
            handle === ownedHandle) return Promise.resolve('refused')
        const n = ++sequence
        return new Promise((resolve) => {
          const done = (result: MailAdmission) => {
            clearTimeout(timer)
            signal.removeEventListener('abort', abort)
            pending.delete(n)
            resolve(result)
          }
          const abort = () => { write(client, { cancel: n }); done('unknown') }
          const timer = setTimeout(abort, 17_000)
          signal.addEventListener('abort', abort, { once: true })
          pending.set(n, done)
          write(client, { n, handle, body })
        })
      },
      close: stop
    }
  } catch (error) {
    await stop()
    throw error
  }
}

/** Runs only inside the plugin-owned terminal. Sender context comes from that terminal's launch. */
export async function runTerminalSender(
  path: string, program: string, userData: string | null,
  run = command, env = process.env
): Promise<void> {
  const handle = env.ORCA_TERMINAL_HANDLE
  if (!terminalHandle(handle) || env.ORCA_AGENT_SESSION_ID) return
  const cliEnv = { ...env, ...(userData ? { ORCA_USER_DATA_PATH: userData } : {}) }
  const socket = createConnection(path)
  const pending = new Map<number, AbortController>()
  frames(socket, (frame) => {
    if (typeof frame.cancel === 'number') { pending.get(frame.cancel)?.abort(); return }
    const { n, handle: target, body } = frame
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || !terminalHandle(target) ||
        typeof body !== 'string' || pending.has(n)) { socket.destroy(); return }
    if (pending.size >= maxPending) { write(socket, { n, result: 'refused' }); return }
    const job = new AbortController()
    pending.set(n, job)
    void sendTerminalMail(program, cliEnv, target, body, job.signal, run).then(
      (result) => write(socket, { n, result }),
      () => write(socket, { n, result: 'unknown' })
    ).finally(() => pending.delete(n))
  })
  socket.once('connect', () => write(socket, { hello: handle }))
  await new Promise<void>((resolve) => socket.once('close', () => {
    for (const job of pending.values()) job.abort()
    resolve()
  }))
}
