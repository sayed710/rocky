import { expect, type APIRequestContext } from '@playwright/test';

export async function verifyTestUser(request: APIRequestContext, handle:string){
  const outbox=await request.get('/e2e/outbox?to='+encodeURIComponent(handle+'@example.test'));
  expect(outbox.ok()).toBeTruthy();
  const mail=(await outbox.json() as {type:string;token:string}[]).find(m=>m.type==='email_verify');
  expect(mail).toBeTruthy();
  const result=await request.post('/v1/auth/email/verify',{data:{token:mail!.token}});
  expect(result.status()).toBe(204);
}
