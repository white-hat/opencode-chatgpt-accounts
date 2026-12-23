# OpenCode ChatGPT Accounts

An Orca plugin for OpenCode V2’s connected ChatGPT subscriptions. No Orca or OpenCode source changes are required.

- The status bar shows the active account’s usage, for example `OC 5h 18% · 7d 30%` (percent **used**).
- Click the indicator to open the account panel. It shows every connected ChatGPT account, quota windows, and reset times. The active account is highlighted and listed first.
- Press **Switch to …** to activate another account through OpenCode’s credential API. The plugin verifies activation before updating the current account.
- Usage refreshes on startup and every two minutes by default. **Refresh** fetches it immediately.
- Open **Preferences** with the gear in the Accounts panel to opt into compaction warnings and session keep-alives.

## Install

Requires Orca **1.4.248 or newer**, OpenCode **V2**, and an existing ChatGPT sign-in in OpenCode. Both CLIs must be on Orca’s `PATH`, or configured below. The packaged `dist/worker.mjs` is included; installation needs no dependency installation or build.

```sh
orca plugin install . --json
```

Run from a clean copy of this repository, without `node_modules` or `.orca`. On Linux, use `orca-ide` instead of `orca` (the latter may be the GNOME screen reader). On Windows, use `orca.exe`.

Orca will ask for approval. Review the returned grants and repeat the exact command with its `--approve` fingerprint if you agree. This plugin runs a **trusted Node worker with your user account’s machine access**, invokes the OpenCode and Orca CLIs, reads OpenCode’s OAuth credentials to request usage, and can activate a connected ChatGPT account. Its only declared host capability is access to its own settings.

After approval, the usage indicator appears automatically. The panel is also available in Orca’s right sidebar or through **OpenCode: ChatGPT accounts** in the command palette.

If you previously installed the plugin from the Orca checkout, run the install command above from this repository to set the new source folder. For subsequent changes to that folder, run `orca plugin update local.opencode-chatgpt-accounts --json`.

## Settings

Open this plugin’s settings in Orca:

| Setting                                 | Purpose                                                                                                                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refresh usage automatically             | Pause startup and periodic display refreshes; manual Refresh still works. An active keep-alive sequence still verifies quota before a ping. Snapshots are held in memory only.       |
| Refresh interval                        | Seconds between automatic refreshes, from 60 to 3600; default 120.                                                                                                                      |
| OpenCode executable                     | Executable name or absolute path, with no arguments. Set to `opencode2` if that is your V2 command.                                                                                     |
| Orca executable                         | Opens the panel from the status bar and delivers enabled chat prompts. Empty selects `orca` on macOS, `orca.exe` on Windows, or `orca-ide` on Linux.                                   |
| Qualified plugin key                    | Normally discovered using `orca plugin list`. Set the installed `publisher.opencode-chatgpt-accounts` key if several publishers’ copies coexist.                                        |
| OpenCode XDG_DATA_HOME / XDG_STATE_HOME | Optional absolute paths for a custom or Orca-managed OpenCode profile. Set both to the same profile’s corresponding paths. A custom state path uses OpenCode’s `--standalone` API mode. |

Settings changes take effect without restarting Orca. By default this plugin uses OpenCode’s normal local profile; **it does not automatically follow Orca’s managed-profile selector**. Switching a ChatGPT credential within that profile is separate from changing Orca-managed profiles.

### Quota prompts

Both options default to off. Enable **Compaction warnings** and set a threshold from **90–99% used** (default **95%**). Fresh 5-hour and weekly quota can trigger a warning once per chat, account, and window reset during the plugin worker's lifetime. The message asks the agent to finish and compact; the plugin never compacts a session, changes OpenCode configuration, or activates an account to send a prompt.

**Session keep-alive** also requires warnings to be enabled. When the 5-hour window meets the usage threshold and resets in **less than** the configured **1–99 minutes** (default **30**), the plugin can send a STOP warning instead, even if it sent the normal warning earlier. If both windows need a warning at the same time, one STOP covers both. With less than 5% weekly quota remaining, or without current weekly data, the plugin uses the normal warning instead. After Orca accepts STOP, the plugin checks quota and attempts one ping for each eligible idle chat every ten minutes until reset. It skips busy or blocked chats and missed ticks; a switch of account, a settings change, or loss of eligibility stops the sequence.

Orca's agent list does not expose a chat's OpenCode profile or ChatGPT account. Prompts can therefore reach any addressable **local OpenCode Chat** session (`opencode` or `opencode2`), even one using a different profile or provider. Terminal agents, other agents, and remote hosts are out of scope. On older Orca without `agent list` and `agent send`, usage and account switching still work but chat prompts may not be delivered.

Keep-alives are ordinary chat turns. They may consume quota, be rejected, receive a reply, or fail to keep the KV cache hot. Orca acceptance does not prove a model turn or reply. Orca has no atomic idle-only send: if a chat starts working between the status check and the send, a ping may still queue. The plugin stops that sequence if the ping queues or admission is unknown; it never steers a turn.

## Boundaries and security

- Switching changes the active credential in the selected OpenCode profile, not just this panel. OpenCode decides how subsequent provider requests use it; an already-running request is not restarted.
- Only OpenAI OAuth credentials created by OpenCode’s ChatGPT browser, headless, or token-sharing methods are listed. This is separate from OpenCode Go usage and Codex CLI accounts.
- Credentials stay in OpenCode’s storage. Access tokens are used only by the worker and are never included in panel responses, status-bar text, or logs. Account labels, IDs, and quota snapshots are held in memory only; this plugin does not persist credentials or account data.
- Expired credentials show an instruction to use that account in OpenCode to refresh its sign-in. The plugin does not refresh OAuth tokens or rewrite credential files itself.
- Usage uses ChatGPT’s unofficial `backend-api/wham/usage` endpoint. It may change or be unavailable. A failed quota request does not prevent account switching. Network errors never fall back to a fabricated zero-percent quota.
- The worker connects directly over HTTPS. It does not inherit Orca’s application proxy settings or arbitrary shell environment overrides.
- This is a desktop status-bar plugin for the host running its worker, not a remote-owner/mobile extension to Orca’s built-in usage roster. Selecting a remote workspace does not redirect it to that workspace’s OpenCode accounts.
- No repository or Git worktree is required to use the panel; folder workspaces work too.

## Develop

Development requires Node.js 22 or later and npm. The worker bundle includes Orca’s cross-platform process launcher from `vendor/orca-process-host/`, so installed copies have no runtime npm dependencies. Rebuild and commit `dist/worker.mjs` when changing worker code.

```sh
npm ci
orca plugin types . --json
npm run build
npm run build:check
orca plugin test . --json
orca plugin check . --json
npm run typecheck
```

`build.mjs` rejects bundles with non-Node runtime imports. Plugin types are generated into the ignored `.orca/types` directory. Use `orca plugin dev load .` for a development checkout with generated types and dependencies; Orca's regular installer includes untracked files and rejects symlinks. Panel check scenarios use paused refresh and mocked worker responses; they do not read real OpenCode credentials or switch real accounts.
