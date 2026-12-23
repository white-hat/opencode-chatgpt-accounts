import { assert, test } from 'orca/testing'
import { RESUME_MESSAGE, stopWarning } from './quota-actions'
import { openTerminalSender, runTerminalSender, SenderLaunchError } from './terminal-sender'
import { terminalMailTransport } from './terminal-transport'
import type { TerminalTarget } from './terminal-mail'

const target = 'term_12345678-1234-4123-8123-123456789001'
const sender = 'term_12345678-1234-4123-8123-123456789099'
const different = 'term_12345678-1234-4123-8123-123456789098'
const keepAlive = stopWarning(1_900_000_000_000)

test('the launcher provisions one private relay and mail uses its actual terminal identity', async () => {
  let helper: Promise<void> | undefined
  const calls: string[][] = []
  const closed: string[] = []
  const signal = new AbortController().signal
  const relay = await openTerminalSender(
    async (startup) => {
      const [module, socket, program, userData] = JSON.parse(Buffer.from(startup.split(' ').at(-1)!, 'base64url').toString())
      assert.equal(module, 'file:///path/with%20space/worker.mjs')
      assert.equal(program, '/path with space/orca')
      helper = runTerminalSender(socket, program, userData, async (_program, args, env) => {
        assert.equal(env.ORCA_TERMINAL_HANDLE, sender)
        calls.push(args)
        return { ok: true, result: { message: { id: 'msg_sent', to_handle: target, from_handle: sender } } }
      }, { ORCA_TERMINAL_HANDLE: sender })
      return sender
    },
    async (id) => { closed.push(id) },
    'file:///path/with%20space/worker.mjs', '/path with space/orca', signal
  )
  try {
    assert.equal(await relay.send(target, keepAlive, signal), 'accepted')
    assert.equal(calls[0].includes('--from'), false)
    assert.equal(calls[0].includes('--interrupt'), false)
    assert.equal(calls[0][calls[0].indexOf('--body') + 1], keepAlive)
  } finally {
    await relay.close()
    await helper
  }
  assert.deepEqual(closed, [sender])
})

test('the relay fails closed when the launched ID and real sender do not match', async () => {
  let helper: Promise<void> | undefined
  const closed: string[] = []
  let sends = 0
  try {
    await openTerminalSender(
      async (startup) => {
        const [, socket] = JSON.parse(Buffer.from(startup.split(' ').at(-1)!, 'base64url').toString())
        helper = runTerminalSender(socket, 'orca', null, async () => { sends++; return {} }, {
          ORCA_TERMINAL_HANDLE: different
        })
        return sender
      },
      async (id) => { closed.push(id) },
      'file:///worker.mjs', 'orca', new AbortController().signal
    )
    assert.fail('an unrelated sender must not be accepted')
  } catch (error) {
    assert.match(String(error), /Wrong Orca quota sender/)
  } finally {
    await helper
  }
  assert.equal(sends, 0)
  assert.deepEqual(closed, [sender])
})

test('no targets means no sender; a new conversation cannot replace the scanned one', async () => {
  let targets: TerminalTarget[] = []
  let launches = 0
  let submissions = 0
  let disposals = 0
  const mail = terminalMailTransport(
    'orca', 'file:///worker.mjs', async () => sender, async () => {},
    async () => targets,
    async () => {
      launches++
      return {
        isOpen: () => true,
        async send() { submissions++; return 'accepted' },
        async close() { disposals++ }
      }
    }
  )
  const signal = new AbortController().signal
  try {
    assert.deepEqual(await mail.list(signal), [])
    assert.equal(launches, 0)
    const entry = { id: 'first-run', handle: target, workspaceId: 'cv::/local', idle: false, busy: true }
    targets = [entry]
    await Promise.all([mail.list(signal), mail.list(signal)])
    assert.equal(launches, 1)
    targets = [{ ...entry, id: 'replacement-run' }]
    assert.equal(await mail.send(entry.id, keepAlive, signal), 'refused')
    assert.equal(submissions, 0)
    assert.equal(await mail.send('replacement-run', keepAlive, signal), 'accepted')
    assert.equal(submissions, 1)
  } finally {
    await mail.dispose?.()
  }
  assert.equal(disposals, 1)
})

test('resume requires the same verified session at final roster lookup', async () => {
  let targets: TerminalTarget[] = [{ id: 'run', handle: target, workspaceId: 'workspace', idle: true, busy: false }]
  let calls = 0
  let failLookup = false
  const mail = terminalMailTransport(
    'orca', 'file:///worker.mjs', async () => sender, async () => {},
    async () => { if (failLookup) throw new Error('roster unavailable'); return targets },
    async () => ({ isOpen: () => true, async send() { calls++; return 'accepted' }, async close() {} })
  )
  const signal = new AbortController().signal
  try {
    await mail.list(signal)
    assert.equal(await mail.send('run', RESUME_MESSAGE, signal), 'refused')
    targets = [{ ...targets[0], id: 'new-run', sessionId: 'replacement' }]
    assert.equal(await mail.send('run', RESUME_MESSAGE, signal), 'refused')
    targets = [{ ...targets[0], id: 'run', sessionId: 'original' }]
    assert.equal(await mail.send('run', RESUME_MESSAGE, signal, () => false), 'refused')
    assert.equal(await mail.send('run', RESUME_MESSAGE, signal), 'accepted')
    failLookup = true
    assert.equal(await mail.send('run', RESUME_MESSAGE, signal), 'refused')
    assert.equal(calls, 1)
  } finally {
    await mail.dispose?.()
  }
})

test('disposal waits for a late-created sender to be closed', async () => {
  const life = new AbortController()
  let begin: () => void = () => {}
  let finish: (value: string) => void = () => {}
  const started = new Promise<void>((resolve) => { begin = resolve })
  const launch = new Promise<string>((resolve) => { finish = resolve })
  const closed: string[] = []
  let settled = false
  const opening = openTerminalSender(
    async () => { begin(); return launch },
    async (id) => { closed.push(id) },
    'file:///worker.mjs', 'orca', life.signal
  ).catch(() => undefined).finally(() => { settled = true })
  await started
  life.abort()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(settled, false)
  finish(sender)
  await opening
  assert.deepEqual(closed, [sender])
})

test('transient terminal creation failure can retry after the backoff', async () => {
  let clock = 1
  let attempts = 0
  const targets = [{ id: 'active', handle: target, workspaceId: 'cv::/local', idle: true, busy: false }]
  const mail = terminalMailTransport(
    'orca', 'file:///worker.mjs', async () => sender, async () => {}, async () => targets,
    async () => {
      if (++attempts === 1) throw new SenderLaunchError()
      return { isOpen: () => true, async send() { return 'accepted' }, async close() {} }
    }, () => clock
  )
  const signal = new AbortController().signal
  try {
    await assert.rejects(mail.list(signal), (error) => error instanceof SenderLaunchError)
    assert.deepEqual(await mail.list(signal), [])
    assert.equal(attempts, 1)
    clock += 120_000
    assert.deepEqual(await mail.list(signal), targets)
    assert.equal(attempts, 2)
  } finally {
    await mail.dispose?.()
  }
})

test('backpressure while canceled CLI calls settle does not disconnect the terminal sender', async () => {
  let helper: Promise<void> | undefined
  let calls = 0
  let allStarted: () => void = () => {}
  let release: () => void = () => {}
  const started = new Promise<void>((resolve) => { allStarted = resolve })
  const released = new Promise<void>((resolve) => { release = resolve })
  const life = new AbortController()
  const relay = await openTerminalSender(async (startup) => {
    const [, socket] = JSON.parse(Buffer.from(startup.split(' ').at(-1)!, 'base64url').toString())
    helper = runTerminalSender(socket, 'orca', null, async () => {
      if (++calls === 4) allStarted()
      await released
      return { ok: true, result: { message: { id: 'msg_sent', to_handle: target, from_handle: sender } } }
    }, { ORCA_TERMINAL_HANDLE: sender })
    return sender
  }, async () => {}, 'file:///worker.mjs', 'orca', life.signal)
  try {
    const controllers = Array.from({ length: 4 }, () => new AbortController())
    const sending = controllers.map(({ signal }) => relay.send(target, keepAlive, signal))
    await started
    controllers.forEach((controller) => controller.abort())
    assert.deepEqual(await Promise.all(sending), Array(4).fill('unknown'))
    assert.equal(await relay.send(target, keepAlive, life.signal), 'refused')
    assert.equal(relay.isOpen(), true)
    assert.equal(calls, 4)
  } finally {
    release()
    await relay.close()
    await helper
  }
})
