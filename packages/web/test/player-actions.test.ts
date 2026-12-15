import test from 'node:test';
import assert from 'node:assert/strict';
import { playerActions, submitAction } from '../src/api/actions.js';
import type { ExecSpec } from '../src/api/client.js';

test('all player operations stay authenticated, route-bound and abortable', async () => {
  const signal = new AbortController().signal;
  for (const action of playerActions) {
    const values: Record<string,string> = {};
    for (const [,key] of action.path.matchAll(/:(\w+)/g)) values[key!] = '123';
    let calls = 0;
    await submitAction(async <T>(spec: ExecSpec) => {
      calls++;
      assert.equal(spec.signal, signal);
      assert.equal(spec.auth,true);
      assert.equal(spec.path, action.path.replace(/:\w+/g,'123'));
      assert.equal(spec.method,action.method);
      return undefined as T;
    },action,values,signal);
    assert.equal(calls,1);
  }
});

test('no path traversal or forged action can dispatch', () => {
  const action = playerActions.find(a=>a.path === '/v1/studies/:id')!;
  const signal = new AbortController().signal;
  const never = async <T>():Promise<T> => { throw new Error('dispatch'); };
  assert.throws(()=>submitAction(never,action,{id:'../me'},signal),/Invalid ID/);
  assert.throws(()=>submitAction(never,{...action,path:'/v1/me'},{},signal),/Unknown action/);
});
