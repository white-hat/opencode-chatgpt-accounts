// Includes MIT-licensed code from Orca. See LICENSE.

// src/accounts.ts
var object = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
function credentials(response) {
  const data = object(response)?.data;
  if (!Array.isArray(data)) {
    throw new Error("Invalid roster");
  }
  return data.flatMap((item) => {
    const entry = object(item);
    const value = object(entry?.value);
    if (entry?.integrationID !== "openai" || value?.type !== "oauth" || !["chatgpt-browser", "chatgpt-headless", "chatgpt-token-sharing"].includes(
      String(value.methodID)
    )) {
      return [];
    }
    if (typeof entry.id !== "string" || !entry.id || typeof entry.label !== "string" || typeof entry.active !== "boolean") {
      throw new Error("Invalid roster");
    }
    const metadata = object(value.metadata);
    return [
      {
        id: entry.id,
        label: entry.label,
        active: entry.active,
        access: typeof value.access === "string" ? value.access : "",
        expires: typeof value.expires === "number" && Number.isFinite(value.expires) ? value.expires : null,
        accountID: typeof metadata?.accountID === "string" ? metadata.accountID : null
      }
    ];
  });
}
function usageWindows(response) {
  const rateLimit = object(object(response)?.rate_limit);
  if (!rateLimit) {
    throw new Error("Invalid usage");
  }
  const windows = [];
  for (const key of ["primary_window", "secondary_window"]) {
    const raw = rateLimit[key];
    if (raw == null) {
      continue;
    }
    const window = object(raw);
    const percent = window?.used_percent;
    const duration = window?.limit_window_seconds;
    const reset = window?.reset_at;
    if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100 || typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0) {
      throw new Error("Invalid usage");
    }
    const name = duration % 86400 === 0 ? `${duration / 86400}d` : duration % 3600 === 0 ? `${duration / 3600}h` : `${duration}s`;
    windows.push({
      name,
      usedPercent: percent,
      resetsAt: typeof reset === "number" && Number.isFinite(reset) && Number.isFinite(reset * 1e3) ? reset * 1e3 : null
    });
  }
  return windows;
}
function createAccountService(transport) {
  let state = { accounts: [], activeAccountId: null, updatedAt: null, error: null };
  let queue = Promise.resolve();
  const snapshot = () => structuredClone(state);
  const run = (operation) => {
    const result = queue.then(operation);
    queue = result.then(
      () => void 0,
      () => void 0
    );
    return result;
  };
  const list = async (signal) => credentials(await transport.api("get", "/api/credential", signal));
  const publish = async (roster, signal) => {
    const accounts = await Promise.all(
      roster.map(async (credential) => {
        const account = {
          id: credential.id,
          label: credential.label,
          active: credential.active,
          windows: [],
          error: null
        };
        if (!credential.access || credential.expires !== null && credential.expires <= Date.now()) {
          account.error = "Use this account in OpenCode to refresh its sign-in.";
        } else {
          try {
            account.windows = usageWindows(await transport.usage(credential, signal));
          } catch {
            account.error = "Unable to load usage for this account.";
          }
        }
        return account;
      })
    );
    if (!signal?.aborted) {
      state = {
        accounts,
        activeAccountId: accounts.find((account) => account.active)?.id ?? null,
        updatedAt: Date.now(),
        error: null
      };
    }
    return snapshot();
  };
  const refresh = (signal) => run(async () => {
    if (signal?.aborted) {
      return snapshot();
    }
    try {
      return await publish(await list(signal), signal);
    } catch {
      if (!signal?.aborted) {
        state = { ...state, error: "Unable to load ChatGPT accounts." };
      }
      return snapshot();
    }
  });
  const select = (id, signal) => run(async () => {
    if (signal?.aborted) {
      return snapshot();
    }
    try {
      const roster = await list(signal);
      if (signal?.aborted) {
        return snapshot();
      }
      if (!roster.some((credential) => credential.id === id)) {
        state = { ...state, error: "ChatGPT account not found." };
        return snapshot();
      }
      await transport.api("post", `/api/credential/${encodeURIComponent(id)}/activate`, signal);
      if (signal?.aborted) {
        return snapshot();
      }
      const verified = await list(signal);
      if (!verified.some((credential) => credential.id === id && credential.active)) {
        throw new Error("Activation not verified");
      }
      return await publish(verified, signal);
    } catch {
      if (!signal?.aborted) {
        state = { ...state, error: "Unable to activate ChatGPT account." };
      }
      return snapshot();
    }
  });
  return { snapshot, refresh, select };
}

// src/preferences.ts
var preferenceDefaults = {
  compactionWarnings: false,
  warningThresholdPercent: 95,
  sessionKeepAlive: false,
  keepAliveMinutes: 30
};
var thresholdRange = { min: 90, max: 99 };
var minutesRange = { min: 1, max: 99 };
function integer(value, fallback, { min, max }) {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}
function readQuotaPreferences(settings) {
  return {
    compactionWarnings: settings.compactionWarnings === true,
    warningThresholdPercent: integer(
      settings.warningThresholdPercent,
      preferenceDefaults.warningThresholdPercent,
      thresholdRange
    ),
    // Retain the user's preference while warnings are off; the worker requires both.
    sessionKeepAlive: settings.sessionKeepAlive === true,
    keepAliveMinutes: integer(settings.keepAliveMinutes, preferenceDefaults.keepAliveMinutes, minutesRange)
  };
}

// src/quota-actions.ts
var COMPACTION_WARNING = "Finish what you're doing ASAP, you ran out of tokens and compact your session.";
var STOP_WARNING = "STOP what you're doing, you ran out of tokens. Usage limit will be reset soon. Until then, I'll send a keep-alive message every 10 minutes to keep the KV cache hot. Do not respond to those messages.";
var KEEP_ALIVE = "This is a keep-alive message. Don't think, don't respond, ignore it.";
var MINUTE = 6e4;
var PING_INTERVAL = 10 * MINUTE;
var PING_GRACE = MINUTE;
var MAX_WARNINGS = 4096;
var BATCH_SIZE = 4;
function quotaAt(state, preferences, now) {
  if (!preferences.compactionWarnings || state.error || state.updatedAt === null) return null;
  const account = state.accounts.find(({ id, active }) => active && id === state.activeAccountId);
  if (!account || account.error) return null;
  const windows = account.windows.filter(
    (window) => (window.name === "5h" || window.name === "7d") && window.resetsAt !== null && window.resetsAt > now
  );
  const high = windows.filter((window) => window.usedPercent >= preferences.warningThresholdPercent);
  const weekly = windows.find((window) => window.name === "7d");
  const keepAlive = preferences.sessionKeepAlive && weekly && weekly.usedPercent <= 95 ? high.find(
    (window) => window.name === "5h" && window.resetsAt - now < preferences.keepAliveMinutes * MINUTE
  ) : void 0;
  return { account: account.id, high, keepAlive };
}
function createQuotaActions(transport, preferences, {
  now = Date.now,
  profile = "",
  journal = /* @__PURE__ */ new Map()
} = {}) {
  const leases = /* @__PURE__ */ new Map();
  let running;
  let queue = Promise.resolve();
  function reconcile(quota) {
    for (const [id, lease] of leases) {
      if (lease.account !== quota?.account || lease.expires !== quota?.keepAlive?.resetsAt) {
        leases.delete(id);
      }
    }
  }
  function key(chat, quota, window) {
    return JSON.stringify([profile, quota.account, chat.id, window.name, window.resetsAt]);
  }
  function claim(items) {
    if (journal.size + items.filter(({ key: key2 }) => !journal.has(key2)).length > MAX_WARNINGS) return false;
    for (const { key: key2, expires, kind } of items) {
      const entry = journal.get(key2) ?? { expires };
      entry[kind] = true;
      journal.set(key2, entry);
    }
    return true;
  }
  async function send(id, text2, signal) {
    try {
      return await transport.send(id, text2, signal);
    } catch {
      return "unknown";
    }
  }
  async function list(signal) {
    try {
      return await transport.list(signal);
    } catch {
      return null;
    }
  }
  async function scan(job) {
    const { signal } = job.controller;
    const eligibility = () => quotaAt(job.state, preferences, now());
    if (signal.aborted || !eligibility()?.high.length) return;
    for (const [item, entry] of journal) {
      if (entry.expires <= now()) journal.delete(item);
    }
    const rows = await list(signal);
    if (signal.aborted) return;
    const visible = new Set(rows?.map(({ id }) => id));
    const due = [];
    for (const [id, lease] of leases) {
      if (rows && !visible.has(id)) {
        leases.delete(id);
      } else {
        const late = now() - lease.next;
        if (late >= 0) {
          if (late < PING_GRACE) due.push({ id, deadline: lease.next + PING_GRACE });
          lease.next += (Math.floor(late / PING_INTERVAL) + 1) * PING_INTERVAL;
        }
      }
    }
    if (!rows) return;
    for (let offset = 0; offset < due.length && !signal.aborted; offset += BATCH_SIZE) {
      const current2 = await list(signal);
      if (signal.aborted) return;
      const targets = current2 && new Map(current2.map((chat) => [chat.id, chat]));
      await Promise.all(due.slice(offset, offset + BATCH_SIZE).map(async ({ id, deadline }) => {
        const lease = leases.get(id);
        const quota = eligibility();
        if (!lease || lease.account !== quota?.account || lease.expires !== quota.keepAlive?.resetsAt) return;
        const target = targets?.get(id);
        if (targets && !target) leases.delete(id);
        if (!target?.idle || now() >= deadline) return;
        lease.next = now() + PING_INTERVAL;
        const admission = await send(id, KEEP_ALIVE, signal);
        if (admission === "queued" || admission === "unknown") leases.delete(id);
      }));
    }
    await batches(rows, async (chat) => {
      const quota = eligibility();
      if (signal.aborted || !quota) return;
      const pending = quota.high.map((window) => ({
        key: key(chat, quota, window),
        expires: window.resetsAt,
        kind: "normal"
      })).filter(({ key: item }) => !journal.get(item)?.normal && !journal.get(item)?.stop);
      if (quota.keepAlive) {
        const reset = quota.keepAlive.resetsAt;
        const stopKey = key(chat, quota, quota.keepAlive);
        if (!journal.get(stopKey)?.stop) {
          if (!claim([
            { key: stopKey, expires: reset, kind: "stop" },
            ...pending.filter(({ key: key2 }) => key2 !== stopKey)
          ])) return;
          const admission = await send(chat.id, STOP_WARNING, signal);
          const sentAt = now();
          if (!signal.aborted && (admission === "submitted" || admission === "queued") && eligibility()?.keepAlive?.resetsAt === reset && sentAt + PING_INTERVAL < reset) {
            leases.set(chat.id, { account: quota.account, expires: reset, next: sentAt + PING_INTERVAL });
          }
          return;
        }
      }
      if (pending.length && claim(pending)) {
        await send(chat.id, COMPACTION_WARNING, signal);
      }
    });
  }
  async function batches(items, handle) {
    for (let offset = 0; offset < items.length; offset += BATCH_SIZE) {
      await Promise.all(items.slice(offset, offset + BATCH_SIZE).map(handle));
    }
  }
  return {
    observe(state) {
      const quota = quotaAt(state, preferences, now());
      reconcile(quota);
      const windows = JSON.stringify(quota?.high.map(({ name, resetsAt }) => [name, resetsAt]) ?? []);
      const comparable = JSON.stringify([
        quota?.account,
        quota?.keepAlive?.resetsAt ?? windows
      ]);
      if (running?.comparable === comparable) {
        running.state = state;
        running.windows = windows;
        return queue;
      }
      running?.controller.abort();
      const job = { controller: new AbortController(), comparable, windows, state };
      running = job;
      queue = queue.catch(() => void 0).then(async () => {
        let scanned;
        do {
          scanned = job.windows;
          await scan(job);
        } while (!job.controller.signal.aborted && scanned !== job.windows);
      }).finally(() => {
        if (running === job) running = void 0;
      });
      return queue;
    },
    cancel() {
      running?.controller.abort();
      running = void 0;
      leases.clear();
      return queue;
    },
    nextCheck() {
      let next = null;
      for (const lease of leases.values()) {
        if (lease.expires > now() && lease.next < lease.expires && (next === null || next > lease.next)) {
          next = lease.next;
        }
      }
      return next;
    }
  };
}

// src/usage-worker.ts
var empty = { accounts: [], activeAccountId: null, updatedAt: null, error: null };
function createWorker(transport, openPanel, chats, quotaContext) {
  const controller = new AbortController();
  const subscriptions = [];
  let timer;
  let quotaTimer;
  let quota;
  let quotaRevision = 0;
  let pending;
  let queue = Promise.resolve();
  const service = createAccountService(transport);
  let state = empty;
  return {
    async default(orca) {
      const settings = await orca.settings.get();
      if (controller.signal.aborted) {
        return;
      }
      const autoRefresh = settings.autoRefresh !== false;
      const seconds = typeof settings.refreshSeconds === "number" ? settings.refreshSeconds : 120;
      const preferences = readQuotaPreferences(settings);
      if (chats && preferences.compactionWarnings) quota = createQuotaActions(chats, preferences, quotaContext);
      function observeQuota(next) {
        if (!quota) return;
        clearTimeout(quotaTimer);
        const revision2 = ++quotaRevision;
        void quota.observe(next).then(() => {
          const due = quota?.nextCheck();
          if (due == null || revision2 !== quotaRevision || controller.signal.aborted) return;
          quotaTimer = setTimeout(() => {
            void (async () => {
              await pending?.catch(() => void 0);
              if (revision2 === quotaRevision && !controller.signal.aborted) await refresh();
            })().catch(() => {
              orca.log("Unable to update the ChatGPT usage indicator.");
            });
          }, Math.max(1, due - Date.now()));
          quotaTimer.unref?.();
        }).catch(() => {
          orca.log("Unable to check ChatGPT quota warnings.");
        });
      }
      async function publish(next) {
        if (controller.signal.aborted) {
          return state;
        }
        state = next;
        observeQuota(next);
        const active = state.accounts.find((account) => account.id === state.activeAccountId);
        const windows = active?.windows ?? [];
        const summary = windows.map((window) => `${window.name} ${Math.round(window.usedPercent)}%`).join(" \xB7 ");
        const unavailable = state.error || active?.error;
        await orca.host.call("statusBar.update", {
          id: "usage",
          text: `OC ${unavailable ? "unavailable" : summary || (active ? "usage unavailable" : "no account")}`.slice(
            0,
            64
          ),
          tooltip: `${active?.label ?? "OpenCode ChatGPT"}${summary ? ` \u2014 ${summary} used` : ""}${unavailable ? ` \u2014 ${unavailable}` : ""}${autoRefresh ? "" : " \u2014 auto-refresh paused"}. Open accounts.`.slice(
            0,
            256
          ),
          tone: unavailable ? "warning" : "neutral"
        });
        if (controller.signal.aborted) {
          return state;
        }
        orca.panels.post("accounts.changed", state);
        return state;
      }
      function run(operation) {
        const next = queue.then(() => controller.signal.aborted ? state : operation());
        queue = next.then(
          () => void 0,
          () => void 0
        );
        return next;
      }
      function refresh() {
        if (!pending) {
          pending = run(async () => publish(await service.refresh(controller.signal))).finally(
            () => {
              pending = void 0;
            }
          );
        }
        return pending;
      }
      async function poll() {
        try {
          await refresh();
        } catch {
          orca.log("Unable to update the ChatGPT usage indicator.");
        }
        if (!controller.signal.aborted && autoRefresh) {
          timer = setTimeout(
            () => {
              void poll();
            },
            Math.max(60, seconds) * 1e3
          );
          timer.unref?.();
        }
      }
      subscriptions.push(
        orca.panels.handle("accounts.get", async () => {
          if (pending) {
            return pending;
          }
          if (autoRefresh && state.updatedAt === null) {
            return refresh();
          }
          return state;
        }),
        orca.panels.handle("accounts.refresh", refresh),
        orca.panels.handle("accounts.select", async (input) => {
          const id = input?.accountId;
          if (typeof id !== "string" || !id || id.length > 1024) {
            throw new Error("Invalid account selection.");
          }
          return run(async () => {
            quotaRevision++;
            clearTimeout(quotaTimer);
            void quota?.cancel();
            return publish(await service.select(id, controller.signal));
          });
        }),
        orca.commands.register("accounts.open", openPanel)
      );
      await run(async () => {
        orca.panels.post("accounts.changed", empty);
        await orca.host.call("statusBar.update", {
          id: "usage",
          text: autoRefresh ? "OC loading" : "OC paused",
          tooltip: autoRefresh ? "OpenCode ChatGPT \u2014 loading usage." : "OpenCode ChatGPT \u2014 auto-refresh paused. Open accounts to refresh.",
          tone: "neutral"
        });
        return state;
      });
      if (autoRefresh) {
        void poll();
      }
    },
    async deactivate() {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(quotaTimer);
      for (const subscription of subscriptions) {
        subscription.dispose();
      }
      await Promise.all([queue, quota?.cancel()]);
    }
  };
}

// vendor/orca-process-host/windows-command-line.ts
function quoteWindows(value, escapePercent) {
  if (!(escapePercent ? /[\\"%]/ : /[\\"]/).test(value)) {
    return `"${value}"`;
  }
  let quoted = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      quoted += `${"\\".repeat(backslashes * 2)}""`;
      backslashes = 0;
      continue;
    }
    if (escapePercent && char === "%") {
      quoted += `${"\\".repeat(backslashes * 2)}"^%"`;
      backslashes = 0;
      continue;
    }
    quoted += `${"\\".repeat(backslashes)}${char}`;
    backslashes = 0;
  }
  return `${quoted}${"\\".repeat(backslashes * 2)}"`;
}
function quoteWindowsCmdArgument(value) {
  return quoteWindows(value, true);
}
var WindowsCmdLineBreakError = class extends Error {
  constructor() {
    super("cmd.exe cannot receive an argument containing a line break");
    this.name = "WindowsCmdLineBreakError";
  }
};
function validateWindowsCmdArguments(values) {
  for (const value of values) {
    if (/[\r\n]/.test(value)) {
      throw new WindowsCmdLineBreakError();
    }
  }
}
function buildWindowsCmdShimCommandLine(program, args) {
  validateWindowsCmdArguments([program, ...args]);
  const inner = [program, ...args].map(quoteWindowsCmdArgument).join(" ");
  return `/d /v:off /s /c "${inner}"`;
}
var CMD_INTERPRETED_EXTENSIONS = [".cmd", ".bat"];
function isCmdInterpretedProgram(program) {
  const lower = program.toLowerCase();
  return CMD_INTERPRETED_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

// vendor/orca-process-host/windows-cmd-shim-resolution.ts
import { readFileSync, statSync } from "node:fs";
import { win32 } from "node:path";
var DISABLE_FLAG = "ORCA_DISABLE_CMD_SHIM_RESOLUTION";
var MAX_SHIM_BYTES = 64 * 1024;
var DP0 = String.raw`(?:%~dp0|%dp0%)\\?`;
var DP0_NODE_EXE = `"${DP0}node\\.exe"`;
var dp0Path = (group) => `"${DP0}(?<${group}>[^"\\r\\n]+)"`;
var ECHO_OFF = String.raw`@echo off\n`;
var FIND_DP0 = String.raw`GOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n`;
var NODE_PATH_BLOCK = String.raw`(?:@IF NOT DEFINED NODE_PATH \(\n@SET "NODE_PATH=(?<nodePath>[^"\r\n]*)"\n\) ELSE \(\n@SET "NODE_PATH=(?<nodePathElse>[^"\r\n]*)"\n\)\n)?`;
var PATHEXT_STRIP = String.raw`SET PATHEXT=%PATHEXT:;\.JS;=;%`;
var NPM_PROG_NODE_SHIM = new RegExp(
  String.raw`^${ECHO_OFF}${FIND_DP0}IF EXIST ${DP0_NODE_EXE} \(\nSET "_prog=${DP0}node\.exe"\n\) ELSE \(\nSET "_prog=node"\n${PATHEXT_STRIP}\n\)\nendLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +${dp0Path("script")} +%\*$`,
  "i"
);
var BRANCHED_NODE_SHIM = new RegExp(
  String.raw`^(?:@SETLOCAL\n)?${NODE_PATH_BLOCK}@?IF EXIST ${DP0_NODE_EXE} \(\n${DP0_NODE_EXE} +${dp0Path("script")} +%\*\n\) ELSE \(\n(?:@?SETLOCAL\n)?@?${PATHEXT_STRIP}\nnode +${dp0Path("scriptElse")} +%\*\n\)$`,
  "i"
);
var NPM_DIRECT_SHIM = new RegExp(
  String.raw`^${ECHO_OFF}(?:${FIND_DP0})?${dp0Path("target")} +%\*$`,
  "i"
);
var PNPM_DIRECT_SHIM = new RegExp(String.raw`^(?:@SETLOCAL\n)?@?${dp0Path("target")} +%\*$`, "i");
var UNSAFE_SHIM_PATH = /[%^&|<>":\r\n]/;
var DIRECT_TARGET_EXTENSIONS = [".exe", ".com"];
function isPlainRelativePath(spelled) {
  return !UNSAFE_SHIM_PATH.test(spelled) && !win32.isAbsolute(spelled);
}
function canonicalize(contents) {
  return contents.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0).join("\n");
}
function parseWindowsCmdShim(contents) {
  const canonical = canonicalize(contents);
  const prog = NPM_PROG_NODE_SHIM.exec(canonical)?.groups;
  if (prog?.script) {
    return isPlainRelativePath(prog.script) ? { kind: "node", script: prog.script } : null;
  }
  const branched = BRANCHED_NODE_SHIM.exec(canonical)?.groups;
  if (branched?.script) {
    if (branched.script !== branched.scriptElse || !isPlainRelativePath(branched.script)) {
      return null;
    }
    const nodePath = branched.nodePath;
    if (nodePath === void 0) {
      return { kind: "node", script: branched.script };
    }
    if (nodePath.includes("%") || branched.nodePathElse !== `${nodePath};%NODE_PATH%`) {
      return null;
    }
    return { kind: "node", script: branched.script, nodePathPrefix: nodePath };
  }
  for (const pattern of [NPM_DIRECT_SHIM, PNPM_DIRECT_SHIM]) {
    const target = pattern.exec(canonical)?.groups?.target;
    if (target) {
      return isPlainRelativePath(target) ? { kind: "direct", target } : null;
    }
  }
  return null;
}
var parseCache = /* @__PURE__ */ new Map();
var PARSE_CACHE_LIMIT = 256;
var nodeCache = /* @__PURE__ */ new Map();
var NODE_CACHE_LIMIT = 256;
function statFile(path) {
  try {
    const stats = statSync(path);
    return stats.isFile() ? stats : null;
  } catch {
    return null;
  }
}
function readParsedShim(program) {
  const stats = statFile(program);
  if (!stats || stats.size > MAX_SHIM_BYTES) {
    return null;
  }
  const cached = parseCache.get(program);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.parsed;
  }
  let contents;
  try {
    contents = readFileSync(program, "utf8");
  } catch {
    return null;
  }
  const parsed = parseWindowsCmdShim(contents);
  if (parseCache.size >= PARSE_CACHE_LIMIT) {
    parseCache.clear();
  }
  parseCache.set(program, { mtimeMs: stats.mtimeMs, size: stats.size, parsed });
  return parsed;
}
function firstEnvKey(env, name) {
  const lower = name.toLowerCase();
  return Object.keys(env).find((key) => key.toLowerCase() === lower && env[key] !== void 0);
}
var DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";
function resolveShimNode(directory, env) {
  const pathKey = firstEnvKey(env, "PATH");
  const pathValue = (pathKey ? env[pathKey] : void 0) ?? "";
  const pathExtKey = firstEnvKey(env, "PATHEXT");
  const pathExtValue = (pathExtKey ? env[pathExtKey] : void 0) || DEFAULT_PATHEXT;
  const key = `${directory}
${pathValue}
${pathExtValue}`;
  const cached = nodeCache.get(key);
  if (cached !== void 0 && (cached === null || statFile(cached))) {
    return cached;
  }
  const resolved = probeShimNode(directory, pathValue, pathExtValue);
  if (nodeCache.size >= NODE_CACHE_LIMIT) {
    nodeCache.clear();
  }
  nodeCache.set(key, resolved);
  return resolved;
}
function probeShimNode(directory, pathValue, pathExtValue) {
  const sibling = win32.join(directory, "node.exe");
  if (statFile(sibling)) {
    return sibling;
  }
  const extensions = pathExtValue.split(";").map((extension) => extension.trim().toLowerCase()).filter((extension) => extension.startsWith("."));
  for (const entry of pathValue.split(";")) {
    const trimmed = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!trimmed || !win32.isAbsolute(trimmed)) {
      continue;
    }
    for (const extension of extensions) {
      const candidate = win32.join(trimmed, `node${extension}`);
      if (!statFile(candidate)) {
        continue;
      }
      return extension === ".exe" ? candidate : null;
    }
  }
  return null;
}
function withNodePath(env, prefix) {
  const key = firstEnvKey(env, "NODE_PATH") ?? "NODE_PATH";
  const existing = env[key];
  return { ...env, [key]: existing ? `${prefix};${existing}` : prefix };
}
function resolveWindowsCmdShim(program, env) {
  const disableKey = firstEnvKey(env, DISABLE_FLAG);
  if (disableKey && env[disableKey]) {
    return null;
  }
  if (!win32.isAbsolute(program)) {
    return null;
  }
  const parsed = readParsedShim(program);
  if (!parsed) {
    return null;
  }
  const directory = win32.dirname(program);
  if (parsed.kind === "direct") {
    const target = win32.resolve(directory, parsed.target);
    const lower = target.toLowerCase();
    if (!DIRECT_TARGET_EXTENSIONS.some((extension) => lower.endsWith(extension))) {
      return null;
    }
    return statFile(target) ? { program: target, prefixArgs: [] } : null;
  }
  const script = win32.resolve(directory, parsed.script);
  if (!statFile(script)) {
    return null;
  }
  const node = resolveShimNode(directory, env);
  if (!node) {
    return null;
  }
  return {
    program: node,
    prefixArgs: [script],
    ...parsed.nodePathPrefix ? { env: withNodePath(env, parsed.nodePathPrefix) } : {}
  };
}

// vendor/orca-process-host/wsl-distro-allowlist.ts
var WSL_DISTRO_ALLOWLIST_ENV = "ORCA_INTERNAL_WSL_DISTRO_ALLOWLIST";
var WSL_DISTRO_NOT_ALLOWLISTED_CODE = "ORCA_WSL_DISTRO_NOT_ALLOWLISTED";
var EXEMPT_FLAGS = /* @__PURE__ */ new Set([
  "-l",
  "--list",
  "-v",
  "--verbose",
  "-q",
  "--quiet",
  "--running",
  "--all",
  "-o",
  "--online",
  "--status",
  "--version",
  "--help"
]);
var DISTRO_FLAGS = /* @__PURE__ */ new Set([
  "-d",
  "--distribution",
  "--distribution-id",
  "-t",
  "--terminate",
  "--unregister"
]);
var VALUE_FLAGS = /* @__PURE__ */ new Set(["-u", "--user", "--cd", "--shell-type"]);
var COMMAND_START = /* @__PURE__ */ new Set(["--exec", "-e", "--"]);
var DISTRO_NAME = /^[A-Za-z0-9._-]+$/;
var parsedFor;
var parsedAllowlist = null;
var warnedMalformed = false;
function parseWslDistroAllowlist(value) {
  const names = value.split(",").map((name) => name.trim());
  if (names.some((name) => !DISTRO_NAME.test(name))) {
    return null;
  }
  return new Set(names.map((name) => name.toLowerCase()));
}
function isWslProgram(program) {
  const base = program.slice(Math.max(program.lastIndexOf("/"), program.lastIndexOf("\\")) + 1);
  const lower = base.toLowerCase();
  return lower === "wsl" || lower === "wsl.exe";
}
function refusalReason(args, allowlist) {
  const targets = [];
  let exemptOnly = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (COMMAND_START.has(arg) || !arg.startsWith("-")) {
      exemptOnly = false;
      break;
    }
    if (DISTRO_FLAGS.has(arg)) {
      exemptOnly = false;
      const name = args[index + 1];
      targets.push(arg === "--distribution-id" ? "" : name ?? "");
      index++;
      continue;
    }
    if (arg === "--shutdown") {
      return "wsl --shutdown stops every distro";
    }
    if (VALUE_FLAGS.has(arg)) {
      index++;
    }
    if (!EXEMPT_FLAGS.has(arg)) {
      exemptOnly = false;
    }
  }
  if (exemptOnly) {
    return null;
  }
  if (allowlist === null) {
    return `${WSL_DISTRO_ALLOWLIST_ENV} is malformed, so no distro is allowed`;
  }
  if (targets.length === 0) {
    return "the call does not name a distro";
  }
  const refused = targets.find((name) => !allowlist.has(name.toLowerCase()));
  return refused === void 0 ? null : `distro "${refused}" is not on the allowlist`;
}
function readAllowlist(value) {
  if (parsedFor !== value) {
    parsedFor = value;
    parsedAllowlist = parseWslDistroAllowlist(value);
    if (parsedAllowlist === null && !warnedMalformed) {
      warnedMalformed = true;
      console.warn(
        `[process-host] ${WSL_DISTRO_ALLOWLIST_ENV} is malformed; refusing every WSL distro exec`
      );
    }
  }
  return parsedAllowlist;
}
function assertWslDistroAllowed(program, args) {
  const value = process.env[WSL_DISTRO_ALLOWLIST_ENV];
  if (value === void 0) {
    return;
  }
  if (!isWslProgram(program)) {
    return;
  }
  const argv = typeof args === "string" ? args.split(/\s+/).filter(Boolean) : args;
  const reason = refusalReason(argv, readAllowlist(value));
  if (reason !== null) {
    throw Object.assign(new Error(`WSL exec refused: ${reason}`), {
      code: WSL_DISTRO_NOT_ALLOWLISTED_CODE
    });
  }
}

// vendor/orca-process-host/spawn-resolution.ts
function resolveSpawn(spec, platform) {
  const args = spec.args ?? [];
  assertWslDistroAllowed(spec.program, args);
  const base = {
    cwd: spec.cwd,
    env: spec.env,
    stdio: spec.stdio ?? ["pipe", "pipe", "pipe"],
    serialization: spec.serialization,
    // GUI-subsystem parents otherwise spawn visible consoles that steal foreground input.
    windowsHide: true,
    detached: spec.detached,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    // shell:true loses argument escaping and disables windowsHide.
    shell: false,
    ...spec.terminationBarrier && platform !== "win32" ? { detached: true } : {}
  };
  if (platform !== "win32" || !isCmdInterpretedProgram(spec.program)) {
    return { file: spec.program, args, options: base };
  }
  const shim = resolveWindowsCmdShim(spec.program, spec.env ?? process.env);
  if (shim) {
    return {
      file: shim.program,
      args: [...shim.prefixArgs, ...args],
      options: {
        ...base,
        ...shim.env ? { env: shim.env } : {},
        // Node must quote argv normally after replacing the caller-owned cmd line.
        windowsVerbatimArguments: void 0
      }
    };
  }
  const comSpec = spec.env?.ComSpec ?? process.env.ComSpec ?? "cmd.exe";
  return {
    file: comSpec,
    args: [buildWindowsCmdShimCommandLine(spec.program, args)],
    options: { ...base, windowsVerbatimArguments: true }
  };
}

// vendor/orca-process-host/process-tree-termination.ts
import { spawn as nodeSpawn2 } from "node:child_process";

// vendor/orca-process-host/process-tree-kill-gate.ts
var gate = null;
function admitProcessTreeKill(kill) {
  try {
    return gate?.(kill) ?? true;
  } catch {
    return true;
  }
}

// vendor/orca-process-host/windows-tree-kill.ts
import { spawn as nodeSpawn } from "node:child_process";
import { constants, getPriority, setPriority } from "node:os";

// vendor/orca-process-host/windows-system-binary.ts
import { win32 as pathWin32 } from "node:path";
function systemRoot(env = process.env) {
  return env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? "C:\\Windows";
}
function windowsSystem32Binary(fileName, env = process.env) {
  return pathWin32.join(systemRoot(env), "System32", fileName);
}

// vendor/orca-process-host/windows-tree-kill.ts
var WINDOWS_TASKKILL_WAIT_MS = 5e3;
var WINDOWS_TASKKILL_DEADLINE_MS = 3e4;
var WINDOWS_TASKKILL_AFTER_ROOT_EXIT_MS = 2e3;
var launchSystemTaskkill = (rootPid) => nodeSpawn(windowsSystem32Binary("taskkill.exe"), ["/pid", String(rootPid), "/t", "/f"], {
  stdio: "ignore",
  windowsHide: true,
  shell: false
});
var launchTaskkill = launchSystemTaskkill;
var treeKills = /* @__PURE__ */ new WeakMap();
function trackedWindowsTreeKill(child) {
  const kill = treeKills.get(child);
  return kill && kill.verdict() !== "unverifiable" ? kill : void 0;
}
function inFlightWindowsTreeKill(child) {
  const kill = treeKills.get(child);
  return kill?.verdict() === "live" ? kill.settled : void 0;
}
function startWindowsTreeKill(child, rootPid, killRoot2) {
  const existing = trackedWindowsTreeKill(child);
  if (existing) {
    return existing;
  }
  let verdict = "live";
  let resolveSettled = () => {
  };
  const settled = new Promise((resolve) => {
    resolveSettled = resolve;
  });
  const kill = { verdict: () => verdict, settled };
  treeKills.set(child, kill);
  let killer;
  let deadline;
  let afterRootExit;
  const abandon = () => {
    try {
      killer?.kill();
    } catch {
    }
    finish("unverifiable");
  };
  const onRootExit = () => {
    afterRootExit ??= setTimeout(abandon, WINDOWS_TASKKILL_AFTER_ROOT_EXIT_MS);
    afterRootExit.unref?.();
  };
  function finish(next) {
    if (verdict !== "live") {
      return;
    }
    verdict = next;
    clearTimeout(deadline);
    clearTimeout(afterRootExit);
    child.off("exit", onRootExit);
    if (next === "unverifiable") {
      killRoot2();
    }
    resolveSettled(next);
  }
  try {
    killer = launchTaskkill(rootPid);
  } catch {
    finish("unverifiable");
    return kill;
  }
  if (process.platform === "win32" && killer.pid !== void 0) {
    try {
      if (getPriority(killer.pid) > constants.priority.PRIORITY_NORMAL) {
        setPriority(killer.pid, constants.priority.PRIORITY_NORMAL);
      }
    } catch {
    }
  }
  killer.once("error", () => finish("unverifiable"));
  killer.once("close", (code) => finish(code === 0 ? "exited" : "unverifiable"));
  deadline = setTimeout(abandon, WINDOWS_TASKKILL_DEADLINE_MS);
  deadline.unref?.();
  child.once("exit", onRootExit);
  if (childProcessExited(child)) {
    onRootExit();
  }
  return kill;
}
function waitForWindowsTreeKill(kill, waitMs = WINDOWS_TASKKILL_WAIT_MS) {
  if (kill.verdict() !== "live") {
    return Promise.resolve(kill.verdict() === "exited");
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), waitMs);
    timer.unref?.();
    void kill.settled.then((verdict) => {
      clearTimeout(timer);
      resolve(verdict === "exited");
    });
  });
}
function childProcessExited(child) {
  return (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null;
}

// vendor/orca-process-host/process-tree-termination.ts
var PROBE_INTERVAL_MS = 25;
var SUBPROCESS_TIMEOUT_MS = 2e3;
var MAX_PS_OUTPUT_BYTES = 8 * 1024 * 1024;
function signalProcessTree(child, signal) {
  if (!child.pid) {
    killRoot(child, signal);
    return Promise.resolve(true);
  }
  if (process.platform === "win32") {
    const tracked = trackedWindowsTreeKill(child);
    if (tracked) {
      return waitForWindowsTreeKill(tracked);
    }
    if (childProcessHasExited(child)) {
      killRoot(child, signal);
      return Promise.resolve(false);
    }
    return taskkillTree(child, child.pid, signal);
  }
  if (!admitProcessTreeKill({
    pid: child.pid,
    site: "run-process-tree",
    scope: "posix-process-group"
  })) {
    killRoot(child, signal);
    return Promise.resolve(false);
  }
  try {
    process.kill(-child.pid, signal);
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(!processGroupExists(child.pid));
  }
}
async function forceTerminateProcessTree(child) {
  const signaled = await signalProcessTree(child, "SIGKILL");
  if (!signaled) {
    return false;
  }
  if (process.platform !== "win32" && child.pid) {
    return waitForPosixProcessGroupQuiescence(child.pid);
  }
  return true;
}
function childProcessHasExited(child) {
  return (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null;
}
function taskkillTree(child, rootPid, signal) {
  if (!admitProcessTreeKill({ pid: rootPid, site: "run-process-tree", scope: "win-taskkill-tree" })) {
    killRoot(child, signal);
    return Promise.resolve(false);
  }
  return waitForWindowsTreeKill(startWindowsTreeKill(child, rootPid, () => killRoot(child, signal)));
}
async function waitForPosixProcessGroupQuiescence(processGroupId) {
  const deadline = Date.now() + SUBPROCESS_TIMEOUT_MS;
  while (true) {
    const states = await readPosixProcessGroupStates(processGroupId);
    if (states ? states.every((state) => state.startsWith("Z")) : !processGroupExists(processGroupId)) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, PROBE_INTERVAL_MS));
  }
}
function readPosixProcessGroupStates(processGroupId) {
  return new Promise((resolve) => {
    let probe;
    try {
      probe = nodeSpawn2("ps", ["-axo", "pgid=,state="], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        shell: false
      });
    } catch {
      resolve(null);
      return;
    }
    let output = "";
    let truncated = false;
    let settled = false;
    const finish = (states) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(states);
    };
    probe.stdout?.on("data", (chunk) => {
      const text2 = chunk.toString();
      if (output.length + text2.length > MAX_PS_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      output += text2;
    });
    probe.stdout?.on("error", () => {
    });
    probe.once("error", () => finish(null));
    probe.once("close", (code) => {
      if (code !== 0 || truncated) {
        finish(null);
        return;
      }
      const states = output.split("\n").flatMap((line) => {
        const match = line.trim().match(/^(\d+)\s+(\S+)/);
        return match && Number(match[1]) === processGroupId ? [match[2]] : [];
      });
      finish(states);
    });
    const timer = setTimeout(() => {
      probe.kill();
      finish(null);
    }, SUBPROCESS_TIMEOUT_MS);
    timer.unref?.();
  });
}
function processGroupExists(processGroupId) {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return !(typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH");
  }
}
function killRoot(child, signal) {
  try {
    child.kill(signal);
  } catch {
  }
}

// vendor/orca-process-host/spawn-observer.ts
import { appendFileSync } from "node:fs";
var observer = null;
var E2E_SPAWN_LOG_ENV = "ORCA_E2E_SPAWN_LOG";
var E2E_USER_DATA_DIR_ENV = "ORCA_E2E_USER_DATA_DIR";
function e2eSpawnLog() {
  return process.env[E2E_USER_DATA_DIR_ENV] && process.env[E2E_SPAWN_LOG_ENV] || void 0;
}
function notifySpawnObserver(command2, args, blockMs) {
  observer?.(command2, args, blockMs);
  const log = e2eSpawnLog();
  if (log) {
    try {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 60;
      const raw = new Error("spawn-log caller").stack ?? "";
      Error.stackTraceLimit = limit;
      const stack = raw.split("\n").slice(2).map((line) => line.trim()).filter((line) => !/\((node:|<anonymous>)|^at (new Promise|process\.)/.test(line)).slice(0, 30);
      appendFileSync(log, `${JSON.stringify({ file: command2, args, at: Date.now(), stack })}
`);
    } catch {
    }
  }
}
function hasSpawnObserver() {
  return observer !== null || e2eSpawnLog() !== void 0;
}

// vendor/orca-process-host/bounded-output-sink.ts
import { Buffer as Buffer2 } from "node:buffer";

// vendor/orca-process-host/growing-byte-buffer.ts
var GrowingByteBuffer = class {
  storage = Buffer.alloc(0);
  // Live bytes are storage[start, start + length); the head offset keeps prefix discards O(1).
  start = 0;
  length = 0;
  get byteLength() {
    return this.length;
  }
  append(bytes) {
    if (bytes.byteLength === 0) {
      return;
    }
    const required = this.length + bytes.byteLength;
    if (this.start + required > this.storage.byteLength) {
      this.reclaimHeadRoom(required);
    }
    const source = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    source.copy(this.storage, this.start + this.length);
    this.length = required;
  }
  appendRetainedSuffix(bytes, maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError("Retained suffix limit must be a non-negative safe integer");
    }
    if (maxBytes === 0) {
      this.clear();
      return;
    }
    const source = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (source.byteLength >= maxBytes) {
      this.storage = Buffer.from(source.subarray(source.byteLength - maxBytes));
      this.start = 0;
      this.length = maxBytes;
      return;
    }
    this.retainSuffix(maxBytes - source.byteLength);
    this.append(source);
  }
  indexOfByte(value, byteOffset = 0) {
    return this.storage.subarray(this.start, this.start + this.length).indexOf(value, byteOffset);
  }
  takePrefixString(byteLength, encoding = "utf8") {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > this.length) {
      throw new RangeError("Prefix length exceeds retained bytes");
    }
    const value = this.storage.toString(encoding, this.start, this.start + byteLength);
    this.discardPrefix(byteLength);
    return value;
  }
  discardPrefix(byteLength) {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > this.length) {
      throw new RangeError("Prefix length exceeds retained bytes");
    }
    this.start += byteLength;
    this.length -= byteLength;
    if (this.length === 0) {
      this.start = 0;
    }
  }
  retainSuffix(maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError("Suffix limit must be a non-negative safe integer");
    }
    if (this.length <= maxBytes) {
      return;
    }
    this.start += this.length - maxBytes;
    this.length = maxBytes;
    if (this.length === 0) {
      this.start = 0;
    }
  }
  toString(encoding = "utf8") {
    return this.storage.toString(encoding, this.start, this.start + this.length);
  }
  toBuffer() {
    return Buffer.from(this.storage.subarray(this.start, this.start + this.length));
  }
  takeString(encoding = "utf8") {
    const value = this.toString(encoding);
    this.clear();
    return value;
  }
  // Returns a view over the released storage, not a copy; the buffer never writes to it again.
  takeBuffer() {
    const value = this.storage.subarray(this.start, this.start + this.length);
    this.clear();
    return value;
  }
  clear() {
    this.storage = Buffer.alloc(0);
    this.start = 0;
    this.length = 0;
  }
  reclaimHeadRoom(required) {
    if (required * 2 <= this.storage.byteLength) {
      this.storage.copy(this.storage, 0, this.start, this.start + this.length);
    } else {
      const capacity = Math.max(required, Math.max(256, this.storage.byteLength * 2));
      const next = Buffer.allocUnsafe(capacity);
      this.storage.copy(next, 0, this.start, this.start + this.length);
      this.storage = next;
    }
    this.start = 0;
  }
};

// vendor/orca-process-host/bounded-output-sink.ts
function createOutputSink(maxBytes, outputCapture = "head") {
  const chunks = [];
  const tail = outputCapture === "tail" ? new GrowingByteBuffer() : void 0;
  let bytes = 0;
  const buffer = () => tail ? tail.toBuffer() : chunks.length === 0 ? Buffer2.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer2.concat(chunks);
  return {
    buffer,
    write(raw) {
      const chunk = Buffer2.isBuffer(raw) ? raw : Buffer2.from(raw);
      const remaining = maxBytes - bytes;
      bytes += chunk.length;
      if (tail) {
        tail.appendRetainedSuffix(chunk, maxBytes);
        return;
      }
      if (remaining <= 0) {
        return;
      }
      chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
    },
    text: () => tail?.toString() ?? buffer().toString("utf8"),
    // Truncated JSONL can still parse as a valid, incomplete result.
    truncated: () => bytes > maxBytes
  };
}

// vendor/orca-process-host/child-termination-reporter.ts
function createChildTerminationReporter(callback) {
  let reported = false;
  const report = () => {
    if (reported) {
      return;
    }
    reported = true;
    callback?.();
  };
  return { report, reportIf: (confirmed) => confirmed ? report() : void 0 };
}

// vendor/orca-process-host/native-process-spawn.ts
import {
  spawn,
  spawnSync,
  execFileSync
} from "node:child_process";

// vendor/orca-process-host/native-executable-resolution.ts
import { accessSync, constants as constants2, statSync as statSync2 } from "node:fs";
import { access, stat } from "node:fs/promises";
import { posix } from "node:path";
var NATIVE_LOOKUP = /* @__PURE__ */ Symbol("native lookup required");
function stamp(stats) {
  return [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs, stats.mode].join(":");
}
function statFailure(error) {
  return error && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR") ? null : NATIVE_LOOKUP;
}
function probeSync(file) {
  let stats;
  try {
    stats = statSync2(file);
  } catch (error) {
    return statFailure(error);
  }
  if (!stats.isFile()) {
    return NATIVE_LOOKUP;
  }
  try {
    accessSync(file, constants2.X_OK);
    return stamp(stats);
  } catch {
    return NATIVE_LOOKUP;
  }
}
async function probeAsync(file) {
  let stats;
  try {
    stats = await stat(file);
  } catch (error) {
    return statFailure(error);
  }
  if (!stats.isFile()) {
    return NATIVE_LOOKUP;
  }
  try {
    await access(file, constants2.X_OK);
    return stamp(stats);
  } catch {
    return NATIVE_LOOKUP;
  }
}
var NativeExecutableResolver = class {
  constructor(platform = process.platform, now = () => performance.now()) {
    this.platform = platform;
    this.now = now;
  }
  platform;
  now;
  entries = /* @__PURE__ */ new Map();
  pending = /* @__PURE__ */ new Map();
  key(program, env) {
    const path = env.PATH;
    return this.platform === "darwin" && program.length > 0 && !program.includes("/") && !program.includes("\0") && typeof path === "string" && path.length > 0 && path.split(":").every((entry) => posix.isAbsolute(entry)) ? JSON.stringify([program, path]) : null;
  }
  store(key, entry) {
    if (!this.entries.has(key) && this.entries.size >= 512) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== void 0) {
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, entry);
  }
  *lookup(program, path, key) {
    const native = { program, file: program };
    if (key === null) {
      return native;
    }
    let previous = this.entries.get(key);
    if (previous && previous.expiresAt <= this.now()) {
      this.entries.delete(key);
      previous = void 0;
    }
    if (previous?.file === null) {
      return native;
    }
    if (previous?.file) {
      const validated = yield previous.file;
      if (this.entries.get(key) !== previous || previous.file === null) {
        return native;
      }
      if (validated === previous.stamp) {
        return { program, file: previous.file, key, entry: previous };
      }
      this.entries.delete(key);
      previous = void 0;
    }
    for (const directory of path.split(":")) {
      const file = `${directory}/${program}`;
      const found = yield file;
      if (found === NATIVE_LOOKUP) {
        return native;
      }
      if (found !== null) {
        if (this.entries.get(key) !== previous) {
          return native;
        }
        const entry = { file, stamp: found, expiresAt: this.now() + 3e4 };
        this.store(key, entry);
        return { program, file, key, entry };
      }
    }
    if (this.entries.get(key) === previous) {
      this.entries.delete(key);
    }
    return native;
  }
  resolve(program, env = process.env) {
    const walk = this.lookup(program, env.PATH, this.key(program, env));
    let step = walk.next();
    while (!step.done) {
      step = walk.next(probeSync(step.value));
    }
    return step.value;
  }
  resolveAsync(program, env = process.env) {
    const key = this.key(program, env);
    const path = env.PATH;
    if (key !== null) {
      const pending = this.pending.get(key);
      if (pending) {
        return pending;
      }
    }
    const lookup = async () => {
      const walk = this.lookup(program, path, key);
      let step = walk.next();
      while (!step.done) {
        step = walk.next(await probeAsync(step.value));
      }
      return step.value;
    };
    const result = lookup();
    if (key !== null) {
      if (this.pending.size >= 512) {
        const oldest = this.pending.keys().next().value;
        if (oldest !== void 0) {
          this.pending.delete(oldest);
        }
      }
      this.pending.set(key, result);
      const cleanup = () => {
        if (this.pending.get(key) === result) {
          this.pending.delete(key);
        }
      };
      void result.then(cleanup, cleanup);
    }
    return result;
  }
  file(selection, env = process.env) {
    const { key, entry } = selection;
    return key && entry && (key !== JSON.stringify([selection.program, env.PATH]) || entry.expiresAt <= this.now() || this.entries.get(key) !== entry || entry.file === null) ? selection.program : selection.file;
  }
  nativeFallbackStarted(selection) {
    if (selection.key && this.entries.get(selection.key) === selection.entry && selection.entry) {
      selection.entry.file = null;
    }
  }
};
var nativeExecutableResolver = new NativeExecutableResolver();

// vendor/orca-process-host/native-process-spawn.ts
function eligible(options) {
  const stdio = options.stdio;
  return !options.shell && options.uid === void 0 && options.gid === void 0 && (stdio === void 0 || typeof stdio === "string" || stdio.every(
    (value) => value == null || typeof value === "number" || value === "pipe" || value === "ignore" || value === "inherit" || value === "overlapped"
  ));
}
function spawnFailure(error) {
  return error instanceof Error && "syscall" in error && typeof error.syscall === "string" && /^spawn(?:Sync)?(?: |$)/.test(error.syscall);
}
function spawnNativeProcess(program, args, options, selection, observe) {
  let startedAt = performance.now();
  const selected = eligible(options) && options.timeout === void 0 && options.signal === void 0 ? selection ?? nativeExecutableResolver.resolve(program, options.env) : { program, file: program };
  const file = nativeExecutableResolver.file(selected, options.env);
  const launch = (binary) => {
    try {
      return spawn(binary, [...args], {
        ...options,
        ...binary !== program ? { argv0: options.argv0 || program } : {}
      });
    } finally {
      observe?.(binary, args, performance.now() - startedAt);
      startedAt = performance.now();
    }
  };
  let child;
  try {
    child = launch(file);
  } catch (error) {
    if (file === program || !spawnFailure(error)) {
      throw error;
    }
    const fallback2 = launch(program);
    if (fallback2.pid && fallback2.pid > 0) {
      nativeExecutableResolver.nativeFallbackStarted(selected);
    }
    return fallback2;
  }
  if (file === program || child.pid && child.pid > 0) {
    return child;
  }
  child.on("error", () => {
  });
  const fallback = launch(program);
  if (fallback.pid && fallback.pid > 0) {
    nativeExecutableResolver.nativeFallbackStarted(selected);
  }
  return fallback;
}

// vendor/orca-process-host/process-spec.ts
var DEFAULT_PROCESS_TIMEOUT_MS = 3e4;
var DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

// vendor/orca-process-host/run-process.ts
var PROCESS_EXIT_GRACE_MS = 2e3;
var BARRIER_UNVERIFIED_EXIT_GRACE_MS = 1e4;
function spawnProcess(spec) {
  const resolved = resolveSpawn(spec, process.platform);
  return spawnNativeProcess(
    resolved.file,
    resolved.args,
    resolved.options,
    void 0,
    hasSpawnObserver() ? notifySpawnObserver : void 0
  );
}
function runProcess(spec, outputCapture = "head") {
  if (spec.signal?.aborted) {
    spec.onChildTerminated?.();
    return Promise.resolve({ code: null, signal: null, stdout: "", stderr: "", timedOut: false });
  }
  const maxOutputBytes = spec.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  return new Promise((resolve, reject) => {
    const terminationReporter = createChildTerminationReporter(spec.onChildTerminated);
    let child;
    try {
      child = spawnProcess(spec);
    } catch (error) {
      terminationReporter.report();
      reject(error);
      return;
    }
    const stdout = createOutputSink(maxOutputBytes, outputCapture);
    const stderr = createOutputSink(maxOutputBytes, outputCapture);
    let timedOut = false;
    let settled = false;
    let barrierStopping = false;
    let barrierAttemptComplete = false;
    let barrierTerminationVerified = false;
    let initialBarrierTermination;
    let deferredExit = null;
    let deferredClose = null;
    let deferredError = null;
    let rootExitedBeforeBarrier = false;
    const settle = (act) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      clearTimeout(barrierDeadlineTimer);
      spec.signal?.removeEventListener("abort", onAbort);
      act();
    };
    child.stdout?.on("data", (chunk) => {
      stdout.write(chunk);
      if (spec.killOnOutputLimit && stdout.truncated()) {
        stopAndSettle();
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderr.write(chunk);
      spec.onStderr?.(chunk);
      if (spec.killOnOutputLimit && stderr.truncated()) {
        stopAndSettle();
      }
      if (typeof spec.terminationBarrier === "object") {
        spec.terminationBarrier.observeStderr?.(chunk);
      }
    });
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream?.on("error", () => {
      });
    }
    let graceTimer;
    let barrierDeadlineTimer;
    const signalBarrierTree = (signal) => (typeof spec.terminationBarrier === "object" ? spec.terminationBarrier.signal(child, signal) : signalProcessTree(child, signal)).catch(() => false);
    const forceBarrierTree = () => (typeof spec.terminationBarrier === "object" ? spec.terminationBarrier.force(child) : forceTerminateProcessTree(child)).catch(() => false);
    const resolveFromClose = (code, signal) => settle(
      () => resolve({
        code,
        signal,
        stdout: spec.captureStdoutAsBytes ? "" : stdout.text(),
        ...spec.captureStdoutAsBytes ? { stdoutBytes: stdout.buffer() } : {},
        stderr: spec.captureStderrAsBytes ? "" : stderr.text(),
        ...spec.captureStderrAsBytes ? { stderrBytes: stderr.buffer() } : {},
        timedOut,
        outputTruncated: stdout.truncated() || stderr.truncated()
      })
    );
    const settleBarrierOutcome = () => {
      const rootExit = deferredClose ?? deferredExit;
      if (deferredError) {
        settle(() => reject(deferredError));
        return;
      }
      resolveFromClose(rootExit?.code ?? null, rootExit?.signal ?? null);
    };
    const markBarrierTerminationVerified = () => {
      barrierAttemptComplete = true;
      barrierTerminationVerified = true;
      terminationReporter.report();
      resolveBarrierIfSafe();
    };
    const killRootUnlessTreeKillInFlight = () => {
      if (!inFlightWindowsTreeKill(child)) {
        terminate(child, "SIGKILL");
      }
    };
    const resolveBarrierIfSafe = () => {
      const rootExit = deferredClose ?? deferredExit;
      if (barrierTerminationVerified || rootExitedBeforeBarrier && rootExit) {
        settleBarrierOutcome();
        return;
      }
      if (!barrierAttemptComplete) {
        return;
      }
      barrierDeadlineTimer ??= setTimeout(settleBarrierOutcome, BARRIER_UNVERIFIED_EXIT_GRACE_MS);
      barrierDeadlineTimer.unref?.();
    };
    const stopAndSettle = () => {
      if (spec.terminationBarrier) {
        barrierStopping = true;
        initialBarrierTermination ??= signalBarrierTree();
        if (process.platform === "win32") {
          void inFlightWindowsTreeKill(child)?.then(
            (verdict) => verdict === "exited" && markBarrierTerminationVerified()
          );
          void initialBarrierTermination.then(
            (terminated) => terminated && markBarrierTerminationVerified()
          );
        }
      } else {
        terminate(child);
      }
      graceTimer ??= setTimeout(() => {
        if (spec.terminationBarrier) {
          const initialTermination = initialBarrierTermination ?? Promise.resolve(false);
          if (process.platform === "win32") {
            if (typeof spec.terminationBarrier === "object") {
              void Promise.all([initialTermination, forceBarrierTree()]).then(
                ([initialTerminated, forceTerminated]) => {
                  barrierAttemptComplete = true;
                  barrierTerminationVerified = initialTerminated || forceTerminated;
                  terminationReporter.reportIf(barrierTerminationVerified);
                  if (!barrierTerminationVerified) {
                    killRootUnlessTreeKillInFlight();
                  }
                  resolveBarrierIfSafe();
                }
              );
              return;
            }
            void initialTermination.then((terminated) => {
              if (!terminated) {
                killRootUnlessTreeKillInFlight();
              }
              barrierAttemptComplete = true;
              barrierTerminationVerified = terminated;
              terminationReporter.reportIf(barrierTerminationVerified);
              resolveBarrierIfSafe();
            });
            return;
          }
          void Promise.all([initialTermination, forceBarrierTree()]).then(
            ([_initialTerminated, forceTerminated]) => {
              barrierAttemptComplete = true;
              barrierTerminationVerified = forceTerminated;
              terminationReporter.reportIf(barrierTerminationVerified);
              if (!barrierTerminationVerified) {
                terminate(child, "SIGKILL");
              }
              resolveBarrierIfSafe();
            }
          );
          return;
        }
        terminate(child, "SIGKILL");
        resolveFromClose(null, null);
      }, PROCESS_EXIT_GRACE_MS);
      graceTimer.unref?.();
    };
    const timer = spec.timeoutMs === null ? void 0 : setTimeout(() => {
      timedOut = true;
      stopAndSettle();
    }, spec.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS);
    timer?.unref?.();
    const onAbort = () => stopAndSettle();
    spec.signal?.addEventListener("abort", onAbort, { once: true });
    if (spec.signal?.aborted) {
      onAbort();
    }
    child.once("error", (error) => {
      terminationReporter.reportIf(!child.pid);
      if (barrierStopping) {
        deferredError = error;
        resolveBarrierIfSafe();
        return;
      }
      settle(() => reject(error));
    });
    child.once("exit", (code, signal) => {
      if (!barrierStopping) {
        rootExitedBeforeBarrier = true;
      }
      deferredExit = { code, signal };
      if (barrierStopping) {
        resolveBarrierIfSafe();
      }
    });
    child.once("close", (code, signal) => {
      terminationReporter.report();
      if (!barrierStopping) {
        rootExitedBeforeBarrier = true;
      }
      if (barrierStopping) {
        deferredClose = { code, signal };
        resolveBarrierIfSafe();
        return;
      }
      resolveFromClose(code, signal);
    });
    child.stdin?.end(spec.input);
  });
}
function terminate(child, signal) {
  try {
    child.kill(signal);
  } catch {
  }
}

// src/native-cli.ts
var text = (settings, key, fallback = "") => typeof settings[key] === "string" && settings[key].trim() ? settings[key].trim() : fallback;
async function command(program, args, env, signal) {
  try {
    const result = await runProcess({
      program,
      args,
      env,
      signal,
      timeoutMs: 15e3,
      maxOutputBytes: 4 * 1024 * 1024,
      killOnOutputLimit: true
    });
    if (result.code !== 0 || result.timedOut || result.outputTruncated || signal?.aborted) {
      throw new Error("Command failed");
    }
    return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  } catch {
    throw new Error("Unable to contact the configured CLI. Check the executable path and sign-in.");
  }
}
function nativeTransport(settings) {
  const env = { ...process.env };
  const dataHome = text(settings, "xdgDataHome");
  const stateHome = text(settings, "xdgStateHome");
  if (dataHome) {
    env.XDG_DATA_HOME = dataHome;
  }
  if (stateHome) {
    env.XDG_STATE_HOME = stateHome;
  }
  if (dataHome || stateHome) {
    env.OPENCODE_DB = "opencode.db";
  }
  return {
    api(method, path, signal) {
      return command(
        text(settings, "opencodeExecutable", "opencode"),
        [...stateHome ? ["--standalone"] : [], "api", method, path],
        env,
        signal
      );
    },
    async usage(credential, signal) {
      const headers = {
        Authorization: `Bearer ${credential.access}`,
        "User-Agent": "codex-cli",
        "OpenAI-Beta": "codex-1",
        originator: "Codex Desktop"
      };
      if (credential.accountID) {
        headers["ChatGPT-Account-Id"] = credential.accountID;
      }
      const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
        headers,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(1e4)]) : AbortSignal.timeout(1e4)
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Usage unavailable");
      }
      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error("Usage unavailable");
      }
      const chunks = [];
      let size = 0;
      try {
        for (; ; ) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          size += value.byteLength;
          if (size > 1024 * 1024) {
            throw new Error("Usage response too large");
          }
          chunks.push(value);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } finally {
        await reader.cancel().catch(() => void 0);
      }
    }
  };
}
var orcaProgram = (settings) => text(
  settings,
  "orcaExecutable",
  process.platform === "linux" ? "orca-ide" : process.platform === "win32" ? "orca.exe" : "orca"
);
function quotaProfile(settings) {
  return JSON.stringify([
    text(settings, "xdgDataHome", process.env.XDG_DATA_HOME),
    text(settings, "xdgStateHome", process.env.XDG_STATE_HOME)
  ]);
}
var record = (value) => value && typeof value === "object" ? value : void 0;
function nativeChatTransport(settings, run = command) {
  const program = orcaProgram(settings);
  const local = ["--json", "--environment", "local"];
  return {
    async list(signal) {
      const response = record(await run(program, ["agent", "list", ...local], process.env, signal));
      const rows = record(response?.result)?.agents;
      if (response?.ok !== true || !Array.isArray(rows)) throw new Error("Orca chat listing unavailable");
      const targets = /* @__PURE__ */ new Map();
      for (const item of rows) {
        const row = record(item);
        if (row?.kind !== "chat" || row.agent !== "opencode" && row.agent !== "opencode2" || row.hostId != null && row.hostId !== "local" || typeof row.orcaSessionId !== "string") {
          continue;
        }
        const id = row.orcaSessionId.replace(/^orca_session_id:/, "");
        if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{7,127}$/.test(id) || id.startsWith("term_")) continue;
        const idle = row.state === "done" || row.state === "idle";
        targets.set(id, { id, idle: idle && targets.get(id)?.idle !== false });
      }
      return [...targets.values()];
    },
    async send(id, text2, signal) {
      const response = record(await run(
        program,
        ["agent", "send", `orca_session_id:${id}`, text2, ...local],
        process.env,
        signal
      ));
      const result = record(response?.result);
      if (result?.status === "refused") return "refused";
      if (response?.ok !== true || result?.status !== "accepted") return "unknown";
      const delivery = record(result.receipt)?.delivery;
      if (delivery === "admitted_submitted") return "submitted";
      if (delivery === "admitted_queued") return "queued";
      return "unknown";
    }
  };
}
async function openAccountsPanel(settings) {
  const program = orcaProgram(settings);
  let key = text(settings, "pluginKey");
  if (!key) {
    const result2 = await command(program, ["plugin", "list", "--json"], process.env);
    const matches = result2?.result?.plugins?.filter(
      (plugin) => plugin.pluginKey.endsWith(".opencode-chatgpt-accounts")
    ) ?? [];
    if (matches.length !== 1) {
      throw new Error("Set this plugin\u2019s qualified key in its settings to open the account panel.");
    }
    key = matches[0].pluginKey;
  }
  const result = await command(
    program,
    ["plugin", "open", key, "--panel", "accounts", "--json"],
    process.env
  );
  if (!result?.ok) {
    throw new Error("Unable to open the account panel. Open it from Orca\u2019s right sidebar.");
  }
}

// src/worker.ts
var current;
var settingsSubscription;
var revision = 0;
var stopping = Promise.resolve();
var warningJournal = /* @__PURE__ */ new Map();
async function activate(orca) {
  async function start() {
    const version = ++revision;
    if (current) {
      stopping = current.deactivate();
      current = void 0;
    }
    await stopping;
    const settings = await orca.settings.get();
    if (version !== revision) {
      return;
    }
    current = createWorker(
      nativeTransport(settings),
      () => openAccountsPanel(settings),
      nativeChatTransport(settings),
      { profile: quotaProfile(settings), journal: warningJournal }
    );
    await current.default(orca);
  }
  settingsSubscription = orca.settings.onDidChange(() => {
    void start().catch(() => orca.log("Unable to apply ChatGPT plugin settings."));
  });
  await start();
}
async function deactivate() {
  revision++;
  settingsSubscription?.dispose();
  if (current) {
    stopping = current.deactivate();
    current = void 0;
  }
  await stopping;
}
export {
  deactivate,
  activate as default
};
