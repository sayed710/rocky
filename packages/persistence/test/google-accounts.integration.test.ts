import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DuplicateUserError } from '../src/errors';
import { uuidv7 } from '../src/ids';
import { migrate } from '../src/pg/migrate';
import { PgUsersRepository } from '../src/pg/repositories';
import { withTestDatabase } from '../src/test-support/database';

const skip = process.env['DATABASE_URL'] ? false : 'DATABASE_URL not set';

test('a Google account signs one player in, and a guest who uses it stays the same player', { skip }, async () => {
  await withTestDatabase(async ({ pool }) => {
    await migrate(pool, join(process.cwd(), 'migrations'));
    const users = new PgUsersRepository(pool);
    const guest = uuidv7();
    await users.createGuest({ id: guest, handle: 'Guest-0a1b2c3d' });
    const mina = await users.createWithGoogle({ id: uuidv7(), handle: 'Mina', email: 'mina@gmail.com' }, 'g-1', guest, true);
    assert.deepEqual([mina.id, mina.handle, mina.email], [guest, 'Mina', 'mina@gmail.com']);
    assert.ok(mina.emailVerifiedAt);
    assert.deepEqual(await users.rolesOf(guest), ['user']);
    assert.equal((await users.findByGoogle('g-1'))?.id, guest);
    assert.equal(await users.findByGoogle('g-2'), null);

    // No guest any more, so the same id makes a new account now.
    const omar = await users.createWithGoogle({ id: uuidv7(), handle: 'Omar', email: 'omar@old-company.test' }, 'g-2', guest, false);
    assert.notEqual(omar.id, guest);
    assert.equal(omar.emailVerifiedAt, null, 'Google does not run that mailbox');
    assert.equal((await users.findById(guest))?.handle, 'Mina');

    // A refusal leaves nothing half made: not the account, and not the guest without their role.
    const other = uuidv7();
    await users.createGuest({ id: other, handle: 'Guest-4e5f6a7b' });
    await assert.rejects(users.createWithGoogle({ id: uuidv7(), handle: 'mina', email: 'new@gmail.com' }, 'g-3', other, true), DuplicateUserError);
    await assert.rejects(users.createWithGoogle({ id: uuidv7(), handle: 'Nour', email: 'nour@gmail.com' }, 'g-1', other, true));
    assert.deepEqual([await users.rolesOf(other), await users.findByHandle('Nour')], [['guest'], null]);

    const sara = uuidv7();
    await users.createWithPasswordAndRole({ id: sara, handle: 'Sara', email: 'sara@gmail.com' }, 'hash', 'user');
    assert.equal(await users.linkGoogle(sara, 'g-1'), false, 'it already signs Mina in');
    assert.equal(await users.linkGoogle(sara, 'g-4'), true);
    assert.equal(await users.linkGoogle(sara, 'g-5'), false, 'one for each player');
    assert.equal(await users.deleteAccount(sara), 'deleted');
    assert.equal(await users.findByGoogle('g-4'), null);
    await assert.rejects(users.linkGoogle(sara, 'g-6'), { code: '23503' }, 'nobody signs in to a deleted account');
  });
});
