import { runProcess } from '../vendor/orca-process-host/run-process'
import type { AccountTransport } from './accounts'

type Settings = Record<string, unknown>
const text = (settings: Settings, key: string, fallback = '') =>
  typeof settings[key] === 'string' && settings[key].trim() ? settings[key].trim() : fallback

export async function command(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<unknown> {
  try {
    const result = await runProcess({
      program,
      args,
      env,
      signal,
      timeoutMs: 15_000,
      maxOutputBytes: 4 * 1024 * 1024,
      killOnOutputLimit: true
    })
    if (result.code !== 0 || result.timedOut || result.outputTruncated || signal?.aborted) {
      throw new Error('Command failed')
    }
    return result.stdout.trim() ? JSON.parse(result.stdout) : null
  } catch {
    throw new Error('Unable to contact the configured CLI. Check the executable path and sign-in.')
  }
}

export function nativeTransport(settings: Settings): AccountTransport {
  const env = { ...process.env }
  const dataHome = text(settings, 'xdgDataHome')
  const stateHome = text(settings, 'xdgStateHome')
  if (dataHome) {
    env.XDG_DATA_HOME = dataHome
  }
  if (stateHome) {
    env.XDG_STATE_HOME = stateHome
  }
  // Match Orca-managed OpenCode profiles without replacing credentials ourselves.
  if (dataHome || stateHome) {
    env.OPENCODE_DB = 'opencode.db'
  }
  return {
    api(method, path, signal) {
      return command(
        text(settings, 'opencodeExecutable', 'opencode'),
        [...(stateHome ? ['--standalone'] : []), 'api', method, path],
        env,
        signal
      )
    },
    async usage(credential, signal) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${credential.access}`,
        'User-Agent': 'codex-cli',
        'OpenAI-Beta': 'codex-1',
        originator: 'Codex Desktop'
      }
      if (credential.accountID) {
        headers['ChatGPT-Account-Id'] = credential.accountID
      }
      const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
        headers,
        redirect: 'error',
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000)
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error('Usage unavailable')
      }
      const reader = response.body?.getReader()
      if (!reader) {
        throw new Error('Usage unavailable')
      }
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            break
          }
          size += value.byteLength
          if (size > 1024 * 1024) {
            throw new Error('Usage response too large')
          }
          chunks.push(value)
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } finally {
        await reader.cancel().catch(() => undefined)
      }
    }
  }
}

export const orcaProgram = (settings: Settings) =>
  text(
    settings,
    'orcaExecutable',
    process.platform === 'linux' ? 'orca-ide' : process.platform === 'win32' ? 'orca.exe' : 'orca'
  )

export function quotaProfile(settings: Settings): string {
  return JSON.stringify([
    text(settings, 'xdgDataHome', process.env.XDG_DATA_HOME),
    text(settings, 'xdgStateHome', process.env.XDG_STATE_HOME)
  ])
}

export async function openAccountsPanel(settings: Settings): Promise<void> {
  const program = orcaProgram(settings)
  let key = text(settings, 'pluginKey')
  if (!key) {
    const result = (await command(program, ['plugin', 'list', '--json'], process.env)) as {
      result?: { plugins?: { pluginKey: string }[] }
    }
    const matches =
      result?.result?.plugins?.filter((plugin) =>
        plugin.pluginKey.endsWith('.opencode-chatgpt-accounts')
      ) ?? []
    if (matches.length !== 1) {
      throw new Error('Set this plugin’s qualified key in its settings to open the account panel.')
    }
    key = matches[0].pluginKey
  }
  const result = (await command(
    program,
    ['plugin', 'open', key, '--panel', 'accounts', '--json'],
    process.env
  )) as { ok?: boolean }
  if (!result?.ok) {
    throw new Error('Unable to open the account panel. Open it from Orca’s right sidebar.')
  }
}
