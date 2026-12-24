# OpenCode ChatGPT Accounts

An Orca plugin for OpenCode V2’s connected ChatGPT subscriptions. No Orca or OpenCode source changes are required.

- The status bar shows the active account’s usage, for example `OC 5h 18% · 7d 30%` (percent **used**).
- Click the indicator to open the account panel. It shows every connected ChatGPT account, quota windows, and reset times. The active account is highlighted and listed first.
- Press **Switch to …** to activate another account through OpenCode’s credential API. The plugin verifies activation before updating the current account.
- Usage refreshes on startup and every two minutes by default. **Refresh** fetches it immediately.
- Open **Preferences** with the gear in the Accounts panel to opt into compaction warnings and session keep-alives.

## Install

Requires Orca **1.4.248 or newer**, OpenCode **V2**, and an existing ChatGPT sign-in in OpenCode. Both CLIs must be on Orca’s `PATH`, or set by absolute path in the plugin’s settings. Git releases include `dist/worker.mjs`; you don’t need npm or a build to install.

```sh
orca plugin install white-hat/opencode-chatgpt-accounts@v0.1.2 --json
```

On Linux, use `orca-ide` instead of `orca` (the latter may be the GNOME screen reader). On Windows, use `orca.exe`. In Orca, you can also paste the [GitHub release URL](https://github.com/white-hat/opencode-chatgpt-accounts/releases/tag/v0.1.2) into **Settings → Plugins → Add plugin → From a Git URL…**. Orca installs from the release’s Git tag; you don’t need to download or unpack the attached ZIP.

To install from a local checkout instead, run `orca plugin install . --json` from a clean copy without `node_modules` or `.orca`.

Orca will ask for approval. Review the returned grants and repeat the exact command with its `--approve` fingerprint if you agree. This plugin runs a **trusted worker with your user account’s machine access**, invokes the OpenCode and Orca CLIs, reads OpenCode’s OAuth credentials to request usage, and can activate a connected ChatGPT account. Its declared host capabilities let it use its own settings and open and close its dedicated quota sender terminal. It does not type into target terminals.

After approval, the usage indicator appears automatically. The panel is also available in Orca’s right sidebar or through **OpenCode: ChatGPT accounts** in the command palette.

To update a Git install, run `orca plugin update white-hat.opencode-chatgpt-accounts --json`. For a local-folder install, run `orca plugin update local.opencode-chatgpt-accounts --json` to re-copy the original folder. If you move from a local install to the Git release, disable the local copy to avoid duplicate indicators.

## Settings

Open this plugin’s settings in Orca:

| Setting                                 | Purpose                                                                                                                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refresh usage automatically             | Fetch usage on startup and periodically. When paused, manual Refresh and checks for pending quota resumes still work. Snapshots are held in memory only.                              |
| Refresh interval                        | Seconds between automatic refreshes, from 60 to 3600; default 120.                                                                                                                      |
| OpenCode executable                     | Executable name or absolute path, with no arguments. Set to `opencode2` if that is your V2 command.                                                                                     |
| Orca executable                         | Opens the panel from the status bar and delivers enabled terminal mail. Empty selects `orca` on macOS, `orca.exe` on Windows, or `orca-ide` on Linux.                                  |
| Qualified plugin key                    | Normally discovered using `orca plugin list`. Set the installed `publisher.opencode-chatgpt-accounts` key if several publishers’ copies coexist.                                        |
| OpenCode XDG_DATA_HOME / XDG_STATE_HOME | Optional absolute paths for a custom or Orca-managed OpenCode profile. Set both to the same profile’s corresponding paths. A custom state path uses OpenCode’s `--standalone` API mode. |

Settings changes take effect without restarting Orca. By default this plugin uses OpenCode’s normal local profile; **it does not automatically follow Orca’s managed-profile selector**. Switching a ChatGPT credential within that profile is separate from changing Orca-managed profiles.

### Quota prompts

Both options default to off. Enable **Compaction warnings** and set a threshold from **90–99% used** (default **95%**). Fresh 5-hour and weekly quota can trigger a warning once per live terminal session, account, and window reset during the plugin worker's lifetime. The warning gives the agent the exact OpenCode command to queue compaction for its own session before continuing. Compaction reduces context size; it does not reset quota. The plugin never compacts a session, changes OpenCode configuration, or activates an account to send mail.

**Session keep-alive** changes the warning text, not the delivery schedule. When a new warning is due for the 5-hour window, it resets in **less than** the configured **1–99 minutes** (default **30**), and at least 5% of the weekly quota remains, the warning can ask the agent to send keep-alive messages every 10 minutes until the stated reset time. The plugin sends one message per eligible session, with the same text across the fan-out. It sends no follow-up pings and does not replace a warning it already sent for that session and window. If current weekly data is unavailable, the plugin uses the normal warning.

Once fresh usage confirms the warned windows have reset, the plugin sends one **Resume** message to each original session that Orca accepted or queued a warning for. The message asks the agent to stop any keep-alives and continue work. At delivery, the original account and profile must be active, usage must be below the warning threshold, and Orca must still report the same live session. Pending resumes are still checked if you pause polling or turn off new warnings. The plugin stops retrying 30 minutes after the relevant reset.

Open **Quota history** in the Accounts panel to see the latest 100 compaction, keep-alive, and resume messages by session, with their time and Orca delivery status. History and pending resumes survive settings changes but stay in memory and disappear when the plugin worker restarts.

Only **live local Orca terminals currently running OpenCode** (`opencode` or `opencode2`) receive mail. No Orca Chat, other agents, or remote hosts are targeted. Orca's terminal status does not expose each terminal's profile or ChatGPT account, so mail can reach a local OpenCode terminal using a different profile or provider.

Delivery uses Orca terminal mail, not keystrokes or OpenCode's prompt API. On the first qualifying usage check with live targets, the worker opens one **OpenCode quota sender** terminal. It uses that terminal's own sender identity over a private local connection. Closing the sender stops delivery until the worker restarts. Sender support currently requires macOS or Linux, `node` (22+) on that terminal's PATH, and an Orca build with the verified terminal metadata and mail routes (tested against 1.4.321). Usage and account switching do not depend on the sender.

Orca can hold mail while an agent is busy. Acceptance does not prove the agent read the message, can schedule keep-alives, or will follow the requested cadence. Keep-alives may consume quota or fail to preserve the KV cache. The plugin never interrupts or steers a turn.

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
orca plugin types . --json
npm run build
npm run build:check
orca plugin test . --json
orca plugin check . --json
npm run typecheck
```

`build.mjs` rejects bundles with non-Node runtime imports. Plugin types are generated into the ignored `.orca/types` directory. Use `orca plugin dev load .` for a development checkout with generated types and dependencies; Orca's regular installer includes untracked files and rejects symlinks.

With the Orca window minimized, run `orca plugin shot . --scenario accounts --width 440` to capture the panel using sample accounts. This scenario pauses refresh and mocks worker responses; it does not read real OpenCode credentials or switch real accounts.

CI validates the Git archive and runs the mock tests and panel scenarios on the minimum supported Orca CLI and a newer release. The newer CLI also generates the types for type-checking. `npm run build:check` fails if a fresh bundle differs from the committed worker and leaves the existing file untouched.

### Release

Update the version in `orca-plugin.json` and `package.json`, both root versions in `package-lock.json`, and the install example and release link above. Commit the verified worker, then push the release commit and its `v<version>` tag to GitHub. The [Release workflow](.github/workflows/release.yml) runs CI on the tagged commit, checks that the tag matches the package versions, and publishes a GitHub Release with `opencode-chatgpt-accounts-v<version>.zip`. The ZIP contains only tracked files from the tagged commit, including the bundled worker.

Don’t move or reuse a published version tag. Publish fixes under a new version instead. Add the `orca-plugin` GitHub topic if you want the repository listed in Orca’s plugin directory.
