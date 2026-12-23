import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { AccountsState } from './protocol'

test('preferences expose labeled dependent controls and persist an integer threshold and interval', async () => {
  const host = mockHost({
    capabilities: ['settings:own'],
    requests: {
      'accounts.get': () => ({ accounts: [], activeAccountId: null, updatedAt: null, error: null })
    }
  })
  const view = await mount(panel, { host })
  const warning = { label: 'Compaction warnings' }
  const threshold = { label: 'Warning threshold (% used)' }
  const keepAlive = { label: 'Session keep-alive' }
  const interval = { label: 'Keep-alive when reset is less than (minutes)' }
  try {
    assert.equal(view.find(warning), null)
    await view.press({ label: 'Open preferences' })
    assert.equal(view.find(warning)?.props.checked, false)
    assert.equal(view.find(threshold)?.props.value, 95)
    assert.equal(view.find(keepAlive)?.props.disabled, true)
    assert.equal(view.find(interval), null)

    await view.toggle(warning)
    await view.slide(threshold, 97)
    await view.toggle(keepAlive)
    assert.equal(view.find(interval)?.props.value, 30)
    await view.slide(interval, 41)
    await view.press({ text: 'Save preferences' })
    assert.deepEqual(host.data().settings, {
      compactionWarnings: true,
      warningThresholdPercent: 97,
      sessionKeepAlive: true,
      keepAliveMinutes: 41
    })
    await view.press({ label: 'Close preferences' })
    await view.press({ label: 'Open preferences' })
    assert.equal(view.find(interval)?.props.value, 41)
    await view.toggle(warning)
    assert.equal(view.find(keepAlive)?.props.disabled, true)
    assert.equal(view.find(interval), null)
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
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

test('applies tighter near-reset limits before loosening the usage threshold', async () => {
  const host = mockHost({
    capabilities: ['settings:own'],
    requests: {
      'accounts.get': () => ({ accounts: [], activeAccountId: null, updatedAt: null, error: null })
    },
    settings: {
      compactionWarnings: true, sessionKeepAlive: true, warningThresholdPercent: 99, keepAliveMinutes: 60
    }
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ label: 'Open preferences' })
    await view.slide({ label: 'Warning threshold (% used)' }, 95)
    await view.slide({ label: 'Keep-alive when reset is less than (minutes)' }, 30)
    await view.press({ text: 'Save preferences' })
    assert.deepEqual(host.callsOf('settings.set'), [
      { key: 'keepAliveMinutes', value: 30 },
      { key: 'warningThresholdPercent', value: 95 }
    ])
  } finally {
    await view.unmount()
  }
})

test('a retry reconciles preferences successfully written before a partial save error', async () => {
  const persisted = { compactionWarnings: true, warningThresholdPercent: 95 }
  let refuseThreshold = true
  const host = mockHost({
    capabilities: ['settings:own'],
    requests: {
      'accounts.get': () => ({ accounts: [], activeAccountId: null, updatedAt: null, error: null })
    },
    settings: { ...persisted },
    results: {
      'settings.set': ({ key, value }: { key: string; value: unknown }) => {
        if (key === 'compactionWarnings' && typeof value === 'boolean') {
          persisted.compactionWarnings = value
        } else if (key === 'warningThresholdPercent' && typeof value === 'number') {
          if (refuseThreshold) throw hostError('action_failed')
          persisted.warningThresholdPercent = value
        }
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  try {
    const warning = { label: 'Compaction warnings' }
    await view.press({ label: 'Open preferences' })
    await view.toggle(warning)
    await view.slide({ label: 'Warning threshold (% used)' }, 94)
    await view.press({ text: 'Save preferences' })
    assert.equal(persisted.compactionWarnings, false)
    assert.ok(view.find({ text: 'Unable to load or save preferences.' }))

    refuseThreshold = false
    await view.toggle(warning)
    await view.press({ text: 'Save preferences' })
    assert.deepEqual(persisted, { compactionWarnings: true, warningThresholdPercent: 94 })
    assert.equal(view.find({ text: 'Unable to load or save preferences.' }), null)
  } finally {
    await view.unmount()
  }
})
