import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {migrate,migrationsDir} from '@chess-platform/persistence/pg';
import {withTestDatabase} from '@chess-platform/persistence/test-support';
import {createPgRepositories} from '../src/bootstrap';

const connectionString=process.env['DATABASE_URL'];
test('review admission serializes starts and protects an active lease at expiry and capacity',
  {skip:connectionString?false:'DATABASE_URL not set'},async()=>{
    await withTestDatabase(async({pool})=>{
      await migrate(pool,migrationsDir());
      const store=createPgRepositories(pool).reviewCheckpoints!;
      const leases=[randomUUID(),randomUUID()];
      const results=await Promise.all(leases.map(lease=>store.claim('owner',null,lease)));
      assert.equal(results.filter(r=>r==='busy').length,1);
      const first=leases[results.indexOf(null)]!;
      await pool.query("UPDATE review_checkpoints SET expires_at=now()-interval '1 second' WHERE owner_key='owner'");
      assert.equal(await store.claim('owner',null,randomUUID()),'busy');
      await store.release('owner',first,true);
      await pool.query(`INSERT INTO review_checkpoints(owner_key,cursor_id,progress,expires_at)
        SELECT n::text,gen_random_uuid(),'null'::jsonb,now()+interval '1 minute' FROM generate_series(1,128) n`);
      assert.equal(await store.claim('next',null,randomUUID()),'full');
      const resumed=randomUUID();
      assert.equal(await store.claim('1',null,resumed),null);
      const row=await pool.query("SELECT expires_at>now()+interval '9 minutes' AS renewed FROM review_checkpoints WHERE owner_key='1'");
      assert.equal(row.rows[0].renewed,true);
    },{connectionString,max:3});
  });
