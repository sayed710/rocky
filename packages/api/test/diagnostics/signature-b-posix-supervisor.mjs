import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PS_VERIFY_TIMEOUT_MS = 5000;
/**
 * Finite bound for own-group cleanup retries (`process.kill(0, 'SIGKILL')`).
 *
 * Transient denials (e.g., two consecutive EPERM errors before success) recover within this
 * window, while a permanent OS refusal stops retrying instead of keeping the supervisor alive
 * indefinitely. If the OS permanently refuses `SIGKILL` to the group, descendants in the group
 * may survive because this supervisor never signals an unowned or stale numeric PGID/PID.
 */
const CLEANUP_RETRY_INTERVAL_MS = 100;
const MAX_CLEANUP_ATTEMPTS = 10;
const CLEANUP_IPC_FLUSH_TIMEOUT_MS = 250;

let ownGroupVerified = false;
let runnerResultSent = false;
let cleanupSucceeded = false;
let cleanupExhausted = false;
let cleanupAttempts = 0;
let cleanupRetryTimer = null;
let cleanupErrorReportSent = false;
let firstCleanupError = null;
let cleanupErrorFlushPromise = Promise.resolve();

function formatError(err) {
  if (err instanceof Error && typeof err.message === 'string' && err.message.length > 0) {
    const code = typeof err.code === 'string' && err.code.length > 0 ? err.code : null;
    if (code && !err.message.includes(code)) {
      return `${code}: ${err.message}`;
    }
    return err.message;
  }
  return String(err);
}

function isCleanupMessage(message) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return false;
  }
  const keys = Object.keys(message);
  return keys.length === 1 && message.kind === 'cleanup';
}

function sendIpcSafe(payload, options = {}) {
  const { onComplete, triggerCleanupOnFailure = true } = options;
  if (typeof process.send !== 'function' || !process.connected) {
    if (triggerCleanupOnFailure && ownGroupVerified && !cleanupSucceeded) {
      performGroupCleanup();
    }
    if (typeof onComplete === 'function') {
      onComplete(new Error('IPC channel is not connected'));
    }
    return false;
  }

  try {
    process.send(payload, (err) => {
      if (err && triggerCleanupOnFailure && ownGroupVerified && !cleanupSucceeded) {
        performGroupCleanup();
      }
      if (typeof onComplete === 'function') {
        onComplete(err ?? null);
      }
    });
    return true;
  } catch (err) {
    if (triggerCleanupOnFailure && ownGroupVerified && !cleanupSucceeded) {
      performGroupCleanup();
    }
    if (typeof onComplete === 'function') {
      onComplete(err);
    }
    return false;
  }
}

function sendRunnerResultOnce(status, signal, error, onComplete) {
  if (runnerResultSent) {
    if (typeof onComplete === 'function') {
      onComplete(null);
    }
    return;
  }
  runnerResultSent = true;
  sendIpcSafe(
    {
      kind: 'runner-result',
      status: typeof status === 'number' ? status : null,
      signal: typeof signal === 'string' ? signal : null,
      error: typeof error === 'string' ? error : null,
    },
    { onComplete },
  );
}

/**
 * Parse Linux `/proc/self/stat` safely even when `comm` (`argv[0]` / thread name) contains
 * spaces, newlines, or unbalanced parentheses, and verify both `pgrp` and `session` match
 * `expectedPid`.
 *
 * @param {string} statText
 * @param {number} expectedPid
 * @returns {{ ok: boolean, error: string | null, pgid?: number, sid?: number }}
 */
function parseLinuxProcStat(statText, expectedPid) {
  if (typeof statText !== 'string' || statText.length === 0) {
    return {
      ok: false,
      error: 'Unable to parse /proc/self/stat: empty content',
    };
  }

  const firstOpen = statText.indexOf('(');
  const lastClose = statText.lastIndexOf(')');
  if (firstOpen <= 0 || lastClose <= firstOpen) {
    return {
      ok: false,
      error: 'Unable to parse /proc/self/stat: missing process name delimiters',
    };
  }

  const pidPrefix = statText.slice(0, firstOpen);
  if (!/^\d+\s+$/.test(pidPrefix)) {
    return {
      ok: false,
      error: `Unable to parse /proc/self/stat PID prefix: ${JSON.stringify(pidPrefix)}`,
    };
  }
  const parsedPid = Number.parseInt(pidPrefix.trim(), 10);
  if (!Number.isSafeInteger(parsedPid) || parsedPid !== expectedPid) {
    return {
      ok: false,
      error: `/proc/self/stat PID mismatch (expected=${expectedPid}, got=${pidPrefix.trim()})`,
    };
  }

  const afterComm = statText.slice(lastClose + 1);
  if (!/^\s+/.test(afterComm)) {
    return {
      ok: false,
      error: 'Unable to parse /proc/self/stat: missing whitespace after process name',
    };
  }

  const fields = afterComm.trim().split(/\s+/);
  if (fields.length < 4) {
    return {
      ok: false,
      error: 'Unable to parse /proc/self/stat: insufficient fields after process name',
    };
  }

  const [stateField, ppidField, pgrpField, sessionField] = fields;
  if (
    !/^[A-Za-z]$/.test(stateField) ||
    !/^-?\d+$/.test(ppidField) ||
    !/^\d+$/.test(pgrpField) ||
    !/^\d+$/.test(sessionField)
  ) {
    return {
      ok: false,
      error: 'Unable to parse /proc/self/stat: malformed process state or group fields',
    };
  }

  const parsedPgid = Number.parseInt(pgrpField, 10);
  const parsedSid = Number.parseInt(sessionField, 10);
  if (!Number.isSafeInteger(parsedPgid) || parsedPgid <= 0 || !Number.isSafeInteger(parsedSid) || parsedSid <= 0) {
    return {
      ok: false,
      error: `Invalid process group or session in /proc/self/stat (pgid=${pgrpField}, sid=${sessionField})`,
    };
  }

  if (parsedPgid !== expectedPid) {
    return {
      ok: false,
      error: `Refusing to supervise without dedicated process group (pid=${expectedPid}, pgid=${parsedPgid}, sid=${parsedSid})`,
    };
  }

  if (parsedSid !== expectedPid) {
    return {
      ok: false,
      error: `Refusing to supervise without dedicated detached session (pid=${expectedPid}, pgid=${parsedPgid}, sid=${parsedSid})`,
    };
  }

  return { ok: true, error: null, pgid: parsedPgid, sid: parsedSid };
}

function verifyViaPs(expectedPid) {
  let result;
  try {
    result = spawnSync('ps', ['-o', 'pgid=', '-p', String(expectedPid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: PS_VERIFY_TIMEOUT_MS,
    });
  } catch (err) {
    return {
      ok: false,
      error: `Failed to execute ps for PGID verification: ${formatError(err)}`,
    };
  }

  if (result.error) {
    return {
      ok: false,
      error: `Failed to verify process group via ps: ${formatError(result.error)}`,
    };
  }

  if (result.status !== 0) {
    const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
    return {
      ok: false,
      error: `ps exited with status ${String(result.status)}${stderr ? `: ${stderr}` : ''}`,
    };
  }

  const rawPgid = typeof result.stdout === 'string' ? result.stdout.trim() : '';
  if (!/^\d+$/.test(rawPgid)) {
    return {
      ok: false,
      error: `Unable to parse PGID from ps output: ${JSON.stringify(rawPgid)}`,
    };
  }

  const parsedPgid = Number.parseInt(rawPgid, 10);
  if (parsedPgid !== expectedPid) {
    return {
      ok: false,
      error: `Refusing to supervise without dedicated process group (pid=${expectedPid}, pgid=${parsedPgid})`,
    };
  }

  return { ok: true, error: null };
}

function verifyOwnDetachedProcessGroup() {
  if (process.platform === 'win32') {
    return {
      ok: false,
      error: 'POSIX process-group supervisor is not supported on win32',
    };
  }

  if (process.platform === 'linux') {
    let statText;
    try {
      statText = fs.readFileSync('/proc/self/stat', 'utf8');
    } catch (err) {
      return {
        ok: false,
        error: `Failed to read /proc/self/stat for process-group verification: ${formatError(err)}`,
      };
    }
    return parseLinuxProcStat(statText, process.pid);
  }

  return verifyViaPs(process.pid);
}

function finishAfterExhaustedCleanup() {
  const flushExhausted = new Promise((resolve) => {
    if (typeof process.send !== 'function' || !process.connected) {
      resolve();
      return;
    }
    sendIpcSafe(
      {
        kind: 'cleanup-exhausted',
        error: firstCleanupError ?? 'Process-group cleanup exhausted',
        attempts: cleanupAttempts,
      },
      {
        triggerCleanupOnFailure: false,
        onComplete: () => resolve(),
      },
    );
  });

  const boundedFlush = Promise.race([
    Promise.all([cleanupErrorFlushPromise, flushExhausted]),
    new Promise((resolve) => setTimeout(resolve, CLEANUP_IPC_FLUSH_TIMEOUT_MS)),
  ]);

  void boundedFlush.then(() => {
    if (process.connected) {
      try {
        process.disconnect();
      } catch {
        /* ignore disconnect race */
      }
    }
    process.exit(1);
  });
}

function performGroupCleanup() {
  if (!ownGroupVerified || cleanupSucceeded || cleanupExhausted || cleanupRetryTimer !== null) {
    return;
  }

  cleanupAttempts += 1;
  try {
    process.kill(0, 'SIGKILL');
    cleanupSucceeded = true;
  } catch (err) {
    if (firstCleanupError === null) {
      firstCleanupError = formatError(err);
    }

    if (!cleanupErrorReportSent) {
      cleanupErrorReportSent = true;
      cleanupErrorFlushPromise = new Promise((resolve) => {
        sendIpcSafe(
          {
            kind: 'cleanup-error',
            error: firstCleanupError,
          },
          {
            triggerCleanupOnFailure: false,
            onComplete: () => resolve(),
          },
        );
      });
    }

    if (cleanupAttempts >= MAX_CLEANUP_ATTEMPTS) {
      cleanupExhausted = true;
      finishAfterExhaustedCleanup();
      return;
    }

    cleanupRetryTimer = setTimeout(() => {
      cleanupRetryTimer = null;
      performGroupCleanup();
    }, CLEANUP_RETRY_INTERVAL_MS);
  }
}

function main() {
  if (typeof process.send !== 'function' || !process.connected) {
    process.exit(1);
  }

  process.on('error', () => {
    if (ownGroupVerified && !cleanupSucceeded && !process.connected) {
      performGroupCleanup();
    }
  });

  const groupCheck = verifyOwnDetachedProcessGroup();
  if (!groupCheck.ok) {
    sendRunnerResultOnce(null, null, groupCheck.error, () => {
      process.exit(1);
    });
    return;
  }

  const runnerArgs = process.argv.slice(2);
  if (runnerArgs.length === 0) {
    sendRunnerResultOnce(null, null, 'Refusing to spawn runner without Node arguments', () => {
      process.exit(1);
    });
    return;
  }

  ownGroupVerified = true;

  process.on('message', (message) => {
    if (isCleanupMessage(message)) {
      performGroupCleanup();
    }
  });

  process.on('disconnect', () => {
    performGroupCleanup();
  });

  let child;
  try {
    child = spawn(process.execPath, runnerArgs, {
      cwd: process.cwd(),
      env: process.env,
      stdio: 'inherit',
      detached: false,
    });
  } catch (err) {
    sendRunnerResultOnce(null, null, formatError(err));
    return;
  }

  child.on('error', (err) => {
    sendRunnerResultOnce(null, null, formatError(err));
  });

  child.on('exit', (code, signal) => {
    sendRunnerResultOnce(code, signal, null);
  });
}

function isCurrentMainModule() {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) {
    return false;
  }
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(modulePath);
  }
}

if (isCurrentMainModule()) {
  main();
}

export { parseLinuxProcStat, verifyOwnDetachedProcessGroup };
