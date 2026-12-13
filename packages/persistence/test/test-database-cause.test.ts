import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachTeardownCause,
  UNATTACHABLE_TEARDOWN_WARNING,
} from '../src/test-support/database';

test('attachTeardownCause attaches directly when no prior cause exists and preserves strict identity', () => {
  const primary = new Error('primary workload failure');
  const fixtureTeardown = new Error('fixture teardown failed');

  attachTeardownCause(primary, fixtureTeardown);

  assert.equal(primary.cause, fixtureTeardown);
});

test('attachTeardownCause preserves prior cause and nested AggregateError diagnostics alongside fixture teardown', () => {
  const priorCause = new Error('underlying driver error');
  const soakCleanupCause = new Error('soak cleanup incomplete');
  const nestedAggregate = new AggregateError([priorCause, soakCleanupCause], 'soak primary + cleanup');
  const primary = new Error('workload failed', { cause: nestedAggregate });
  const fixtureTeardown = new Error('fixture teardown timed out');

  attachTeardownCause(primary, fixtureTeardown);

  assert.ok(primary.cause instanceof AggregateError);
  assert.equal(primary.cause.errors.length, 2);
  assert.equal(primary.cause.errors[0], nestedAggregate);
  assert.equal((primary.cause.errors[0] as AggregateError).errors[0], priorCause);
  assert.equal((primary.cause.errors[0] as AggregateError).errors[1], soakCleanupCause);
  assert.equal(primary.cause.errors[1], fixtureTeardown);
});

test('attachTeardownCause handles frozen, non-writable/throwing cause, and primitive rejections via warning without masking primary', async () => {
  const warnings: Error[] = [];
  const collect = (warning: Error): void => {
    warnings.push(warning);
  };
  process.on('warning', collect);

  try {
    // 1) Frozen Error (no prior cause and with prior cause)
    const frozenNoCause = Object.freeze(new Error('frozen primary'));
    const frozenWithCause = Object.freeze(new Error('frozen with cause', { cause: new Error('prior') }));
    assert.doesNotThrow(() => attachTeardownCause(frozenNoCause, new Error('teardown-frozen-1')));
    assert.doesNotThrow(() => attachTeardownCause(frozenWithCause, new Error('teardown-frozen-2')));
    assert.equal(frozenNoCause.cause, undefined);

    // 2) Custom Error whose cause getter throws
    const throwingGetter = new Error('custom getter throws');
    Object.defineProperty(throwingGetter, 'cause', {
      configurable: true,
      get() {
        throw new Error('cause getter exploded');
      },
    });
    assert.doesNotThrow(() => attachTeardownCause(throwingGetter, new Error('teardown-getter')));

    // 3) Custom Error whose cause setter silently ignores writes
    const noopSetter = new Error('custom noop setter');
    Object.defineProperty(noopSetter, 'cause', {
      configurable: true,
      get() {
        return new Error('immutable prior');
      },
      set() {
        // intentionally ignored
      },
    });
    assert.doesNotThrow(() => attachTeardownCause(noopSetter, new Error('teardown-noop-setter')));

    // 4) Non-Error primitive rejection
    assert.doesNotThrow(() => attachTeardownCause('bare string primary', new Error('teardown-primitive')));
    assert.doesNotThrow(() => attachTeardownCause(undefined, new Error('teardown-undefined')));

    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('warning', collect);
  }

  const emitted = warnings.filter((w) => w.name === UNATTACHABLE_TEARDOWN_WARNING);
  assert.equal(emitted.length, 6);
  assert.match(emitted[0]?.message ?? '', /teardown-frozen-1/);
  assert.match(emitted[1]?.message ?? '', /teardown-frozen-2/);
  assert.match(emitted[2]?.message ?? '', /teardown-getter/);
  assert.match(emitted[3]?.message ?? '', /teardown-noop-setter/);
  assert.match(emitted[4]?.message ?? '', /teardown-primitive/);
  assert.match(emitted[5]?.message ?? '', /teardown-undefined/);
});
