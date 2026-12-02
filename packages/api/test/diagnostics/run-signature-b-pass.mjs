#!/usr/bin/env node
/**
 * Bounded reproduction pass for the Signature B failure (ADR-0140 §4): a `packages/api` test-file
 * subprocess that dies with a bare `'test failed'`, no assertion, no stack, and none of its own
 * tests reported.
 *
 * Every run is instrumented on both sides of the process boundary at once:
 *
 * - **Child side** — `signature-b-preload.cjs` is `--require`d into each per-file child and records
 *   which JS lifecycle path, if any, the child took before dying.
 * - **Parent side** — the built-in `tap` reporter writes to a file while `spec` keeps stdout. That
 *   pairing is the point: Node's runner attaches the child's `exitCode` and `signal` to the error it
 *   throws, `spec` discards them (its `formatError` replaces the error with `error.cause`, the bare
 *   string `'test failed'`), and `tap` serializes them into its YAML block. Running both recovers
 *   the exit status without a custom reporter, without patching Node internals, and without changing
 *   what a human sees on stdout. It is also the only place a dying child's own fatal banner
 *   survives: the runner re-emits child stderr as `test:stderr` reporter events, so a heap
 *   exhaustion's `FATAL ERROR:` lands in the report and never on this process's stderr.
 *
 * The pass is **bounded by construction** and stops at the first capture. The wall-clock ceiling is
 * an absolute deadline enforced *during* a run, not merely consulted before starting another, and
 * expiring it kills the whole process tree — `node:test` spawns one child per test file, so killing
 * only the process this script started would leave workers behind on POSIX. It never retries a
 * failed file and never reruns the suite to get a green result — those would hide the defect rather
 * than explain it.
 *
 * Concurrency is **matched, not lowered**: each run passes the same `--test-concurrency=1` that
 * `packages/api`'s own `npm test` passes, so the pass measures the configuration CI and developers
 * actually run, which is the configuration under which every occurrence has been observed. Running
 * it at Node's default parallelism would be a different experiment, not a stricter one.
 *
 * A pass that captures nothing proves nothing beyond "not observed in N runs", and the printed
 * summary says so; a pass containing a run whose report could not be read says it is inconclusive
 * instead.
 *
 * Usage, from `packages/api` (compile first: `npx tsc -p tsconfig.test.json`):
 *
 *     node ./test/diagnostics/run-signature-b-pass.mjs \
 *       [--runs 20] [--max-minutes 45] [--out <dir>] [--target <glob>]
 */

import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { freemem, tmpdir, totalmem } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = path.resolve(HERE, '../..');
const { correlate, fatalMarkersIn, parseTapFailures, readChildLogs } =
  createRequire(import.meta.url)('./signature-b-correlate.cjs');

/** Every option this script accepts, so one cannot be consumed as another's value. */
const KNOWN_FLAGS = new Set(['runs', 'max-minutes', 'out', 'package', 'target']);

/** Refuse before anything is created or spawned; a usage error must not leave artifacts behind. */
function usageError(message) {
  console.error(message);
  process.exit(2);
}

/**
 * Read one option's value, rejecting an option that was given no value.
 *
 * `--out --target file` must be a usage error rather than a request to create a directory called
 * `--target`, which would then silently write diagnostic artifacts somewhere nobody expects.
 *
 * @param {string} name
 * @param {string|number} fallback
 * @returns {string|number}
 */
const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const value = process.argv[at + 1];
  if (value === undefined) usageError(`--${name} requires a value`);
  if (value.startsWith('--') && KNOWN_FLAGS.has(value.slice(2))) {
    usageError(`--${name} requires a value; got the option ${value}`);
  }
  return value;
};

/**
 * A ceiling that does not describe a real experiment must stop the run, not shrink it.
 *
 * `--runs 0`, a negative value or a typo would otherwise execute nothing and still print that
 * Signature B was not observed — an empty experiment presented as a clean pass, which is the exact
 * dishonesty this whole diagnostic exists to avoid.
 *
 * @param {string} name
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number}
 */
function positiveNumber(name, raw, fallback, { integer = false } = {}) {
  if (raw === fallback) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    usageError(`--${name} must be a positive number; got ${JSON.stringify(raw)}`);
  }
  if (integer && !Number.isInteger(value)) {
    usageError(`--${name} must be a whole number of runs; got ${JSON.stringify(raw)}`);
  }
  return value;
}

// `--runs 1.5` would otherwise run twice, exceeding the ceiling the pass just declared. Minutes are
// a duration and are legitimately fractional, so the integer rule belongs to the count alone.
const maxRuns = positiveNumber('runs', flag('runs', 20), 20, { integer: true });
const maxMs = positiveNumber('max-minutes', flag('max-minutes', 45), 45) * 60_000;
const rawOut = flag('out', null);

// What each run executes. The default is the whole compiled suite, which is what reproducing
// Signature B requires; `--target` exists so this script's own tests can point a run at one trivial
// file instead of launching a second copy of the suite against the same database.
const target = flag('target', 'dist-test/test/**/*.test.js');

// Which package a run executes in. Signature B has been observed in `packages/persistence` as well
// as `packages/api`, and a runner that can only ever run one of them cannot capture it in the
// other. Resolved against `packages/api` so `--package ../persistence` reads the way it is written,
// and defaulting to this package so every existing invocation means exactly what it meant before.
const packageDir = path.resolve(API_DIR, String(flag('package', '.')));

// Fail closed before any artifact is created: without this flag Node writes the whole environment
// into every diagnostic report.
if (!process.allowedNodeEnvironmentFlags.has('--report-exclude-env')) {
  usageError(
    `refusing to run: Node ${process.version} lacks --report-exclude-env, so diagnostic reports would leak the environment. Update to the latest Node 22.x or 24.x.`,
  );
}

// The fallback is computed only when --out is absent: an argument is evaluated before the call,
// so an eager mkdtemp would create an unused directory on every run that supplies its own.
//
// Resolved against THIS process's working directory, because the paths derived from it are used by
// two processes with different ones: this process creates and reads them, while the spawned runner
// resolves the same strings against the package it was pointed at. Left relative, `--out artifacts`
// with `--package ../persistence` would have the child write its report into the other package and
// this process look for it here — a pass that cannot read its own run.
const outDir = path.resolve(rawOut ?? fs.mkdtempSync(path.join(tmpdir(), 'sigb-pass-')));

/**
 * Make the artifact directory owner-only, or refuse to write into it.
 *
 * `mkdirSync`'s `mode` applies only when the directory is created, so a `--out` that already exists
 * keeps whatever permissions it had — and a captured `run<N>.tap` holds raw suite output. Where
 * POSIX permission bits are meaningful this narrows an existing directory to `0700` and verifies it
 * took, refusing if it did not. **On Windows this guarantee is not offered**: `chmod` there sets
 * only the read-only bit, ACLs are what actually govern access, and claiming a POSIX mode was
 * enforced would be a false statement about the filesystem.
 *
 * @param {string} dir
 */
function ensurePrivateDirectory(dir) {
  const existed = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    if (existed) console.log('note: on Windows the artifact directory inherits its ACLs; POSIX modes are not enforced here.');
    return;
  }
  if (!existed) return;
  const before = fs.statSync(dir).mode & 0o777;
  if ((before & 0o077) === 0) return;
  fs.chmodSync(dir, 0o700);
  const after = fs.statSync(dir).mode & 0o777;
  if ((after & 0o077) !== 0) {
    usageError(`--out ${dir} is group/world accessible (mode ${after.toString(8)}) and could not be secured`);
  }
  console.log(`note: narrowed ${dir} from mode ${before.toString(8)} to 700 before writing artifacts.`);
}

const REFUSAL_MARKER_FILENAME = 'cleanup-refused.json';
const OWNERSHIP_SENTINEL_FILENAME = 'run-ownership.lock';
const refusalMarkerPath = path.join(outDir, REFUSAL_MARKER_FILENAME);
const ownershipSentinelPath = path.join(outDir, OWNERSHIP_SENTINEL_FILENAME);

ensurePrivateDirectory(outDir);

// A pass owns its artifact directory: it empties each run's child logs so that no earlier run can
// lend it evidence. That is right for the logs and fatal for a capture — reusing an `--out` would
// delete the child logs an earlier pass captured while leaving its `capture.json` behind, and the
// directory would then assert a termination whose evidence no longer exists. Deleting the old
// capture instead would be worse: it is the rarest artifact this produces. So refuse, here, before
// anything is created or spawned.
if (fs.existsSync(path.join(outDir, 'capture.json'))) {
  usageError(`--out ${outDir} already holds a capture from an earlier pass; move it aside or choose another directory`);
}
if (fs.existsSync(refusalMarkerPath)) {
  usageError(
    `--out ${outDir} holds a cleanup-refusal marker (${REFUSAL_MARKER_FILENAME}) from an earlier pass whose process tree failed cleanup; move it aside or choose another directory`,
  );
}
if (fs.existsSync(ownershipSentinelPath)) {
  usageError(
    `--out ${outDir} holds a run-ownership sentinel (${OWNERSHIP_SENTINEL_FILENAME}) from an earlier or active pass without verified cleanup; move it aside or choose another directory`,
  );
}

/**
 * Atomically claim exclusive run ownership of `outDir` before any runner is spawned or any old
 * artifact directory is emptied. Retained on cleanup refusal or interrupted exit with unresolved
 * writers so a same-`--out` retry refuses even if writing `cleanup-refused.json` fails.
 */
function acquireOwnershipSentinel() {
  const payload = `${JSON.stringify(
    {
      pid: process.pid,
      startedAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`;
  let fd = null;
  let created = false;
  try {
    fd = fs.openSync(ownershipSentinelPath, 'wx', 0o600);
    created = true;
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    try {
      const dirFd = fs.openSync(outDir, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      /* directory fsync is unsupported on some platforms/filesystems */
    }
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
    if (created) {
      try {
        fs.rmSync(ownershipSentinelPath, { force: true });
      } catch {
        /* ignore sentinel cleanup failure */
      }
    }
    if (err && err.code === 'EEXIST') {
      usageError(
        `--out ${outDir} holds a run-ownership sentinel (${OWNERSHIP_SENTINEL_FILENAME}) from an earlier or active pass without verified cleanup; move it aside or choose another directory`,
      );
    }
    usageError(
      `failed to create run-ownership sentinel ${ownershipSentinelPath}: ${err?.code ?? err?.message ?? String(err)}`,
    );
  }
}

acquireOwnershipSentinel();
// Recheck protected artifacts while holding the newly acquired exclusive lock so a second pass
// that paused before acquiring the lock cannot delete an earlier pass's capture or refusal files.
if (fs.existsSync(path.join(outDir, 'capture.json'))) {
  releaseOwnershipSentinel();
  usageError(`--out ${outDir} already holds a capture from an earlier pass; move it aside or choose another directory`);
}
if (fs.existsSync(refusalMarkerPath)) {
  releaseOwnershipSentinel();
  usageError(
    `--out ${outDir} holds a cleanup-refusal marker (${REFUSAL_MARKER_FILENAME}) from an earlier pass whose process tree failed cleanup; move it aside or choose another directory`,
  );
}
console.log(`Signature B bounded pass — ceiling ${maxRuns} runs or ${maxMs / 60_000} minutes, stopping at first capture.`);
console.log(`Artifacts: ${outDir}\n`);

/**
 * Inspect POSIX process group members via `ps -axo pgid=,stat=` to separate active writers from
 * unreaped zombies (e.g. in containers without an init reaper). Returns `'zombies-only'` only
 * when `ps` succeeds, positively observes at least one member of `pgid`, and every observed member
 * is in `Z`/`X` state; tool errors or missing entries return `'unverified'` so cleanup fails closed.
 *
 * @param {number} pgid
 * @returns {{ status: 'active' | 'zombies-only' | 'unverified', detail?: string }}
 */
function inspectPosixGroup(pgid) {
  const res = spawnSync('ps', ['-axo', 'pgid=,stat='], {
    encoding: 'utf8',
    timeout: 2_000,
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
 * Terminate a Windows run's reachable process tree via `taskkill /F /T`.
 *
 * `taskkill /F /T` can only walk a tree while `child` is still alive; once `child` has already
 * exited, Windows offers no process-group handle and probing `child.pid` would risk touching a
 * reused PID. Once a `/T` kill is attempted, any non-zero exit must fail closed even if the root
 * PID itself is absent, because descendants with redirected or detached stdio may still survive.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @returns {string | null} Error message if signaling failed, or `null` if signaled or already gone.
 */
function killTree(child) {
  const pid = child.pid;
  if (pid === undefined || process.platform !== 'win32') return null;
  if (child.exitCode !== null || child.signalCode !== null) return null;
  const res = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: 10_000,
  });
  if (res.error) return `taskkill failed for PID ${pid}: ${res.error.code ?? res.error.message}`;
  if (res.status !== 0) {
    const stderrText = (res.stderr ?? '').trim();
    return `taskkill exited ${res.status} for PID ${pid}${stderrText ? `: ${stderrText}` : ''}`;
  }
  return null;
}

let activeRunNumber = null;
let retainOwnershipSentinel = false;

/**
 * Release the run-ownership sentinel only after cleanup has been verified safe for reuse.
 */
function releaseOwnershipSentinel() {
  try {
    fs.rmSync(ownershipSentinelPath, { force: true });
  } catch (err) {
    console.error(
      `failed to release run-ownership sentinel ${ownershipSentinelPath}: ${err?.code ?? err?.message ?? String(err)}`,
    );
    process.exitCode = process.exitCode || 1;
  }
}

/**
 * Atomically persist a durable refusal marker in `outDir` before returning from any failed
 * cleanup or interrupt boundary so a later invocation reusing the same `--out` refuses before
 * deleting retained artifacts or racing surviving writers.
 *
 * @param {string} reason
 * @returns {string | null} Error message if writing the marker failed, or `null` on success.
 */
function writeRefusalMarker(reason) {
  const tmpPath = path.join(
    outDir,
    `.${REFUSAL_MARKER_FILENAME}.${process.pid}.${Date.now()}.tmp`,
  );
  const payload = `${JSON.stringify(
    {
      run: activeRunNumber,
      pid: process.pid,
      recordedAt: new Date().toISOString(),
      reason,
    },
    null,
    2,
  )}\n`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, refusalMarkerPath);
    try {
      const dirFd = fs.openSync(outDir, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      /* directory fsync is unsupported on some platforms/filesystems */
    }
    return null;
  } catch (markerErr) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore close failure during error cleanup */
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore temp cleanup failure */
    }
    return `failed to write refusal marker ${refusalMarkerPath}: ${markerErr?.code ?? markerErr?.message ?? String(markerErr)}`;
  }
}

/**
 * Release the parent's references to a child process and its stdio pipes on cleanup failure so
 * a surviving descendant holding inherited file descriptors cannot keep the pass runner alive.
 *
 * @param {import('node:child_process').ChildProcess} child
 */
function releaseChildHandles(child) {
  if (child.connected) {
    try {
      child.disconnect();
    } catch {
      /* ignore disconnect race */
    }
  }
  const streams = new Set([child.stdin, child.stdout, child.stderr, ...(child.stdio ?? [])]);
  for (const stream of streams) {
    if (
      stream &&
      stream !== process.stdin &&
      stream !== process.stdout &&
      stream !== process.stderr
    ) {
      if (typeof stream.unpipe === 'function') {
        try {
          stream.unpipe();
        } catch {
          /* ignore unpipe errors */
        }
      }
      if (typeof stream.removeAllListeners === 'function') {
        try {
          stream.removeAllListeners('data');
        } catch {
          /* ignore listener removal errors */
        }
      }
      if (typeof stream.on === 'function') {
        try {
          stream.on('error', () => {});
        } catch {
          /* ignore error listener attachment errors */
        }
      }
      if (typeof stream.destroy === 'function') {
        try {
          stream.destroy();
        } catch {
          /* ignore stream teardown errors */
        }
      }
      if (typeof stream.unref === 'function') {
        try {
          stream.unref();
        } catch {
          /* ignore unref errors */
        }
      }
    }
  }
  if (typeof child.unref === 'function') {
    try {
      child.unref();
    } catch {
      /* ignore unref errors */
    }
  }
}

/**
 * Bounded POSIX read-only process-group exit poll before handing control to directory operations
 * or a retry.
 *
 * Verifies that `-pid` has exited (`ESRCH`) or consists solely of positively identified zombies
 * before returning. Fails closed on timeout, exhausted supervisor cleanup, or inspection errors
 * without sending signals from the parent.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ timeoutMs?: number, isCleanupExhausted?: () => boolean, waitForExhausted?: (cb: () => void) => () => void }} [options]
 * @returns {Promise<string | null>}
 */
async function awaitPosixGroupExit(child, { timeoutMs = 10_000, isCleanupExhausted, waitForExhausted } = {}) {
  const pid = child.pid;
  if (pid === undefined) return null;

  const deadline = Date.now() + timeoutMs;
  let lastDetail = 'still active';
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if (error && error.code === 'ESRCH') return null;
      return `failed to probe process group -${pid}: ${error?.code ?? error?.message ?? String(error)}`;
    }
    const check = inspectPosixGroup(pid);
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

/**
 * Shared cleanup owner for the run currently in flight, so normal close, deadline timeout, and
 * `SIGINT`/`SIGTERM` converge on one awaited cleanup boundary without signaling twice or racing.
 *
 * @type {{ cleanup: () => Promise<string | null> } | null}
 */
let activeRun = null;

/**
 * The report directory of the run in flight, for the same reason `activeRun` exists.
 *
 * An interrupt reaches this process between a child writing a report and this script reading and
 * deleting it, and a report body carries the command line (the environment is excluded via
 * `--report-exclude-env`). Killing the tree without this would leave that file on disk.
 *
 * @type {string | null}
 */
let activeReportDir = null;
let interrupted = false;
let interruptedExitCode = null;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (interrupted) return;
    interrupted = true;
    interruptedExitCode = signal === 'SIGINT' ? 130 : 143;
    void (async () => {
      let cleanupErr = null;
      if (activeRun !== null) {
        cleanupErr = await activeRun.cleanup();
        if (cleanupErr !== null) {
          retainOwnershipSentinel = true;
          console.error(cleanupErr);
          process.exitCode = interruptedExitCode;
          return;
        }
      }
      if (retainOwnershipSentinel) {
        process.exitCode = interruptedExitCode;
        return;
      }
      if (activeReportDir !== null) {
        try {
          fs.rmSync(activeReportDir, { recursive: true, force: true });
          activeReportDir = null;
        } catch (rmErr) {
          retainOwnershipSentinel = true;
          console.error(
            `failed to remove active report directory ${activeReportDir}: ${rmErr?.code ?? rmErr?.message ?? String(rmErr)}`,
          );
          process.exitCode = interruptedExitCode;
          return;
        }
      }
      releaseOwnershipSentinel();
      // 128 + signal number, the conventional shell encoding for "terminated by this signal".
      process.exit(interruptedExitCode);
    })();
  });
}

function spawnPosixSupervisor(runnerArgs, env) {
  return spawn(
    process.execPath,
    ['--report-exclude-env', path.join(HERE, 'signature-b-posix-supervisor.mjs'), ...runnerArgs],
    {
      cwd: packageDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      detached: true,
    },
  );
}

function runPosixOnce(runnerArgs, env, budgetMs) {
  return new Promise((resolve) => {
    const child = spawnPosixSupervisor(runnerArgs, env);
    let stderr = '';
    let timedOut = false;
    let finishing = false;
    let runnerResult = null;
    let childError = null;
    let wrapperCleanupError = null;
    let supervisorCleanupExhausted = false;
    let exhaustedListener = null;
    /** @type {Promise<string | null> | null} */
    let cleanupPromise = null;

    const closed = new Promise((res) => child.once('close', res));

    if (child.stdout) {
      child.stdout.pipe(process.stdout, { end: false });
    }

    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-64 * 1024);
    });

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'runner-result' && runnerResult === null) {
        runnerResult = {
          status: msg.status ?? null,
          signal: msg.signal ?? null,
          error: msg.error ? new Error(String(msg.error)) : null,
        };
        void finish();
      } else if (msg.kind === 'cleanup-error' && msg.error) {
        if (wrapperCleanupError === null) {
          wrapperCleanupError = String(msg.error);
        }
      } else if (msg.kind === 'cleanup-exhausted') {
        if (wrapperCleanupError === null && msg.error) {
          wrapperCleanupError = String(msg.error);
        }
        supervisorCleanupExhausted = true;
        if (exhaustedListener !== null) {
          const listener = exhaustedListener;
          exhaustedListener = null;
          listener();
        }
      }
    });

    function cleanup() {
      if (cleanupPromise === null) {
        cleanupPromise = (async () => {
          clearTimeout(deadline);
          if (child.connected) {
            try {
              child.send({ kind: 'cleanup' }, () => {});
            } catch {
              /* channel closing is observed via tree/close state below */
            }
          }
          const treeError = await awaitPosixGroupExit(child, {
            isCleanupExhausted: () => supervisorCleanupExhausted,
            waitForExhausted: (cb) => {
              exhaustedListener = cb;
              return () => {
                if (exhaustedListener === cb) exhaustedListener = null;
              };
            },
          });
          let closeError = null;
          if (treeError === null) {
            let closeTimer = null;
            const closedInTime = await Promise.race([
              closed.then(() => true),
              new Promise((res) => {
                closeTimer = setTimeout(() => res(false), 1_000);
              }),
            ]);
            clearTimeout(closeTimer);
            if (!closedInTime) {
              closeError = `POSIX supervisor (PID ${child.pid ?? 'unknown'}) did not close within 1000ms after process-group exit`;
            }
          }
          const err = [wrapperCleanupError, treeError, closeError].filter(Boolean).join('; ') || null;
          if (err !== null || (child.exitCode === null && child.signalCode === null)) {
            releaseChildHandles(child);
          }
          if (err !== null) {
            retainOwnershipSentinel = true;
            const markerErr = writeRefusalMarker(err);
            if (markerErr !== null) {
              return `${err}; ${markerErr}`;
            }
          }
          return err;
        })();
      }
      return cleanupPromise;
    }

    activeRun = { cleanup };

    async function finish() {
      if (finishing) return;
      finishing = true;
      clearTimeout(deadline);
      const cleanupError = await cleanup();
      if (cleanupError === null) activeRun = null;
      const status = runnerResult ? runnerResult.status : null;
      const signal = runnerResult ? runnerResult.signal : null;
      const error =
        childError ??
        runnerResult?.error ??
        (!timedOut && runnerResult === null
          ? new Error('POSIX supervisor closed before reporting runner-result')
          : null);
      resolve({ status, signal, timedOut, error, cleanupError, stderr });
    }

    const deadline = setTimeout(() => {
      timedOut = true;
      void finish();
    }, budgetMs);

    child.on('error', (error) => {
      childError = error;
      void finish();
    });

    child.on('exit', (status, signal) => {
      if (runnerResult === null && childError === null && !timedOut) {
        const fallbackTimer = setTimeout(() => {
          if (runnerResult === null && childError === null && !timedOut) {
            childError = new Error(
              `POSIX supervisor exited before runner-result (status=${status}, signal=${signal})`,
            );
            void finish();
          }
        }, 50);
        fallbackTimer.unref();
      }
    });

    child.on('close', (status, signal) => {
      if (runnerResult === null && childError === null && !timedOut) {
        childError = new Error(
          `POSIX supervisor exited before runner-result (status=${status}, signal=${signal})`,
        );
      }
      void finish();
    });
  });
}

/**
 * Execute one instrumented suite run under an absolute deadline.
 *
 * Asynchronous rather than `spawnSync` because the deadline must be able to act *while* a run is
 * in flight — a hung `node --test` would otherwise block the loop past the declared ceiling — and
 * because killing a tree requires a handle the synchronous API never yields.
 *
 * @param {string} tapPath
 * @param {string} logDir
 * @param {string} reportDir
 * @param {number} budgetMs
 * @returns {Promise<{ status: number|null, signal: string|null, timedOut: boolean, error: Error|null, cleanupError: string|null, stderr: string }>}
 */
function runOnce(tapPath, logDir, reportDir, budgetMs) {
  const runnerArgs = [
    '--require', path.join(HERE, 'signature-b-preload.cjs'),
    // Node writes one of these, named after the pid that died, when it dies of its OWN fatal
    // error — a V8 heap exhaustion, an internal assertion. Measured here: a heap exhaustion
    // leaves a report, while `process.abort()` and an external kill leave none, and all three
    // can leave exit code 134. The report is therefore what separates a fault Node suffered
    // from a status something else chose, and unlike the printed banner it is attributable to
    // an exact process rather than to a position in the report stream.
    // Reports embed the full environment by default; exclude it so inherited secrets never land
    // in these artifacts.
    '--report-on-fatalerror', '--report-exclude-env', `--report-directory=${reportDir}`,
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    '--test-reporter=tap', `--test-reporter-destination=${tapPath}`,
    '--test', '--test-concurrency=1', target,
  ];
  const env = { ...process.env, SIGB_LOG_DIR: logDir };
  if (process.platform !== 'win32') {
    return runPosixOnce(runnerArgs, env, budgetMs);
  }

  return new Promise((resolve) => {
    // Windows-only direct spawn (`runPosixOnce` handles POSIX runs via the supervisor above).
    const child = spawn(
      process.execPath,
      runnerArgs,
      {
        cwd: packageDir,
        env,
        // Pipe and forward `spec` stdout through this parent rather than sharing fd 1 directly, so
        // a surviving descendant cannot keep an outer caller's stdout pipe open after cleanup
        // failure. Only stderr is buffered for known fatal markers.
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stderr = '';
    let timedOut = false;
    let finishing = false;
    let treeSignaled = false;
    let signalKillError = null;
    /** @type {Promise<string | null> | null} */
    let cleanupPromise = null;

    const WIN_CLOSE_GRACE_MS = 1_000;
    const closed = new Promise((res) => child.once('close', (status, signal) => res({ status, signal })));
    let closedInfo = null;
    void closed.then((info) => {
      closedInfo = info;
    });

    function ensureCleanup() {
      if (cleanupPromise === null) {
        cleanupPromise = (async () => {
          clearTimeout(deadline);
          const alreadySignaled = treeSignaled;
          treeSignaled = true;
          const alreadyExited = child.exitCode !== null || child.signalCode !== null;
          let initialError = null;
          let retryError = null;
          if (!alreadyExited) {
            initialError = alreadySignaled ? signalKillError : killTree(child);
            if (initialError !== null && child.exitCode === null && child.signalCode === null) {
              await new Promise((resolve) => {
                let settled = false;
                const done = () => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  child.off('exit', done);
                  resolve();
                };
                const timer = setTimeout(done, 100);
                child.once('exit', done);
              });
              if (child.exitCode === null && child.signalCode === null) {
                retryError = killTree(child);
              }
            }
          } else if (alreadySignaled) {
            initialError = signalKillError;
          }

          let closeError = null;
          if (child.pid !== undefined && initialError === null && retryError === null) {
            let closeTimer = null;
            const closedInTime = await Promise.race([
              closed.then(() => true),
              new Promise((res) => {
                closeTimer = setTimeout(() => res(false), WIN_CLOSE_GRACE_MS);
              }),
            ]);
            clearTimeout(closeTimer);
            if (!closedInTime) {
              const exited = child.exitCode !== null || child.signalCode !== null;
              closeError = exited
                ? `Windows runner (PID ${child.pid}) exited without closing stdio within ${WIN_CLOSE_GRACE_MS}ms; a surviving descendant may still hold local stdout/stderr`
                : `Windows runner (PID ${child.pid}) did not close within ${WIN_CLOSE_GRACE_MS}ms`;
            }
          }

          const err = [initialError, retryError, closeError].filter(Boolean).join('; ') || null;
          if (err !== null || (child.exitCode === null && child.signalCode === null)) {
            releaseChildHandles(child);
          }
          if (err !== null) {
            retainOwnershipSentinel = true;
            const markerErr = writeRefusalMarker(err);
            if (markerErr !== null) {
              return `${err}; ${markerErr}`;
            }
          }
          return err;
        })();
      }
      return cleanupPromise;
    }

    activeRun = { cleanup: ensureCleanup };

    if (child.stdout) {
      child.stdout.pipe(process.stdout, { end: false });
    }

    child.stderr?.on('data', (chunk) => {
      // Bounded: only the tail can carry a fatal marker, and the suite's own output is unbounded.
      stderr = `${stderr}${chunk}`.slice(-64 * 1024);
    });

    async function finish(status, signal, error) {
      if (finishing) return;
      finishing = true;
      clearTimeout(deadline);
      const cleanupError = await ensureCleanup();
      if (cleanupError === null) activeRun = null;
      const finalStatus = status ?? closedInfo?.status ?? null;
      const finalSignal = signal ?? closedInfo?.signal ?? null;
      resolve({ status: finalStatus, signal: finalSignal, timedOut, error, cleanupError, stderr });
    }

    const deadline = setTimeout(() => {
      timedOut = true;
      void finish(null, null, null);
    }, budgetMs);

    child.on('error', (error) => {
      void finish(null, null, error);
    });
    child.on('close', (status, signal) => {
      void finish(status, signal, null);
    });
  });
}

const startedAt = Date.now();
const runs = [];
let capture = null;
let artifactWriteError = false;

for (let run = 1; run <= maxRuns; run++) {
  if (interrupted) break;
  const elapsed = Date.now() - startedAt;
  if (elapsed >= maxMs) {
    console.log(`ceiling reached: ${Math.round(elapsed / 1000)}s elapsed`);
    break;
  }

  const tapPath = path.join(outDir, `run${run}.tap`);
  const logDir = path.join(outDir, `child-logs-run${run}`);
  const reportDir = path.join(outDir, `reports-run${run}`);
  // Emptied, not merely created. `mkdirSync` is happy with a directory that already holds an
  // interrupted pass's artifacts, and this is the same staleness the correlator refuses on the child
  // -log side: a leftover report would be counted as this run's, and since a report is attributed by
  // the pid in its name, a reused pid would let a file that merely chose its exit status inherit a
  // native fault it never suffered.
  fs.rmSync(logDir, { recursive: true, force: true });
  fs.rmSync(reportDir, { recursive: true, force: true });
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
  activeReportDir = reportDir;

  const freeBefore = freemem();
  const startedRun = Date.now();
  activeRunNumber = run;
  const result = await runOnce(tapPath, logDir, reportDir, Math.max(1, maxMs - elapsed));
  activeRunNumber = null;
  const durationMs = Date.now() - startedRun;
  if (interrupted) break;

  // A run whose report cannot be read — or whose process tree failed bounded cleanup — has not
  // answered the question cleanly, and must not be filed next to the runs that did or proceed to a
  // retry. Reporting it as "zero captures" would let a broken pass look like a quiet one.
  let records = [];
  const errors = [];
  if (result.error) errors.push(`${result.error.name}: ${result.error.message}`);
  if (result.timedOut) errors.push('run exceeded the wall-clock ceiling');
  if (result.cleanupError) errors.push(result.cleanupError);
  let collectionError = errors.length > 0 ? errors.join('; ') : null;
  if (collectionError === null) {
    try {
      const isWin = process.platform === 'win32';
      const tapText = fs.readFileSync(tapPath, 'utf8');
      records = correlate(
        parseTapFailures(tapText, { isWindows: isWin }),
        readChildLogs(logDir),
        { isWindows: isWin },
      );
    } catch (error) {
      collectionError = `${error.name}: ${error.message}`;
    }
  }

  // Names only. A report BODY carries the whole command line (the environment is excluded via
  // `--report-exclude-env`), so the body is never retained and never printed. The name is the whole
  // of the evidence: Node writes one only for a fault it suffered itself, and names it after the
  // pid that died.
  let reportFiles = [];
  try {
    reportFiles = fs.readdirSync(reportDir);
  } catch {
    /* nothing wrote one, which is itself the observation */
  }
  // Deleted here rather than on the way out of a branch, so that a run which is captured, a run
  // which is clean and a run whose report could not be read all leave the same nothing behind.
  // Skip removal if tree cleanup itself failed so we do not race surviving writers.
  if (result.cleanupError === null) {
    try {
      fs.rmSync(reportDir, { recursive: true, force: true });
    } catch (rmErr) {
      retainOwnershipSentinel = true;
      const rmMsg = `failed to remove report directory ${reportDir}: ${rmErr?.code ?? rmErr?.message ?? String(rmErr)}`;
      collectionError = collectionError ? `${collectionError}; ${rmMsg}` : rmMsg;
    }
  } else {
    retainOwnershipSentinel = true;
  }
  activeReportDir = null;

  // Attributed to the failure whose child wrote it. A run can hold several failures, and a single
  // flat list cannot say which child suffered the fault — which is the only thing the report was
  // collected to say.
  for (const record of records) {
    const pid = record.child?.pid ?? null;
    record.reportFiles = pid === null ? [] : reportFiles.filter((name) => name.includes(`.${pid}.`));
  }

  const summary = {
    run,
    durationMs,
    runnerExitCode: result.status,
    // Set by this script's own deadline, never inferred from `signal`. A child that terminates
    // itself by signal is not a run that ran out of time, and reporting it as one would misattribute
    // the very kind of termination this diagnostic exists to identify.
    timedOut: result.timedOut,
    freeMemBeforeMb: Math.round(freeBefore / 1048576),
    freeMemAfterMb: Math.round(freemem() / 1048576),
    totalMemMb: Math.round(totalmem() / 1048576),
    captures: records.length,
    reportFiles: reportFiles.length,
    collectionError,
  };
  runs.push(summary);
  // Emit any refusal/collection error before fallible artifact writes so ENOSPC on summary.json
  // cannot mask the original cleanup refusal on stderr.
  if (collectionError !== null) {
    console.error(collectionError);
  }
  let summaryWriteError = null;
  try {
    fs.writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify({ runs }, null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    summaryWriteError = `failed to write summary.json: ${err?.code ?? err?.message ?? String(err)}`;
    console.error(summaryWriteError);
    artifactWriteError = true;
    process.exitCode = 1;
  }
  console.log(
    `run ${run}: ${Math.round(durationMs / 1000)}s  runnerExit=${result.status}  ` +
      `captures=${records.length}  freeMb ${summary.freeMemBeforeMb}->${summary.freeMemAfterMb}` +
      (collectionError === null ? '' : `  COLLECTION FAILED: ${collectionError}`),
  );

  if (collectionError !== null) {
    console.error(`\nRun ${run} produced no readable diagnostic result. Stopping rather than reporting a clean pass.`);
    process.exitCode = 1;
    break;
  }
  if (summaryWriteError !== null) {
    break;
  }

  if (records.length > 0) {
    // A child's fatal banner reaches the REPORT, never this process's stderr: the runner reads each
    // child's stderr line by line and re-emits it as a `test:stderr` reporter event. Measured on a
    // real bounded heap exhaustion, this process's stderr held zero bytes while the report held the
    // whole banner. So the markers come from each record's own region of the report, and this
    // process's stderr is recorded separately, as what it actually is: the runner's own.
    const fatalMarkers = [...new Set(records.flatMap((record) => record.fatalMarkers))];
    const candidateCapture = { run, records, fatalMarkers, reportFiles, runnerStderrMarkers: fatalMarkersIn(result.stderr) };
    try {
      fs.writeFileSync(path.join(outDir, 'capture.json'), `${JSON.stringify(candidateCapture, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      console.error(`failed to write capture.json: ${err?.code ?? err?.message ?? String(err)}`);
      artifactWriteError = true;
      process.exitCode = 1;
      break;
    }
    capture = candidateCapture;
    // The raw TAP has served its purpose the moment `capture.json` exists — which now includes the
    // fatal markers read out of it, the evidence the first real capture of this investigation lost
    // by looking for them on the parent's stderr instead. It is a full transcript of whatever the
    // suite printed, so keeping it past the normalised record retains arbitrary test output for no
    // diagnostic gain; the child logs stay, being enumerated lifecycle events.
    fs.rmSync(tapPath, { force: true });
    console.log(`\nCAPTURED on run ${run}:\n${records.map((r) => JSON.stringify(r, null, 2)).join('\n')}`);
    console.log(`\nRaw TAP discarded; the normalised record is ${path.join(outDir, 'capture.json')}.`);
    break;
  }

  // A clean run's artifacts answer nothing and would otherwise grow without bound across the pass.
  fs.rmSync(logDir, { recursive: true, force: true });
  fs.rmSync(tapPath, { force: true });
}

if (interrupted) {
  process.exitCode = interruptedExitCode ?? 143;
} else {
  if (!retainOwnershipSentinel) {
    releaseOwnershipSentinel();
  }
  const minutes = Math.round((Date.now() - startedAt) / 60_000);
  const unreadable = runs.filter((entry) => entry.collectionError !== null).length;
  const readable = runs.length - unreadable;
  console.log(`\n${runs.length} run(s), ${minutes} minute(s), ${capture ? 1 : 0} capture(s), ${unreadable} unreadable.`);

  // Only a pass that actually observed something may say the defect was not observed. Counting the
  // runs that produced a readable report — rather than the runs that were started — covers an empty
  // experiment and a wholly unreadable one with the same test, and neither is a clean result.
  if (capture) {
    // Only a record whose exit status names something may be described as naming something. An
    // `unclassified` or `inconclusive` capture is still worth having, but saying it names a mechanism
    // would overstate exactly the evidence this diagnostic exists to report precisely.
    const named = capture.records.filter((record) => record.specific);
    console.log(
      named.length > 0
        ? `See capture.json. ${named.length} of ${capture.records.length} record(s) name a candidate mechanism; a candidate is not a cause.`
        : 'See capture.json. No record names a mechanism — the exit status is one no measurement here identifies.',
    );
  } else if (artifactWriteError) {
    console.error('Failed to persist diagnostic artifacts.');
    process.exitCode = 1;
  } else if (readable === 0) {
    console.error('No run produced a readable result, so this pass observed nothing. It is not a clean result.');
    process.exitCode = 1;
  } else if (unreadable > 0) {
    console.log('This pass is inconclusive: at least one run produced no readable diagnostic result.');
  } else {
    console.log('Signature B was not observed in this pass. That bounds its rate; it does not mean it is fixed.');
  }
}
