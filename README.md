# OpenCode ChatGPT Accounts

An Orca plugin for OpenCode V2’s connected ChatGPT subscriptions. No Orca or OpenCode source changes are required.

- The status bar shows the active account’s usage, for example `OC 5h 18% · 7d 30%` (percent **used**).
- Click the indicator to open the account panel. It shows every connected ChatGPT account, quota windows, and reset times. The active account is highlighted and listed first.
- Press **Switch to …** to activate another account through OpenCode’s credential API. The plugin verifies activation before updating the current account.
- Usage refreshes on startup and every two minutes by default. **Refresh** fetches it immediately.
- Open **Preferences** with the gear in the Accounts panel to opt into automatic compaction near the ChatGPT usage limit.

## Install

Requires Orca **1.4.248 or newer**, OpenCode **V2**, and an existing ChatGPT sign-in in OpenCode. Both CLIs must be on Orca’s `PATH`, or set by absolute path in the plugin’s settings. Git releases include `dist/worker.mjs`; you don’t need npm or a build to install.

```sh
orca plugin install white-hat/opencode-chatgpt-accounts@v0.2.0 --json
```

On Linux, use `orca-ide` instead of `orca` (the latter may be the GNOME screen reader). On Windows, use `orca.exe`. In Orca, you can also paste the [GitHub release URL](https://github.com/white-hat/opencode-chatgpt-accounts/releases/tag/v0.2.0) into **Settings → Plugins → Add plugin → From a Git URL…**. Orca installs from the release’s Git tag; you don’t need to download or unpack the attached ZIP.

To install from a local checkout instead, run `orca plugin install . --json` from a clean copy without `node_modules` or `.orca`.

Orca will ask for approval. Review the returned grants and repeat the exact command with its `--approve` fingerprint if you agree. This plugin runs a **trusted worker with your user account’s machine access**, invokes the OpenCode and Orca CLIs, reads OpenCode’s OAuth credentials to request usage, and can activate a connected ChatGPT account. Its host capabilities let it read workspace and agent state and manage its own settings.

After approval, the usage indicator appears automatically. The panel is also available in Orca’s right sidebar or through **OpenCode: ChatGPT accounts** in the command palette.

To update a Git install, run `orca plugin update white-hat.opencode-chatgpt-accounts --json`. For a local-folder install, run `orca plugin update local.opencode-chatgpt-accounts --json` to re-copy the original folder. If you move from a local install to the Git release, disable the local copy to avoid duplicate indicators.

## Settings

Open this plugin’s settings in Orca:

| Setting                                 | Purpose                                                                                                                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refresh usage automatically             | Fetch usage on startup and periodically. When paused, manual Refresh and account switching still fetch usage. Snapshots are held in memory only.                                      |
| Refresh interval                        | Seconds between automatic refreshes, from 60 to 3600; default 120.                                                                                                                      |
| OpenCode executable                     | Executable name or absolute path, with no arguments. Set to `opencode2` if that is your V2 command.                                                                                     |
| Orca executable                         | Opens the panel from the status bar and checks which terminals are live. Empty selects `orca` on macOS, `orca.exe` on Windows, or `orca-ide` on Linux.                                 |
| Qualified plugin key                    | Normally discovered using `orca plugin list`. Set the installed `publisher.opencode-chatgpt-accounts` key if several publishers’ copies coexist.                                        |
| OpenCode XDG_DATA_HOME / XDG_STATE_HOME | Optional absolute paths for a custom or Orca-managed OpenCode profile. Set both to the same profile’s corresponding paths. A custom state path uses OpenCode’s `--standalone` API mode. |

Settings changes take effect without restarting Orca. By default this plugin uses OpenCode’s normal local profile; **it does not automatically follow Orca’s managed-profile selector**. Switching a ChatGPT credential within that profile is separate from changing Orca-managed profiles.

### Automatic compaction

Enable **Automatic compaction** and set a quota threshold from **90–99% used** (default **95%**). The setting defaults to off, even if you enabled compaction warnings in an earlier version. On a fresh 5-hour or weekly usage check at or above that threshold, the plugin requests compaction through OpenCode’s API. It makes one attempt per session, account, and quota window during the worker’s lifetime, combining simultaneous windows into one request.

Both busy and idle OpenCode agents qualify if Orca reports a live local terminal and a native session ID. The plugin checks that the latest assistant step used the ChatGPT credential whose quota triggered the request. If OpenCode reports an active turn, the plugin also checks that the shared service owns it. It skips agents waiting for input, Orca Chat, remote terminals, and sessions where it detects a staged undo. Avoid staging an undo while a compaction request is going out: OpenCode can commit the undo as part of admitting compaction.

This feature needs Orca host API 1.10 (available in Orca 1.4.321) and the default local shared service in OpenCode 2.6 or newer. Usage and account switching still work on older Orca versions and when you set custom XDG paths. Leave automatic compaction off for OpenCode terminals launched with `--standalone`; Orca doesn’t expose which server owns those terminals.

Open **Compaction history** to see the last 100 attempts and notices about incomplete discovery. Orca may return only the newest 50 agent statuses per workspace. **Queued** means OpenCode accepted the request, not that the summary finished. OpenCode prioritizes compaction over pending prompts at the next safe point. It may fail if quota runs out, and it uses the credential active at execution if you switch accounts after it queues. The plugin sends no prompts, mail, or reset messages.

## Boundaries and security

- Switching changes the active credential in the selected OpenCode profile, not just this panel. OpenCode decides how subsequent provider requests use it; an already-running request is not restarted.
- The OpenCode CLI returns its credential roster to the trusted worker. The worker filters it locally and shows only OpenAI OAuth credentials from OpenCode’s ChatGPT browser, headless, or token-sharing methods. This is separate from OpenCode Go usage and Codex CLI accounts.
- By default, the worker requests usage as soon as it starts and every two minutes for **all** eligible accounts, not just the active one. Each request sends that account’s OAuth access token as a bearer token, plus its ChatGPT account ID if available, over HTTPS to `chatgpt.com`. Turn off automatic refresh in plugin settings to stop background requests. Manual refresh and switching still fetch usage.
- The plugin does not persist credentials or account snapshots. It does not include access tokens in panel responses, status-bar text, or plugin logs. The panel receives account labels, local credential IDs, and usage data; the status-bar tooltip shows the active account label. Compaction history shows workspace names, terminal titles, and the last 12 characters of session IDs.
- Expired credentials show an instruction to use that account in OpenCode to refresh its sign-in. The plugin does not refresh OAuth tokens or rewrite credential files itself.
- Usage uses ChatGPT’s unofficial `backend-api/wham/usage` endpoint. It may change or be unavailable. A failed quota request does not prevent account switching. Network errors never fall back to a fabricated zero-percent quota.
- The worker connects directly over HTTPS. It does not inherit Orca’s application proxy settings or arbitrary shell environment overrides.
- This is a desktop status-bar plugin for the host running its worker, not a remote-owner/mobile extension to Orca’s built-in usage roster. Selecting a remote workspace does not redirect it to that workspace’s OpenCode accounts.
- No repository or Git worktree is required to use the panel; folder workspaces work too.

## Develop

Development requires Node.js 22 or later and npm. Use Orca 1.4.321 or newer to generate typings. The worker bundle includes [Orca’s cross-platform process launcher](vendor/orca-process-host/README.md), so installed copies have no runtime npm dependencies. Rebuild and commit `dist/worker.mjs` when changing worker code.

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
