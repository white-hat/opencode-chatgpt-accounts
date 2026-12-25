import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { AccountsState } from './protocol'

test('compaction history distinguishes queued requests from unconfirmed attempts', async () => {
  const host = mockHost({ requests: {
    'accounts.get': () => ({ accounts: [], activeAccountId: null, updatedAt: null, error: null }),
    'quota.history': () => ({ attempts: [
      { id: 1, session: 'Terminal One', at: 1900000000000, status: 'queued' },
      { id: 2, session: 'Terminal Two', at: 1900000000001, status: 'unconfirmed' }
    ] })
  } })
  const view = await mount(panel, { host })
  try {
    await view.press({ text: 'Compaction history' })
    assert.ok(view.find({ text: 'Terminal One' }))
    assert.ok(view.find({ text: /Queued.*not.*completed/i }))
    assert.ok(view.find({ text: /Unconfirmed/i }))
    assert.equal(view.findAll({ type: 'RelativeTime' }).length, 2)
    await view.press({ text: 'Compaction history' })
    assert.equal(view.find({ text: 'Terminal One' }), null)
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('compaction history shows empty and failed requests', async () => {
  let fail = false
  const host = mockHost({ requests: {
    'accounts.get': () => ({ accounts: [], activeAccountId: null, updatedAt: null, error: null }),
    'quota.history': () => { if (fail) throw hostError('action_failed'); return { attempts: [] } }
  } })
  const view = await mount(panel, { host })
  try {
    await view.press({ text: 'Compaction history' })
    assert.ok(view.find({ text: 'No compaction attempts yet.' }))
    await view.press({ text: 'Compaction history' })
    fail = true
    await view.press({ text: 'Compaction history' })
    assert.ok(view.find({ text: 'Unable to load compaction history.' }))
  } finally { await view.unmount() }
})

test('a live compaction history snapshot wins over an older pending request', async () => {
  let resolve!: (value: { attempts: [] }) => void
  let markStarted!: () => void
  const started = new Promise<void>((done) => { markStarted = done })
  const response = new Promise<{ attempts: [] }>((done) => { resolve = done })
  const host = mockHost({ requests: {
    'accounts.get': () => ({ accounts: [], activeAccountId: null, updatedAt: null, error: null }),
    'quota.history': () => { markStarted(); return response }
  } })
  const view = await mount(panel, { host })
  try {
    const opening = view.press({ text: 'Compaction history' })
    await started
    const rendering = view.rerender()
    await Promise.resolve()
    const loading = view.find({ text: 'Loading compaction history…' })
    const posting = view.post('quota.history.changed', { attempts: [
      { id: 1, session: 'Live session', at: 1900000000000, status: 'queued' }
    ] })
    const renderingLive = view.rerender()
    await Promise.resolve()
    const liveBeforeResponse = view.find({ text: 'Live session' })
    resolve({ attempts: [] })
    await Promise.all([opening, posting, rendering, renderingLive])
    await view.settled()
    assert.ok(loading)
    assert.ok(liveBeforeResponse)
    assert.ok(view.find({ text: 'Live session' }))
    assert.equal(view.find({ text: 'No compaction attempts yet.' }), null)
  } finally { resolve({ attempts: [] }); await view.unmount() }
})

test('automatic compaction is a separate opt-in and preserves the threshold', async () => {
  const host = mockHost({
    capabilities: ['settings:own'],
    requests: { 'accounts.get': () => ({ accounts: [], activeAccountId: null, updatedAt: null, error: null }) },
    settings: { compactionWarnings: true, warningThresholdPercent: 97 }
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ label: 'Open preferences' })
    assert.equal(view.find({ label: 'Automatic compaction' })?.props.checked, false)
    assert.equal(view.find({ label: 'Compaction threshold (% used)' })?.props.value, 97)
    assert.equal(view.find({ label: 'Session keep-alive' }), null)
    await view.slide({ label: 'Compaction threshold (% used)' }, 96)
    await view.toggle({ label: 'Automatic compaction' })
    await view.press({ text: 'Save preferences' })
    assert.deepEqual(host.callsOf('settings.set'), [
      { key: 'warningThresholdPercent', value: 96 },
      { key: 'autoCompaction', value: true }
    ])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('moves the active account to the top after the worker acknowledges a switch', async () => {
  const initial: AccountsState = {
    accounts: [
      { id: 'first-id', label: 'First', active: true, windows: [], error: null },
      { id: 'second-id', label: 'Second', active: false, windows: [], error: null }
    ],
    activeAccountId: 'first-id',
    updatedAt: null,
    error: null
  }
  let selected: string | undefined
  const host = mockHost({
    requests: {
      'accounts.get': () => initial,
      'accounts.select': ({ accountId }) => {
        selected = accountId
        return {
          ...initial,
          activeAccountId: 'second-id',
          accounts: [
            { id: 'first-id', label: 'First', active: false, windows: [], error: null },
            { id: 'second-id', label: 'Second', active: true, windows: [], error: null }
          ]
        }
      }
    }
  })
  const view = await mount(panel, { host })
  const displayedAccounts = () =>
    view.findAll({ type: 'Text', text: /^(First|Second)$/ }).map(({ text }) => text)
  assert.deepEqual(displayedAccounts(), ['First', 'Second'])
  await view.press({ text: 'Switch to Second' })
  assert.deepEqual(displayedAccounts(), ['Second', 'First'])
  assert.equal(selected, 'second-id')
  assert.equal(view.find({ text: 'Switch to Second' }), null)
  assert.ok(view.find({ text: 'Switch to First' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('a retry reconciles preferences successfully written before a partial save error', async () => {
  const persisted = { autoCompaction: true, warningThresholdPercent: 95 }
  let refuseThreshold = true
  const host = mockHost({
    capabilities: ['settings:own'],
    requests: { 'accounts.get': () => ({ accounts: [], activeAccountId: null, updatedAt: null, error: null }) },
    settings: { ...persisted },
    results: {
      'settings.set': ({ key, value }: { key: string; value: unknown }) => {
        if (key === 'autoCompaction' && typeof value === 'boolean') persisted.autoCompaction = value
        if (key === 'warningThresholdPercent' && typeof value === 'number') {
          if (refuseThreshold) throw hostError('action_failed')
          persisted.warningThresholdPercent = value
        }
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  try {
    const toggle = { label: 'Automatic compaction' }
    await view.press({ label: 'Open preferences' })
    await view.toggle(toggle)
    await view.slide({ label: 'Compaction threshold (% used)' }, 94)
    await view.press({ text: 'Save preferences' })
    assert.equal(persisted.autoCompaction, false)
    assert.ok(view.find({ text: 'Unable to load or save preferences.' }))
    refuseThreshold = false
    await view.toggle(toggle)
    await view.press({ text: 'Save preferences' })
    assert.deepEqual(persisted, { autoCompaction: true, warningThresholdPercent: 94 })
    assert.equal(view.find({ text: 'Unable to load or save preferences.' }), null)
  } finally { await view.unmount() }
})
