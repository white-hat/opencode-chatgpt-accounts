# OpenCode ChatGPT Accounts

An Orca plugin for OpenCode V2’s connected ChatGPT subscriptions. No Orca or OpenCode source changes are required.

- The status bar shows the active account’s usage, for example `OC 5h 18% · 7d 30%` (percent **used**).
- Click the indicator to open the account panel. It shows every connected ChatGPT account, quota windows, and reset times. The active account is highlighted and listed first.
- Press **Switch to …** to activate another account through OpenCode’s credential API. The plugin verifies activation before updating the current account.
- Usage refreshes on startup and every two minutes by default. **Refresh** fetches it immediately.

## Install

Requires Orca **1.4.248 or newer**, OpenCode **V2**, and an existing ChatGPT sign-in in OpenCode. Both CLIs must be on Orca’s `PATH`, or set by absolute path in the plugin’s settings. Git releases include `dist/worker.mjs`; you don’t need npm or a build to install.

```sh
orca plugin install white-hat/opencode-chatgpt-accounts@v0.1.0 --json
```

On Linux, use `orca-ide` instead of `orca` (the latter may be the GNOME screen reader). On Windows, use `orca.exe`. To install from a local checkout instead, run `orca plugin install . --json` from a clean copy without `node_modules` or `.orca`.

Orca will ask for approval. Review the returned grants and repeat the exact command with its `--approve` fingerprint if you agree. This plugin runs a **trusted Node worker with your user account’s machine access**, invokes the OpenCode and Orca CLIs, reads OpenCode’s OAuth credentials to request usage, and can activate a connected ChatGPT account. Its only declared host capability is access to its own settings.

After approval, the usage indicator appears automatically. The panel is also available in Orca’s right sidebar or through **OpenCode: ChatGPT accounts** in the command palette.

To update a Git install, run `orca plugin update white-hat.opencode-chatgpt-accounts --json`. For a local-folder install, run `orca plugin update local.opencode-chatgpt-accounts --json` to re-copy the original folder. If you move from a local install to the Git release, disable the local copy to avoid duplicate indicators.

## Settings

Open this plugin’s settings in Orca:

| Setting                                 | Purpose                                                                                                                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refresh usage automatically             | Pause startup/background fetching; manual Refresh still works. Snapshots are held in memory only; a paused worker starts empty after a restart.                                         |
| Refresh interval                        | Seconds between automatic refreshes, from 60 to 3600; default 120.                                                                                                                      |
| OpenCode executable                     | Executable name or absolute path, with no arguments. Set to `opencode2` if that is your V2 command.                                                                                     |
| Orca executable                         | Used when clicking the status-bar indicator. Empty selects `orca` on macOS, `orca.exe` on Windows, or `orca-ide` on Linux. Set an absolute path when needed.                            |
| Qualified plugin key                    | Normally discovered using `orca plugin list`. Set the installed `publisher.opencode-chatgpt-accounts` key if several publishers’ copies coexist.                                        |
| OpenCode XDG_DATA_HOME / XDG_STATE_HOME | Optional absolute paths for a custom or Orca-managed OpenCode profile. Set both to the same profile’s corresponding paths. A custom state path uses OpenCode’s `--standalone` API mode. |

Settings changes take effect without restarting Orca. By default this plugin uses OpenCode’s normal local profile; **it does not automatically follow Orca’s managed-profile selector**. Switching a ChatGPT credential within that profile is separate from changing Orca-managed profiles.

## Boundaries and security

- Switching changes the active credential in the selected OpenCode profile, not just this panel. OpenCode decides how subsequent provider requests use it; an already-running request is not restarted.
- The OpenCode CLI returns its credential roster to the trusted worker. The worker filters it locally and shows only OpenAI OAuth credentials from OpenCode’s ChatGPT browser, headless, or token-sharing methods. This is separate from OpenCode Go usage and Codex CLI accounts.
- By default, the worker requests usage as soon as it starts and every two minutes for **all** eligible accounts, not just the active one. Each request sends that account’s OAuth access token as a bearer token, plus its ChatGPT account ID if available, over HTTPS to `chatgpt.com`. Turn off automatic refresh in plugin settings to stop background requests. Manual refresh and switching still fetch usage.
- The plugin does not persist credentials or account snapshots. It does not include access tokens in panel responses, status-bar text, or plugin logs. The panel receives account labels, local credential IDs, and usage data; the status-bar tooltip shows the active account label.
- Expired credentials show an instruction to use that account in OpenCode to refresh its sign-in. The plugin does not refresh OAuth tokens or rewrite credential files itself.
- Usage uses ChatGPT’s unofficial `backend-api/wham/usage` endpoint. It may change or be unavailable. A failed quota request does not prevent account switching. Network errors never fall back to a fabricated zero-percent quota.
- The worker connects directly over HTTPS. It does not inherit Orca’s application proxy settings or arbitrary shell environment overrides.
- This is a desktop status-bar plugin for the host running its worker, not a remote-owner/mobile extension to Orca’s built-in usage roster. Selecting a remote workspace does not redirect it to that workspace’s OpenCode accounts.
- No repository or Git worktree is required to use the panel; folder workspaces work too.

## Develop

Development requires Node.js 22 or later and npm. Use Orca 1.4.274 or newer to generate typings. The worker bundle includes [Orca’s cross-platform process launcher](vendor/orca-process-host/README.md), so installed copies have no runtime npm dependencies. Rebuild and commit `dist/worker.mjs` when changing worker code.

```sh
npm ci
orca plugin types .
npm run build
npm run build:check
orca plugin test .
orca plugin check .
npm run typecheck
```

`build.mjs` rejects bundles with non-Node runtime imports. Plugin types are generated into the ignored `.orca/types` directory. Use `orca plugin dev load .` for a development checkout with generated types and dependencies; Orca's regular installer includes untracked files and rejects symlinks.

With the Orca window minimized, run `orca plugin shot . --scenario accounts --width 440` to capture the panel using sample accounts. This scenario pauses refresh and mocks worker responses; it does not read real OpenCode credentials or switch real accounts.

CI validates the Git archive and runs the mock tests and panel scenarios on the minimum supported Orca CLI and a newer release. The newer CLI also generates the types for type-checking. `npm run build:check` fails if a fresh bundle differs from the committed worker and leaves the existing file untouched.

For a release, update the version in `orca-plugin.json`, `package.json`, `package-lock.json`, and the install example. Commit the verified worker, tag the commit `v<version>`, and add the `orca-plugin` GitHub topic for directory discovery.
