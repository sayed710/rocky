import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { verifyTestUser } from './verify-test-user.js';

test.skip(!process.env['GAMBIT_E2E_BACKEND'],'requires running backend');

test('two browsers sync a saved line and reject an outdated overwrite',async({browser})=>{
  const a=await browser.newPage(),b=await browser.newPage();
  const name='Study'+randomUUID().slice(0,8), password=randomUUID()+'Z!';
  async function open(p:Page){
    await p.locator('[data-practice=board]').click();
    await p.locator('#training-panel summary').click();
    await expect(p.getByText('Save line',{exact:true})).toBeEnabled();
  }
  async function save(p:Page,title:string){
    await p.getByLabel('Line name').fill(title);
    await p.getByText('Save line',{exact:true}).click();
  }
  try{
    await a.goto('/');
    await open(a);
    await save(a,'Guest line');
    await expect(a.getByText('Guest line',{exact:true})).toBeVisible();
    for(const p of [a,b]){
      if(p===b)await verifyTestUser(p.request,name);
      await p.goto('/');
      await p.fill('#auth-handle',name);
      await p.fill('#auth-password',password);
      if(p===a)await p.fill('#auth-email',name+'@example.test');
      await p.click(p===a?'#auth-register':'#auth-submit');
      await expect(p.locator('#auth-logout')).toBeVisible();
      await open(p);
    }
    await a.getByLabel('Openings').selectOption({label:'Italian'});
    const fen=await a.locator('#training-panel textarea').inputValue();
    await save(a,'Italian game');
    await expect(a.getByText('Saved to account')).toBeVisible();
    await save(b,'Stale');
    await expect(b.locator('#training-panel')).toContainText('Could not sync');
    await b.reload();
    await expect(b.locator('#auth-logout')).toBeVisible();
    await open(b);
    await b.getByText('Italian game',{exact:true}).click();
    await expect(b.locator('#training-panel textarea')).toHaveValue(fen);
    b.once('dialog',d=>d.accept());
    await b.getByText('Delete',{exact:true}).click();
    await expect(b.getByText('Italian game',{exact:true})).toHaveCount(0);
    await a.reload();
    await expect(a.locator('#auth-logout')).toBeVisible();
    await open(a);
    await expect(a.getByText('Italian game',{exact:true})).toHaveCount(0);
    await expect(a.getByText('Guest line',{exact:true})).toHaveCount(0);
    a.once('dialog',d=>d.accept());
    await a.getByText('Import guest lines').click();
    await expect(a.getByText('Guest line',{exact:true})).toBeVisible();
    await b.reload();
    await expect(b.locator('#auth-logout')).toBeVisible();
    await open(b);
    await expect(b.getByText('Guest line',{exact:true})).toBeVisible();
  }finally{await a.close();await b.close();}
});
