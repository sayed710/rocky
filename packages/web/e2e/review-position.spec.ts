import { openSettings } from './open-settings.js';
import { openReview, square } from './review-page.js';
/** Browser-only review targeting contract; API/socket fixtures isolate keyboard and locale behavior. */
import { expect, test, type Page } from '@playwright/test';
import type { GameReviewMove, GameReviewResponse } from '../src/api/models.js';
import { makeFinishedState, sampleAnalysisResponse } from '../test/support/analysis-fixtures.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const FINAL = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const GAME_ID = 'review-position-game';
const SESSION = {
  user: { id: 'review-user', handle: 'reviewer', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'review-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};

/** Real review response shape, including the pre-move position and server-owned assessment. */
function reviewMove(ply: number, fenBefore: string): GameReviewMove {
  return { ply, fenBefore, san: ply === 1 ? 'e4' : 'Nf3', move: ply === 1 ? 'e2e4' : 'g1f3',
    classification: 'best', assessment: { fen: fenBefore, variant: 'standard', move: 'e2e4',
      classification: 'ok', before: { evalKind: 'cp', evalValue: 20, evalLabel: '+0.20' },
      after: { kind: 'evaluation', evalKind: 'cp', evalValue: 10, evalLabel: '+0.10' },
      centipawnLoss: 10, bestMove: 'e2e4', bestLine: ['e2e4'], depth: 16 } };
}

const REVIEW: GameReviewResponse = {
  gameId: GAME_ID, variant: 'standard', playerColor: 'white', result: '1-0', termination: 'checkmate',
  moves: [reviewMove(1, START), {...reviewMove(2, FINAL),san:'a6',move:'a7a6',classification:'mistake',
    assessment:{...reviewMove(2,FINAL).assessment,move:'a7a6',bestMove:'e7e5',centipawnLoss:150,
      after:{kind:'evaluation',evalKind:'cp',evalValue:-130,evalLabel:'-1.30'}}}], isPartial: false,
  totalPlayerMoves:2,analyzedPlayerMoves:2,
  summary: { brilliant: 0, great: 0, best: 1, excellent: 0, good: 0, book: 0,
    inaccuracy: 0, mistake: 1, miss: 0, blunder: 0, missed_win: 0 },
};

for (const locale of ['en', 'ar'] as const) {
  test(`keyboard review selection targets the displayed FEN in ${locale} and clears on navigation`, async ({ page }) => {
    const analysisFens: string[] = [];
    await page.addInitScript(()=>{
      let phase=0;
      const synth=Object.assign(new EventTarget(),{
        getVoices:()=>phase===1?[]:phase===2?[{lang:'ar-EG',localService:true},{lang:'en-US',localService:true}]:
          [{lang:'ar-EG',localService:false},{lang:'en-US',localService:false}],
        speak:(u:SpeechSynthesisUtterance)=>{document.body.dataset.spoken=u.lang+' '+u.text;},
        cancel:()=>{delete document.body.dataset.spoken;},
      });
      Object.defineProperty(window,'speechSynthesis',{value:synth});
      Object.defineProperty(window,'SpeechSynthesisUtterance',{value:class {constructor(public text:string){}}});
      window.addEventListener('voiceschanged',()=>{phase++;synth.dispatchEvent(new Event('voiceschanged'));});
    });
    const puzzleFens: string[] = [];
    const moveCommands: unknown[] = [];
    const interceptedHttpRequests: string[] = [];
    const outboundWsMessages: unknown[] = [];
    await page.route('**/v1/**', async (route) => {
      const url = route.request().url();
      interceptedHttpRequests.push(url);
      const path = new URL(url).pathname;
      let body: unknown = {};
      if (path === '/v1/auth/refresh') body = SESSION;
      else if (path === '/v1/capabilities') body = {
        capabilities: { gameReview: true, analysis: true, puzzleGeneration: true },
        gameReviewVariants: ['standard'], analysisVariants: ['standard'], puzzleVariants: ['standard'],
      };
      else if (path.endsWith('/review')) body = REVIEW;
      else if (path === `/v1/games/${GAME_ID}`) body = { endedAt: '2026-01-01T00:00:00.000Z' };
      else if (path === '/v1/analysis') {
        const fen = route.request().postDataJSON().fen as string;
        analysisFens.push(fen);
        body = { ...sampleAnalysisResponse(), fen };
      } else if (path === '/v1/analysis/puzzle') {
        const fen = route.request().postDataJSON().fen as string;
        puzzleFens.push(fen);
        body = { kind: 'no_tactic', fen, variant: 'standard',
          evidence: { kind: 'centipawn_gap', gapCp: 80 }, bestMove: 'e2e4', comparisonMove: 'd2d4',
          bestEvaluation: { type: 'cp', value: 120 }, comparisonEvaluation: { type: 'cp', value: 40 }, depth: 16 };
      } else if (path === '/v1/seeks') body = [];
      await route.fulfill({ json: body });
    });
    await page.routeWebSocket('**/ws', (socket) => {
      socket.onMessage((data) => {
        const message = JSON.parse(String(data));
        if (message.t === 'move') moveCommands.push(message);
        if (message.t !== 'ping') outboundWsMessages.push(message);
        if (message.t === 'join') socket.send(JSON.stringify({ t: 'joined', gameId: message.gameId, role: 'white',
          state: { ...makeFinishedState(FINAL), gameId: message.gameId,
            players: { white: SESSION.user.id, black: 'other-player' } } }));
        if (message.t === 'ping') socket.send(JSON.stringify({ t: 'pong', ts: message.ts, serverTs: Date.now() }));
      });
    });
    await page.addInitScript(({ chosenLocale }) => {
      localStorage.setItem('gambit-session', JSON.stringify({ userId: 'review-user', handle: 'reviewer' }));
      localStorage.setItem('rookzen_locale_v1', chosenLocale);
    }, { chosenLocale: locale });
    await page.goto(`/game/${GAME_ID}`);
    await page.evaluate(() => { document.documentElement.dataset['reviewDocument'] = 'retained'; });
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
    const status = page.locator('#status');
    const expectedFinalStatus = locale === 'ar' ? 'كش مات — فوز الأبيض (1-0)' : 'Checkmate — White wins (1-0)';
    await expect(page.locator('#game-review-run')).toBeEnabled();
    await expect(status).toHaveText(expectedFinalStatus);
    const returnFinal = page.locator('#game-review-return-final');
    await expect(returnFinal).toBeHidden();
    const returnFinalLabel = locale === 'ar' ? 'العودة إلى الوضع النهائي' : 'Return to final position';
    // This game is from the archive: no rematch to offer, and its review is one press away.
    await expect(page.locator('#game-rematch')).toBeHidden();
    await expect(page.locator('#game-review-run')).toBeInViewport({ ratio: 1 });
    await page.locator('#game-review-run').click();
    await expect(page.locator('#game-review')).toBeFocused();
    const rows = page.locator('#game-review-moves button');
    await expect(rows).toHaveCount(2);
    await expect(page.locator('#game-review-run')).toBeHidden();
    const guide=page.locator('#review-guide');
    // The older API sends no players, so the summary only counts moves; the flat list would repeat it.
    await expect(guide.locator('.rs-table')).toBeVisible();
    await expect(guide.locator('.rs-accuracy')).toHaveCount(0);
    await expect(page.locator('#game-review-summary')).toBeHidden();
    const start=guide.getByRole('button',{name:locale==='ar'?'ابدأ المراجعة':'Start review'});
    await start.click();
    await guide.locator('.rg-nav button').first().click();
    await expect(page.locator('[data-square=e4] .review-badge [data-grade=best]')).toBeVisible();
    await expect(page.locator('[data-square=e4] .cb-piece')).toHaveCount(1);
    const soundToggle=guide.locator('.rg-tools button').last();
    await expect(soundToggle).toHaveAttribute('aria-pressed','false');
    await soundToggle.click();
    await expect(soundToggle).toHaveAttribute('aria-pressed','true');
    await guide.locator('.rg-nav button').last().click();
    await expect(page.locator('[data-square=a6] .review-badge [data-grade=mistake]')).toBeVisible();
    const tip=guide.locator('.mentor-tip');
    await expect(tip).toContainText('e5');
    for(const mentor of ['omar','off','nour','lyra']){
      await page.click('#open-settings');
      if(!await page.locator('#mentor-options').isVisible())await page.click('#mentor-settings summary');
      await page.click('#mentor-options button[value='+mentor+']');
      await page.keyboard.press('Escape');
      if(mentor==='off')await expect(tip).toBeHidden();
      else await expect(tip.locator('img')).toHaveAttribute('src','/morphy/'+mentor+'.svg');
      if(mentor==='nour'){
        // An open quiz keeps its answer off the arrow, the status line and the explanation.
        await guide.locator('.rg-tools button').first().click();
        await expect(page.locator('.review-suggestion')).toHaveCount(0);
        await expect(status).not.toContainText('e7e5');
        await expect(guide.locator('.rg-coach summary')).toBeHidden();
        await expect(guide.locator('.rg-coach')).not.toContainText('e5',{useInnerText:true});
        await tip.getByText('a6',{exact:true}).click();
        await expect(page.locator('.review-suggestion')).toHaveCount(0);
        await expect(tip).toContainText(locale==='ar'?'جرّب':'Try again');
        await tip.getByText('e5',{exact:true}).click();
        await expect(tip).toContainText('✓');
        await expect(page.locator('.review-suggestion')).toHaveCount(1);
        await expect(status).toContainText('e7e5');
        await expect(guide.locator('.rg-coach summary')).toBeVisible();
        await guide.locator('.rg-tools button').first().click();
      }
    }
    const meter=(await page.locator('.review-edge').boundingBox())!;
    const corner=(await page.locator('[data-square=h1]').boundingBox())!;
    expect(meter.x).toBeGreaterThanOrEqual(corner.x+corner.width);
    // A clipped meter keeps its box, so ask the browser how much of it is really shown.
    await expect(page.locator('.review-edge')).toBeInViewport({ratio:.95});
    await expect(page.locator('[data-square=h1]')).toHaveCSS('border-bottom-right-radius','6px');
    await expect(page.locator('.review-suggestion')).toHaveCount(0);
    await page.locator('#flip').click();
    await expect(page.locator('[data-square=a6] .review-badge')).toBeVisible();
    await page.locator('#flip').click();
    await guide.locator('.rg-tools button').first().click();
    await expect(page.locator('[data-square=a7] .cb-piece')).toHaveCount(1);
    await returnFinal.click();
    await expect(page.locator('.review-badge')).toHaveCount(0);
    // White is better after the last move, so its dot sits in the upper half of the 80-unit plot.
    expect(Number((await guide.locator('.rg-dot').last().getAttribute('d'))!.match(/ ([\d.]+)h/)![1])).toBeLessThan(40);
    await start.click();
    await guide.locator('.rg-tools button').first().click();
    await expect(guide.locator('.rg-coach')).toContainText('e5');
    await expect(guide.locator('.rg-chip')).toHaveText('-0.20');
    const arrow=page.locator('#board .review-suggestion path');
    await expect(arrow).toHaveAttribute('transform','translate(450 150) rotate(90)');
    await page.locator('#flip').click();
    await expect(arrow).toHaveAttribute('transform','translate(350 650) rotate(-90)');
    await page.locator('#flip').click();
    await expect(guide.locator('.rg-coach p')).toContainText('1.50');
    const audio=guide.locator('.rg-coach button');
    await audio.click();
    await expect(guide.locator('.rg-coach')).toContainText(locale==='ar'?'صوت عربي':'local English');
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken');
    await page.evaluate(()=>window.dispatchEvent(new Event('voiceschanged')));
    await audio.click();
    await expect(audio).toHaveText(locale==='ar'?'إلغاء':'Cancel');
    await audio.press('ArrowLeft');
    await audio.press('ArrowRight');
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken');
    await audio.click();
    await page.evaluate(()=>window.dispatchEvent(new Event('voiceschanged')));
    await expect(page.locator('body')).toHaveAttribute('data-spoken',new RegExp('^'+locale+'.*1\\.50.*e5'));
    // Another coach never leaves the previous one talking.
    await page.click('#open-settings');
    await page.click('#mentor-options button[value=omar]');
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken');
    await page.keyboard.press('Escape');
    await audio.click();
    await expect(page.locator('body')).toHaveAttribute('data-spoken');
    await audio.press('ArrowLeft');
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken');
    await expect(rows.first()).toHaveAttribute('aria-current','step');
    await audio.press('ArrowRight');
    await expect(guide.locator('.rg-coach')).toContainText('e5');
    await audio.click();
    await audio.click();
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken');
    await expect(rows.last()).toHaveAttribute('aria-current','step');
    await guide.locator('input').press('Home');
    await expect(rows.first()).toHaveAttribute('aria-current','step');
    await guide.getByRole('button',{name:locale==='ar'?'تشغيل النقلات':'Play moves'}).click();
    await rows.first().click();
    await expect(guide.getByRole('button',{name:locale==='ar'?'إيقاف مؤقت':'Pause'})).toHaveCount(0);
    await guide.getByRole('button',{name:locale==='ar'?'تشغيل النقلات':'Play moves'}).click();
    await expect(rows.last()).toHaveAttribute('aria-current','step');
    await returnFinal.click();
    await expect(arrow).toHaveCount(0);
    await expect(returnFinal).toBeHidden();
    await rows.first().focus();
    await page.keyboard.press('Enter');
    await expect(rows.first()).toBeFocused();
    await expect(returnFinal).toBeVisible();
    await expect(returnFinal).toHaveText(returnFinalLabel);
    await expect(status).not.toHaveText(expectedFinalStatus);
    await expect(page.locator('[data-square="e2"] .cb-piece')).toHaveCount(1);
    await expect(page.locator('[data-square="e4"] .cb-piece')).toHaveCount(0);
    await page.locator('#analysis-run').click();
    await expect(page.locator('#analysis-results .panel-row')).toHaveCount(3);
    await page.locator('#puzzle-run').click();
    await expect(page.locator('#puzzle-result')).toBeVisible();
    expect(analysisFens).toEqual([START]);
    expect(puzzleFens).toEqual([START]);
    await rows.nth(1).focus();
    await page.keyboard.press('Space');
    await expect(rows.nth(1)).toBeFocused();
    await expect(returnFinal).toBeVisible();
    await expect(returnFinal).toHaveText(returnFinalLabel);
    await expect(page.locator('[data-square="e4"] .cb-piece')).toHaveCount(1);
    await expect(page.locator('#analysis-results .panel-row')).toHaveCount(0);
    await expect(page.locator('#puzzle-result')).toBeHidden();
    await page.locator('#analysis-run').click();
    await expect(page.locator('#analysis-results .panel-row')).toHaveCount(3);
    expect(analysisFens).toEqual([START, FINAL]);

    if (locale === 'ar') {
      await page.setViewportSize({ width: 390, height: 844 });
      const hasHorizontalOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(hasHorizontalOverflow).toBe(false);
    }

    const httpCountBefore1 = interceptedHttpRequests.length;
    const wsCountBefore1 = outboundWsMessages.length;

    await returnFinal.focus();
    await expect(returnFinal).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(returnFinal).toBeHidden();
    await expect(status).toBeFocused();
    await expect(status).toHaveText(expectedFinalStatus);
    await expect(page.locator('[data-square="e2"] .cb-piece')).toHaveCount(0);
    await expect(page.locator('[data-square="e4"] .cb-piece')).toHaveCount(1);
    await expect(page.locator('#analysis-results .panel-row')).toHaveCount(0);
    await expect(page.locator('#puzzle-result')).toBeHidden();
    await expect(rows).toHaveCount(2);
    await expect(guide.locator('.rs-table')).toBeVisible();

    expect(interceptedHttpRequests.length).toBe(httpCountBefore1);
    expect(outboundWsMessages.length).toBe(wsCountBefore1);

    await page.locator('#analysis-run').click();
    await expect(page.locator('#analysis-results .panel-row')).toHaveCount(3);
    await page.locator('#puzzle-run').click();
    await expect(page.locator('#puzzle-result')).toBeVisible();
    expect(analysisFens).toEqual([START, FINAL, FINAL]);
    expect(puzzleFens).toEqual([START, FINAL]);

    await rows.first().focus();
    await page.keyboard.press('Enter');
    await expect(rows.first()).toBeFocused();
    await expect(returnFinal).toBeVisible();
    await expect(page.locator('[data-square="e2"] .cb-piece')).toHaveCount(1);
    await expect(page.locator('[data-square="e4"] .cb-piece')).toHaveCount(0);
    await expect(page.locator('#analysis-results .panel-row')).toHaveCount(0);
    await expect(page.locator('#puzzle-result')).toBeHidden();

    if (locale === 'en') {
      await expect(status).toHaveText('Reviewing e4. Best move: e2e4.');
      await openSettings(page);
      await page.locator('#locale-select').focus();
      await page.locator('#locale-select').selectOption('ar');
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
      await expect(returnFinal).toBeVisible();
      await expect(returnFinal).toHaveText('العودة إلى الوضع النهائي');
      await expect(status).toHaveText('جارٍ مراجعة e4. أفضل نقلة: e2e4.');
      await expect(page.locator('[data-square="e2"] .cb-piece')).toHaveCount(1);
      await expect(page.locator('#locale-select')).toBeFocused();
      await returnFinal.focus();
      await expect(page.locator('#site-settings')).toBeHidden();
      await expect(returnFinal).toBeFocused();
      await page.keyboard.press('Space');

      await expect(returnFinal).toBeHidden();
      await expect(status).toBeFocused();
      await expect(status).toHaveText('كش مات — فوز الأبيض (1-0)');
      await expect(page.locator('[data-square="e2"] .cb-piece')).toHaveCount(0);
      await expect(page.locator('[data-square="e4"] .cb-piece')).toHaveCount(1);

      await openSettings(page);
      await page.locator('#locale-select').focus();
      await page.locator('#locale-select').selectOption('en');
      await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await expect(status).toHaveText('Checkmate — White wins (1-0)');
      await expect(returnFinal).toBeHidden();
      await expect(page.locator('#locale-select')).toBeFocused();
    } else {
      await returnFinal.focus();
      await expect(returnFinal).toBeFocused();
      await page.keyboard.press('Space');
      await expect(returnFinal).toBeHidden();
      await expect(status).toBeFocused();
      await expect(status).toHaveText(expectedFinalStatus);
      await expect(page.locator('[data-square="e2"] .cb-piece')).toHaveCount(0);
      await expect(page.locator('[data-square="e4"] .cb-piece')).toHaveCount(1);
    }

    await rows.first().focus();
    await expect(page.locator('#site-settings')).toBeHidden();
    await page.keyboard.press('Enter');
    // A real SPA route change disposes the private selection before another game mounts.
    await audio.click();
    await expect(page.locator('body')).toHaveAttribute('data-spoken');
    await page.locator('a[href="/"]').first().click();
    await expect(page).toHaveURL('/');
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken');
    await expect(page.locator('#game-review-moves button')).toHaveCount(0);
    await expect(page.locator('#analysis-results .panel-row')).toHaveCount(0);
    await page.evaluate(() => {
      history.pushState(null, '', '/game/another-review-game');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page.locator('html')).toHaveAttribute('data-review-document', 'retained');
    await expect(page.locator('#analysis-run')).toBeEnabled();
    await page.locator('#analysis-run').click();
    await expect(page.locator('#analysis-results .panel-row')).toHaveCount(3);
    expect(analysisFens).toEqual([START, FINAL, FINAL, FINAL]);
    expect(moveCommands).toEqual([]);
  });
}

/** On a phone the board stays on top; the summary's first line must sit under it, not behind it. */
const verdictUnderBoard = (page: Page) => expect.poll(() => page.evaluate(() => {
  const verdict = document.querySelector('.rs-coach')!.getBoundingClientRect();
  return verdict.top >= document.querySelector('#board')!.getBoundingClientRect().bottom - 1 && verdict.bottom <= innerHeight;
})).toBe(true);

test('a phone opens the review at its first line', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openReview(page, 'ar');
  await verdictUnderBoard(page);
});

for (const locale of ['en', 'ar'] as const) {
  test(`the guided walk explains, shows and retries the key moments in ${locale}`, async ({ page }) => {
    const ar = locale === 'ar';
    const sent = await openReview(page, locale);
    const guide = page.locator('#review-guide');
    const button = (en: string, arabic: string) => guide.getByRole('button', { name: ar ? arabic : en, exact: true });
    const sticks = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

    await expect(guide.locator('.rs-accuracy')).toContainText('71.5');
    await expect(guide.locator('.rs-accuracy')).toContainText('64.0');
    const before = sent.length;

    // The first stop is the last book move; it names the opening.
    await button('Start review', 'ابدأ المراجعة').click();
    const next = button('Next key moment', 'التالي، النقلة المهمة الجاية');
    await expect(next).toBeFocused();
    await expect(guide.locator('.rg-coach')).toContainText('Bishop’s Opening (C23)');
    await expect(guide.locator('.rg-walk')).toContainText('1 / 5');
    // The review steps the board itself, so the plain move list and its buttons are out of the way.
    await expect(page.locator('#game-moves')).toBeHidden();
    await expect(guide.locator('.rg-actions').first()).toBeHidden();
    await next.click();
    await expect(guide.locator('.rg-head')).toContainText('Nf6');
    await expect(guide.locator('.rg-coach p').first()).toHaveText(ar ? 'الحصان دخل اللعب. الخصم عنده مات إجباري بعد النقلة.' : 'Brings the knight into the game. The opponent now has forced mate.');
    await expect(square(page, 'f6')).toHaveCount(1);

    // Explain: step by step on the board, then back to the reviewed move.
    await button('Explain', 'اشرح').click();
    const step = guide.locator('.rg-line [aria-current=step]');
    await expect(step).toHaveText('g6');
    await expect(square(page, 'g6')).toHaveCount(1);
    await expect(square(page, 'f6')).toHaveCount(0);
    await expect(page.locator('#board')).toBeInViewport({ ratio: 0.9 });
    await button('Next step', 'الخطوة التالية').click();
    await expect(step).toHaveText('Qf3');
    await expect(square(page, 'f3')).toHaveCount(1);
    await button('Previous step', 'الخطوة السابقة').click();
    await expect(step).toHaveText('g6');
    await button('Done', 'تمام').click();
    await expect(square(page, 'f6')).toHaveCount(1);
    await expect(square(page, 'g6')).toHaveCount(0);
    await expect(button('Explain', 'اشرح')).toBeFocused();

    const best = button('Best', 'الأفضل');
    await best.click();
    await expect(best).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-square=g6] .review-badge [data-grade=best]')).toBeVisible();
    await expect(guide.locator('.rg-chip')).toHaveText('+0.10');
    await best.click();
    await expect(page.locator('[data-square=f6] .review-badge [data-grade=blunder]')).toBeVisible();

    // Retry: a wrong move comes back, a hint helps, the best move is accepted.
    await button('Retry', 'جرّب تاني').click();
    const said = guide.locator('.rg-lab [role=status]');
    await expect(page.locator('#status')).not.toContainText('g7g6');
    await page.locator('[data-square=d7]').click();
    await page.locator('[data-square=d6]').click();
    await expect(said).toContainText(ar ? 'جرّب تاني' : 'Try again');
    await expect(square(page, 'd7')).toHaveCount(1);
    await button('Hint', 'تلميح').click();
    await expect(page.locator('[data-square=g7]')).toHaveClass(/review-square/);
    await button('Hint', 'تلميح').click();
    await expect(page.locator('.review-suggestion')).toHaveCount(1);
    await page.locator('[data-square=g7]').focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-square=g6]').focus();
    await page.keyboard.press('Enter');
    await expect(said).toContainText(ar ? 'برافو' : 'Correct');
    await expect(page.locator('[data-square=g6] .review-badge [data-grade=best]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(square(page, 'f6')).toHaveCount(1);

    // A missed mate: its line has an idea to name.
    await next.click();
    await button('Explain', 'اشرح').click();
    await expect(guide.locator('.rg-lab')).toContainText(ar ? 'كش مات' : 'checkmate');
    await page.keyboard.press('Escape');

    await page.setViewportSize({ width: 375, height: 812 });
    expect(await sticks()).toBe(true);
    await button('Retry', 'جرّب تاني').click();
    await expect(page.locator('#board')).toBeInViewport({ ratio: 0.95 });
    await expect(button('Hint', 'تلميح')).toBeInViewport();
    expect(await sticks()).toBe(true);
    await button('Leave', 'خروج').click();

    await next.click();
    await next.click();
    await button('Summary', 'الملخص').click();
    await expect(guide.locator('.rs-table')).toBeVisible();
    await verdictUnderBoard(page);
    await expect(page.locator('.review-badge')).toHaveCount(0);
    expect(await sticks()).toBe(true);
    expect(sent.slice(before)).toEqual([]);
  });
}

test('every move is marked, a great one celebrates, and the open list is the site’s own', async ({ page }) => {
  await openReview(page, 'en');
  const rows = page.locator('#game-review-moves button');
  await expect(rows.locator('.grade-mark')).toHaveCount(await rows.count());
  await page.getByRole('button', { name: 'Start review', exact: true }).click();
  const animations = () => page.locator('.review-badge').evaluate((badge) => badge.getAnimations().length);
  await rows.last().click();
  await expect(page.locator('.review-badge [data-grade=best]')).toBeVisible();
  expect(await animations()).toBe(0);
  await rows.nth(7).click();
  await expect(page.locator('.review-badge [data-grade=great]')).toBeVisible();
  expect(await animations()).toBe(1);
  // It shrinks back to the corner, clear of the piece.
  await page.locator('.review-badge').evaluate((badge) => Promise.all(badge.getAnimations().map((a) => a.finished)));
  const badge = (await page.locator('.review-badge').boundingBox())!;
  const cell = (await page.locator('[data-square=d4]').boundingBox())!;
  expect(badge.width).toBeLessThan(cell.width / 2);
  expect(badge.x + badge.width / 2).toBeGreaterThan(cell.x + cell.width * 0.9);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await rows.nth(7).click();
  expect(await animations()).toBe(0);

  await openSettings(page);
  const picker = page.locator('#locale-select');
  await picker.click();
  await expect(picker.locator('option').first()).toBeVisible();
  await picker.locator('option[value=ar]').click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
});
