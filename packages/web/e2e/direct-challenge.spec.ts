import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

test.skip(!process.env['GAMBIT_E2E_BACKEND'], 'requires running backend');

test('private challenge, decline, cancellation and match stay between the two players',async({browser,baseURL})=>{
  test.setTimeout(110_000);
  const pages:Page[]=[];
  const signup=async()=>{
    const page=await browser.newPage({baseURL});
    pages.push(page);
    const name='Duel'+randomUUID().slice(0,8);
    await page.goto('/');
    await page.fill('#auth-handle',name);
    await page.fill('#auth-email',name+'@example.test');
    await page.fill('#auth-password',randomUUID()+'Z!');
    await page.click('#auth-register');
    await expect(page.locator('#auth-logout')).toBeVisible({timeout:12000});
    return {page,name};
  };
  try {
    const a=await signup(), b=await signup(), c=await signup();
    const p=a.page,q=b.page;
    const offer=async()=>{
      await p.click('#create-seek');
      await p.fill('#cg-opponent',b.name);
      const created=p.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/seeks'));
      await p.click('.cg-submit');
      expect((await created).status()).toBe(201);
      await expect(p.locator('.seek-row-own')).toContainText(b.name);
      await expect(q.locator('.seek-row').filter({hasText:a.name})).toContainText('Private challenge for you',{timeout:15000});
    };
    await offer();
    const refresh=c.page.waitForResponse(r=>r.url().endsWith('/seeks')&&!!r.request().headers()['authorization']);
    await c.page.reload();
    const offers=await (await refresh).json();
    expect(offers.some((s:{creatorHandle:string})=>s.creatorHandle===a.name)).toBe(false);
    await expect(c.page.locator('.seek-row').filter({hasText:a.name})).toHaveCount(0);
    await q.getByRole('button',{name:'Decline'}).click();
    await expect(p.locator('.seek-row-own')).toHaveCount(0,{timeout:15000});
    await offer();
    await p.locator('.seek-cancel').click();
    await expect(q.locator('.seek-row').filter({hasText:a.name})).toHaveCount(0,{timeout:15000});
    await offer();
    await q.locator('.seek-row').filter({hasText:a.name}).locator('.seek-accept').click();
    await expect(q).toHaveURL(/\/game\//,{timeout:15000});
    await expect(p).toHaveURL(q.url(),{timeout:15000});
    await expect(p.locator('#board')).toBeVisible();
    await expect(q.locator('#board')).toBeVisible();
    for(const page of [p,q]) await expect(page.locator('#status')).toHaveText(/your move|white to move/i,{timeout:15000});
    const white=await p.locator('#status').innerText();
    const [w,black]=/your move/i.test(white)?[p,q]:[q,p];
    await expect(w.locator('#status')).toHaveText(/your move/i);
    for(const sq of ['e2','e4'])await w.locator('#board [data-square='+sq+']').click();
    await expect(black.locator('#status')).toHaveText(/your move/i);
    await black.click('#action-resign');await black.click('#confirm-resign-yes');
    await expect(w.locator('#status')).toHaveText(/resignation/i);
  }finally{for(const page of pages)await page.context().close();}
});
