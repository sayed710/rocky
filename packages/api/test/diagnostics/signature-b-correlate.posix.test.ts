import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, fork, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DIAGNOSTICS_DIR = path.resolve(__dirname, '../../../test/diagnostics');

/**
 * Liveness used by this suite and by the generated preloads below, injected verbatim so both run
 * the same classifier.
 *
 * A zero-signal probe alone cannot tell a live writer from an unreaped zombie: in a container with
 * no init reaper the pid stays signalable after the writer exited, so `process.kill(pid, 0)`
 * succeeding proves only that the pid exists. Only a verified `ps` state of `Z`/`X`, or `ESRCH`
 * from the probe, counts as exited. Everything else — `ps` missing, a non-zero exit, unparsable
 * output, `EPERM` — counts as still alive, so an ambiguous state can never be mistaken for exit.
 */
const LIVENESS_PROBE_SOURCE = `
function isProcessDefinitelyGone(pid, spawnSync) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return Boolean(error && error.code === 'ESRCH');
  }
  let probe;
  try {
    probe = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return false;
  }
  if (!probe || probe.error || probe.status !== 0) return false;
  const state = String(probe.stdout ?? '').trim().charAt(0);
  return state === 'Z' || state === 'X';
}

function isProcessExitedWithoutReaper(pid, spawnSync) {
  if (isProcessDefinitelyGone(pid, spawnSync)) return true;
  if (process.platform === 'linux') {
    try {
      const stat = require('node:fs').readFileSync('/proc/' + String(pid) + '/stat', 'utf8');
      const lastClose = stat.lastIndexOf(')');
      if (lastClose > 0) {
        const state = stat.slice(lastClose + 1).trim().charAt(0);
        return state === 'Z' || state === 'X';
      }
    } catch (error) {
      return Boolean(error && (error.code === 'ENOENT' || error.code === 'ESRCH'));
    }
  }
  return false;
}
`;

const isProcessDefinitelyGone = new Function(
  `${LIVENESS_PROBE_SOURCE}\nreturn isProcessDefinitelyGone;`,
)() as (pid: number, ps: typeof spawnSync) => boolean;

const isProcessExitedWithoutReaper = new Function(
  'require',
  `${LIVENESS_PROBE_SOURCE}\nreturn isProcessExitedWithoutReaper;`,
)(require) as (pid: number, ps: typeof spawnSync) => boolean;

/** Runs the pass script and returns its result, isolated from this suite's own test context. */
function runPass(args: string[], cwd?: string): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), ...args], {
    cwd: cwd ?? path.resolve(DIAGNOSTICS_DIR, '../..'),
    encoding: 'utf8',
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
}

/**
 * Read a worker pid once the file actually holds one.
 */
async function readWorkerPid(pidFile: string, timeoutMs = 20_000): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch {
      /* not written yet */
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

interface KillSpyEvent {
  kind?: string;
  pid?: number;
  sig?: number | string | null;
}

function readKillSpyEvents(file: string): KillSpyEvent[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as KillSpyEvent);
}

function forbiddenKillEvents(file: string): KillSpyEvent[] {
  return readKillSpyEvents(file).filter((event) => (event.kind === undefined || event.kind === 'kill') && event.sig !== 0);
}

/**
 * Kill a pid outright, tolerating one that is already gone.
 */
function reap(pid: number | null): void {
  if (pid === null) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

/**
 * Wait for a pid to be verifiably gone, or give up. A zombie has exited for our purposes; an
 * ambiguous probe stays "alive" until the deadline.
 */
async function waitForExit(pid: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isProcessExitedWithoutReaper(pid, spawnSync)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A test file that finishes immediately. */
function trivialTarget(dir: string): string {
  const file = path.join(dir, 'noop.test.cjs');
  fs.writeFileSync(file, "require('node:test').test('noop', () => {});\n");
  return file;
}

/** Runs the pass script with a preload injected only into the pass process itself. */
function runPassWithPreload(
  preloadPath: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, ['--require', preloadPath, path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), ...args], {
    cwd: cwd ?? path.resolve(DIAGNOSTICS_DIR, '../..'),
    encoding: 'utf8',
    env: env ?? { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
}

test('liveness probe: only verified ps Z/X or ESRCH counts as exited', () => {
  const psReturning = (stdout: string): typeof spawnSync =>
    (() => ({
      pid: 0,
      status: 0,
      signal: null,
      stdout,
      stderr: '',
      output: [null, stdout, ''],
    })) as unknown as typeof spawnSync;
  const psThrowing = (() => {
    throw new Error('ps missing');
  }) as unknown as typeof spawnSync;
  const psFailing = (() => ({
    pid: 0,
    status: 1,
    signal: null,
    stdout: '',
    stderr: 'ps: no such process',
    output: [null, '', 'ps: no such process'],
  })) as unknown as typeof spawnSync;

  assert.equal(isProcessDefinitelyGone(process.pid, psReturning('Z\n')), true, 'an unreaped zombie has exited');
  assert.equal(isProcessDefinitelyGone(process.pid, psReturning('Z+\n')), true, 'a session-leader zombie has exited');
  assert.equal(isProcessDefinitelyGone(process.pid, psReturning('X\n')), true, 'the dead state has exited');
  assert.equal(isProcessDefinitelyGone(process.pid, psReturning('S\n')), false, 'a sleeping writer is still alive');
  assert.equal(isProcessDefinitelyGone(process.pid, psReturning('')), false, 'empty ps output is ambiguous, not exit');
  assert.equal(isProcessDefinitelyGone(process.pid, psThrowing), false, 'a failed ps invocation is ambiguous, not exit');
  assert.equal(isProcessDefinitelyGone(process.pid, psFailing), false, 'a non-zero ps exit is ambiguous, not exit');
  // Above Linux and macOS pid_max, so the zero-signal probe must fail with ESRCH.
  assert.equal(isProcessDefinitelyGone(9_999_999, psReturning('S\n')), true, 'ESRCH proves exit without ps');
});

test('pass runner: normal close awaits delayed/stubborn descendant exit before directory cleanup or retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-posix-await-'));
  let descendantPid: number | null = null;
  try {
    const pidFile = path.join(dir, 'descendant.pid');
    const eventsFile = path.join(dir, 'events.jsonl');
    const target = path.join(dir, 'stubborn.test.cjs');
    const workerCode =
      "const fs = require('node:fs');\n" +
      "process.on('SIGTERM', () => {});\n" +
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
      'setTimeout(() => {}, 30000);\n';

    fs.writeFileSync(
      target,
      "const { spawn } = require('node:child_process');\n" +
        "const fs = require('node:fs');\n" +
        "const { test } = require('node:test');\n" +
        `test('spawns stubborn descendant on run 1', async () => {\n` +
        `  if (fs.existsSync(${JSON.stringify(pidFile)})) return;\n` +
        `  spawn(process.execPath, ['-e', ${JSON.stringify(workerCode)}], { stdio: 'ignore' }).unref();\n` +
        `  for (let i = 0; i < 200 && !fs.existsSync(${JSON.stringify(pidFile)}); i++) {\n` +
        '    await new Promise((r) => setTimeout(r, 25));\n' +
        '  }\n' +
        '});\n',
    );

    const spy = path.join(dir, 'delay-kill-spy.cjs');
    fs.writeFileSync(
      spy,
      LIVENESS_PROBE_SOURCE +
        "const cp = require('node:child_process'), fs = require('node:fs'), path = require('node:path');\n" +
        "const { syncBuiltinESMExports } = require('node:module');\n" +
        `const pidFile = ${JSON.stringify(pidFile)}, eventsFile = ${JSON.stringify(eventsFile)};\n` +
        'const origKill = process.kill.bind(process), origRm = fs.rmSync.bind(fs), origSpawn = cp.spawn;\n' +
        'const deliverAt = new Map();\n' +
        'function alive() {\n' +
        `  let p; try { p = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { return false; }\n` +
        '  if (!Number.isInteger(p) || p <= 0) return false;\n' +
        "  return !isProcessExitedWithoutReaper(p, require('node:child_process').spawnSync);\n" +
        '}\n' +
        'function record(op, dirName) {\n' +
        "  fs.appendFileSync(eventsFile, JSON.stringify({ op, dirName, descendantAlive: alive() }) + '\\n');\n" +
        '}\n' +
        'process.kill = (pid, sig) => {\n' +
        "  if (typeof pid === 'number' && pid < 0 && sig === 'SIGKILL' && !deliverAt.has(pid)) {\n" +
        '    deliverAt.set(pid, Date.now() + 200);\n' +
        "    setTimeout(() => { try { origKill(pid, 'SIGKILL'); } catch {} }, 200).unref();\n" +
        '  }\n' +
        '  if (typeof pid === \'number\' && pid < 0 && Date.now() < (deliverAt.get(pid) ?? 0)) return origKill(pid, 0);\n' +
        '  return origKill(pid, sig);\n' +
        '};\n' +
        'fs.rmSync = (targetPath, opts) => {\n' +
        '  const base = path.basename(String(targetPath));\n' +
        "  if (base === 'child-logs-run1' || base === 'reports-run1') record('rmSync', base);\n" +
        '  return origRm(targetPath, opts);\n' +
        '};\n' +
        'cp.spawn = function patchedSpawn(cmd, args, opts) {\n' +
        "  if (String(opts?.env?.SIGB_LOG_DIR ?? '').endsWith('child-logs-run2')) record('spawn-run2', 'run2');\n" +
        '  return origSpawn.call(this, cmd, args, opts);\n' +
        '};\n' +
        'syncBuiltinESMExports();\n',
    );

    const out = path.join(dir, 'out');
    const result = runPassWithPreload(spy, ['--runs', '2', '--max-minutes', '1', '--target', target, '--out', out], dir);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);

    descendantPid = await readWorkerPid(pidFile, 2_000);
    assert.ok(descendantPid !== null, 'stubborn descendant recorded its pid');
    assert.equal(await waitForExit(descendantPid), true, 'stubborn descendant must exit');
    descendantPid = null;

    const events = fs
      .readFileSync(eventsFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { op: string; dirName: string; descendantAlive: boolean });
    assert.ok(events.some((e) => e.op === 'rmSync' && e.dirName === 'reports-run1'));
    assert.ok(events.some((e) => e.op === 'rmSync' && e.dirName === 'child-logs-run1'));
    assert.ok(events.some((e) => e.op === 'spawn-run2'));
    for (const event of events) {
      assert.equal(event.descendantAlive, false, `descendant was still alive at ${JSON.stringify(event)}`);
    }
  } finally {
    reap(descendantPid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: POSIX group cleanup handles zombies and fails closed on EPERM or unverified state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-posix-failclosed-'));
  try {
    const target = trivialTarget(dir);
    const makeSpy = (name: string, body: string): string => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, body);
      return p;
    };

    // 1. EPERM on the parent's read-only group probe fails closed without retrying. Cleanup is still
    // owned by the supervisor: the cleanup IPC is sent before the probe, so the supervisor reaps its
    // own group, while the EPERM'd parent must halt and leave the report directory in place rather
    // than race writers that could still be alive.
    const epermSpy = makeSpy(
      'eperm-spy.cjs',
      'const origKill = process.kill.bind(process);\n' +
        'let firstProbe = true;\n' +
        'process.kill = (pid, sig) => {\n' +
        "  const isReadOnlyProbe = sig === 0 || sig === '0';\n" +
        "  if (typeof pid === 'number' && pid < 0 && isReadOnlyProbe && firstProbe) {\n" +
        '    firstProbe = false;\n' +
        "    throw Object.assign(new Error('denied'), { code: 'EPERM' });\n" +
        '  }\n' +
        '  return origKill(pid, sig);\n' +
        '};\n',
    );
    const epermOut = path.join(dir, 'eperm-out');
    const epermRes = runPassWithPreload(epermSpy, ['--runs', '2', '--max-minutes', '1', '--target', target, '--out', epermOut], dir);
    assert.notEqual(epermRes.status, 0);
    assert.doesNotMatch(String(epermRes.stdout), /was not observed/);
    const epermSummary = JSON.parse(fs.readFileSync(path.join(epermOut, 'summary.json'), 'utf8')) as {
      runs: Array<{ collectionError: string | null }>;
    };
    assert.equal(epermSummary.runs.length, 1);
    assert.match(String(epermSummary.runs[0]?.collectionError), /EPERM/);
    assert.ok(
      fs.existsSync(path.join(epermOut, 'reports-run1')),
      'a failed group probe must retain the report directory rather than race surviving writers',
    );

    // 2. Positively identified zombie-only group (e.g. unreaped in a container) completes cleanly.
    const groupInspectSpyScript = (psStdout: string, linuxMode: 'zombie' | 'empty'): string =>
      "const cp = require('node:child_process'), fs = require('node:fs');\n" +
      "const { syncBuiltinESMExports } = require('node:module');\n" +
      'const origKill = process.kill.bind(process), origSpawnSync = cp.spawnSync;\n' +
      'const origReaddirSync = fs.readdirSync.bind(fs), origReadFileSync = fs.readFileSync.bind(fs);\n' +
      'let pgid = null;\n' +
      'process.kill = (pid, sig) => {\n' +
      "  if (typeof pid === 'number' && pid < 0) {\n" +
      "    if (sig !== 0 && sig !== '0') throw new Error(`unsafe process-group signal attempted: process.kill(${pid}, ${String(sig)})`);\n" +
      '    pgid = -pid;\n' +
      '    return true;\n' +
      '  }\n' +
      '  return origKill(pid, sig);\n' +
      '};\n' +
      'fs.readdirSync = (dirPath, ...rest) => {\n' +
      "  if (process.platform === 'linux' && String(dirPath) === '/proc' && pgid !== null) {\n" +
      `    return ${linuxMode === 'zombie' ? "['1', String(pgid)]" : "['1']"};\n` +
      '  }\n' +
      '  return origReaddirSync(dirPath, ...rest);\n' +
      '};\n' +
      'fs.readFileSync = (filePath, ...rest) => {\n' +
      "  if (process.platform === 'linux' && pgid !== null) {\n" +
      "    if (String(filePath) === '/proc/1/stat') return '1 (init) S 0 1 1 0 -1\\n';\n" +
      `    if (${JSON.stringify(linuxMode)} === 'zombie' && String(filePath) === \`/proc/\${pgid}/stat\`) return \`\${pgid} (node (z)) Z 1 \${pgid} \${pgid} 0 -1 0 0 0 0 0 0 0 0 0 0 0 1\\n\`;\n` +
      '  }\n' +
      '  return origReadFileSync(filePath, ...rest);\n' +
      '};\n' +
      'cp.spawnSync = function patchedSpawnSync(cmd, args, opts) {\n' +
      "  if (cmd === 'ps' && process.platform === 'linux') throw new Error('ps must not be invoked on Linux');\n" +
      `  if (cmd === 'ps' && pgid !== null) { const out = (${psStdout})(pgid); return { pid: 0, output: [null, out, ''], stdout: out, stderr: '', status: 0, signal: null }; }\n` +
      '  return origSpawnSync.call(this, cmd, args, opts);\n' +
      '};\n' +
      'syncBuiltinESMExports();\n';

    const zombieOut = path.join(dir, 'z-out');
    const zombieSpy = makeSpy('zombie-spy.cjs', groupInspectSpyScript('(pgid) => `${pgid} Z\\n`', 'zombie'));
    const zombieRes = runPassWithPreload(zombieSpy, ['--runs', '1', '--max-minutes', '1', '--target', target, '--out', zombieOut], dir);
    assert.equal(zombieRes.status, 0, `${zombieRes.stdout}${zombieRes.stderr}`);
    assert.equal(fs.existsSync(path.join(zombieOut, 'reports-run1')), false);
    assert.equal(fs.existsSync(path.join(zombieOut, 'cleanup-refused.json')), false);
    assert.equal(fs.existsSync(path.join(zombieOut, 'run-ownership.lock')), false);

    // 3. Unverified group (kill(-pgid, 0) succeeds but inspection sees no entries) fails closed without retrying.
    const unverifiedOut = path.join(dir, 'u-out');
    const unverifiedSpy = makeSpy('unverified-spy.cjs', groupInspectSpyScript("() => ''", 'empty'));
    const unverifiedRes = runPassWithPreload(unverifiedSpy, ['--runs', '2', '--max-minutes', '1', '--target', target, '--out', unverifiedOut], dir);
    assert.notEqual(unverifiedRes.status, 0);
    assert.doesNotMatch(String(unverifiedRes.stdout), /was not observed/);
    const unverifiedSummary = JSON.parse(fs.readFileSync(path.join(unverifiedOut, 'summary.json'), 'utf8')) as {
      runs: Array<{ collectionError: string | null }>;
    };
    assert.equal(unverifiedSummary.runs.length, 1);
    assert.match(String(unverifiedSummary.runs[0]?.collectionError), /did not exit within/);
    assert.ok(fs.existsSync(path.join(unverifiedOut, 'reports-run1')));
    assert.ok(fs.existsSync(path.join(unverifiedOut, 'cleanup-refused.json')));
    assert.ok(fs.existsSync(path.join(unverifiedOut, 'run-ownership.lock')));
    assert.equal(fs.existsSync(path.join(unverifiedOut, 'child-logs-run2')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: interrupting the pass takes the detached test tree with it', async () => {
  // Detaching the run is what makes its group killable, and it is also what stops a terminal Ctrl-C
  // reaching it: the runner is no longer in the foreground process group. Without the handlers this
  // asserts, interrupting a pass would leave node --test and every per-file worker running against
  // the suite database.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-signal-'));
  try {
    const pidFile = path.join(dir, 'child.pid');
    const target = path.join(dir, 'blocks.test.cjs');
    fs.writeFileSync(
      target,
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        "require('node:test').test('blocks', async () => {\n" +
        '  await new Promise((r) => setTimeout(r, 30000));\n' +
        '});\n',
    );

    let workerPid: number | null = null;
    const pass = spawn(
      process.execPath,
      [path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), '--runs', '1', '--target', target, '--out', path.join(dir, 'out')],
      { cwd: path.resolve(DIAGNOSTICS_DIR, '../..'), env: { ...process.env, NODE_TEST_CONTEXT: undefined }, stdio: 'ignore' },
    );

    try {
      // Wait for the worker to have written a usable pid, so the interrupt has something to clean
      // up and the liveness probe addresses the worker rather than this process group.
      workerPid = await readWorkerPid(pidFile);
      assert.ok(workerPid !== null, 'the per-file worker started and recorded its pid');

      pass.kill('SIGTERM');
      await new Promise((resolve) => pass.on('close', resolve));

      assert.equal(
        await waitForExit(workerPid),
        true,
        'the detached per-file worker must not survive the interrupted pass',
      );
      // Same reason as the ceiling test: once the pid is proven gone it belongs to nobody, and
      // reaping it later could kill an unrelated process the OS gave that number to.
      workerPid = null;
    } finally {
      // Two ways this test could leak the tree it started: the worker never appears, so the
      // assertion throws before the interrupt is sent; or the cleanup being asserted did not happen,
      // so the worker is still sleeping. Both are covered here rather than in the happy path.
      pass.kill('SIGKILL');
      reap(workerPid);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: interrupt shares cleanup owner, signals once, awaits exit before rmSync, and skips next run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-sigorder-'));
  let workerPid: number | null = null;
  try {
    const pidFile = path.join(dir, 'child.pid');
    const eventsFile = path.join(dir, 'events.jsonl');
    const target = path.join(dir, 'blocks.test.cjs');
    fs.writeFileSync(
      target,
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        "require('node:test').test('blocks', async () => { await new Promise((r) => setTimeout(r, 30000)); });\n",
    );
    const spy = path.join(dir, 'sig-spy.cjs');
    fs.writeFileSync(
      spy,
      LIVENESS_PROBE_SOURCE +
        "const cp = require('node:child_process'), fs = require('node:fs'), path = require('node:path');\n" +
        "const { syncBuiltinESMExports } = require('node:module');\n" +
        `const pidFile = ${JSON.stringify(pidFile)}, eventsFile = ${JSON.stringify(eventsFile)};\n` +
        'const origKill = process.kill.bind(process), origRm = fs.rmSync.bind(fs), origSpawn = cp.spawn;\n' +
        'let cleanupMessageCount = 0;\n' +
        'function alive() {\n' +
        '  let p; try { p = Number(fs.readFileSync(pidFile, "utf8").trim()); } catch { return false; }\n' +
        '  if (!Number.isInteger(p) || p <= 0) return false;\n' +
        "  return !isProcessExitedWithoutReaper(p, require('node:child_process').spawnSync);\n" +
        '}\n' +
        'process.kill = (pid, sig) => {\n' +
        "  if (typeof pid === 'number' && pid < 0 && sig !== 0 && sig !== '0') {\n" +
        '    throw new Error("unsafe process-group signal attempted: process.kill(" + pid + ", " + String(sig) + ")");\n' +
        '  }\n' +
        '  return origKill(pid, sig);\n' +
        '};\n' +
        'cp.spawn = function patchedSpawn(cmd, args, opts) {\n' +
        '  const child = origSpawn.call(this, cmd, args, opts);\n' +
        "  const argv = Array.isArray(args) ? args.map(String) : [];\n" +
        "  if (argv.some((arg) => arg.endsWith('signature-b-posix-supervisor.mjs'))) {\n" +
        '    const origSend = child.send.bind(child);\n' +
        '    child.send = function patchedSend(message, ...rest) {\n' +
        "      if (message && typeof message === 'object' && message.kind === 'cleanup') {\n" +
        '        cleanupMessageCount += 1;\n' +
        "        const callback = typeof rest[0] === 'function' ? rest.shift() : undefined;\n" +
        '        setTimeout(() => {\n' +
        '          try {\n' +
        '            if (callback) origSend(message, callback);\n' +
        '            else origSend(message);\n' +
        '          } catch { /* channel already closed */ }\n' +
        '        }, 150);\n' +
        '        return true;\n' +
        '      }\n' +
        '      return origSend(message, ...rest);\n' +
        '    };\n' +
        '  }\n' +
        '  return child;\n' +
        '};\n' +
        'fs.rmSync = (targetPath, opts) => {\n' +
        '  const base = path.basename(String(targetPath));\n' +
        "  if (base === 'reports-run1' && fs.existsSync(String(targetPath))) {\n" +
        "    fs.appendFileSync(eventsFile, JSON.stringify({ op: 'rmSync', base, workerAlive: alive(), cleanupMessageCount }) + '\\n');\n" +
        '  }\n' +
        '  return origRm(targetPath, opts);\n' +
        '};\n' +
        'syncBuiltinESMExports();\n',
    );
    const out = path.join(dir, 'out');
    let stdout = '';
    const pass = spawn(
      process.execPath,
      ['--require', spy, path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), '--runs', '2', '--target', target, '--out', out],
      { cwd: path.resolve(DIAGNOSTICS_DIR, '../..'), env: { ...process.env, NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    pass.stdout?.on('data', (c) => {
      stdout += c;
    });
    try {
      workerPid = await readWorkerPid(pidFile);
      assert.ok(workerPid !== null, 'worker started');
      pass.kill('SIGTERM');
      const code = await new Promise<number | null>((resolve) => pass.on('close', resolve));
      assert.equal(code, 143);
      assert.equal(await waitForExit(workerPid), true);
      workerPid = null;
      assert.doesNotMatch(stdout, /was not observed|observed nothing/);
      assert.ok(!fs.existsSync(path.join(out, 'child-logs-run2')), 'must not start run 2 after SIGTERM');
      assert.ok(!fs.existsSync(path.join(out, 'reports-run1')), 'activeReportDir must be removed after exit');
      const events = fs
        .readFileSync(eventsFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { op: string; workerAlive: boolean; cleanupMessageCount: number });
      assert.equal(events.length, 1);
      assert.equal(events[0]?.workerAlive, false, 'reports-run1 must not be removed while worker is still live');
      assert.equal(events[0]?.cleanupMessageCount, 1, 'shared cleanup owner must send exactly one cleanup IPC to the supervisor');
    } finally {
      pass.kill('SIGKILL');
      reap(workerPid);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: an existing group-readable --out is secured or refused', () => {
  // `mkdirSync`'s mode applies only when it creates the directory, so an existing `--out` keeps
  // whatever permissions it had — and a captured run's artifacts would land in a shared directory.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-perm-'));
  try {
    const out = path.join(dir, 'shared');
    fs.mkdirSync(out, { recursive: true });
    fs.chmodSync(out, 0o777);

    const result = runPass(['--runs', '1', '--target', trivialTarget(dir), '--out', out]);

    assert.equal(result.status, 0, 'a securable directory is narrowed rather than refused');
    assert.equal(fs.statSync(out).mode & 0o077, 0, 'and it is owner-only before anything is written into it');
    assert.match(`${result.stdout}`, /narrowed/, 'and the narrowing is stated rather than done silently');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('supervisor: repeated own-group EPERM is retried until the real group signal is delivered', async () => {
  // Cleanup on POSIX is owned by the detached supervisor, so its own retry path is what must be
  // proven. The first two group kills fail with an injected EPERM and only the third — after the
  // parent has disconnected and there is no IPC left to report through — actually signals the group.
  // Anything less leaves the worker alive and the supervisor exiting normally, which is the failure
  // this test pins down.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-supervisor-retry-'));
  const pidFile = path.join(dir, 'worker.pid');
  const attemptsFile = path.join(dir, 'kill-attempts.jsonl');
  const runnerPath = path.join(dir, 'runner.cjs');
  const preloadPath = path.join(dir, 'supervisor-preload.cjs');

  const workerCode =
    "const fs = require('node:fs');\n" +
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
    // Self-clean fallback: if the supervisor never delivers the group signal the worker still exits,
    // so a failing assertion can never leak the process this test started.
    'setTimeout(() => process.exit(0), 6000);\n';

  // The runner lives in the supervisor's process group (detached: false) and starts the worker there
  // too, so the supervisor's own-group signal is the only thing that can reach the worker.
  fs.writeFileSync(
    runnerPath,
    "const { spawn } = require('node:child_process');\n" +
      "const fs = require('node:fs');\n" +
      `const pidFile = ${JSON.stringify(pidFile)};\n` +
      `const workerCode = ${JSON.stringify(workerCode)};\n` +
      "const worker = spawn(process.execPath, ['-e', workerCode], { stdio: 'ignore', detached: false });\n" +
      'worker.unref();\n' +
      'const deadline = Date.now() + 5000;\n' +
      'function poll() {\n' +
      '  if (fs.existsSync(pidFile)) process.exit(0);\n' +
      '  if (Date.now() >= deadline) process.exit(2);\n' +
      '  setTimeout(poll, 25);\n' +
      '}\n' +
      'poll();\n',
  );

  // Injected only into the supervisor (via fork execArgv), never into the runner or the worker.
  fs.writeFileSync(
    preloadPath,
    "const fs = require('node:fs');\n" +
      `const attemptsFile = ${JSON.stringify(attemptsFile)};\n` +
      'const origKill = process.kill.bind(process);\n' +
      'let attempts = 0;\n' +
      'process.kill = (pid, signal) => {\n' +
      "  if (pid === 0 && signal === 'SIGKILL') {\n" +
      '    attempts += 1;\n' +
      `    fs.appendFileSync(attemptsFile, JSON.stringify({ attempt: attempts, pid: process.pid }) + '\\n');\n` +
      "    if (attempts < 3) throw new Error('EPERM test');\n" +
      '  }\n' +
      '  return origKill(pid, signal);\n' +
      '};\n',
  );

  let supervisor: ReturnType<typeof fork> | null = null;
  try {
    const child = fork(path.join(DIAGNOSTICS_DIR, 'signature-b-posix-supervisor.mjs'), [runnerPath], {
      cwd: dir,
      detached: true,
      execArgv: ['--require', preloadPath],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    supervisor = child;

    // Registered before the explicit disconnect below: after `disconnect()` the fork's IPC channel
    // is gone, and `close` can then wait on a channel that will never report, even though the
    // supervisor has already exited. `exit` is the observation that actually fires here.
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });

    const waitForMessage = (kind: string, timeoutMs = 15_000): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.off('message', onMessage);
          reject(new Error(`timed out after ${timeoutMs}ms waiting for the supervisor's ${kind} message`));
        }, timeoutMs);
        function onMessage(message: unknown): void {
          if (!message || typeof message !== 'object') return;
          if ((message as { kind?: unknown }).kind !== kind) return;
          clearTimeout(timer);
          child.off('message', onMessage);
          resolve(message as Record<string, unknown>);
        }
        child.on('message', onMessage);
      });

    const withTimeout = <T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      });
      return Promise.race([promise, timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
    };

    const result = await waitForMessage('runner-result');
    assert.equal(result.error, null, `the supervisor refused the run: ${String(result.error)}`);
    assert.equal(result.status, 0, 'the runner exited 0 once the same-group worker recorded its pid');

    const workerPid = await readWorkerPid(pidFile, 5_000);
    assert.ok(workerPid !== null, 'the same-group worker recorded its pid');

    child.send({ kind: 'cleanup' });
    const cleanupError = await waitForMessage('cleanup-error');

    // This is where the pass wrapper gives up on IPC; the supervisor must still finish the job from
    // its disconnect handler even though it can no longer report a failure.
    child.disconnect();
    assert.match(String(cleanupError.error), /EPERM test/, 'the injected EPERM must be surfaced, not swallowed');

    const { code, signal } = await withTimeout(
      exited,
      15_000,
      'the supervisor did not exit after the parent disconnected',
    );

    const attempts = fs.existsSync(attemptsFile)
      ? fs
          .readFileSync(attemptsFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { attempt: number; pid: number })
      : [];

    assert.equal(
      signal,
      'SIGKILL',
      `the supervisor must die from its own group signal; saw code=${String(code)} signal=${String(signal)} after ${attempts.length} attempt(s)`,
    );
    assert.deepEqual(
      attempts.map((entry) => entry.attempt),
      [1, 2, 3],
      'two transient EPERM failures must be followed by exactly one real group signal',
    );
    assert.equal(await waitForExit(workerPid), true, 'the worker must not survive the group signal');
  } finally {
    if (supervisor !== null) {
      if (supervisor.connected) {
        try {
          supervisor.disconnect();
        } catch {
          /* the channel was already closing */
        }
      }
      // Deliberately no raw pid kill: if the group signal was never delivered, the worker's own 6s
      // timer is the fallback that keeps this test from leaking the process it started.
      supervisor.unref();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('supervisor: permanent own-group EPERM hits finite cleanup bound and exits non-zero without looping forever', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-supervisor-perm-'));
  const pidFile = path.join(dir, 'worker.pid');
  const stopFile = path.join(dir, 'worker.stop');
  const attemptsFile = path.join(dir, 'kill-attempts.jsonl');
  const runnerPath = path.join(dir, 'runner.cjs');
  const preloadPath = path.join(dir, 'supervisor-perm-preload.cjs');

  const workerCode =
    "const fs = require('node:fs');\n" +
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
    `const stopFile = ${JSON.stringify(stopFile)};\n` +
    'const stopTimer = setInterval(() => {\n' +
    '  if (fs.existsSync(stopFile)) { clearInterval(stopTimer); process.exit(0); }\n' +
    '}, 25);\n' +
    'setTimeout(() => { clearInterval(stopTimer); process.exit(0); }, 10000).unref();\n';

  fs.writeFileSync(
    runnerPath,
    "const { spawn } = require('node:child_process');\n" +
      "const fs = require('node:fs');\n" +
      `const pidFile = ${JSON.stringify(pidFile)};\n` +
      `const workerCode = ${JSON.stringify(workerCode)};\n` +
      "const worker = spawn(process.execPath, ['-e', workerCode], { stdio: 'ignore', detached: false });\n" +
      'worker.unref();\n' +
      'const deadline = Date.now() + 5000;\n' +
      'function poll() {\n' +
      '  if (fs.existsSync(pidFile)) process.exit(0);\n' +
      '  if (Date.now() >= deadline) process.exit(2);\n' +
      '  setTimeout(poll, 25);\n' +
      '}\n' +
      'poll();\n',
  );

  fs.writeFileSync(
    preloadPath,
    "const fs = require('node:fs');\n" +
      `const attemptsFile = ${JSON.stringify(attemptsFile)};\n` +
      'const origKill = process.kill.bind(process);\n' +
      'let attempts = 0;\n' +
      'process.kill = (pid, signal) => {\n' +
      "  if (signal !== 0 && signal !== '0') {\n" +
      '    if (pid === 0 && signal === \'SIGKILL\') {\n' +
      '      attempts += 1;\n' +
      `      fs.appendFileSync(attemptsFile, JSON.stringify({ kind: 'own-group', attempt: attempts, pid: process.pid }) + '\\n');\n` +
      "      throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });\n" +
      '    }\n' +
      `    fs.appendFileSync(attemptsFile, JSON.stringify({ kind: 'other-signal', pid, signal }) + '\\n');\n` +
      '  }\n' +
      '  return origKill(pid, signal);\n' +
      '};\n',
  );

  let supervisor: ReturnType<typeof fork> | null = null;
  let workerPid: number | null = null;
  try {
    const child = fork(path.join(DIAGNOSTICS_DIR, 'signature-b-posix-supervisor.mjs'), [runnerPath], {
      cwd: dir,
      detached: true,
      execArgv: ['--require', preloadPath],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    supervisor = child;

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });

    const waitForMessage = (kind: string, timeoutMs = 15_000): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.off('message', onMessage);
          reject(new Error(`timed out after ${timeoutMs}ms waiting for the supervisor's ${kind} message`));
        }, timeoutMs);
        function onMessage(message: unknown): void {
          if (!message || typeof message !== 'object') return;
          if ((message as { kind?: unknown }).kind !== kind) return;
          clearTimeout(timer);
          child.off('message', onMessage);
          resolve(message as Record<string, unknown>);
        }
        child.on('message', onMessage);
      });

    const withTimeout = <T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      });
      return Promise.race([promise, timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
    };

    const result = await waitForMessage('runner-result');
    assert.equal(result.error, null, `the supervisor refused the run: ${String(result.error)}`);
    assert.equal(result.status, 0);

    workerPid = await readWorkerPid(pidFile, 5_000);
    assert.ok(workerPid !== null, 'worker started');

    child.send({ kind: 'cleanup' });
    const cleanupError = await waitForMessage('cleanup-error');
    child.disconnect();

    assert.match(String(cleanupError.error), /EPERM/);
    assert.match(String(cleanupError.error), /Operation not permitted/);

    const { code, signal } = await withTimeout(
      exited,
      5_000,
      'the supervisor looped indefinitely instead of exiting after permanent group signal denial',
    );
    assert.equal(code, 1, `supervisor must exit non-zero on permanent denial; got code=${String(code)} signal=${String(signal)}`);
    assert.equal(signal, null);

    const events = fs.existsSync(attemptsFile)
      ? fs
          .readFileSync(attemptsFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { kind: string; attempt?: number })
      : [];
    const ownGroupAttempts = events.filter((entry) => entry.kind === 'own-group');
    const otherSignals = events.filter((entry) => entry.kind === 'other-signal');
    assert.equal(otherSignals.length, 0, 'supervisor must never signal an unowned or numeric group/pid');
    assert.ok(
      ownGroupAttempts.length >= 3 && ownGroupAttempts.length <= 10,
      `expected finite bounded own-group attempts (3..10), got ${ownGroupAttempts.length}`,
    );
  } finally {
    if (supervisor !== null) {
      if (supervisor.connected) {
        try {
          supervisor.disconnect();
        } catch {
          /* ignore */
        }
      }
      if (supervisor.exitCode === null && supervisor.signalCode === null) {
        supervisor.kill('SIGKILL');
      }
      supervisor.unref();
    }
    fs.writeFileSync(stopFile, 'stop');
    if (workerPid !== null) {
      await waitForExit(workerPid, 5_000);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: permanent supervisor cleanup refusal fails closed, retains report dir, preserves error, and closes outer stdout/stderr while worker survives', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-perm-pass-'));
  const pidFile = path.join(dir, 'worker.pid');
  const stopFile = path.join(dir, 'worker.stop');
  let workerPid: number | null = null;
  let pass: ReturnType<typeof spawn> | null = null;
  try {
    const eventsFile = path.join(dir, 'parent-signals.jsonl');
    const target = path.join(dir, 'surviving-worker.test.cjs');
    // Cooperative stop file keeps the surviving worker alive across outer `close` without numeric PID reaping.
    fs.writeFileSync(
      target,
      `const fs = require('node:fs');\n` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `const stopFile = ${JSON.stringify(stopFile)};\n` +
        "require('node:test').test('holds pipe open', async () => {\n" +
        '  const deadline = Date.now() + 20000;\n' +
        '  while (!fs.existsSync(stopFile) && Date.now() < deadline) {\n' +
        '    await new Promise((r) => setTimeout(r, 25));\n' +
        '  }\n' +
        '});\n',
    );

    const posixPreload = path.join(dir, 'perm-eperm-preload.cjs');
    fs.writeFileSync(
      posixPreload,
      "const origKill = process.kill.bind(process);\n" +
        'process.kill = (pid, sig) => {\n' +
        "  if (pid === 0 && sig === 'SIGKILL') {\n" +
        "    throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });\n" +
        '  }\n' +
        '  return origKill(pid, sig);\n' +
        '};\n',
    );

    const parentSpy = path.join(dir, 'parent-spy.cjs');
    fs.writeFileSync(
      parentSpy,
      "const cp = require('node:child_process'), fs = require('node:fs');\n" +
        "const { syncBuiltinESMExports } = require('node:module');\n" +
        `const posixPreload = ${JSON.stringify(posixPreload)};\n` +
        `const eventsFile = ${JSON.stringify(eventsFile)};\n` +
        'const origSpawn = cp.spawn, origKill = process.kill.bind(process);\n' +
        'process.kill = (pid, sig) => {\n' +
        "  if (typeof pid === 'number' && pid < 0 && sig !== 0 && sig !== '0') {\n" +
        `    fs.appendFileSync(eventsFile, JSON.stringify({ pid, sig }) + '\\n');\n` +
        '  }\n' +
        '  return origKill(pid, sig);\n' +
        '};\n' +
        'cp.spawn = function patchedSpawn(cmd, args, opts) {\n' +
        '  const argv = Array.isArray(args) ? args.map(String) : [];\n' +
        "  const idx = argv.findIndex((arg) => arg.endsWith('signature-b-posix-supervisor.mjs'));\n" +
        '  const spawnArgs = idx === -1 ? args : [...argv.slice(0, idx), \'--require\', posixPreload, ...argv.slice(idx)];\n' +
        '  return origSpawn.call(this, cmd, spawnArgs, opts);\n' +
        '};\n' +
        'syncBuiltinESMExports();\n',
    );

    const out = path.join(dir, 'out');
    let passStdout = '';
    let passStderr = '';
    // Capture stdout & stderr to prove an outer CI collector's pipes close while the survivor lives.
    pass = spawn(
      process.execPath,
      ['--require', parentSpy, path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), '--runs', '2', '--max-minutes', '0.03', '--target', target, '--out', out],
      { cwd: path.resolve(DIAGNOSTICS_DIR, '../..'), env: { ...process.env, NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    pass.stdout?.on('data', (chunk) => {
      passStdout += chunk;
    });
    pass.stderr?.on('data', (chunk) => {
      passStderr += chunk;
    });

    const passClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      pass!.once('close', (code, signal) => resolve({ code, signal }));
    });
    let timeoutHandle: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      passClosed,
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('outer stdout/stderr collector hung waiting for close while survivor lived')), 8_000);
      }),
    ]).finally(() => {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    });

    assert.equal(result.code, 1);
    assert.equal(result.signal, null);
    assert.match(passStdout, /Signature B bounded pass/, 'forwarded stdout must reach outer collector');
    assert.match(passStdout, /COLLECTION FAILED:.*EPERM/, 'forwarded stdout must report cleanup refusal');
    assert.match(passStderr, /Run 1 produced no readable diagnostic result/, 'outer collector stderr must surface run failure');

    workerPid = await readWorkerPid(pidFile, 1_000);
    assert.ok(workerPid !== null, 'worker recorded its pid');
    assert.equal(
      isProcessExitedWithoutReaper(workerPid, spawnSync),
      false,
      'controlled surviving worker must still be alive when outer consumer close fires',
    );

    assert.ok(fs.existsSync(path.join(out, 'reports-run1')), 'reports-run1 must be retained on cleanup refusal');
    assert.ok(fs.existsSync(path.join(out, 'cleanup-refused.json')), 'durable refusal marker must be written');

    const summary = JSON.parse(fs.readFileSync(path.join(out, 'summary.json'), 'utf8')) as {
      runs: Array<{ timedOut: boolean; collectionError: string | null }>;
    };
    assert.equal(summary.runs.length, 1, 'must fail closed after run 1 without retrying');
    assert.equal(summary.runs[0]?.timedOut, true);
    assert.match(String(summary.runs[0]?.collectionError), /EPERM/);
    assert.match(String(summary.runs[0]?.collectionError), /Operation not permitted/);
    assert.equal(fs.existsSync(eventsFile), false, 'parent must never signal an unowned or numeric process group');
  } finally {
    if (pass !== null && pass.exitCode === null && pass.signalCode === null) {
      pass.kill('SIGKILL');
    }
    fs.writeFileSync(stopFile, 'stop');
    workerPid = workerPid ?? (await readWorkerPid(pidFile, 500));
    if (workerPid !== null) {
      await waitForExit(workerPid, 5_000);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: SIGTERM during permanent supervisor cleanup refusal exits 143 and closes outer pipes promptly while worker survives', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-perm-sigterm-'));
  const pidFile = path.join(dir, 'worker.pid');
  const stopFile = path.join(dir, 'worker.stop');
  let workerPid: number | null = null;
  let pass: ReturnType<typeof spawn> | null = null;
  try {
    const target = path.join(dir, 'surviving-worker.test.cjs');
    fs.writeFileSync(
      target,
      `const fs = require('node:fs');\n` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `const stopFile = ${JSON.stringify(stopFile)};\n` +
        "require('node:test').test('holds pipe open', async () => {\n" +
        '  const deadline = Date.now() + 20000;\n' +
        '  while (!fs.existsSync(stopFile) && Date.now() < deadline) {\n' +
        '    await new Promise((r) => setTimeout(r, 25));\n' +
        '  }\n' +
        '});\n',
    );

    const posixPreload = path.join(dir, 'perm-eperm-preload.cjs');
    fs.writeFileSync(
      posixPreload,
      "const origKill = process.kill.bind(process);\n" +
        'process.kill = (pid, sig) => {\n' +
        "  if (pid === 0 && sig === 'SIGKILL') {\n" +
        "    throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });\n" +
        '  }\n' +
        '  return origKill(pid, sig);\n' +
        '};\n',
    );

    const parentSpy = path.join(dir, 'parent-spy.cjs');
    fs.writeFileSync(
      parentSpy,
      "const cp = require('node:child_process');\n" +
        "const { syncBuiltinESMExports } = require('node:module');\n" +
        `const posixPreload = ${JSON.stringify(posixPreload)};\n` +
        'const origSpawn = cp.spawn;\n' +
        'cp.spawn = function patchedSpawn(cmd, args, opts) {\n' +
        '  const argv = Array.isArray(args) ? args.map(String) : [];\n' +
        "  const idx = argv.findIndex((arg) => arg.endsWith('signature-b-posix-supervisor.mjs'));\n" +
        '  const spawnArgs = idx === -1 ? args : [...argv.slice(0, idx), \'--require\', posixPreload, ...argv.slice(idx)];\n' +
        '  return origSpawn.call(this, cmd, spawnArgs, opts);\n' +
        '};\n' +
        'syncBuiltinESMExports();\n',
    );

    const out = path.join(dir, 'out');
    // Default --max-minutes (45m) proves the interrupt path clears the deadline and releases stdout/stderr pipes.
    pass = spawn(
      process.execPath,
      ['--require', parentSpy, path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), '--runs', '2', '--target', target, '--out', out],
      { cwd: path.resolve(DIAGNOSTICS_DIR, '../..'), env: { ...process.env, NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const passClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      pass!.once('close', (code, signal) => resolve({ code, signal }));
    });

    workerPid = await readWorkerPid(pidFile);
    assert.ok(workerPid !== null, 'worker started');
    pass.kill('SIGTERM');

    let timeoutHandle: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      passClosed,
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('pass runner outer pipes hung on SIGTERM with permanent cleanup denial')), 8_000);
      }),
    ]).finally(() => {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    });

    assert.equal(result.code, 143);
    assert.equal(result.signal, null);
    assert.equal(
      isProcessExitedWithoutReaper(workerPid, spawnSync),
      false,
      'surviving worker must still be alive when outer SIGTERM pass closes pipes',
    );
    assert.ok(fs.existsSync(path.join(out, 'reports-run1')), 'activeReportDir must be retained when interrupt cleanup fails');
    assert.ok(fs.existsSync(path.join(out, 'cleanup-refused.json')), 'interrupt refusal must also persist durable refusal marker');
    assert.ok(!fs.existsSync(path.join(out, 'child-logs-run2')), 'must not start run 2 after SIGTERM');
  } finally {
    if (pass !== null && pass.exitCode === null && pass.signalCode === null) {
      pass.kill('SIGKILL');
    }
    fs.writeFileSync(stopFile, 'stop');
    if (workerPid !== null) {
      await waitForExit(workerPid, 5_000);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: reusing --out after permanent cleanup refusal rejects before deleting retained files or spawning another runner, while fresh --out succeeds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-refusal-reuse-'));
  const pidFile = path.join(dir, 'worker.pid');
  const stopFile = path.join(dir, 'worker.stop');
  let workerPid: number | null = null;
  let pass1: ReturnType<typeof spawn> | null = null;
  try {
    const target = path.join(dir, 'surviving-worker.test.cjs');
    fs.writeFileSync(
      target,
      `const fs = require('node:fs');\n` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `const stopFile = ${JSON.stringify(stopFile)};\n` +
        "require('node:test').test('holds pipe open', async () => {\n" +
        '  const deadline = Date.now() + 20000;\n' +
        '  while (!fs.existsSync(stopFile) && Date.now() < deadline) {\n' +
        '    await new Promise((r) => setTimeout(r, 25));\n' +
        '  }\n' +
        '});\n',
    );

    const posixPreload = path.join(dir, 'perm-eperm-preload.cjs');
    fs.writeFileSync(
      posixPreload,
      "const origKill = process.kill.bind(process);\n" +
        'process.kill = (pid, sig) => {\n' +
        "  if (pid === 0 && sig === 'SIGKILL') {\n" +
        "    throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });\n" +
        '  }\n' +
        '  return origKill(pid, sig);\n' +
        '};\n',
    );

    const parentSpy = path.join(dir, 'parent-spy.cjs');
    fs.writeFileSync(
      parentSpy,
      "const cp = require('node:child_process');\n" +
        "const { syncBuiltinESMExports } = require('node:module');\n" +
        `const posixPreload = ${JSON.stringify(posixPreload)};\n` +
        'const origSpawn = cp.spawn;\n' +
        'cp.spawn = function patchedSpawn(cmd, args, opts) {\n' +
        '  const argv = Array.isArray(args) ? args.map(String) : [];\n' +
        "  const idx = argv.findIndex((arg) => arg.endsWith('signature-b-posix-supervisor.mjs'));\n" +
        '  const spawnArgs = idx === -1 ? args : [...argv.slice(0, idx), \'--require\', posixPreload, ...argv.slice(idx)];\n' +
        '  return origSpawn.call(this, cmd, spawnArgs, opts);\n' +
        '};\n' +
        'syncBuiltinESMExports();\n',
    );

    const out1 = path.join(dir, 'out-refused');
    pass1 = spawn(
      process.execPath,
      ['--require', parentSpy, path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), '--runs', '1', '--max-minutes', '0.03', '--target', target, '--out', out1],
      { cwd: path.resolve(DIAGNOSTICS_DIR, '../..'), env: { ...process.env, NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const pass1Closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      pass1!.once('close', (code, signal) => resolve({ code, signal }));
    });
    let timeoutHandle: NodeJS.Timeout | undefined;
    const res1 = await Promise.race([
      pass1Closed,
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('first pass hung')), 8_000);
      }),
    ]).finally(() => {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    });
    assert.equal(res1.code, 1);

    workerPid = await readWorkerPid(pidFile, 1_000);
    assert.ok(workerPid !== null, 'worker started');
    assert.equal(isProcessExitedWithoutReaper(workerPid, spawnSync), false, 'worker still alive after pass1 closed');

    // Plant sentinel inside retained reports-run1 and verify child-logs-run1/summary.json stay untouched on retry.
    const reportDir = path.join(out1, 'reports-run1');
    const logDir = path.join(out1, 'child-logs-run1');
    const summaryPath = path.join(out1, 'summary.json');
    const markerPath = path.join(out1, 'cleanup-refused.json');
    assert.ok(fs.existsSync(reportDir), 'reports-run1 retained');
    assert.ok(fs.existsSync(markerPath), 'cleanup-refused.json persisted');
    const sentinelFile = path.join(reportDir, 'report.19700101.000000.999.0.001.json');
    fs.writeFileSync(sentinelFile, '{"retained":true}\n');
    const logEntriesBefore = fs.readdirSync(logDir);
    const summaryBefore = fs.readFileSync(summaryPath, 'utf8');

    const spawnLogFile = path.join(dir, 'retry-spawns.jsonl');
    const retrySpy = path.join(dir, 'retry-spy.cjs');
    fs.writeFileSync(
      retrySpy,
      "const cp = require('node:child_process'), fs = require('node:fs');\n" +
        "const { syncBuiltinESMExports } = require('node:module');\n" +
        `const spawnLogFile = ${JSON.stringify(spawnLogFile)};\n` +
        'const origSpawn = cp.spawn;\n' +
        'cp.spawn = function patchedSpawn(cmd, args, opts) {\n' +
        `  fs.appendFileSync(spawnLogFile, JSON.stringify({ cmd, args }) + '\\n');\n` +
        '  return origSpawn.call(this, cmd, args, opts);\n' +
        '};\n' +
        'syncBuiltinESMExports();\n',
    );

    const retryRes = runPassWithPreload(retrySpy, ['--runs', '1', '--target', trivialTarget(dir), '--out', out1], dir);
    assert.equal(retryRes.status, 2, `reusing --out with refusal marker must exit 2; got ${retryRes.status}: ${retryRes.stderr}`);
    assert.match(String(retryRes.stderr), /cleanup-refused\.json/);
    assert.equal(fs.existsSync(spawnLogFile), false, 'retry against refused --out must never spawn any runner or supervisor');
    assert.equal(fs.existsSync(sentinelFile), true, 'retry must not rmSync retained reports-run1');
    assert.deepEqual(fs.readdirSync(logDir), logEntriesBefore, 'retry must not delete or modify child-logs-run1');
    assert.equal(fs.readFileSync(summaryPath, 'utf8'), summaryBefore, 'retry must not overwrite summary.json');

    // A fresh --out directory still runs cleanly.
    const out2 = path.join(dir, 'out-fresh');
    const freshRes = runPass(['--runs', '1', '--target', trivialTarget(dir), '--out', out2], dir);
    assert.equal(freshRes.status, 0, `${freshRes.stdout}${freshRes.stderr}`);
  } finally {
    if (pass1 !== null && pass1.exitCode === null && pass1.signalCode === null) {
      pass1.kill('SIGKILL');
    }
    fs.writeFileSync(stopFile, 'stop');
    workerPid = workerPid ?? (await readWorkerPid(pidFile, 500));
    if (workerPid !== null) {
      await waitForExit(workerPid, 5_000);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: refusal marker write failure still fails closed and preserves original cleanup error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-marker-fail-'));
  const pidFile = path.join(dir, 'worker.pid');
  const stopFile = path.join(dir, 'worker.stop');
  let workerPid: number | null = null;
  let pass: ReturnType<typeof spawn> | null = null;
  try {
    const target = path.join(dir, 'surviving-worker.test.cjs');
    fs.writeFileSync(
      target,
      `const fs = require('node:fs');\n` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `const stopFile = ${JSON.stringify(stopFile)};\n` +
        "require('node:test').test('holds pipe open', async () => {\n" +
        '  const deadline = Date.now() + 20000;\n' +
        '  while (!fs.existsSync(stopFile) && Date.now() < deadline) {\n' +
        '    await new Promise((r) => setTimeout(r, 25));\n' +
        '  }\n' +
        '});\n',
    );

    const posixPreload = path.join(dir, 'perm-eperm-preload.cjs');
    fs.writeFileSync(
      posixPreload,
      "const origKill = process.kill.bind(process);\n" +
        'process.kill = (pid, sig) => {\n' +
        "  if (pid === 0 && sig === 'SIGKILL') {\n" +
        "    throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });\n" +
        '  }\n' +
        '  return origKill(pid, sig);\n' +
        '};\n',
    );

    const parentSpy = path.join(dir, 'marker-fail-spy.cjs');
    fs.writeFileSync(
      parentSpy,
      "const cp = require('node:child_process'), fs = require('node:fs');\n" +
        "const { syncBuiltinESMExports } = require('node:module');\n" +
        `const posixPreload = ${JSON.stringify(posixPreload)};\n` +
        'const origSpawn = cp.spawn, origRename = fs.renameSync.bind(fs);\n' +
        'cp.spawn = function patchedSpawn(cmd, args, opts) {\n' +
        '  const argv = Array.isArray(args) ? args.map(String) : [];\n' +
        "  const idx = argv.findIndex((arg) => arg.endsWith('signature-b-posix-supervisor.mjs'));\n" +
        '  const spawnArgs = idx === -1 ? args : [...argv.slice(0, idx), \'--require\', posixPreload, ...argv.slice(idx)];\n' +
        '  return origSpawn.call(this, cmd, spawnArgs, opts);\n' +
        '};\n' +
        'fs.renameSync = (from, to) => {\n' +
        "  if (String(to).endsWith('cleanup-refused.json')) {\n" +
        "    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });\n" +
        '  }\n' +
        '  return origRename(from, to);\n' +
        '};\n' +
        'syncBuiltinESMExports();\n',
    );

    const out = path.join(dir, 'out');
    pass = spawn(
      process.execPath,
      ['--require', parentSpy, path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), '--runs', '1', '--max-minutes', '0.03', '--target', target, '--out', out],
      { cwd: path.resolve(DIAGNOSTICS_DIR, '../..'), env: { ...process.env, NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const passClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      pass!.once('close', (code, signal) => resolve({ code, signal }));
    });
    let timeoutHandle: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      passClosed,
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('pass hung when marker write failed')), 8_000);
      }),
    ]).finally(() => {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    });

    assert.equal(result.code, 1);
    assert.equal(result.signal, null);
    assert.ok(fs.existsSync(path.join(out, 'reports-run1')), 'reports-run1 must remain retained even when marker write fails');
    const leftovers = fs.readdirSync(out).filter((name) => name.includes('.tmp'));
    assert.deepEqual(leftovers, [], 'failed atomic marker write must clean up its temp file');

    const summary = JSON.parse(fs.readFileSync(path.join(out, 'summary.json'), 'utf8')) as {
      runs: Array<{ collectionError: string | null }>;
    };
    assert.match(String(summary.runs[0]?.collectionError), /EPERM: Operation not permitted/);
    assert.match(String(summary.runs[0]?.collectionError), /ENOSPC/);
  } finally {
    if (pass !== null && pass.exitCode === null && pass.signalCode === null) {
      pass.kill('SIGKILL');
    }
    fs.writeFileSync(stopFile, 'stop');
    workerPid = workerPid ?? (await readWorkerPid(pidFile, 500));
    if (workerPid !== null) {
      await waitForExit(workerPid, 5_000);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: SIGTERM with marker/summary ENOSPC preserves interrupt exit 143 and original cleanup refusal in stderr while retaining sentinel and artifacts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-sigterm-enospc-'));
  const pidFile = path.join(dir, 'worker.pid');
  const stopFile = path.join(dir, 'worker.stop');
  let workerPid: number | null = null;
  let pass: ReturnType<typeof spawn> | null = null;
  try {
    const target = path.join(dir, 'surviving-worker.test.cjs');
    fs.writeFileSync(
      target,
      `const fs = require('node:fs');\n` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `const stopFile = ${JSON.stringify(stopFile)};\n` +
        "require('node:test').test('holds pipe open', async () => {\n" +
        '  const deadline = Date.now() + 20000;\n' +
        '  while (!fs.existsSync(stopFile) && Date.now() < deadline) {\n' +
        '    await new Promise((r) => setTimeout(r, 25));\n' +
        '  }\n' +
        '});\n',
    );

    const posixPreload = path.join(dir, 'perm-eperm-preload.cjs');
    fs.writeFileSync(
      posixPreload,
      "const origKill = process.kill.bind(process);\n" +
        'process.kill = (pid, sig) => {\n' +
        "  if (pid === 0 && sig === 'SIGKILL') {\n" +
        "    throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });\n" +
        '  }\n' +
        '  return origKill(pid, sig);\n' +
        '};\n',
    );

    const parentSpy = path.join(dir, 'sigterm-enospc-spy.cjs');
    fs.writeFileSync(
      parentSpy,
      "const cp = require('node:child_process'), fs = require('node:fs');\n" +
        "const { syncBuiltinESMExports } = require('node:module');\n" +
        `const posixPreload = ${JSON.stringify(posixPreload)};\n` +
        'const origSpawn = cp.spawn, origRename = fs.renameSync.bind(fs), origWrite = fs.writeFileSync.bind(fs);\n' +
        'cp.spawn = function patchedSpawn(cmd, args, opts) {\n' +
        '  const argv = Array.isArray(args) ? args.map(String) : [];\n' +
        "  const idx = argv.findIndex((arg) => arg.endsWith('signature-b-posix-supervisor.mjs'));\n" +
        "  const spawnArgs = idx === -1 ? args : [...argv.slice(0, idx), '--require', posixPreload, ...argv.slice(idx)];\n" +
        '  return origSpawn.call(this, cmd, spawnArgs, opts);\n' +
        '};\n' +
        'fs.renameSync = (from, to) => {\n' +
        "  if (String(to).endsWith('cleanup-refused.json')) {\n" +
        "    throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });\n" +
        '  }\n' +
        '  return origRename(from, to);\n' +
        '};\n' +
        'fs.writeFileSync = (filePath, data, opts) => {\n' +
        "  if (String(filePath).endsWith('summary.json') || String(filePath).endsWith('cleanup-refused.json')) {\n" +
        "    throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });\n" +
        '  }\n' +
        '  return origWrite(filePath, data, opts);\n' +
        '};\n' +
        'syncBuiltinESMExports();\n',
    );

    const out = path.join(dir, 'out');
    let passStderr = '';
    pass = spawn(
      process.execPath,
      ['--require', parentSpy, path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), '--runs', '2', '--target', target, '--out', out],
      { cwd: path.resolve(DIAGNOSTICS_DIR, '../..'), env: { ...process.env, NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    pass.stderr?.on('data', (chunk) => {
      passStderr += chunk;
    });

    const passClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      pass!.once('close', (code, signal) => resolve({ code, signal }));
    });

    workerPid = await readWorkerPid(pidFile);
    assert.ok(workerPid !== null, 'worker started');
    pass.kill('SIGTERM');

    let timeoutHandle: NodeJS.Timeout | undefined;
    const res = await Promise.race([
      passClosed,
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('pass hung on SIGTERM with marker/summary ENOSPC')), 8_000);
      }),
    ]).finally(() => {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    });

    assert.equal(res.code, 143, `SIGTERM interrupt exit 143 must be preserved; stderr:\n${passStderr}`);
    assert.equal(res.signal, null);
    assert.match(passStderr, /EPERM: Operation not permitted/, 'stderr must preserve original cleanup refusal');
    assert.match(passStderr, /ENOSPC/, 'stderr must preserve marker ENOSPC error');
    assert.equal(isProcessExitedWithoutReaper(workerPid, spawnSync), false, 'worker must still be alive when outer pipes close');
    assert.ok(fs.existsSync(path.join(out, 'reports-run1')), 'reports-run1 must remain retained');
    assert.ok(fs.existsSync(path.join(out, 'run-ownership.lock')), 'ownership sentinel must remain retained');
    assert.equal(fs.existsSync(path.join(out, 'cleanup-refused.json')), false);

    // Retry against same --out after ENOSPC clears must refuse without starting a worker.
    const retryRes = runPass(['--runs', '1', '--target', trivialTarget(dir), '--out', out], dir);
    assert.equal(retryRes.status, 2);
    assert.match(String(retryRes.stderr), /run-ownership\.lock/);
    assert.ok(fs.existsSync(path.join(out, 'reports-run1')), 'retained reports-run1 must stay intact');
  } finally {
    if (pass !== null && pass.exitCode === null && pass.signalCode === null) {
      pass.kill('SIGKILL');
    }
    fs.writeFileSync(stopFile, 'stop');
    workerPid = workerPid ?? (await readWorkerPid(pidFile, 500));
    if (workerPid !== null) {
      await waitForExit(workerPid, 5_000);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: stdout backpressure during cleanup refusal releases only child source without ending outer stdout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-bp-refusal-'));
  const pidFile = path.join(dir, 'worker.pid');
  const stopFile = path.join(dir, 'worker.stop');
  let workerPid: number | null = null;
  let pass: ReturnType<typeof spawn> | null = null;
  try {
    const target = path.join(dir, 'noisy-survivor.test.cjs');
    fs.writeFileSync(
      target,
      `const fs = require('node:fs');\n` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `const stopFile = ${JSON.stringify(stopFile)};\n` +
        "const { test } = require('node:test');\n" +
        "test('SIGB_BP_REFUSAL_FIRST', () => {});\n" +
        "test('holds pipe open', async () => {\n" +
        '  const deadline = Date.now() + 20000;\n' +
        '  while (!fs.existsSync(stopFile) && Date.now() < deadline) {\n' +
        '    await new Promise((r) => setTimeout(r, 25));\n' +
        '  }\n' +
        '});\n',
    );

    const posixPreload = path.join(dir, 'perm-eperm-preload.cjs');
    fs.writeFileSync(
      posixPreload,
      "const origKill = process.kill.bind(process);\n" +
        'process.kill = (pid, sig) => {\n' +
        "  if (pid === 0 && sig === 'SIGKILL') {\n" +
        "    throw Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });\n" +
        '  }\n' +
        '  return origKill(pid, sig);\n' +
        '};\n',
    );

    const bpSpy = path.join(dir, 'bp-refusal-spy.cjs');
    const stateFile = path.join(dir, 'bp-state.json');
    fs.writeFileSync(
      bpSpy,
      "const cp = require('node:child_process'), fs = require('node:fs');\n" +
        "const { syncBuiltinESMExports } = require('node:module');\n" +
        `const posixPreload = ${JSON.stringify(posixPreload)};\n` +
        `const stateFile = ${JSON.stringify(stateFile)};\n` +
        'const origSpawn = cp.spawn;\n' +
        'const origWrite = process.stdout.write.bind(process.stdout);\n' +
        'const origEnd = process.stdout.end.bind(process.stdout);\n' +
        'let childStdout = null;\n' +
        'let backpressured = false;\n' +
        'let pausedAfterFalse = false;\n' +
        'let stdoutEnded = false;\n' +
        'cp.spawn = function patchedSpawn(cmd, args, opts) {\n' +
        '  const argv = Array.isArray(args) ? args.map(String) : [];\n' +
        "  const idx = argv.findIndex((arg) => arg.endsWith('signature-b-posix-supervisor.mjs'));\n" +
        "  const spawnArgs = idx === -1 ? args : [...argv.slice(0, idx), '--require', posixPreload, ...argv.slice(idx)];\n" +
        '  const child = origSpawn.call(this, cmd, spawnArgs, opts);\n' +
        '  if (idx !== -1 && child.stdout) childStdout = child.stdout;\n' +
        '  return child;\n' +
        '};\n' +
        'process.stdout.end = function patchedEnd(...args) {\n' +
        '  stdoutEnded = true;\n' +
        '  return origEnd(...args);\n' +
        '};\n' +
        'process.stdout.write = function patchedWrite(chunk, ...rest) {\n' +
        '  const text = String(chunk);\n' +
        '  const ret = origWrite(chunk, ...rest);\n' +
        '  if (!backpressured && text.includes("SIGB_BP_REFUSAL_FIRST")) {\n' +
        '    backpressured = true;\n' +
        '    setImmediate(() => {\n' +
        '      if (childStdout && typeof childStdout.isPaused === "function" && childStdout.isPaused()) {\n' +
        '        pausedAfterFalse = true;\n' +
        '      }\n' +
        '    });\n' +
        '    return false;\n' +
        '  }\n' +
        '  return ret;\n' +
        '};\n' +
        'process.on("exit", () => {\n' +
        '  fs.writeFileSync(stateFile, JSON.stringify({ backpressured, pausedAfterFalse, stdoutEnded, stdoutDestroyed: Boolean(process.stdout.destroyed) }));\n' +
        '});\n' +
        'syncBuiltinESMExports();\n',
    );

    const out = path.join(dir, 'out');
    let passStdout = '';
    pass = spawn(
      process.execPath,
      ['--require', bpSpy, path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), '--runs', '1', '--max-minutes', '0.03', '--target', target, '--out', out],
      { cwd: path.resolve(DIAGNOSTICS_DIR, '../..'), env: { ...process.env, NODE_TEST_CONTEXT: undefined }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    pass.stdout?.on('data', (chunk) => {
      passStdout += chunk;
    });

    const passClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      pass!.once('close', (code, signal) => resolve({ code, signal }));
    });
    let timeoutHandle: NodeJS.Timeout | undefined;
    const res = await Promise.race([
      passClosed,
      new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('pass hung under backpressure + cleanup refusal')), 8_000);
      }),
    ]).finally(() => {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    });

    assert.equal(res.code, 1);
    assert.match(passStdout, /COLLECTION FAILED:/);
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
      backpressured: boolean;
      pausedAfterFalse: boolean;
      stdoutEnded: boolean;
      stdoutDestroyed: boolean;
    };
    assert.equal(state.backpressured, true, 'child stdout chunk must trigger backpressure');
    assert.equal(state.pausedAfterFalse, true, 'child stdout source must pause when process.stdout applies backpressure');
    assert.equal(state.stdoutEnded, false, 'process.stdout must not be ended');
    assert.equal(state.stdoutDestroyed, false, 'process.stdout must not be destroyed during child cleanup');
  } finally {
    if (pass !== null && pass.exitCode === null && pass.signalCode === null) {
      pass.kill('SIGKILL');
    }
    fs.writeFileSync(stopFile, 'stop');
    workerPid = workerPid ?? (await readWorkerPid(pidFile, 500));
    if (workerPid !== null) {
      await waitForExit(workerPid, 5_000);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pass runner: Linux POSIX pass succeeds without ps on PATH while non-Linux POSIX fails closed without signaling', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-no-ps-'));
  try {
    const emptyBinDir = path.join(dir, 'empty-bin');
    fs.mkdirSync(emptyBinDir, { recursive: true });
    const noPsEnv = { ...process.env, PATH: emptyBinDir, NODE_TEST_CONTEXT: undefined };

    const psCheck = spawnSync('ps', ['-p', String(process.pid), '-o', 'pgid='], {
      encoding: 'utf8',
      env: noPsEnv,
    });
    assert.equal(
      (psCheck.error as NodeJS.ErrnoException | undefined)?.code,
      'ENOENT',
      'test environment must actually lack ps on PATH',
    );

    const ranMarker = path.join(dir, 'target-ran.txt');
    const target = path.join(dir, 'noop-marker.test.cjs');
    fs.writeFileSync(
      target,
      `const fs = require('node:fs');\n` +
        `require('node:test').test('noop', () => { fs.writeFileSync(${JSON.stringify(ranMarker)}, 'ok'); });\n`,
    );

    const out = path.join(dir, 'out');
    const res = spawnSync(
      process.execPath,
      [path.join(DIAGNOSTICS_DIR, 'run-signature-b-pass.mjs'), '--runs', '1', '--max-minutes', '1', '--target', target, '--out', out],
      { cwd: dir, encoding: 'utf8', env: noPsEnv },
    );

    const summary = JSON.parse(fs.readFileSync(path.join(out, 'summary.json'), 'utf8')) as {
      runs: Array<{ runnerExitCode: number | null; collectionError: string | null }>;
    };
    assert.equal(summary.runs.length, 1);

    if (process.platform === 'linux') {
      assert.equal(res.status, 0, `Linux pass without ps on PATH must succeed:\n${res.stdout}\n${res.stderr}`);
      assert.equal(summary.runs[0]?.runnerExitCode, 0);
      assert.equal(summary.runs[0]?.collectionError, null);
      assert.equal(fs.existsSync(ranMarker), true, 'target test must have run cleanly on Linux without ps');
    } else {
      assert.notEqual(res.status, 0, 'non-Linux POSIX without ps must fail closed');
      assert.match(String(summary.runs[0]?.collectionError), /ps|ENOENT/);
      assert.equal(fs.existsSync(ranMarker), false, 'must refuse before spawning runner when ps verification fails');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (process.platform === 'linux') {
  interface LatchServer {
    readonly server: net.Server;
    readonly sockets: Set<net.Socket>;
    readonly ready: Promise<{ pid: number; socket: net.Socket }>;
    close(): Promise<void>;
  }

  interface ZombieFixtureResources {
    readonly dir: string;
    readonly emptyBinDir: string;
    readonly latch: LatchServer;
    holder: ChildProcess | null;
    holderVictimPid: number | null;
    victimPid: number | null;
    victimSocket: net.Socket | null;
    cleanupPromise: Promise<void> | null;
  }

  interface LinuxUnreapedZombieFixture {
    readonly emptyBinDir: string;
    readonly victimPid: number;
    releaseVictim(): void;
    cleanup(): Promise<void>;
  }

  function createLatchServer(sockPath: string): LatchServer {
    const sockets = new Set<net.Socket>();
    const readyState: {
      resolve: ((info: { pid: number; socket: net.Socket }) => void) | null;
      reject: ((err: Error) => void) | null;
    } = { resolve: null, reject: null };

    const failOnce = (err: Error): void => {
      if (readyState.reject !== null) {
        const reject = readyState.reject;
        readyState.resolve = null;
        readyState.reject = null;
        reject(err);
      }
    };

    const server: net.Server = net.createServer((socket: net.Socket) => {
      sockets.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
      });
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: Buffer | string) => {
        buf += String(chunk);
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        try {
          const parsed = JSON.parse(buf.slice(0, nl)) as { pid?: unknown };
          if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
            throw new Error(`invalid victim pid payload: ${buf.slice(0, nl)}`);
          }
          if (readyState.resolve !== null) {
            const resolve = readyState.resolve;
            readyState.resolve = null;
            readyState.reject = null;
            resolve({ pid: parsed.pid, socket });
          }
        } catch (err) {
          failOnce(err instanceof Error ? err : new Error(String(err)));
        }
      });
      socket.on('error', (err: Error) => {
        failOnce(err);
      });
    });

    server.on('error', (err: Error) => {
      failOnce(err);
    });

    const ready = new Promise<{ pid: number; socket: net.Socket }>((resolve, reject) => {
      readyState.resolve = resolve;
      readyState.reject = reject;
      server.listen(sockPath);
    });

    const close = async (): Promise<void> => {
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    };

    return { server, sockets, ready, close };
  }

  async function cleanupZombieFixture(resources: ZombieFixtureResources): Promise<void> {
    if (resources.victimSocket !== null) {
      try {
        resources.victimSocket.destroy();
      } catch {
        /* ignore */
      }
      resources.victimSocket = null;
    }

    await resources.latch.close();

    const targetVictimPid = resources.victimPid ?? resources.holderVictimPid;
    reap(targetVictimPid);

    if (resources.holder !== null) {
      const activeHolder = resources.holder;
      try {
        activeHolder.stdin?.end();
        activeHolder.stdin?.destroy();
      } catch {
        /* ignore */
      }
      try {
        activeHolder.stdout?.destroy();
      } catch {
        /* ignore */
      }
      if (activeHolder.exitCode === null && activeHolder.signalCode === null) {
        try {
          activeHolder.kill('SIGKILL');
        } catch {
          /* already exited */
        }
        await new Promise<void>((resolve) => {
          if (activeHolder.exitCode !== null || activeHolder.signalCode !== null) {
            resolve();
            return;
          }
          const onClose = (): void => {
            clearTimeout(timer);
            activeHolder.off('close', onClose);
            resolve();
          };
          const timer = setTimeout(() => {
            activeHolder.off('close', onClose);
            resolve();
          }, 5_000);
          activeHolder.once('close', onClose);
        });
      }
    }

    if (targetVictimPid !== null) {
      await waitForExit(targetVictimPid, 2_000);
    }

    fs.rmSync(resources.dir, { recursive: true, force: true });
  }

  async function createLinuxUnreapedZombieFixture(): Promise<LinuxUnreapedZombieFixture> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-real-proc-zombie-'));
    const emptyBinDir = path.join(dir, 'empty-bin');
    fs.mkdirSync(emptyBinDir, { recursive: true });
    const sockPath = path.join(dir, 'latch.sock');
    const latch = createLatchServer(sockPath);

    const resources: ZombieFixtureResources = {
      dir,
      emptyBinDir,
      latch,
      holder: null,
      holderVictimPid: null,
      victimPid: null,
      victimSocket: null,
      cleanupPromise: null,
    };

    const cleanup = (): Promise<void> => {
      if (resources.cleanupPromise === null) {
        resources.cleanupPromise = cleanupZombieFixture(resources);
      }
      return resources.cleanupPromise;
    };

    try {
      const trackedVictimReady = latch.ready.then((info) => {
        resources.victimPid = info.pid;
        resources.victimSocket = info.socket;
        return info;
      });

      const victimScript = path.join(dir, 'victim.cjs');
      fs.writeFileSync(
        victimScript,
        "const net = require('node:net');\n" +
          "process.title = 'sigb (a b) )';\n" +
          `const sock = net.createConnection(${JSON.stringify(sockPath)}, () => {\n` +
          "  sock.write(JSON.stringify({ pid: process.pid }) + '\\n');\n" +
          '});\n' +
          "sock.on('end', () => process.exit(0));\n" +
          "sock.on('error', () => process.exit(1));\n",
      );

      // Holder spawns victim in a detached process group (pgid = victim.pid), then blocks
      // synchronously on stdin so libuv cannot reap victim until stdin closes.
      const holderScript = path.join(dir, 'holder.cjs');
      fs.writeFileSync(
        holderScript,
        "const { spawn } = require('node:child_process'), fs = require('node:fs');\n" +
          `const victim = spawn(process.execPath, [${JSON.stringify(victimScript)}], { detached: true, stdio: 'ignore' });\n` +
          'if (!victim.pid) process.exit(2);\n' +
          'victim.unref();\n' +
          "process.stdout.write('holding:' + String(victim.pid) + '\\n');\n" +
          'const buf = Buffer.alloc(1);\n' +
          'for (;;) {\n' +
          '  try {\n' +
          '    const n = fs.readSync(0, buf, 0, 1, null);\n' +
          '    if (n === 0) break;\n' +
          '  } catch (err) {\n' +
          "    if (err && err.code === 'EINTR') continue;\n" +
          '    throw err;\n' +
          '  }\n' +
          '}\n',
      );

      const activeHolder = spawn(process.execPath, [holderScript], {
        cwd: dir,
        stdio: ['pipe', 'pipe', 'inherit'],
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      });
      resources.holder = activeHolder;

      const holderReady = new Promise<number>((resolve, reject) => {
        let out = '';
        let settled = false;
        const onData = (chunk: Buffer | string): void => {
          out += String(chunk);
          const match = /holding:(\d+)\n/.exec(out);
          if (match && !settled) {
            settled = true;
            const pid = Number(match[1]);
            resources.holderVictimPid = pid;
            activeHolder.stdout?.off('data', onData);
            activeHolder.off('exit', onEarlyExit);
            resolve(pid);
          }
        };
        const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null): void => {
          if (settled) return;
          settled = true;
          activeHolder.stdout?.off('data', onData);
          reject(new Error(`holder exited prematurely with code ${String(code)} signal ${String(signal)}`));
        };
        activeHolder.stdout?.setEncoding('utf8');
        activeHolder.stdout?.on('data', onData);
        activeHolder.on('error', (err: Error) => {
          if (settled) return;
          settled = true;
          activeHolder.stdout?.off('data', onData);
          activeHolder.off('exit', onEarlyExit);
          reject(err);
        });
        activeHolder.once('exit', onEarlyExit);
      });

      const allReady = Promise.all([trackedVictimReady, holderReady]);
      allReady.catch(() => {});

      let setupTimer: NodeJS.Timeout | undefined;
      const startupTimeout = new Promise<never>((_resolve, reject) => {
        setupTimer = setTimeout(() => {
          reject(new Error('timed out waiting for Linux unreaped zombie fixture readiness'));
        }, 10_000);
      });

      const [victimInfo] = await Promise.race([allReady, startupTimeout]).finally(() => {
        if (setupTimer !== undefined) clearTimeout(setupTimer);
      });

      return {
        emptyBinDir,
        victimPid: victimInfo.pid,
        releaseVictim: () => {
          if (resources.victimSocket !== null) {
            resources.victimSocket.end();
            resources.victimSocket = null;
          }
        },
        cleanup,
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  test('inspectPosixGroup & awaitPosixGroupExit: real kernel /proc zombie-only group without ps on PATH (controlled latch, live fails closed)', async () => {
    const fixture = await createLinuxUnreapedZombieFixture();
    const origPath = process.env.PATH;

    try {
      const groupHelperUrl = pathToFileURL(path.join(DIAGNOSTICS_DIR, 'signature-b-posix-group.mjs')).href;
      const { inspectPosixGroup, awaitPosixGroupExit } = (await import(groupHelperUrl)) as {
        inspectPosixGroup: (pgid: number) => { status: 'active' | 'zombies-only' | 'unverified'; detail?: string };
        awaitPosixGroupExit: (child: { pid?: number }, options?: { timeoutMs?: number }) => Promise<string | null>;
      };

      process.env.PATH = fixture.emptyBinDir;
      const psCheck = spawnSync('ps', ['-p', String(fixture.victimPid), '-o', 'stat='], { encoding: 'utf8' });
      assert.equal((psCheck.error as NodeJS.ErrnoException | undefined)?.code, 'ENOENT');

      // 1. While victim is live on the socket latch, live group must report active and fail closed.
      assert.deepEqual(inspectPosixGroup(fixture.victimPid), { status: 'active' });
      const liveErr = await awaitPosixGroupExit({ pid: fixture.victimPid }, { timeoutMs: 80 });
      assert.match(String(liveErr), /did not exit within 80ms \(active process still in group\)/);

      // 2. Release victim so it exits into a real kernel zombie in /proc while holder remains blocked.
      fixture.releaseVictim();

      const zombieDeadline = Date.now() + 5_000;
      let observedZombie = false;
      while (Date.now() < zombieDeadline) {
        try {
          const stat = fs.readFileSync(`/proc/${fixture.victimPid}/stat`, 'utf8');
          const lastClose = stat.lastIndexOf(')');
          if (lastClose > 0 && stat.slice(lastClose + 1).trim().charAt(0) === 'Z') {
            observedZombie = true;
            break;
          }
        } catch {
          /* retry until deadline */
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(observedZombie, true, 'victim must transition into a real Linux kernel zombie');

      // Confirm kill(-pgid, 0) still succeeds for the zombie-only group.
      assert.doesNotThrow(() => process.kill(-fixture.victimPid, 0));
      assert.equal(isProcessExitedWithoutReaper(fixture.victimPid, () => {
        throw new Error('ps unavailable');
      }), true);

      // 3. Without ps on PATH, inspectPosixGroup and awaitPosixGroupExit verify the real zombie-only group.
      assert.deepEqual(inspectPosixGroup(fixture.victimPid), { status: 'zombies-only' });
      assert.equal(await awaitPosixGroupExit({ pid: fixture.victimPid }, { timeoutMs: 500 }), null);
    } finally {
      if (origPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = origPath;
      }
      await fixture.cleanup();
    }
  });
}

async function runForkedSupervisorExpectingRefusal(
  supervisorPath: string,
  runnerArgs: string[],
  options: { cwd: string; detached: boolean; preloadPath: string; label: string; timeoutMs?: number },
): Promise<{ code: number | null; signal: NodeJS.Signals | null; resultMsg: Record<string, unknown> }> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const child = fork(supervisorPath, runnerArgs, {
    cwd: options.cwd,
    detached: options.detached,
    execArgv: ['--require', options.preloadPath],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });

  let timer: NodeJS.Timeout | undefined;
  let capturedMsg: Record<string, unknown> | null = null;
  let onMessageRef: ((msg: unknown) => void) | null = null;
  let childError: Error | null = null;

  const resultPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
    const onMessage = (msg: unknown): void => {
      if (msg && typeof msg === 'object' && (msg as { kind?: unknown }).kind === 'runner-result') {
        capturedMsg = msg as Record<string, unknown>;
        child.off('message', onMessage);
        resolve(capturedMsg);
      }
    };
    onMessageRef = onMessage;
    child.on('message', onMessage);
    child.once('error', (err: Error) => {
      childError = err;
    });
    child.once('close', () => {
      child.off('message', onMessage);
      if (capturedMsg === null) {
        reject(childError ?? new Error(`${options.label}: supervisor closed before reporting runner-result over IPC`));
      }
    });
  });

  const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      if (child.connected) {
        try {
          child.disconnect();
        } catch {
          /* ignore */
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      reject(new Error(`${options.label}: supervisor startup refusal timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const [closed, resultMsg] = await Promise.race([
      Promise.all([closePromise, resultPromise]),
      timeoutPromise,
    ]);
    return { ...closed, resultMsg };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onMessageRef !== null) child.off('message', onMessageRef);
    if (child.connected) {
      try {
        child.disconnect();
      } catch {
        /* ignore */
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }
}

test('supervisor: startup refuses non-detached group and missing runner args without signaling caller group', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-sup-startup-'));
  try {
    const supervisorPath = path.join(DIAGNOSTICS_DIR, 'signature-b-posix-supervisor.mjs');
    const killLogFile = path.join(dir, 'kill-calls.jsonl');
    const ranMarker = path.join(dir, 'runner-ran.txt');
    const dummyRunner = path.join(dir, 'dummy-runner.cjs');
    fs.writeFileSync(dummyRunner, `require('node:fs').writeFileSync(${JSON.stringify(ranMarker)}, 'ran');\n`);

    const killSpyPreload = path.join(dir, 'kill-spy.cjs');
    fs.writeFileSync(
      killSpyPreload,
      "const fs = require('node:fs');\n" +
        `const killLogFile = ${JSON.stringify(killLogFile)};\n` +
        'const origKill = process.kill.bind(process);\n' +
        'process.kill = (pid, sig) => {\n' +
        `  fs.appendFileSync(killLogFile, JSON.stringify({ pid, sig: sig ?? null }) + '\\n');\n` +
        '  if (sig === 0) return origKill(pid, sig);\n' +
        '  return true;\n' +
        '};\n',
    );

    // 1. Non-detached startup must refuse without signaling caller's own process group.
    const nonDetached = await runForkedSupervisorExpectingRefusal(supervisorPath, [dummyRunner], {
      cwd: dir,
      detached: false,
      preloadPath: killSpyPreload,
      label: 'non-detached startup',
    });
    assert.equal(nonDetached.code, 1);
    assert.equal(nonDetached.signal, null);
    assert.match(
      String(nonDetached.resultMsg.error),
      /Refusing to supervise without dedicated (?:process group|detached session)/,
    );
    assert.equal(fs.existsSync(ranMarker), false, 'refused non-detached supervisor must never spawn runner');
    assert.deepEqual(forbiddenKillEvents(killLogFile), [], 'refused non-detached supervisor must never attempt a dangerous actual signal');

    // 2. Missing runner arguments must refuse cleanly without signaling.
    const missingArgs = await runForkedSupervisorExpectingRefusal(supervisorPath, [], {
      cwd: dir,
      detached: true,
      preloadPath: killSpyPreload,
      label: 'missing runner arguments',
    });
    assert.equal(missingArgs.code, 1);
    assert.equal(missingArgs.signal, null);
    assert.match(String(missingArgs.resultMsg.error), /Refusing to spawn runner without Node arguments/);
    assert.deepEqual(forbiddenKillEvents(killLogFile), [], 'missing-args refusal must never attempt a dangerous actual signal');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('supervisor: group verification failure fails closed without spawning runner or signaling any group', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-sup-verify-fail-'));
  try {
    const supervisorPath = path.join(DIAGNOSTICS_DIR, 'signature-b-posix-supervisor.mjs');
    const ranMarker = path.join(dir, 'runner-ran.txt');
    const dummyRunner = path.join(dir, 'dummy-runner.cjs');
    fs.writeFileSync(dummyRunner, `require('node:fs').writeFileSync(${JSON.stringify(ranMarker)}, 'ran');\n`);

    const makePreload = (name: string, mode: 'missing' | 'malformed', eventsFile: string): string => {
      const p = path.join(dir, name);
      const linuxInject =
        mode === 'missing'
          ? "throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });"
          : "return '999999 (node) R 1 1 1 0\\n';";
      const psInject =
        mode === 'missing'
          ? "return { pid: 0, output: [null, '', ''], stdout: '', stderr: '', status: null, signal: null, error: Object.assign(new Error('spawnSync ps ENOENT'), { code: 'ENOENT' }) };"
          : "return { pid: 0, output: [null, 'bad-pgid\\n', ''], stdout: 'bad-pgid\\n', stderr: '', status: 0, signal: null };";

      fs.writeFileSync(
        p,
        "const cp = require('node:child_process'), fs = require('node:fs');\n" +
          "const { syncBuiltinESMExports } = require('node:module');\n" +
          `const eventsFile = ${JSON.stringify(eventsFile)};\n` +
          'const origReadFileSync = fs.readFileSync.bind(fs);\n' +
          'const origSpawn = cp.spawn, origSpawnSync = cp.spawnSync, origKill = process.kill.bind(process);\n' +
          'fs.readFileSync = (filePath, ...rest) => {\n' +
          "  if (process.platform === 'linux' && String(filePath) === '/proc/self/stat') {\n" +
          `    ${linuxInject}\n` +
          '  }\n' +
          '  return origReadFileSync(filePath, ...rest);\n' +
          '};\n' +
          'cp.spawnSync = function patchedSpawnSync(cmd, args, opts) {\n' +
          "  if (process.platform !== 'linux' && cmd === 'ps') {\n" +
          `    ${psInject}\n` +
          '  }\n' +
          '  return origSpawnSync.call(this, cmd, args, opts);\n' +
          '};\n' +
          'cp.spawn = function patchedSpawn(...args) {\n' +
          "  fs.appendFileSync(eventsFile, JSON.stringify({ kind: 'spawn', args }) + '\\n');\n" +
          '  return origSpawn.apply(this, args);\n' +
          '};\n' +
          'process.kill = (pid, sig) => {\n' +
          "  fs.appendFileSync(eventsFile, JSON.stringify({ kind: 'kill', pid, sig: sig ?? null }) + '\\n');\n" +
          '  if (sig === 0) return origKill(pid, sig);\n' +
          '  return true;\n' +
          '};\n' +
          'syncBuiltinESMExports();\n',
      );
      return p;
    };

    for (const mode of ['missing', 'malformed'] as const) {
      const eventsFile = path.join(dir, `events-${mode}.jsonl`);
      const preload = makePreload(`verify-${mode}-preload.cjs`, mode, eventsFile);
      const { code, signal, resultMsg } = await runForkedSupervisorExpectingRefusal(supervisorPath, [dummyRunner], {
        cwd: dir,
        detached: true,
        preloadPath: preload,
        label: `verification-failure (${mode})`,
      });

      assert.equal(code, 1, `${mode} verification failure must exit 1`);
      assert.equal(signal, null);
      assert.match(String(resultMsg.error), /\/proc\/self\/stat|ps|PID mismatch/);
      assert.equal(fs.existsSync(ranMarker), false, `${mode} verification failure must never spawn runner`);
      assert.equal(readKillSpyEvents(eventsFile).some((event) => event.kind === 'spawn'), false, `${mode} verification failure must never spawn`);
      assert.deepEqual(forbiddenKillEvents(eventsFile), [], `${mode} verification failure must never attempt a dangerous actual signal`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('forked supervisor helper covers child error while awaiting process close', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigb-fork-error-'));
  try {
    const supervisorPath = path.join(DIAGNOSTICS_DIR, 'signature-b-posix-supervisor.mjs');
    const preloadPath = path.join(dir, 'noop-preload.cjs');
    fs.writeFileSync(preloadPath, '');
    await assert.rejects(
      runForkedSupervisorExpectingRefusal(supervisorPath, [], {
        cwd: path.join(dir, 'missing-cwd'),
        detached: true,
        preloadPath,
        label: 'child-error',
        timeoutMs: 1_000,
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
