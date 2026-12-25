import { test, expect } from '@playwright/test';
import { Position } from '@chess-platform/core';
import { openSettings } from './open-settings.js';
import { combinations } from '../src/app/combinations.js';
import { lessons } from '../src/app/lessons.js';
import { edgeMate } from '../src/app/practice.js';

test('touch cells align with the drawing layer at narrow widths',async({browser,baseURL})=>{
  const p=await browser.newPage({hasTouch:true,baseURL,viewport:{width:390,height:844}});
  try{
    await p.goto('/');
    await p.tap('[data-practice=board]');
    const panel=p.locator('#training-panel');
    await panel.getByText('Draw on board').tap();
    await panel.locator('[data-square=e2]').tap();
    await panel.locator('[data-square=e4]').tap();
    await expect(panel.locator('[data-mark=e2e4]')).toHaveCount(1);
    for(const width of [390,320]){
      await p.setViewportSize({width,height:844});
      const board=(await panel.locator('.board-marks').boundingBox())!;
      const cells=await panel.locator('[data-square]').evaluateAll(nodes=>nodes.map(node=>{
        const r=node.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};
      }));
      expect(cells.length).toBe(64);
      for(const [i,c] of cells.entries()){
        expect(Math.abs(c.x-board.x-(i%8+.5)*board.width/8)).toBeLessThan(1);
        expect(Math.abs(c.y-board.y-(Math.floor(i/8)+.5)*board.height/8)).toBeLessThan(1);
      }
    }
  }finally{await p.close();}
});

test('draw arrows and circles without playing moves and keep them aligned after a flip',async({page})=>{
  await page.goto('/');
  await page.locator('[data-practice=board]').click();
  const panel=page.locator('#training-panel');
  const square=(s:string)=>panel.locator('[data-square='+s+']');
  const point=async(s:string)=>{
    const r=(await square(s).boundingBox())!;
    await page.mouse.move(r.x+r.width/2,r.y+r.height/2);
  };
  const fen=await panel.locator('textarea').inputValue();
  await point('e2');await page.mouse.down({button:'right'});
  await point('e4');await page.mouse.up({button:'right'});
  const arrow=panel.locator('[data-mark=e2e4]');
  await expect(arrow).toHaveAttribute('transform','translate(450 650) rotate(-90)');
  await square('c3').click({button:'right',modifiers:['Shift']});
  await expect(panel.locator('[data-mark=c3c3]')).toHaveAttribute('fill','#1764c4');
  await panel.getByRole('button',{name:'Flip',exact:true}).click();
  await expect(arrow).toHaveAttribute('transform','translate(350 150) rotate(90)');
  await square('c3').click({button:'right',modifiers:['Shift']});
  await expect(panel.locator('[data-mark=c3c3]')).toHaveCount(0);
  await panel.getByText('Draw on board').click();
  await panel.getByLabel('Drawing color').selectOption({label:'Red'});
  await square('g1').press('Enter');await square('f3').press('Space');
  await expect(panel.locator('[data-mark=g1f3]')).toHaveAttribute('fill','#b22238');
  await expect(panel.locator('textarea')).toHaveValue(fen);
  await panel.getByText('Clear marks').click();
  await expect(panel.locator('[data-mark]')).toHaveCount(0);
  await square('f3').press('Escape');
  await expect(panel.getByText('Draw on board')).toBeVisible();
  await square('c3').click({button:'right'});
  await square('e2').click();
  await expect(panel.locator('[data-mark=c3c3]')).toHaveCount(1);
  await square('e4').click();
  await expect(panel.locator('[data-mark]')).toHaveCount(0);
  await expect(panel.locator('textarea')).not.toHaveValue(fen);
});

test('a full device store warns and keeps attempts available for this session',async({page})=>{
  await page.addInitScript(()=>{
    const write=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value){
      if(key.endsWith('.attempts'))throw new DOMException('Full','QuotaExceededError');
      write.call(this,key,value);
    };
  });
  await page.goto('/');
  await page.locator('[data-practice=tactics]').click();
  const panel=page.locator('#training-panel');
  for(const sq of ['f5','f4'])await panel.locator('[data-square='+sq+']').click();
  await expect(panel).toContainText('only held in memory');
  await page.keyboard.press('Escape');
  await page.getByText('Puzzle history').click();
  await expect(panel).toContainText('only held in memory');
  await expect(panel).toContainText('Missed');
});

test('calendar keeps the selected UTC day through restart and midnight',async({page})=>{
  const now=new Date('2026-03-01T23:59:00Z');
  const day=Math.floor(now.getTime()/86400000);
  await page.clock.setFixedTime(now);
  await page.setViewportSize({width:390,height:800});
  await page.goto('/');
  await page.locator('[data-practice=daily]').click();
  const panel=page.locator('#training-panel');
  const cell=(n:number)=>panel.locator('[data-day="'+n+'"]');
  async function solve(n:number){
    const pos=edgeMate(Math.imul(n,2654435761)>>>0);
    const mate=pos.legalMoves().find(m=>{const s=pos.play(m).status();return s.over&&s.reason==='checkmate';})!;
    const uci=pos.toUci(mate);
    for(const sq of [uci.slice(0,2),uci.slice(2)])await panel.locator('[data-square='+sq+']').click();
  }
  await expect(cell(day+1)).toBeDisabled();
  await panel.getByRole('button',{name:'Previous',exact:true}).click();
  await cell(day-1).click();
  await panel.getByText('Restart',{exact:true}).click();
  await expect(cell(day-1)).toHaveAttribute('aria-pressed','true');
  await solve(day-1);
  await expect(panel).toContainText('Past puzzle solved');
  await expect(panel).toContainText('Day streak 0');
  await panel.getByRole('button',{name:'Today',exact:true}).click();
  await page.clock.setFixedTime(new Date('2026-03-02T00:01:00Z'));
  await solve(day);
  await expect(panel).toContainText('Past puzzle solved');
  await expect(panel).toContainText('Day streak 0');
  await panel.getByRole('button',{name:'Today',exact:true}).click();
  await solve(day+1);
  await expect(panel).toContainText('Day streak 1');
  await page.reload();
  await page.locator('[data-practice=daily]').click();
  await expect(cell(day)).toContainText('✓');
  await expect(cell(day+1)).toContainText('✓');
  await page.clock.setFixedTime(new Date('2026-03-03T00:01:00Z'));
  await panel.getByRole('button',{name:'Today',exact:true}).click();
  await expect(cell(day+2)).toHaveAttribute('aria-pressed','true');
  expect(await panel.evaluate(n=>n.scrollWidth-n.clientWidth)).toBeLessThanOrEqual(1);
});

test('history replays missed combinations and assisted daily puzzles without granting streak credit',async({page})=>{
  await page.clock.setFixedTime(new Date('2026-03-12T12:00:00Z'));
  await page.goto('/');
  const panel=page.locator('#training-panel');
  const play=async(uci:string)=>{
    for(const sq of [uci.slice(0,2),uci.slice(2,4)])await panel.locator('[data-square='+sq+']').click();
  };
  await page.locator('[data-practice=tactics]').click();
  await play('f5f4');
  await page.keyboard.press('Escape');
  await page.locator('[data-practice=daily]').click();
  const position=edgeMate(Math.imul(Date.UTC(2026,2,12)/86400000,2654435761)>>>0);
  const move=position.legalMoves().find(m=>{const s=position.play(m).status();return s.over&&s.reason==='checkmate';})!;
  const mate=position.toUci(move);
  await panel.getByText('Hint').click();
  await panel.locator('.selected').click();
  await play(mate);
  await expect(panel).toContainText('Daily puzzle solved');
  await page.reload();
  await page.getByText('Puzzle history').click();
  await expect(panel).toContainText('Missed');
  await expect(panel).toContainText('Assisted');
  await panel.getByText('Retry').first().click();
  await play(mate);
  await expect(panel).toContainText('Checkmate');
  await panel.getByText('Puzzle history').click();
  await expect(panel).toContainText('Solved');
  await panel.getByText('Retry').last().click();
  await play('f5c8');await play('c8b7');
  await expect(panel).toContainText('Checkmate');
  await page.keyboard.press('Escape');
  await page.locator('[data-practice=daily]').click();
  await expect(panel).toContainText('Day streak 1');
});

test('vision drill alternates destinations, hides labels and keeps settings on restart',async({page})=>{
  await page.goto('/');
  await page.locator('[data-practice=coordinates]').click();
  const panel=page.locator('#training-panel');
  const prompt=panel.locator('strong');
  const mode=panel.getByLabel('Training mode');
  await mode.selectOption('moves');
  await expect(prompt).toHaveText(/^Find [KQRBN][a-h][1-8]$/);
  await panel.getByLabel('Board orientation').selectOption('black');
  await expect(panel.locator('.practice-cell').first()).toHaveAttribute('data-square','h1');
  await panel.getByLabel('Show coordinates').uncheck();
  await expect(panel.locator('.practice-cell small')).toHaveCount(0);
  await mode.selectOption('mixed');
  const square=(await prompt.innerText()).slice(-2);
  await panel.locator('[data-square='+square+']').click();
  await expect(prompt).toHaveText(/^Find [a-h][1-8]$/);
  await expect(panel).toContainText('Accuracy 100%');
  await panel.locator('[data-square='+square+']').click();
  await expect(prompt).toHaveText(/^Find [KQRBN][a-h][1-8]$/);
  await expect(panel).toContainText('Accuracy 50%');
  await panel.getByText('Restart').click();
  await expect(panel).toContainText('Score 0');
  await expect(mode).toHaveValue('mixed');
  await expect(panel.getByLabel('Show coordinates')).not.toBeChecked();
});

test('board and piece settings preview immediately, persist and apply to training',async({page})=>{
  await page.setViewportSize({width:360,height:630});
  await page.goto('/');
  await openSettings(page);
  await page.selectOption('#locale-select','ar');
  const panel=page.locator('#site-settings');
  expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await page.selectOption('#settings-board','ocean');
  await page.selectOption('#settings-pieces','modern');
  await expect(panel.locator('.settings-square.dark').first()).toHaveCSS('background-color','rgb(96, 134, 166)');
  await expect(panel.locator('.cb-p-wk')).toHaveCSS('background-image',/modern\/wK.svg/);
  await panel.locator('.settings-title button').click();
  await page.reload();
  await expect(page.locator('.home-square.dark').first()).toHaveCSS('background-color','rgb(96, 134, 166)');
  await page.locator('[data-practice=daily]').click();
  await expect(page.locator('.practice-cell.dark').first()).toHaveCSS('background-color','rgb(96, 134, 166)');
  await expect(page.locator('.practice-cell .cb-p-wk')).toHaveCSS('background-image',/modern\/wK.svg/);
  await page.keyboard.press('Escape');
  await openSettings(page);
  await page.selectOption('#settings-pieces','classic');
  await expect(panel.locator('.cb-p-bk')).toHaveCSS('background-image',/cburnett\/bK.svg/);
  await expect(page.locator('#settings-board')).toHaveValue('ocean');
});

test('wood and piece swatches update the full board and persist on puzzles',async({page})=>{
  await page.goto('/');
  await openSettings(page);
  const panel=page.locator('#site-settings');
  await expect(panel.locator('.settings-square')).toHaveCount(64);
  await expect(panel.locator('.settings-piece')).toHaveCount(32);
  await expect(panel.locator('#board-samples button')).toHaveCount(30);
  await expect(panel.locator('#pieces-samples button')).toHaveCount(10);
  for (const name of ['cairo','bubble','pixel','spire','regal']) {
    await panel.locator('[data-sample='+name+']').click();
    await expect(panel.locator('.cb-p-wn').first()).toHaveCSS('background-image',new RegExp('/'+name+'/wN.svg'));
    // These sets use standalone presentation attributes. Check each asset
    // with the browser's parser, including pieces absent from the swatches.
    await panel.locator('.settings-piece').evaluateAll(async pieces=>{
      const urls=new Set(pieces.map(piece=>getComputedStyle(piece).backgroundImage.slice(5,-2)));
      if(urls.size!==12) throw Error('Expected twelve distinct piece images');
      await Promise.all([...urls].map(async url=>{
        const response=await fetch(url);
        const svg=new DOMParser().parseFromString(await response.text(),'image/svg+xml');
        if(!response.ok || svg.documentElement.localName!=='svg' || svg.querySelector('style,[style]')){
          throw Error('Expected an SVG with presentation attributes only: '+url);
        }
        for(const node of svg.querySelectorAll('[fill],[stroke]')){
          for(const key of ['fill','stroke']){
            const paint=node.getAttribute(key);
            if(paint!==null && !CSS.supports(key,paint)) throw Error(url+' invalid '+key+' '+paint);
          }
        }
      }));
    });
  }
  await panel.locator('[data-sample=ebony]').click();
  await expect(panel.locator('.settings-square.dark').first()).toHaveCSS('background-color','rgb(81, 57, 54)');
  await panel.locator('[data-sample=oak]').click();
  await panel.locator('[data-sample=classic]').click();
  await panel.locator('#wood-kit').click();
  await expect(panel.locator('#settings-board')).toHaveValue('walnut');
  await expect(panel.locator('#settings-pieces')).toHaveValue('carved');
  await expect(panel.locator('.settings-square').first()).toHaveCSS('background-image',/walnut-grain/);
  await page.selectOption('#locale-select','ar');
  await expect(panel.locator('[data-sample=walnut]')).toHaveAttribute('aria-pressed','true');
  await expect(panel.locator('#settings-board')).toHaveCSS('padding-inline-end','40px');
  await expect(panel.locator('#settings-board')).toHaveCSS('background-position',/^14px/);
  await page.goto('/puzzles/library');
  await expect(page.locator('.practice-cell').first()).toHaveCSS('background-image',/grain/);
  await expect(page.locator('.practice-cell .cb-p-wk')).toHaveCSS('background-image',/carved/);
});

test('board choices survive navigation when storage is blocked',async({page})=>{
  await page.addInitScript(()=>{
    Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Blocked','SecurityError');}});
  });
  await page.goto('/');
  await openSettings(page);
  await expect(page.locator('#settings-pieces')).toHaveValue('carved');
  await page.selectOption('#settings-board','sage');
  await page.selectOption('#settings-pieces','modern');
  await page.keyboard.press('Escape');
  await page.click('nav [data-route=courses]');
  await expect(page).toHaveURL(/\/courses$/);
  await page.click('nav [data-route=lobby]');
  await openSettings(page);
  await expect(page.locator('#settings-board')).toHaveValue('sage');
  await expect(page.locator('#settings-pieces')).toHaveValue('modern');
});

test('appearance is changed from settings and survives reload',async({page})=>{
  await page.goto('/');
  await openSettings(page);
  const dark=()=>page.locator('html').evaluate(e=>e.classList.contains('dark'));
  const original=await dark();
  await page.locator('#settings-theme').click();
  expect(await dark()).toBe(!original);
  await page.reload();
  await expect(page.locator('html')).toHaveClass(original?/light/:/dark/);
});

test('guided lessons retain keyboard focus and completed exercises',async({page})=>{
  test.setTimeout(90000);
  await page.goto('/');
  const open=()=>page.locator('[data-practice=lessons]').click();
  const panel=page.locator('#training-panel');
  const square=(id:string)=>panel.locator('[data-square='+id+']');
  await open();
  await square('e2').press('Enter');
  await expect(square('e2')).toBeFocused();
  await square('e3').click();
  await expect(panel).toContainText('Legal move');
  await panel.getByText('Hint',{exact:true}).click();
  for(const [index,lesson] of lessons.entries()){
    if(index)await panel.getByText('Next lesson').click();
    if(index)await square(lesson[5].slice(0,2)).click();
    await square(lesson[5].slice(2,4)).click();
    await expect(panel).toContainText('Lesson complete');
  }
  await page.reload();
  await open();
  await expect(panel).toContainText('Lessons completed 40 of 40');
});

test('library filter, hint, solution, retry and unaided completion survive reload',async({page})=>{
  await page.goto('/');
  const library=page.locator('[data-practice=bank]');
  await expect(library).toHaveAccessibleName('Puzzle library');
  const opened=page.context().waitForEvent('page');
  await library.click();
  const tab=await opened;
  await expect(tab).toHaveURL(/\/puzzles\/library$/);
  const panel=tab.locator('#puzzle-page');
  await expect(panel.locator('.practice-cell')).toHaveCount(64);
  await expect(panel.locator('.puzzle-count')).toHaveText('Puzzles played · 0');
  await panel.getByText('Change filters').click();
  await expect(panel).toContainText('Puzzles in set · 20000');
  await panel.getByLabel('Level').selectOption('2');
  await expect(panel).toContainText('Puzzles in set · 5000');
  await panel.getByLabel('Theme').selectOption('mateIn2');
  await panel.getByText('Start practice').click();
  const id=(await panel.innerText()).match(/#([a-zA-Z0-9]{5})/)![1];
  await panel.getByText('Hint',{exact:true}).click();
  await panel.getByText('Show solution').click();
  await expect(panel).toContainText('Puzzle complete');
  await expect(panel.locator('.puzzle-count')).toHaveText('Puzzles played · 0');
  await expect(panel.locator('.bank-note')).not.toBeEmpty();
  await expect(panel.getByText('Previous move',{exact:true})).toBeDisabled();
  await panel.getByText('Next move',{exact:true}).click();
  await panel.getByText('Previous move',{exact:true}).click();
  await tab.reload();
  await panel.getByText('Change filters').click();
  await panel.getByLabel('Practice my mistakes').check();
  await expect(panel).toContainText('Puzzles in set · 1');
  await panel.getByText('Start practice').click();
  await expect(panel).toContainText('#'+id);
  const data=await (await page.request.get('/training-v1.json')).json() as [string,string,string[]][];
  const [,fen,moves]=data.find(row=>row[0]===id)!;
  const position=Position.fromFen(fen);
  const wrong=position.legalMoves().map(m=>position.toUci(m)).find(u=>u.length===4&&u!==moves[0]);
  if(wrong){
    for(const sq of [wrong.slice(0,2),wrong.slice(2)])await panel.locator('[data-square='+sq+']').click();
    await expect(panel).toContainText('✗ Wrong move');
    await panel.getByText('Restart',{exact:true}).click();
  }
  for(let i=0;i<moves.length;i+=2){
    const uci=moves[i]!;
    if(uci.length===5)await panel.getByLabel('Promotion').selectOption(uci.slice(4));
    for(const sq of [uci.slice(0,2),uci.slice(2,4)])await panel.locator('[data-square='+sq+']').click();
    if(i===0){
      await expect(panel).toContainText('✓ Correct, keep going');
      await openSettings(tab);
      await tab.selectOption('#locale-select','ar');
      await tab.keyboard.press('Escape');
      await expect(panel).toContainText('✓ صحيح، تابع');
      await expect(panel).toContainText('#'+id);
      await openSettings(tab);
      await tab.selectOption('#locale-select','en');
      await tab.keyboard.press('Escape');
    }
  }
  await expect(panel.locator('.puzzle-count')).toHaveText('Puzzles played · 1');
  await expect(panel).toContainText('Checkmate');
  await panel.getByText('Change filters').click();
  await expect(panel).toContainText('Solved unaided · 1 / 20000 · To review 0');
});

test('restart keeps the lesson and new puzzle attempts count even without storage',async({page})=>{
  await page.addInitScript(()=>{
    Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Blocked','SecurityError');}});
  });
  await page.goto('/');
  await page.click('nav [data-route=courses]');
  const panel=page.locator('#training-panel');
  await page.locator('#training-catalog button').last().click();
  const choice=panel.getByLabel('Choose lesson');
  await expect(choice).toHaveValue(/^35 /);
  await panel.getByText('Restart',{exact:true}).click();
  await expect(choice).toHaveValue(/^35 /);
  await page.keyboard.press('Escape');
  await page.goto('/puzzles/library');
  const surface=page.locator('#puzzle-page');
  await surface.getByText('Change filters').click();
  await surface.getByLabel('Theme').selectOption('mateIn1');
  await surface.getByText('Start practice').click();
  const id=(await surface.innerText()).match(/#([a-zA-Z0-9]{5})/)![1];
  await surface.getByText('Hint',{exact:true}).click();
  await surface.getByText('Restart',{exact:true}).click();
  const data=await (await page.request.get('/training-v1.json')).json() as [string,string,string[]][];
  const move=data.find(row=>row[0]===id)![2][0]!;
  if(move.length===5)await surface.getByLabel('Promotion').selectOption(move.slice(4));
  for(const sq of [move.slice(0,2),move.slice(2,4)])await surface.locator('[data-square='+sq+']').click();
  await surface.getByText('Change filters').click();
  await expect(surface).toContainText('Device storage unavailable');
  await expect(surface).toContainText('Solved unaided · 1 / 20000 · To review 0');
});

test('save a line mid-game, restore the cursor and continuation, then delete it',async({page})=>{
  await page.goto('/');
  const panel=page.locator('#training-panel');
  const open=async()=>{
    await page.locator('[data-practice=board]').click();
    await panel.locator('summary').click();
  };
  await open();
  await panel.getByLabel('Openings').selectOption({label:'Italian'});
  await panel.getByText('Back',{exact:true}).click();
  const fen=await panel.locator('textarea').inputValue();
  await panel.getByLabel('Line name').fill('Italian study');
  await panel.getByText('Save line',{exact:true}).click();
  await page.reload();await open();
  await panel.getByText('Italian study').click();
  await expect(panel.locator('textarea')).toHaveValue(fen);
  await panel.getByText('Next',{exact:true}).click();
  await expect(panel.locator('[data-square=c4] .cb-p-wb')).toBeVisible();
  page.once('dialog',d=>d.accept());
  await panel.getByText('Delete',{exact:true}).click();
  await page.reload();await open();
  await expect(panel.getByText('Italian study')).toHaveCount(0);
});

test('solve all forced mates and replay missed tactics without a hint',async({page})=>{
  await page.goto('/');
  await page.locator('[data-practice=tactics]').click();
  const panel=page.locator('#training-panel');
  const play=async(uci:string)=>{
    for(const sq of [uci.slice(0,2),uci.slice(2)])await panel.locator('[data-square='+sq+']').click();
  };
  await play('f5f4');
  await expect(panel).toContainText('Try again');
  await panel.getByText('Hint').click();
  await expect(panel.locator('.selected')).toHaveAttribute('data-square','f5');
  await panel.locator('[data-square=f5]').click();
  for(const [i,[fen,first,reply,last]] of combinations.entries()){
    if(i)await panel.getByText('Next puzzle').click();
    const forced=Position.fromFen(fen).play(first);
    expect(forced.isCheck()).toBe(true);
    expect(forced.legalMoves().map(m=>forced.toUci(m))).toEqual([reply]);
    expect(forced.play(reply).play(last).status()).toMatchObject({over:true,reason:'checkmate'});
    await play(first);
    await expect(panel).toContainText('Mate in one');
    await play(last);
    await expect(panel).toContainText('Checkmate');
  }
  await page.keyboard.press('Escape');
  await page.reload();
  await page.locator('[data-practice=retry]').click();
  await expect(panel).toContainText('Puzzle 1 of 1');
  await play('f5c8');await play('c8b7');
  await expect(panel).toContainText('Checkmate');
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.locator('[data-practice=tactics]')).toBeVisible();
  await expect(page.locator('[data-practice=retry]')).toHaveCount(0);
});

test('switch variations and keep both continuations when replaying a move',async({page})=>{
  await page.goto('/');
  await page.locator('[data-practice=board]').click();
  const panel=page.locator('#training-panel');
  const step=(name:string)=>panel.getByText(name,{exact:true}).click();
  const play=async(...squares:string[])=>{
    for(const sq of squares)await panel.locator('[data-square='+sq+']').click();
  };
  await panel.getByLabel('Openings').selectOption({label:'Italian'});
  const italian=await panel.locator('textarea').inputValue();
  for(let i=0;i<4;i++)await step('Back');
  await play('c7','c5','g1','f3','d7','d6');
  const sicilian=await panel.locator('textarea').inputValue();
  for(let i=0;i<3;i++)await step('Back');
  const choices=panel.getByRole('group',{name:'Variations'});
  await choices.getByText('e5',{exact:true}).click();
  await expect(panel.locator('[data-square=e5]')).toBeFocused();
  for(let i=0;i<3;i++)await step('Next');
  await expect(panel.locator('textarea')).toHaveValue(italian);
  for(let i=0;i<4;i++)await step('Back');
  await play('c7','c5','g1','f3');
  await step('Next');
  await expect(panel.locator('textarea')).toHaveValue(sicilian);
});

test('rehearse either side without overwriting the chosen line', async ({page})=>{
  await page.goto('/');
  await page.locator('[data-practice=board]').click();
  const panel=page.locator('#training-panel');
  const play=async (from:string,to:string)=>{
    for(const sq of [from,to])await panel.locator('[data-square='+sq+']').click();
  };
  await panel.getByLabel('Openings').selectOption({label:'Italian'});
  await panel.getByText('Practice as Black').click();
  await expect(panel.locator('.practice-cell').first()).toHaveAttribute('data-square','h1');
  await play('c7','c5');
  await expect(panel).toContainText('Legal move');
  await panel.getByText('Hint').click();
  await expect(panel.locator('.selected')).toHaveAttribute('data-square','e7');
  await panel.locator('[data-square=e5]').click();
  await expect(panel.locator('[data-square=f3] .cb-p-wn')).toBeVisible();
  await play('b8','c6');
  await expect(panel).toContainText('Line completed');
  await expect(panel.locator('[data-square=c4] .cb-p-wb')).toBeVisible();
  await panel.locator('textarea').fill('1.d4 (1.e4 e5) d5 2.c4');
  await panel.getByText('Load position or game').click();
  await panel.getByText('Practice as White').click();
  await play('d2','d4');
  await play('c2','c4');
  await expect(panel).toContainText('Line completed');
});

test('practice loads a main line, supports navigation and plays legal moves in both languages',async ({page})=>{
  await page.goto('/');
  await expect(page.locator('#locale-select')).toBeHidden();
  await openSettings(page);
  await page.locator('#locale-select').selectOption('ar');
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('dir','rtl');
  await page.setViewportSize({width:390,height:820});
  await page.locator('[data-practice=board]').click();
  const panel=page.locator('#training-panel');
  await expect(panel.locator('.practice-cell')).toHaveCount(64);
  await panel.locator('[data-square=e2]').click();
  await panel.locator('[data-square=e4]').click();
  await expect(panel.locator('textarea')).toHaveValue(Position.initial().play('e2e4').fen());
  await panel.locator('textarea').fill('1. e4 e5 2. Nf3 Nc6');
  await panel.getByText('تحميل الوضعية أو المباراة').click();
  await expect(panel.locator('[data-square=c6] .cb-p-bn')).toBeVisible();
  await panel.getByText('السابق').click();
  await expect(panel.locator('[data-square=b8] .cb-p-bn')).toBeVisible();
  await panel.getByText('التالي').click();
  await expect(panel.locator('[data-square=c6] .cb-p-bn')).toBeVisible();
  await expect.poll(()=>panel.evaluate(n=>n.scrollWidth-n.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press('Escape');
  await page.locator('[data-practice=daily]').click();
  await panel.getByText('تلميح').click();
  await expect(panel.locator('.selected')).toHaveCount(1);
  await expect(panel.locator('.target').first()).toBeVisible();
  await page.keyboard.press('Escape');
  for(const mode of ['three','five','survival','coordinates']){
    await page.locator('[data-practice='+mode+']').click();
    await expect(panel.locator('.practice-cell')).toHaveCount(64);
    if(mode==='coordinates'){
      const square=(await panel.locator('strong').innerText()).slice(-2);
      await panel.locator('[data-square='+square+']').click();
      await expect(panel).toContainText('النقاط 1');
    }
    await page.keyboard.press('Escape');
  }
});

test('daily preview respects guest completion from another tab across midnight',async({page})=>{
  await page.clock.setFixedTime(new Date('2026-03-01T23:59:00Z'));
  await page.goto('/');
  const caption=page.locator('[data-practice=daily] small');
  await expect(caption).toBeVisible();
  const next=new Date('2026-03-02T00:01:00Z');
  await page.clock.setFixedTime(next);
  const other=await page.context().newPage();
  await other.goto('/');
  await other.evaluate(day=>localStorage.setItem('morphy.practice.guest.day',String(day)),Math.floor(next.getTime()/86400000));
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await expect(caption).toHaveText('✓');
});

test('home training previews open their own playable positions without horizontal overflow',async({page})=>{
  await page.goto('/');
  for(const width of [390,1440]){
    await page.setViewportSize({width,height:880});
    await expect(page.locator('.home-position')).toHaveCount(3);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
  }
  for(const mode of ['daily','tactics','lessons']){
    const card=page.locator('[data-practice='+mode+']');
    const board=card.locator('.home-square');
    await expect(board).toHaveCount(64);
    const pieces=await board.evaluateAll(cells=>cells.map(c=>c.firstElementChild?.className??''));
    await card.click();
    const opened=page.locator('#training-panel .practice-board .practice-cell');
    await expect(opened).toHaveCount(64);
    expect(await opened.evaluateAll(cells=>cells.map(c=>c.querySelector('.cb-piece')?.className??''))).toEqual(pieces);
    await page.keyboard.press('Escape');
  }
});
