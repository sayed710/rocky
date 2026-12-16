import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  archiveIndexPlan,
  canonicalizeMigrationSql,
  migrationChecksum,
  migrationFiles,
  migrationsDir,
  parseMigration,
  readMigrationSql,
} from '../src/pg/migrate';

const MIGRATIONS_DIR = join(process.cwd(), 'migrations');
test('archive migration preserves the original ledger input and builds both indexes concurrently',()=>{
  const sql=readMigrationSql(MIGRATIONS_DIR,'0060_game_archive_indexes.sql');
  const plan=archiveIndexPlan(sql);
  assert.deepEqual(plan.map(entry=>entry.indexName),['games_white_archive','games_black_archive']);
  for(const entry of plan)assert.match(entry.sql,/^CREATE INDEX CONCURRENTLY /);
  assert.throws(()=>archiveIndexPlan(sql+'\nSELECT 1;'),/unexpected archive index/);
  assert.throws(()=>archiveIndexPlan(sql.replace('white_id','black_id')),/unexpected archive index/);
});
const PENDING_JOIN_REQUESTS = '0023_community_pending_join_requests_index.sql';

const LF_MIGRATION = 'CREATE TABLE example (id INTEGER);\nINSERT INTO example VALUES (1);\n';
const asCrlf = (sql: string): string => sql.replace(/\n/g, '\r\n');

/**
 * Write `content` verbatim into a throwaway directory and read it back through
 * the runner's canonical reader. The fixture is written as a Buffer so it has
 * exactly the requested line endings whatever the host OS does — these tests
 * assert cross-platform behaviour and must not depend on the machine they run
 * on, nor on the developer's `core.autocrlf`.
 */
function readAsMigration(content: string, file = '0001_fixture.sql'): string {
  const dir = mkdtempSync(join(tmpdir(), 'migrate-eol-'));
  try {
    writeFileSync(join(dir, file), Buffer.from(content, 'utf8'));
    return readMigrationSql(dir, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The committed migrations, selected and ordered exactly as the runner does it:
 * `*.sql` only, sorted lexicographically, which for `NNNN_` prefixes is apply
 * order. Tests that sweep the migration history have to see the same set and the
 * same order as `runMigrations`, or they would vouch for files it never reads.
 */
function committedMigrations(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

test('migrations are transactional by default', () => {
  assert.deepEqual(parseMigration('CREATE TABLE example (id INTEGER);'), {
    kind: 'transactional',
    sql: 'CREATE TABLE example (id INTEGER);',
  });
});

test('online-index migrations require one matching concurrent index statement', () => {
  assert.deepEqual(
    parseMigration(`-- migrate:online-index example_owner_idx
CREATE INDEX CONCURRENTLY example_owner_idx ON example (owner_id);`),
    {
      kind: 'online-index',
      indexName: 'example_owner_idx',
      sql: 'CREATE INDEX CONCURRENTLY example_owner_idx ON example (owner_id);',
    },
  );

  assert.throws(
    () =>
      parseMigration(`-- migrate:online-index declared_idx
CREATE INDEX CONCURRENTLY different_idx ON example (owner_id);`),
    /must match declared index declared_idx/,
  );
  assert.throws(
    () =>
      parseMigration(`-- migrate:online-index example_owner_idx
CREATE INDEX CONCURRENTLY example_owner_idx ON example (owner_id);
SELECT 1;`),
    /exactly one CREATE INDEX CONCURRENTLY statement/,
  );
});

test('pending join-request lookup is installed as an online index', () => {
  assert.deepEqual(parseMigration(readMigrationSql(MIGRATIONS_DIR, PENDING_JOIN_REQUESTS)), {
    kind: 'online-index',
    indexName: 'community_join_requests_pending_by_player_idx',
    sql: `CREATE INDEX CONCURRENTLY community_join_requests_pending_by_player_idx
    ON community_join_requests (player_id, created_at DESC, id ASC)
    WHERE status = 'pending';`,
  });
});

test('canonical migration text carries no CR whatever the checkout did', () => {
  // The assertion above used to fail on a Windows checkout because the working
  // tree holds CRLF; reading canonically is what makes it platform-independent.
  const canonical = readMigrationSql(MIGRATIONS_DIR, PENDING_JOIN_REQUESTS);

  assert.equal(canonical.includes('\r'), false);
});

test('a CRLF checkout yields the same canonical text and checksum as an LF one', () => {
  const lf = readAsMigration(LF_MIGRATION);
  const crlf = readAsMigration(asCrlf(LF_MIGRATION));

  assert.equal(lf, LF_MIGRATION);
  assert.equal(crlf, lf);
  assert.equal(migrationChecksum(crlf), migrationChecksum(lf));
});

test('mixed CRLF/LF line endings collapse to the same canonical text', () => {
  const mixed = 'CREATE TABLE example (id INTEGER);\r\nINSERT INTO example VALUES (1);\n';

  assert.equal(readAsMigration(mixed), LF_MIGRATION);
  assert.equal(migrationChecksum(readAsMigration(mixed)), migrationChecksum(LF_MIGRATION));
});

test('canonicalization rewrites the CRLF pair and nothing else', () => {
  // A lone CR is file content, not a checkout artifact: Git never introduces it.
  assert.equal(canonicalizeMigrationSql('a\rb'), 'a\rb');
  // Indentation, blank lines and trailing spaces are content too.
  assert.equal(canonicalizeMigrationSql('a\r\n\r\n  b  \r\n'), 'a\n\n  b  \n');
  assert.equal(canonicalizeMigrationSql(LF_MIGRATION), LF_MIGRATION);

  // Idempotent over what a checkout can produce. Git does not double-convert a
  // blob that already holds CRLF, so `\r\r\n` never reaches the runner.
  const once = canonicalizeMigrationSql(asCrlf(LF_MIGRATION));
  assert.equal(canonicalizeMigrationSql(once), once);
});

test('a migration missing its final newline stays distinct from one that has it', () => {
  const withNewline = readAsMigration(LF_MIGRATION);
  const withoutNewline = readAsMigration(LF_MIGRATION.trimEnd());

  assert.notEqual(withoutNewline, withNewline);
  assert.notEqual(migrationChecksum(withoutNewline), migrationChecksum(withNewline));
});

test('real content changes remain integrity violations under either line ending', () => {
  const baseline = migrationChecksum(readAsMigration(LF_MIGRATION));
  const mutations: Record<string, string> = {
    'changed keyword': LF_MIGRATION.replace('CREATE TABLE', 'CREATE UNLOGGED TABLE'),
    'changed column type': LF_MIGRATION.replace('id INTEGER', 'id BIGINT'),
    'added constraint': LF_MIGRATION.replace('id INTEGER', 'id INTEGER NOT NULL'),
    'deleted statement': 'CREATE TABLE example (id INTEGER);\n',
    'inserted statement': `${LF_MIGRATION}DROP TABLE example;\n`,
    'reordered statements':
      'INSERT INTO example VALUES (1);\nCREATE TABLE example (id INTEGER);\n',
    'changed literal': LF_MIGRATION.replace('VALUES (1)', 'VALUES (2)'),
    'whitespace-only edit': LF_MIGRATION.replace('(id INTEGER)', '( id INTEGER )'),
  };

  for (const [label, mutated] of Object.entries(mutations)) {
    assert.notEqual(mutated, LF_MIGRATION, `${label}: mutation did not change the source`);
    assert.notEqual(
      migrationChecksum(readAsMigration(mutated)),
      baseline,
      `${label} must remain an integrity violation`,
    );
    assert.notEqual(
      migrationChecksum(readAsMigration(asCrlf(mutated))),
      baseline,
      `${label} must remain an integrity violation on a CRLF checkout`,
    );
  }
});

test('non-ASCII migration content is canonicalized deterministically as UTF-8', () => {
  const utf8 = "INSERT INTO example (label) VALUES ('café ♞ 日本');\n";

  assert.equal(readAsMigration(utf8), utf8);
  assert.equal(migrationChecksum(readAsMigration(asCrlf(utf8))), migrationChecksum(utf8));
  assert.notEqual(
    migrationChecksum(readAsMigration(utf8.replace('café', 'cafe'))),
    migrationChecksum(utf8),
  );
});

test('a migration that is not valid UTF-8 is rejected rather than silently repaired', () => {
  // Node's decoder turns a malformed byte into U+FFFD, so 0xFF and the valid
  // encoding of U+FFFD would otherwise reduce to identical text and checksum —
  // one could replace the other in an applied migration undetected.
  const dir = mkdtempSync(join(tmpdir(), 'migrate-utf8-'));
  try {
    const malformed = Buffer.concat([Buffer.from('SELECT '), Buffer.from([0xff]), Buffer.from(';')]);
    const replacement = Buffer.concat([
      Buffer.from('SELECT '),
      Buffer.from([0xef, 0xbf, 0xbd]),
      Buffer.from(';'),
    ]);
    assert.ok(!malformed.equals(replacement), 'the two files must differ as bytes');
    assert.equal(
      malformed.toString('utf8'),
      replacement.toString('utf8'),
      'and must decode identically, or this proves nothing',
    );

    writeFileSync(join(dir, '0001_malformed.sql'), malformed);
    assert.throws(() => readMigrationSql(dir, '0001_malformed.sql'), /is not valid UTF-8/);

    // A genuine U+FFFD round-trips, so it is content and stays readable.
    writeFileSync(join(dir, '0002_replacement.sql'), replacement);
    assert.equal(readMigrationSql(dir, '0002_replacement.sql'), replacement.toString('utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('canonicalizing a committed migration loses nothing but the newline encoding', () => {
  // The real check over the migration history. Comparing anything downstream of
  // the canonical reader against itself would be vacuous, so this compares
  // against the bytes actually on disk: re-rendering the canonical text in this
  // checkout's own newline encoding must reproduce the file exactly. Dropping a
  // lone CR, trimming, or collapsing whitespace all break it.
  const files = committedMigrations();
  assert.ok(files.length > 0, 'expected committed migrations');

  for (const file of files) {
    const raw = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    const canonical = readMigrationSql(MIGRATIONS_DIR, file);

    // No CRLF pair may survive canonicalization. A lone CR is content, not a
    // checkout artifact, so it stays legal — asserting no CR at all here would
    // reject a migration the policy allows.
    assert.equal(canonical.includes('\r\n'), false, `${file} still contains CRLF`);
    // A BOM is content, not a checkout artifact, so canonicalization leaves it
    // in place — and PostgreSQL rejects it as a syntax error. Catch it here
    // rather than at migration time.
    assert.equal(canonical.startsWith('﻿'), false, `${file} starts with a UTF-8 BOM`);
    assert.ok(
      raw === canonical || raw === asCrlf(canonical),
      `${file} is not reproducible from its canonical form`,
    );
  }
});

test('every committed migration parses the same from a CRLF checkout', () => {
  // Parses the on-disk file as-is against the same file rendered in the other
  // newline encoding, so the two sides are genuinely different byte sequences.
  for (const file of committedMigrations()) {
    const raw = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    const flipped = raw.includes('\r\n') ? raw.replace(/\r\n/g, '\n') : asCrlf(raw);
    assert.notEqual(flipped, raw, `${file} has no newline to flip`);

    assert.deepEqual(
      parseMigration(readAsMigration(flipped, file)),
      parseMigration(readAsMigration(raw, file)),
      `${file} parses differently from a CRLF checkout`,
    );
    assert.equal(
      migrationChecksum(readAsMigration(flipped, file)),
      migrationChecksum(readAsMigration(raw, file)),
      `${file} hashes differently from a CRLF checkout`,
    );
  }
});

/**
 * Locating the migrations directory is something you ask for, never something importing this module
 * does to you.
 *
 * The distinction is a production crash, not a style preference. The `pg` barrel re-exports this
 * module, and the gateway imports that barrel for `createPool` and `PostgresEventStore` while its
 * image copies this package's `dist` without its `migrations` — so a module-level resolution that
 * throws would have taken the gateway down before its server started, over a directory it has no use
 * for. Raised by Qodo on the PR that added the resolver.
 *
 * Asserting this from inside this suite proves nothing: the walk starts at the module and would find
 * the real `migrations/` from here whether it ran at import or on demand, so an eager version would
 * pass too. That was the first version of this test, and CodeRabbit was right to reject it. So the
 * compiled module is copied — with the one sibling it requires, and nothing else, because it imports
 * `pg` only as a type — into a tree that has no `migrations/` above it, and loaded in a separate
 * process. That tree is the gateway image, in miniature.
 *
 * The copy is taken from `dist-test/src`, the output this file's own compile produces, rather than
 * from `dist`. `npm test --workspace @chess-platform/persistence` builds only `dist-test`, so
 * reading `dist` made the documented package test command fail on a clean checkout, and passed only
 * because CI happens to run a full build first. Raised by Qodo on this PR.
 */
test('the migrations directory is resolved on demand, not at import', () => {
  const compiled = join(__dirname, '..', 'src');
  assert.ok(
    existsSync(join(compiled, 'pg', 'migrate.js')),
    `this test reads its own compiled output, which npm test produces`,
  );

  const tree = mkdtempSync(join(tmpdir(), 'gateway-shaped-'));
  try {
    mkdirSync(join(tree, 'pg'));
    copyFileSync(join(compiled, 'errors.js'), join(tree, 'errors.js'));
    copyFileSync(join(compiled, 'pg', 'migrate.js'), join(tree, 'pg', 'migrate.js'));

    const probe = [
      'const m = require(process.argv[1]);',
      "process.stdout.write('IMPORTED;');",
      'try { m.migrationsDir(); process.stdout.write("RESOLVED:" + m.migrationsDir()); }',
      'catch (error) { process.stdout.write("THREW:" + error.message); }',
    ].join('');
    const out = execFileSync(process.execPath, ['-e', probe, join(tree, 'pg', 'migrate.js')], {
      encoding: 'utf8',
    });

    assert.match(out, /^IMPORTED;/, 'loading the module must not depend on a migrations directory');
    assert.match(
      out,
      /THREW:cannot locate the migrations directory/,
      'and asking for one that is not there must say so, rather than resolving to something wrong',
    );
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});

test('the resolver finds the directory this package ships', () => {
  assert.ok(migrationFiles(migrationsDir()).length > 0);
});

test('a tree with no migrations directory reports that, rather than resolving to something wrong', () => {
  const empty = mkdtempSync(join(tmpdir(), 'no-migrations-'));
  try {
    assert.throws(
      () => migrationsDir(empty),
      /cannot locate the migrations directory/,
      'a wrong answer here would point the runner at the wrong SQL',
    );
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

/**
 * Two files cannot both be migration 4.
 *
 * The version is the ledger's primary key and the only thing `missingMigrations` compares, so a
 * duplicate would let one applied row answer for two files: the second would never run and readiness
 * would still call the schema complete. Rejected where the list is built, rather than left for the
 * runner to report as a checksum violation of an unrelated file. Raised by CodeRabbit.
 */
test('two migrations cannot claim the same version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'duplicate-version-'));
  try {
    writeFileSync(join(dir, '0004_rate_limit.sql'), 'CREATE TABLE a (id INT);\n');
    writeFileSync(join(dir, '0004_extra.sql'), 'CREATE TABLE b (id INT);\n');

    assert.throws(
      () => migrationFiles(dir),
      /duplicate migration version 4/,
      'a second file numbered 4 would otherwise be reported as applied without ever running',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
