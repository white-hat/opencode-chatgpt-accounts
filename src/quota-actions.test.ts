import { assert, test } from 'orca/testing'
import {
  COMPACTION_WARNING, createQuotaActions, RESUME_MESSAGE, stopWarning,
  type MailAdmission, type MailTarget, type WarningJournal
} from './quota-actions'
import { readQuotaPreferences } from './preferences'
import type { AccountsState, UsageWindow } from './protocol'

const minute = 60_000
const start = 1_900_000_000_000
const prefs = { compactionWarnings: true, sessionKeepAlive: true, keepAliveMinutes: 90 }
const warningsOnly = { compactionWarnings: true }
const beforeReset = (minutes: number, usedPercent = 95): UsageWindow => ({
  name: '5h', usedPercent, resetsAt: start + minutes * minute
})
const weekly = (usedPercent = 95): UsageWindow => ({
  name: '7d', usedPercent, resetsAt: start + 7 * 24 * 60 * minute
})
const keepAliveAt = (minutes: number) => stopWarning(start + minutes * minute)

function snapshot(windows: UsageWindow[], id = 'active', updatedAt = start, usageStartedAt = updatedAt): AccountsState {
  return {
    updatedAt, error: null, activeAccountId: id,
    accounts: [
      { id, label: 'Active', active: true, windows, error: null, usageStartedAt },
      { id: 'other', label: 'Inactive', active: false, windows: [weekly(100)], error: null }
    ]
  }
}

function harness(settings: Record<string, unknown> = prefs) {
  let now = start
  let targets: MailTarget[] = [{ id: 'active-terminal', idle: true }]
  let listCalls = 0
  let listFailure = false
  let delivery: MailAdmission = 'accepted'
  const messages: string[] = []
  const actions = createQuotaActions({
    async list() {
      listCalls++
      if (listFailure) throw new Error('terminal roster not supported')
      return targets
    },
    async send(_id, text) {
      messages.push(text)
      return delivery
    }
  }, readQuotaPreferences(settings), { now: () => now })
  return {
    actions, messages, setTime: (minutes: number, ms = 0) => { now = start + minutes * minute + ms },
    setTargets: (next: MailTarget[]) => { targets = next },
    setDelivery: (next: typeof delivery) => { delivery = next },
    failList: () => { listFailure = true },
    get listCalls() { return listCalls }
  }
}

test('preferences are opt-in, with finite integer ranges even for unchecked worker settings', () => {
  assert.deepEqual(readQuotaPreferences({}), {
    compactionWarnings: false, warningThresholdPercent: 95, sessionKeepAlive: false, keepAliveMinutes: 30
  })
  assert.deepEqual(readQuotaPreferences({
    compactionWarnings: 'true', warningThresholdPercent: 89.7, sessionKeepAlive: 1, keepAliveMinutes: Infinity
  }), {
    compactionWarnings: false, warningThresholdPercent: 90, sessionKeepAlive: false, keepAliveMinutes: 30
  })
  assert.equal(readQuotaPreferences({ warningThresholdPercent: 99.9 }).warningThresholdPercent, 99)
  assert.equal(readQuotaPreferences({ keepAliveMinutes: 0 }).keepAliveMinutes, 1)
  assert.equal(readQuotaPreferences({ keepAliveMinutes: 100 }).keepAliveMinutes, 99)
  assert.equal(readQuotaPreferences({ keepAliveMinutes: 23.9 }).keepAliveMinutes, 24)
})

test('ignores inactive, failed, missing, expired or below-threshold quota and does no work with warnings off', async () => {
  const { actions, messages, setTime } = harness(warningsOnly)
  const stale = snapshot([beforeReset(60)])
  await actions.observe({ ...stale, error: 'cached roster' })
  await actions.observe({ ...stale, updatedAt: null })
  await actions.observe({ ...stale, accounts: stale.accounts.map((account) => ({ ...account, error: 'failed' })) })
  await actions.observe(snapshot([{ ...beforeReset(60), resetsAt: null }, { ...beforeReset(60), name: '1h' }]))
  await actions.observe(snapshot([beforeReset(60, 94.99)]))
  setTime(60)
  await actions.observe(stale)
  assert.deepEqual(messages, [])
  const off = harness({ sessionKeepAlive: true })
  await off.actions.observe(stale)
  assert.equal(off.listCalls, 0)
})

test('an existing compaction warning does not turn into a second warning near reset', async () => {
  const { actions, messages, setTime, setTargets } = harness()
  const usage = snapshot([beforeReset(90), weekly(94)])
  await Promise.all([actions.observe(usage), actions.observe(usage)])
  assert.deepEqual(messages, [COMPACTION_WARNING])
  setTime(0, 1)
  await actions.observe(usage)
  await actions.observe(usage)
  assert.deepEqual(messages, [COMPACTION_WARNING])
  setTargets([{ id: 'new-terminal', idle: true }])
  await actions.observe(usage)
  assert.deepEqual(messages.slice(1), [keepAliveAt(90)])
  await actions.observe(snapshot([beforeReset(91), weekly(94)], 'switched'))
  await actions.observe(snapshot([beforeReset(92), weekly(94)], 'switched'))
  assert.deepEqual(messages.slice(2), [COMPACTION_WARNING, COMPACTION_WARNING])
})

test('weekly used strictly over 95 or unavailable prevents STOP; exactly 95 does not', async () => {
  for (const windows of [
    [], [weekly(95.01)], [{ ...weekly(), resetsAt: start }], [{ ...weekly(), resetsAt: null }]
  ]) {
    const { actions, messages } = harness()
    await actions.observe(snapshot([beforeReset(20), ...windows]))
    assert.deepEqual(messages, [COMPACTION_WARNING])
  }
  const { actions, messages } = harness()
  await actions.observe(snapshot([beforeReset(20), weekly()]))
  assert.deepEqual(messages, [keepAliveAt(20)])
})

test('one message asks the agent to send keep-alives every ten minutes until the quota resets', async () => {
  const { actions, messages, setTime } = harness()
  const usage = snapshot([beforeReset(50), weekly(94)])
  await actions.observe(usage)
  for (const at of [10, 20, 40, 50]) {
    setTime(at)
    await actions.observe(usage)
  }
  assert.equal(messages.length, 1)
  const reset = new Date(start + 50 * minute).toISOString()
  assert.ok(messages[0].includes(`Send keep-alive messages every 10 minutes until the 5-hour quota resets at ${reset}`))
})

test('one fan-out sends the same message to busy and idle terminals', async () => {
  const { actions, messages, setTargets } = harness()
  const usage = snapshot([beforeReset(60), weekly(94)])
  setTargets([{ id: 'busy', idle: false, busy: true }, { id: 'idle', idle: true }])
  await actions.observe(usage)
  await actions.observe(usage)
  assert.deepEqual(messages, [keepAliveAt(60), keepAliveAt(60)])
})

test('a definite STOP refusal can retry after the terminal becomes available', async () => {
  const { actions, messages, setDelivery } = harness()
  const state = snapshot([beforeReset(60), weekly(94)])
  setDelivery('refused')
  await actions.observe(state)
  setDelivery('accepted')
  await actions.observe(state)
  assert.deepEqual(messages, [keepAliveAt(60), keepAliveAt(60)])
})

test('held or uncertain mail is not retried on later quota checks', async () => {
  const usage = snapshot([beforeReset(60), weekly(94)])
  for (const delivery of ['held', 'unknown'] as const) {
    const { actions, messages, setDelivery, setTime } = harness()
    setDelivery(delivery)
    await actions.observe(usage)
    setTime(10)
    await actions.observe(usage)
    assert.deepEqual(messages, [keepAliveAt(60)])
  }
})

test('could not list live terminals has no side effects', async () => {
  const { actions, messages, failList } = harness()
  failList()
  await actions.observe(snapshot([beforeReset(60), weekly(94)]))
  assert.deepEqual(messages, [])
})

test('fresh weekly usage at exactly 95% does not interrupt an eligible STOP awaiting admission', async () => {
  let announceSend: () => void = () => {}
  let completeSend: () => void = () => {}
  const messages: string[] = []
  const sent = new Promise<void>((resolve) => { announceSend = resolve })
  const admitted = new Promise<void>((resolve) => { completeSend = resolve })
  const actions = createQuotaActions({
    async list() { return [{ id: 'first-terminal', idle: true }] },
    async send(_id, text, signal) {
      messages.push(text)
      announceSend()
      await admitted
      return signal.aborted ? 'unknown' : 'accepted'
    }
  }, readQuotaPreferences(prefs), { now: () => start })
  const state = snapshot([beforeReset(60), weekly(94)])
  const first = actions.observe(state)
  await sent
  const second = actions.observe(snapshot([beforeReset(60), weekly(95)]))
  completeSend()
  await Promise.all([first, second])
  assert.deepEqual(messages, [keepAliveAt(60), COMPACTION_WARNING])
})

test('one STOP covers both quota windows when both cross threshold together', async () => {
  const { actions, messages, setTime } = harness()
  const usage = snapshot([beforeReset(20), weekly(95)])
  await actions.observe(usage)
  setTime(20)
  await actions.observe(usage)
  assert.deepEqual(messages, [keepAliveAt(20)])
})

test('a new weekly warning does not mix message types or repeat a keep-alive instruction', async () => {
  const { actions, messages, setTargets } = harness()
  await actions.observe(snapshot([beforeReset(60), weekly(94)]))
  setTargets([{ id: 'active-terminal', idle: true }, { id: 'new-terminal', idle: true }])
  const usage = snapshot([beforeReset(60), weekly(95)])
  await actions.observe(usage)
  await actions.observe(usage)
  assert.deepEqual(messages, [keepAliveAt(60), COMPACTION_WARNING, COMPACTION_WARNING])
})

test('a blocked terminal cannot change the warning sent to an eligible terminal', async () => {
  const { actions, messages, setTargets } = harness()
  await actions.observe(snapshot([beforeReset(60), weekly(94)]))
  setTargets([{ id: 'active-terminal', idle: false }, { id: 'new-terminal', idle: true }])
  await actions.observe(snapshot([beforeReset(60), weekly(95)]))
  assert.deepEqual(messages, [keepAliveAt(60), keepAliveAt(60)])
})

test('a reset mid-fan-out does not drop a still-due weekly warning', async () => {
  let now = start
  const messages: string[] = []
  const actions = createQuotaActions({
    async list() {
      return Array.from({ length: 5 }, (_, index) => ({ id: `terminal-${index}`, idle: true }))
    },
    async send(_id, text) {
      messages.push(text)
      if (messages.length === 4) now += minute
      return 'accepted'
    }
  }, readQuotaPreferences(prefs), { now: () => now })
  await actions.observe(snapshot([beforeReset(1), weekly(95)]))
  assert.deepEqual(messages, [...Array(4).fill(keepAliveAt(1)), COMPACTION_WARNING])
})

test('only original warned sessions receive one resume after fresh quota confirms a reset', async () => {
  let now = start
  const warned = { id: 'original-terminal', sessionId: 'original-session', idle: true, label: 'Original' }
  const replaced = { id: 'reused-pane', sessionId: 'old-session', idle: true }
  let targets = [warned, replaced, { id: 'unverified', sessionId: '', idle: true }]
  const sent: { id: string; text: string }[] = []
  const actions = createQuotaActions({
    async list() { return targets },
    async send(id, text) { sent.push({ id, text }); return 'accepted' }
  }, readQuotaPreferences(warningsOnly), { now: () => now })
  const limited = snapshot([beforeReset(10)])
  await actions.observe(limited)
  assert.equal(sent.length, 3)

  targets = [warned, { ...replaced, sessionId: 'replacement' }, { id: 'new-terminal', sessionId: 'new', idle: true }]
  now += 10 * minute
  const recovered = snapshot([beforeReset(310, 5)], 'active', now)
  await actions.observe({ ...limited, updatedAt: now }) // old window at the deadline
  await actions.observe(snapshot([beforeReset(310, 5)], 'active', now, now - 1))
  assert.equal(sent.length, 3, 'a fresh roster can carry a pre-reset account sample')
  await actions.observe({ ...recovered, error: 'usage unavailable' })
  await actions.observe(recovered)
  await actions.observe(recovered)
  assert.deepEqual(sent.slice(3), [{ id: warned.id, text: RESUME_MESSAGE }])
})

test('an exhausted weekly quota blocks resume even without a reset timestamp', async () => {
  const { actions, messages, setTargets, setTime } = harness(warningsOnly)
  setTargets([{ id: 'known', idle: true, sessionId: 'session' }])
  await actions.observe(snapshot([beforeReset(10)]))
  setTime(10)
  await actions.observe(snapshot([beforeReset(310, 5), { ...weekly(100), resetsAt: null }], 'active', start + 10 * minute))
  assert.deepEqual(messages, [COMPACTION_WARNING])
})

test('new quota data can cancel a resume still waiting for preflight', async () => {
  const sent: string[] = []
  let time = start
  let begin: () => void = () => {}
  let release: () => void = () => {}
  const started = new Promise<void>((resolve) => { begin = resolve })
  const preflight = new Promise<void>((resolve) => { release = resolve })
  const actions = createQuotaActions({
    async list() { return [{ id: 'terminal', sessionId: 'verified', idle: true }] },
    async send(_id: string, message: string, signal: AbortSignal, canDispatch?: () => boolean) {
      if (message === RESUME_MESSAGE) {
        begin()
        await preflight
      }
      if (signal.aborted || canDispatch?.() === false) return 'refused'
      sent.push(message)
      return 'accepted'
    }
  }, readQuotaPreferences(warningsOnly), { now: () => time })
  await actions.observe(snapshot([beforeReset(10)]))
  time += 10 * minute
  const resuming = actions.observe(snapshot([beforeReset(310, 5)], 'active', time))
  await started
  const blocked = actions.observe(snapshot([beforeReset(310, 5), { ...weekly(100), resetsAt: null }], 'active', time))
  release()
  await Promise.all([resuming, blocked])
  assert.deepEqual(sent, [COMPACTION_WARNING])
})

test('a new warning does not inherit an expired resume from a prior window', async () => {
  const { actions, messages, setTargets, setTime } = harness(warningsOnly)
  setTargets([{ id: 'known', idle: true, sessionId: 'session' }])
  await actions.observe(snapshot([{ ...weekly(99), resetsAt: start + minute }]))
  setTime(40)
  await actions.observe(snapshot([beforeReset(50)], 'active', start + 40 * minute))
  setTime(50)
  await actions.observe(snapshot([beforeReset(350, 5)], 'active', start + 50 * minute))
  assert.deepEqual(messages, [COMPACTION_WARNING, COMPACTION_WARNING, RESUME_MESSAGE])
})

test('resume waits until every warned window has reset for the original account', async () => {
  const { actions, messages, setTargets, setTime } = harness(warningsOnly)
  setTargets([{ id: 'known', idle: true, sessionId: 'session' }])
  const week = { ...weekly(98), resetsAt: start + 20 * minute }
  await actions.observe(snapshot([beforeReset(10), week]))

  setTime(10)
  await actions.observe(snapshot([beforeReset(310, 3), week], 'active', start + 10 * minute))
  assert.deepEqual(messages, [COMPACTION_WARNING])

  setTime(20)
  const recovered = [beforeReset(310, 3), weekly(5)]
  await actions.observe(snapshot(recovered, 'other-account', start + 20 * minute))
  assert.deepEqual(messages, [COMPACTION_WARNING])
  await actions.observe(snapshot(recovered, 'active', start + 20 * minute))
  assert.deepEqual(messages, [COMPACTION_WARNING, RESUME_MESSAGE])
})

test('resume retries a known refusal but not a delivery with an unknown outcome', async () => {
  const { actions, messages, setTargets, setTime, setDelivery } = harness(warningsOnly)
  setTargets([{ id: 'known', idle: true, sessionId: 'session' }])
  setDelivery('held')
  await actions.observe(snapshot([beforeReset(10)]))
  setTime(10)
  const recovered = snapshot([beforeReset(310, 5)], 'active', start + 10 * minute)
  setDelivery('refused')
  await actions.observe(recovered)
  setDelivery('unknown')
  await actions.observe(recovered)
  await actions.observe(recovered)
  assert.deepEqual(messages, [COMPACTION_WARNING, RESUME_MESSAGE, RESUME_MESSAGE])
})

test('replacement settings do not warn twice for an unchanged reset', async () => {
  const journal: WarningJournal = new Map()
  let now = start
  const sent: string[] = []
  function worker(profile: string) {
    return createQuotaActions({
      async list() { return [{ id: 'first-terminal', idle: true }] },
      async send(_id, message) { sent.push(message); return 'accepted' }
    }, readQuotaPreferences(prefs), { journal, profile, now: () => now })
  }
  const state = snapshot([beforeReset(60), weekly(94)])
  const old = worker('profile-one')
  await old.observe(state)
  await old.cancel()
  now += 10 * minute
  const replacement = worker('profile-one')
  await replacement.observe(state)
  assert.deepEqual(sent, [keepAliveAt(60)])
  await worker('profile-two').observe(state)
  assert.deepEqual(sent, [keepAliveAt(60), keepAliveAt(60)])
})

test('an in-flight list cannot dispatch after account selection or disposal', async () => {
  let listStarted: () => void = () => {}
  let releaseList: () => void = () => {}
  const started = new Promise<void>((resolve) => { listStarted = resolve })
  const released = new Promise<void>((resolve) => { releaseList = resolve })
  let sends = 0
  const actions = createQuotaActions({
    async list() {
      listStarted()
      await released
      return [{ id: 'first-terminal', idle: true }]
    },
    async send() { sends++; return 'accepted' }
  }, readQuotaPreferences(prefs), { now: () => start })
  const first = actions.observe(snapshot([beforeReset(60), weekly(94)]))
  await started
  const cancelled = actions.cancel()
  releaseList()
  await Promise.all([first, cancelled])
  assert.equal(sends, 0)
})
