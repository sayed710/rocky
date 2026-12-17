import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { verifyTestUser } from './verify-test-user.js';
import {Position,edgeMate,dailySeed} from '@chess-platform/core';

test.skip(!process.env['GAMBIT_E2E_BACKEND'],'requires running backend');

test('daily archive restores server progress after clearing device history',async({page})=>{
  const handle='Daily'+randomUUID().slice(0,8);
  const registration=await page.request.post('/v1/auth/register',{data:{
    handle,password:randomUUID()+'Z!',email:handle+'@example.test',
  }});
  expect(registration.ok()).toBeTruthy();
  const auth=await registration.json();
  await page.addInitScript(user=>localStorage.setItem('gambit-session',JSON.stringify(user)),{handle,userId:auth.user.id});
  await page.goto('/');
  await expect(page.locator('#auth-logout')).toBeVisible();
  await page.locator('[data-practice=daily]').click();
  const current=page.locator('.daily-grid [aria-current=date]');
  const today=Number(await current.getAttribute('data-day'));
  await page.evaluate(({today,id})=>{
    const prefix='morphy.practice.'+id+'.';
    localStorage.setItem(prefix+'day',String(today));
    localStorage.setItem(prefix+'streak','99');
    localStorage.setItem(prefix+'calendar',JSON.stringify([[today,true]]));
  },{today,id:auth.user.id});
  await page.locator('.daily-controls').getByText('Today',{exact:true}).click();
  await expect(current).not.toContainText('✓');
  await expect(page.locator('#training-panel')).toContainText('Day streak 0');
  const p=edgeMate(dailySeed(today));
  const mate=p.legalMoves().find(m=>{const s=p.play(m).status();return s.over&&s.reason==='checkmate';})!;
  const uci=p.toUci(mate);
  for(const sq of [uci.slice(0,2),uci.slice(2)])await page.locator('#training-panel [data-square='+sq+']').click();
  await expect(current).toContainText('✓');
  await page.evaluate(()=>{for(const key of Object.keys(localStorage))if(key.startsWith('morphy.practice.'))localStorage.removeItem(key);});
  await page.reload();
  await expect(page.locator('#auth-logout')).toBeVisible();
  await page.locator('[data-practice=daily]').click();
  await expect(current).toContainText('✓');
  await expect(page.locator('#training-panel')).toContainText('Day streak 1');
});

test('two players race on identical boards and get opposite results',async({browser})=>{
  const a=await browser.newPage(),b=await browser.newPage();
  async function play(p:Page,mate:boolean){
    const board=p.locator('#training-panel .practice-board');
    await expect(board).toBeVisible({timeout:15000});
    const fen=(await board.getAttribute('data-fen'))!;
    const pos=Position.fromFen(fen);
    const move=pos.legalMoves().find(m=>{
      const s=pos.play(m).status();
      return (s.over&&s.reason==='checkmate')===mate;
    });
    const uci=pos.toUci(move!);
    for(const sq of [uci.slice(0,2),uci.slice(2)])await board.locator('[data-square="'+sq+'"]').click();
    await expect(p.locator('#training-panel [data-fen="'+fen+'"]')).toHaveCount(0);
    return fen;
  }
  try{
    for(const p of [a,b]){
      const handle='Race'+randomUUID().slice(0,8);
      const registration=await p.request.post('/v1/auth/register',{data:{
        handle,password:randomUUID()+'Z!',email:handle+'@example.test',
      }});
      expect(registration.ok()).toBeTruthy();
      const auth=await registration.json();
      await p.addInitScript(user=>localStorage.setItem('gambit-session',JSON.stringify(user)),{handle,userId:auth.user.id});
      await p.goto('/');
      await p.locator('[data-practice=race]').click();
    }
    await a.click('#race-host');
    await expect(a.locator('#race-copy')).toBeVisible();
    const code=await a.inputValue('#race-code');
    await a.reload();
    await a.locator('[data-practice=race]').click();
    await a.fill('#race-code',randomUUID());
    await a.click('#race-join');
    await expect(a.locator('#training-panel [role=alert]')).toContainText('Race unavailable');
    await a.reload();
    await a.locator('[data-practice=race]').click();
    await a.click('#race-resume');
    await expect(a.locator('#race-code')).toHaveValue(code);
    await b.fill('#race-code',code);
    await b.click('#race-join');
    expect(await play(a,true)).toBe(await play(b,false));
    for(let i=0;i<2;i++)await play(b,false);
    for(let i=0;i<3;i++)await play(a,false);
    await expect(a.locator('#race-status')).toHaveText('You won');
    await expect(b.locator('#race-status')).toHaveText('Opponent won');
    await expect(a.locator('#race-code')).toBeEditable();
    await expect(a.locator('#race-join')).toBeVisible();
    await expect(b.locator('[id^=race-retry-]')).toHaveCount(3);
    await a.click('#race-host');
    await expect(a.locator('#race-copy')).toBeVisible();
    expect(await a.inputValue('#race-code')).not.toBe(code);
    await b.click('#race-retry-0');
    await expect(b.locator('#training-title')).toHaveText('Mate in one');
  }finally{await a.close();await b.close();}
});

test('archive keeps filters and reaches the oldest game beyond the first fifty',async({page})=>{
  const handle='Archive'+randomUUID().slice(0,8);
  const registration=await page.request.post('/v1/auth/register',{data:{
    handle,password:randomUUID()+'Z!',email:handle+'@example.test',
  }});
  expect(registration.ok()).toBeTruthy();
  const auth=await registration.json();
  const ids:string[]=[];
  for(let i=0;i<51;i++){
    const res=await page.request.post('/v1/games/bot',{
      headers:{authorization:'Bearer '+auth.tokens.accessToken},
      data:{level:'novice',variant:'standard',color:'white',
        timeControl:{kind:'increment',initialMs:300000,incrementMs:3000,delayMs:0}},
    });
    expect(res.status()).toBe(200);
    ids.push((await res.json()).id);
  }
  await page.addInitScript(user=>localStorage.setItem('gambit-session',JSON.stringify(user)),{handle,userId:auth.user.id});
  await page.goto('/');
  await page.getByText('Archive & favorites').click();
  const panel=page.locator('#training-panel');
  await expect(panel.locator('a')).toHaveCount(50);
  const query=panel.getByLabel('Date, variant or result');
  await query.fill('standard');
  await panel.getByText('Load older games').click();
  await expect(query).toHaveValue('standard');
  await expect(panel.locator('a')).toHaveCount(51);
  await expect(panel.getByText('Load older games')).toBeHidden();
  expect(await panel.locator('a').evaluateAll(links=>links.map(a=>a.pathname.slice(6)).sort())).toEqual(ids.sort());
});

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
