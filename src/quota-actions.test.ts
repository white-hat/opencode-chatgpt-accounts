import { assert, test } from 'orca/testing'
import {
  COMPACTION_WARNING, KEEP_ALIVE, STOP_WARNING, createQuotaActions, type WarningJournal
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

function snapshot(windows: UsageWindow[], id = 'active'): AccountsState {
  return {
    updatedAt: start, error: null, activeAccountId: id,
    accounts: [
      { id, label: 'Active', active: true, windows, error: null },
      { id: 'other', label: 'Inactive', active: false, windows: [weekly(100)], error: null }
    ]
  }
}

function harness(settings: Record<string, unknown> = prefs) {
  let now = start
  let chats = [{ id: 'active-chat', idle: true }]
  let listCalls = 0
  let listFailure = false
  let delivery: 'submitted' | 'queued' | 'unknown' | 'refused' = 'submitted'
  const messages: string[] = []
  const actions = createQuotaActions({
    async list() {
      listCalls++
      if (listFailure) throw new Error('agent list not supported')
      return chats
    },
    async send(_id, text) {
      messages.push(text)
      return delivery
    }
  }, readQuotaPreferences(settings), { now: () => now })
  return {
    actions, messages, setTime: (minutes: number, ms = 0) => { now = start + minutes * minute + ms },
    setChats: (next: typeof chats) => { chats = next },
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

test('warnings dedupe across concurrent refreshes per chat, account and reset; later STOP is strictly near reset', async () => {
  const { actions, messages, setTime, setChats } = harness()
  const usage = snapshot([beforeReset(90), weekly(94)])
  await Promise.all([actions.observe(usage), actions.observe(usage)])
  assert.deepEqual(messages, [COMPACTION_WARNING])
  setTime(0, 1)
  await actions.observe(usage)
  await actions.observe(usage)
  assert.deepEqual(messages, [COMPACTION_WARNING, STOP_WARNING])
  setChats([{ id: 'new-chat', idle: true }])
  await actions.observe(usage)
  assert.deepEqual(messages.slice(2), [STOP_WARNING])
  await actions.observe(snapshot([beforeReset(91), weekly(94)], 'switched'))
  await actions.observe(snapshot([beforeReset(92), weekly(94)], 'switched'))
  assert.deepEqual(messages.slice(3), [COMPACTION_WARNING, COMPACTION_WARNING])
})

test('weekly used strictly over 95 or unavailable prevents STOP; exactly 95 does not', async () => {
  for (const windows of [
    [], [weekly(95.01)], [{ ...weekly(), resetsAt: start }], [{ ...weekly(), resetsAt: null }]
  ]) {
    const { actions, messages } = harness()
    await actions.observe(snapshot([beforeReset(20), ...windows]))
    assert.deepEqual(messages, [COMPACTION_WARNING])
    assert.equal(actions.nextCheck(), null)
  }
  const { actions, messages } = harness()
  await actions.observe(snapshot([beforeReset(20), weekly()]))
  assert.deepEqual(messages, [STOP_WARNING])
  assert.equal(actions.nextCheck(), start + 10 * minute)
})

test('keep-alives skip busy ticks without catching up and stop at reset or lost eligibility', async () => {
  const { actions, messages, setTime, setChats } = harness()
  const usage = snapshot([beforeReset(50), weekly(94)])
  await actions.observe(usage)
  setTime(9, 59_999)
  await actions.observe(usage)
  assert.deepEqual(messages, [STOP_WARNING])
  setChats([{ id: 'active-chat', idle: false }])
  setTime(10)
  await actions.observe(usage)
  setChats([{ id: 'active-chat', idle: true }])
  setTime(11)
  await actions.observe(usage)
  assert.deepEqual(messages, [STOP_WARNING])
  setTime(20)
  await actions.observe(usage)
  await actions.observe(usage)
  assert.deepEqual(messages, [STOP_WARNING, KEEP_ALIVE])
  setTime(43)
  await actions.observe(usage)
  assert.deepEqual(messages, [STOP_WARNING, KEEP_ALIVE])
  setTime(50)
  await actions.observe(usage)
  assert.equal(actions.nextCheck(), null)

  const revoked = harness()
  await revoked.actions.observe(usage)
  await revoked.actions.observe({ ...usage, error: 'roster failed' })
  revoked.setTime(10)
  await revoked.actions.observe(usage)
  assert.deepEqual(revoked.messages, [STOP_WARNING])
  assert.equal(revoked.actions.nextCheck(), null)
})

test('stops a sequence on disappearance, a queued ping, account/settings cancellation, or unknown STOP admission', async () => {
  const usage = snapshot([beforeReset(60), weekly(94)])
  const absent = harness()
  await absent.actions.observe(usage)
  absent.setChats([])
  absent.setTime(10)
  await absent.actions.observe(usage)
  assert.equal(absent.actions.nextCheck(), null)

  const queued = harness()
  await queued.actions.observe(usage)
  queued.setDelivery('queued')
  queued.setTime(10)
  await queued.actions.observe(usage)
  queued.setTime(20)
  await queued.actions.observe(usage)
  assert.deepEqual(queued.messages, [STOP_WARNING, KEEP_ALIVE])

  const cancelled = harness()
  await cancelled.actions.observe(usage)
  await cancelled.actions.observe(snapshot([], 'replacement'))
  cancelled.setTime(10)
  await cancelled.actions.observe(usage)
  assert.deepEqual(cancelled.messages, [STOP_WARNING])
  await cancelled.actions.cancel()
  assert.equal(cancelled.actions.nextCheck(), null)

  const unknown = harness()
  unknown.setDelivery('unknown')
  await unknown.actions.observe(usage)
  await unknown.actions.observe(usage)
  assert.deepEqual(unknown.messages, [STOP_WARNING])
  assert.equal(unknown.actions.nextCheck(), null)
})

test('older Orca without agent list support has no side effects', async () => {
  const { actions, messages, failList } = harness()
  failList()
  await actions.observe(snapshot([beforeReset(60), weekly(94)]))
  assert.deepEqual(messages, [])
  assert.equal(actions.nextCheck(), null)
})

test('fresh weekly usage at exactly 95% does not interrupt an eligible STOP awaiting admission', async () => {
  let announceSend: () => void = () => {}
  let completeSend: () => void = () => {}
  const messages: string[] = []
  const sent = new Promise<void>((resolve) => { announceSend = resolve })
  const admitted = new Promise<void>((resolve) => { completeSend = resolve })
  const actions = createQuotaActions({
    async list() { return [{ id: 'first-chat', idle: true }] },
    async send(_id, text, signal) {
      messages.push(text)
      announceSend()
      await admitted
      return signal.aborted ? 'unknown' : 'submitted'
    }
  }, readQuotaPreferences(prefs), { now: () => start })
  const state = snapshot([beforeReset(60), weekly(94)])
  const first = actions.observe(state)
  await sent
  const second = actions.observe(snapshot([beforeReset(60), weekly(95)]))
  completeSend()
  await Promise.all([first, second])
  assert.equal(actions.nextCheck(), start + 10 * minute)
  assert.deepEqual(messages, [STOP_WARNING, COMPACTION_WARNING])
})

test('one STOP covers both quota windows when both cross threshold together', async () => {
  const { actions, messages, setTime } = harness()
  const usage = snapshot([beforeReset(20), weekly(95)])
  await actions.observe(usage)
  setTime(20)
  await actions.observe(usage)
  assert.deepEqual(messages, [STOP_WARNING])
})

test('skips a late wake rather than catching up a missed slot', async () => {
  const { actions, messages, setTime } = harness()
  const usage = snapshot([beforeReset(55), weekly(94)])
  await actions.observe(usage)
  setTime(12)
  await actions.observe(usage)
  assert.deepEqual(messages, [STOP_WARNING])
  assert.equal(actions.nextCheck(), start + 20 * minute)
  setTime(20)
  await actions.observe(usage)
  assert.deepEqual(messages, [STOP_WARNING, KEEP_ALIVE])
})

test('replacement settings cancel the old sequence but do not warn twice for an unchanged reset', async () => {
  const journal: WarningJournal = new Map()
  let now = start
  const sent: string[] = []
  function worker(profile: string) {
    return createQuotaActions({
      async list() { return [{ id: 'first-chat', idle: true }] },
      async send(_id, message) { sent.push(message); return 'submitted' }
    }, readQuotaPreferences(prefs), { journal, profile, now: () => now })
  }
  const state = snapshot([beforeReset(60), weekly(94)])
  const old = worker('profile-one')
  await old.observe(state)
  await old.cancel()
  assert.equal(old.nextCheck(), null)
  now += 10 * minute
  const replacement = worker('profile-one')
  await replacement.observe(state)
  assert.equal(replacement.nextCheck(), null)
  assert.deepEqual(sent, [STOP_WARNING])
  await worker('profile-two').observe(state)
  assert.deepEqual(sent, [STOP_WARNING, STOP_WARNING])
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
      return [{ id: 'first-chat', idle: true }]
    },
    async send() { sends++; return 'submitted' }
  }, readQuotaPreferences(prefs), { now: () => start })
  const first = actions.observe(snapshot([beforeReset(60), weekly(94)]))
  await started
  const cancelled = actions.cancel()
  releaseList()
  await Promise.all([first, cancelled])
  assert.equal(sends, 0)
})
