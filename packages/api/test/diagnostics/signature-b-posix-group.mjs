import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const POSIX_GROUP_INSPECT_TIMEOUT_MS = 2_000;
const POSIX_PROC_MAX_ENTRIES = 100_000;

/**
 * Parse a Linux `/proc/<pid>/stat` line safely, including `comm` values containing spaces,
 * newlines, or unbalanced parentheses, and extract `(pid, state, pgid)`.
 *
 * @param {string} statText
 * @param {number} expectedPid
 * @returns {{ ok: true, pid: number, state: string, pgid: number } | { ok: false, error: string }}
 */
function parseLinuxProcGroupEntry(statText, expectedPid) {
  if (typeof statText !== 'string' || statText.length === 0) {
    return { ok: false, error: 'empty /proc stat entry' };
  }
  const firstOpen = statText.indexOf('(');
  const lastClose = statText.lastIndexOf(')');
  if (firstOpen <= 0 || lastClose <= firstOpen) {
    return { ok: false, error: 'missing process name delimiters' };
  }
  const pidPrefix = statText.slice(0, firstOpen);
  if (!/^\d+\s+$/.test(pidPrefix)) {
    return { ok: false, error: `malformed PID prefix ${JSON.stringify(pidPrefix)}` };
  }
  const parsedPid = Number.parseInt(pidPrefix.trim(), 10);
  if (!Number.isSafeInteger(parsedPid) || parsedPid !== expectedPid) {
    return { ok: false, error: `PID mismatch (expected=${expectedPid}, got=${pidPrefix.trim()})` };
  }
  const afterComm = statText.slice(lastClose + 1);
  if (!/^\s+/.test(afterComm)) {
    return { ok: false, error: 'missing whitespace after process name' };
  }
  const fields = afterComm.trim().split(/\s+/);
  if (fields.length < 3) {
    return { ok: false, error: 'insufficient fields after process name' };
  }
  const [stateField, ppidField, pgrpField] = fields;
  if (!/^[A-Za-z]$/.test(stateField) || !/^-?\d+$/.test(ppidField) || !/^\d+$/.test(pgrpField)) {
    return { ok: false, error: 'malformed process state or group fields' };
  }
  const parsedPgid = Number.parseInt(pgrpField, 10);
  if (!Number.isSafeInteger(parsedPgid) || parsedPgid < 0) {
    return { ok: false, error: `invalid pgid ${JSON.stringify(pgrpField)}` };
  }
  return { ok: true, pid: parsedPid, state: stateField, pgid: parsedPgid };
}

/**
 * Inspect Linux `/proc` process-group members without spawning `ps`.
 *
 * Bounded by wall-clock timeout and maximum scanned entries. Disappearing processes (`ENOENT`,
 * `ESRCH`, `ENOTDIR`) are skipped safely; unreadable or malformed entries fail closed as
 * `'unverified'` unless an active member of `pgid` is positively observed. Returns
 * `'zombies-only'` only when the entire bounded scan completes with no unverified entries, at
 * least one member of `pgid` is positively observed, and every observed member is in `Z`/`X`.
 *
 * @param {number} pgid
 * @param {{
 *   procRoot?: string,
 *   timeoutMs?: number,
 *   maxEntries?: number,
 *   readdirSync?: (path: string) => string[],
 *   readFileSync?: (path: string, encoding: BufferEncoding) => string,
 *   now?: () => number,
 * }} [options]
 * @returns {{ status: 'active' | 'zombies-only' | 'unverified', detail?: string }}
 */
function inspectLinuxProcGroup(pgid, options = {}) {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) {
    return { status: 'unverified', detail: `invalid pgid ${String(pgid)}` };
  }
  const procRoot = options.procRoot ?? '/proc';
  const timeoutMs = options.timeoutMs ?? POSIX_GROUP_INSPECT_TIMEOUT_MS;
  const maxEntries = options.maxEntries ?? POSIX_PROC_MAX_ENTRIES;
  const readdir = options.readdirSync ?? fs.readdirSync;
  const readFile = options.readFileSync ?? fs.readFileSync;
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;

  let entries;
  try {
    // A restricted procfs may silently omit live writers with a different uid.
    const mounts = readFile(path.join(procRoot, 'self', 'mounts'), 'utf8')
      .split('\n').map(line => line.split(/\s+/)).filter(fields => fields[1] === '/proc');
    const options = mounts[0]?.[3];
    if (mounts.length !== 1 || mounts[0][2] !== 'proc' || !options ||
        options.split(',').some(opt => opt.startsWith('hidepid=') && !['hidepid=0', 'hidepid=off'].includes(opt))) {
      return { status: 'unverified', detail: 'cannot verify unrestricted procfs visibility' };
    }
    entries = readdir(procRoot);
  } catch (err) {
    return {
      status: 'unverified',
      detail: `failed to read ${procRoot}: ${err?.code ?? err?.message ?? String(err)}`,
    };
  }
  if (!Array.isArray(entries)) {
    return { status: 'unverified', detail: `unexpected ${procRoot} listing` };
  }
  if (entries.length > maxEntries) {
    return {
      status: 'unverified',
      detail: `${procRoot} entry count ${entries.length} exceeded bound ${maxEntries}`,
    };
  }

  let zombies = 0;
  let firstUnverified = null;
  for (const rawEntry of entries) {
    if (now() > deadline) {
      return {
        status: 'unverified',
        detail: `timed out inspecting ${procRoot} for pgid ${pgid} after ${timeoutMs}ms`,
      };
    }
    const entry = String(rawEntry);
    if (!/^[1-9]\d*$/.test(entry)) continue;
    const pid = Number.parseInt(entry, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;

    const statPath = path.join(procRoot, entry, 'stat');
    let statText;
    try {
      statText = readFile(statPath, 'utf8');
    } catch (err) {
      const code = err?.code;
      if (code === 'ENOENT' || code === 'ESRCH' || code === 'ENOTDIR') {
        continue;
      }
      if (firstUnverified === null) {
        firstUnverified = `failed to read ${statPath}: ${code ?? err?.message ?? String(err)}`;
      }
      continue;
    }

    const parsed = parseLinuxProcGroupEntry(statText, pid);
    if (!parsed.ok) {
      if (firstUnverified === null) {
        firstUnverified = `failed to parse ${statPath}: ${parsed.error}`;
      }
      continue;
    }

    if (parsed.pgid !== pgid) continue;
    if (parsed.state !== 'Z' && parsed.state !== 'X') {
      return { status: 'active' };
    }
    // Field 20 counts the complete thread group, including a zombie leader.
    // A leader can exit via pthread_exit while a sibling still writes artifacts.
    const threads = statText.slice(statText.lastIndexOf(')') + 1).trim().split(/\s+/)[17];
    if (threads !== '1') {
      firstUnverified ??= 'cannot confirm single-threaded zombie at ' + statPath;
      continue;
    }
    zombies += 1;
  }

  if (firstUnverified !== null) {
    return { status: 'unverified', detail: firstUnverified };
  }
  return zombies > 0
    ? { status: 'zombies-only' }
    : { status: 'unverified', detail: `no ${procRoot} entry for pgid ${pgid}` };
}

/**
 * Inspect non-Linux POSIX process group members via `ps -axo pgid=,stat=` to separate active
 * writers from unreaped zombies. Returns `'zombies-only'` only when `ps` succeeds, positively
 * observes at least one member of `pgid`, and every observed member is in `Z`/`X` state; tool
 * errors or missing entries return `'unverified'` so cleanup fails closed.
 *
 * @param {number} pgid
 * @param {{ spawnSync?: typeof spawnSync, timeoutMs?: number }} [options]
 * @returns {{ status: 'active' | 'zombies-only' | 'unverified', detail?: string }}
 */
function inspectPosixGroupViaPs(pgid, options = {}) {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) {
    return { status: 'unverified', detail: `invalid pgid ${String(pgid)}` };
  }
  const runSpawnSync = options.spawnSync ?? spawnSync;
  const timeoutMs = options.timeoutMs ?? POSIX_GROUP_INSPECT_TIMEOUT_MS;
  const res = runSpawnSync('ps', ['-axo', 'pgid=,stat='], {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (res.error || res.status !== 0) {
    return { status: 'unverified', detail: res.error?.code ?? res.error?.message ?? `ps exited ${res.status}` };
  }
  let zombies = 0;
  for (const rawLine of String(res.stdout).split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\S+)/.exec(rawLine);
    if (!match || Number(match[1]) !== pgid) continue;
    if (!match[2].startsWith('Z') && !match[2].startsWith('X')) return { status: 'active' };
    zombies += 1;
  }
  return zombies > 0
    ? { status: 'zombies-only' }
    : { status: 'unverified', detail: `no ps entry for pgid ${pgid}` };
}

/**
 * Inspect POSIX process group members to separate active writers from unreaped zombies (e.g. in
 * containers without an init reaper). Uses bounded `/proc` traversal on Linux so minimal
 * containers without `ps` can still verify zombie-only groups, and `ps -axo pgid=,stat=` on other
 * POSIX platforms. Always fails closed (`'unverified'`) on unreadable/missing/ambiguous state.
 *
 * @param {number} pgid
 * @param {{
 *   platform?: NodeJS.Platform,
 *   procRoot?: string,
 *   timeoutMs?: number,
 *   maxEntries?: number,
 *   readdirSync?: (path: string) => string[],
 *   readFileSync?: (path: string, encoding: BufferEncoding) => string,
 *   now?: () => number,
 *   spawnSync?: typeof spawnSync,
 * }} [options]
 * @returns {{ status: 'active' | 'zombies-only' | 'unverified', detail?: string }}
 */
function inspectPosixGroup(pgid, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'linux') {
    return inspectLinuxProcGroup(pgid, options);
  }
  return inspectPosixGroupViaPs(pgid, options);
}

/**
 * Bounded POSIX read-only process-group exit poll before handing control to directory operations
 * or a retry.
 *
 * Verifies that `-pid` has exited (`ESRCH`) or consists solely of positively identified zombies
 * before returning. Fails closed on timeout, exhausted supervisor cleanup, or inspection errors
 * without sending signals from the parent.
 *
 * @param {{ pid?: number }} child
 * @param {{
 *   timeoutMs?: number,
 *   isCleanupExhausted?: () => boolean,
 *   waitForExhausted?: (cb: () => void) => () => void,
 *   kill?: (pid: number, signal?: string | number) => boolean,
 *   inspectGroup?: (pgid: number) => { status: 'active' | 'zombies-only' | 'unverified', detail?: string },
 * }} [options]
 * @returns {Promise<string | null>}
 */
async function awaitPosixGroupExit(
  child,
  { timeoutMs = 10_000, isCleanupExhausted, waitForExhausted, kill, inspectGroup } = {},
) {
  const pid = child.pid;
  if (pid === undefined) return null;

  const probeKill = kill ?? ((targetPid, sig) => process.kill(targetPid, sig));
  const checkGroup = inspectGroup ?? ((targetPgid) => inspectPosixGroup(targetPgid));
  const deadline = Date.now() + timeoutMs;
  let lastDetail = 'still active';
  for (;;) {
    try {
      probeKill(-pid, 0);
    } catch (error) {
      if (error && error.code === 'ESRCH') return null;
      return `failed to probe process group -${pid}: ${error?.code ?? error?.message ?? String(error)}`;
    }
    const check = checkGroup(pid);
    if (check.status === 'zombies-only') return null;
    lastDetail = check.status === 'active' ? 'active process still in group' : (check.detail ?? 'unverified');
    if (typeof isCleanupExhausted === 'function' && isCleanupExhausted()) {
      return `process group -${pid} remained active after bounded supervisor cleanup (${lastDetail})`;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return `process group -${pid} did not exit within ${timeoutMs}ms (${lastDetail})`;
    }
    await new Promise((resolve) => {
      let settled = false;
      let cancelWait = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof cancelWait === 'function') cancelWait();
        resolve();
      };
      const timer = setTimeout(done, Math.min(25, remaining));
      if (typeof waitForExhausted === 'function') {
        cancelWait = waitForExhausted(done);
      }
    });
  }
}

export {
  awaitPosixGroupExit,
  inspectLinuxProcGroup,
  inspectPosixGroup,
  inspectPosixGroupViaPs,
  parseLinuxProcGroupEntry,
};
