import { openSettings } from './open-settings.js';
import { openReview, square } from './review-page.js';
/** Browser-only review targeting contract; API/socket fixtures isolate keyboard and locale behavior. */
import { expect, test, type Page } from '@playwright/test';
import { Position } from '@chess-platform/core';
import type { GameReviewMove, GameReviewResponse } from '../src/api/models.js';
import { makeFinishedState, sampleAnalysisResponse } from '../test/support/analysis-fixtures.js';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const after = (fen: string, uci: string): string => {
  const position = Position.fromFen(fen);
  return position.play(position.legalMoves().find((move) => position.toUci(move) === uci)!).fen();
};
const AFTER_E4 = after(START, 'e2e4');
const FINAL = after(AFTER_E4, 'a7a6');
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
  moves: [reviewMove(1, START), {...reviewMove(2, AFTER_E4),san:'a6',move:'a7a6',classification:'mistake',
    assessment:{...reviewMove(2,AFTER_E4).assessment,move:'a7a6',bestMove:'e7e5',centipawnLoss:150,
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
        capabilities: { gameReview: true, analysis: true },
        gameReviewVariants: ['standard'], analysisVariants: ['standard'],
      };
      else if (path.endsWith('/review')) body = REVIEW;
      else if (path === `/v1/games/${GAME_ID}`) body = { endedAt: '2026-01-01T00:00:00.000Z' };
      else if (path === '/v1/analysis') {
        const fen = route.request().postDataJSON().fen as string;
        analysisFens.push(fen);
        body = { ...sampleAnalysisResponse(), fen };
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
    const ar = locale === 'ar';
    const button = (en: string, arabic: string) => guide.getByRole('button', { name: ar ? arabic : en, exact: true });
    const start = button('Start review', 'ابدأ المراجعة');
    const first = button('First move', 'أول نقلة');
    const last = button('Last move', 'آخر نقلة');
    await start.click();
    await first.click();
    await expect(page.locator('[data-square=e4] .review-badge [data-grade=best]')).toBeVisible();
    await expect(page.locator('[data-square=e4] .cb-piece')).toHaveCount(1);
    const soundToggle = button('Move sounds', 'صوت النقلات');
    await expect(soundToggle).toHaveAttribute('aria-pressed', 'true');
    await soundToggle.click();
    await expect(soundToggle).toHaveAttribute('aria-pressed', 'false');

    // After Black's mistake: its badge, the better move as an arrow, and the evaluation beside the board.
    await last.click();
    await expect(page.locator('[data-square=a6] .review-badge [data-grade=mistake]')).toBeVisible();
    await expect(guide.locator('.rg-chip')).toHaveText('+1.30');
    await expect(guide.locator('.rg-coach p')).toContainText('1.50');
    const arrow = page.locator('#board .review-suggestion path');
    await expect(arrow).toHaveAttribute('transform', 'translate(450 150) rotate(90)');
    const bar = page.locator('.eval-bar');
    await expect(bar).toBeInViewport({ ratio: .95 });
    await expect(bar).toHaveAttribute('data-ahead', 'white');
    const barBox = (await bar.boundingBox())!, board = (await page.locator('#board').boundingBox())!;
    expect(barBox.x + barBox.width <= board.x || barBox.x >= board.x + board.width).toBe(true);
    await page.locator('#flip').click();
    await expect(arrow).toHaveAttribute('transform', 'translate(350 650) rotate(-90)');
    await expect(page.locator('[data-square=a6] .review-badge')).toBeVisible();
    await page.locator('#flip').click();

    // An open question keeps its answer off the arrow and the status line.
    await button('Retry', 'حاول مجددًا').click();
    await expect(page.locator('.review-suggestion')).toHaveCount(0);
    await expect(status).not.toContainText('e7e5');
    await button('Leave', 'خروج').click();
    await expect(status).toContainText('e7e5');

    // Each switch changes the board at once and is remembered.
    await button('Review settings', 'إعدادات المراجعة').click();
    const dialog = page.locator('dialog.review-dialog');
    const toggle = (en: string, arabic: string) => dialog.getByRole('switch', { name: ar ? arabic : en });
    for (const [node, name] of [
      [page.locator('.review-suggestion'), toggle('Arrows on the board', 'الأسهم على الرقعة')],
      [page.locator('.review-badge'), toggle('Move grades on the board', 'نوع النقلة على الرقعة')],
      [bar, toggle('Evaluation bar', 'شريط التقييم')],
    ] as const) {
      await name.click();
      await expect(node).toBeHidden();
      await name.click();
      await expect(node).toBeVisible();
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Reading aloud uses only a voice on this device, and never outlives its move.
    const listen = button('Listen to explanation', 'اسمع الشرح');
    const voiceStatus = guide.locator('.rg-voice-status');
    await listen.click();
    await expect(voiceStatus).toContainText(ar ? 'صوت عربي' : 'local English');
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken');
    await page.evaluate(() => window.dispatchEvent(new Event('voiceschanged')));
    await listen.click();
    await expect(button('Cancel', 'إلغاء')).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await expect(rows.first()).toHaveAttribute('aria-current', 'step');
    await page.keyboard.press('ArrowRight');
    await expect(rows.last()).toHaveAttribute('aria-current', 'step');
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken');
    await listen.click();
    await page.evaluate(() => window.dispatchEvent(new Event('voiceschanged')));
    await expect(page.locator('body')).toHaveAttribute('data-spoken', new RegExp('^' + locale + '.*1\\.50'));
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken');

    await button('Play moves', 'تشغيل النقلات').click();
    await expect(button('Pause', 'إيقاف مؤقت')).toBeVisible();
    await rows.first().click();
    await expect(button('Pause', 'إيقاف مؤقت')).toHaveCount(0);
    await button('Play moves', 'تشغيل النقلات').click();
    await expect(rows.last()).toHaveAttribute('aria-current', 'step');
    // Back to the story of the game: the finished position again, unmarked.
    const back = guide.locator('.rg-top .rg-icon').first();
    await back.click();
    await expect(page.locator('.review-badge')).toHaveCount(0);
    await expect(arrow).toHaveCount(0);
    await expect(status).toHaveText(expectedFinalStatus);
    await expect(start).toBeFocused();

    // From the keyboard: a selected row puts its own position on the board.
    const whitesPawnOnly = async () => {
      await expect(page.locator('[data-square="a7"] .cb-piece')).toHaveCount(1);
      await expect(page.locator('[data-square="a6"] .cb-piece')).toHaveCount(0);
    };
    const bothPawns = async () => {
      await expect(page.locator('[data-square="a7"] .cb-piece')).toHaveCount(0);
      await expect(page.locator('[data-square="a6"] .cb-piece')).toHaveCount(1);
    };
    await page.keyboard.press('Enter');
    await rows.first().focus();
    await page.keyboard.press('Enter');
    await expect(rows.first()).toBeFocused();
    await expect(status).not.toHaveText(expectedFinalStatus);
    await whitesPawnOnly();
    await rows.nth(1).focus();
    await page.keyboard.press('Space');
    await expect(rows.nth(1)).toBeFocused();
    await bothPawns();

    if (ar) {
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    }

    // Leaving and re-entering the walk is the page's own business: nothing is asked of the server.
    const httpBefore = interceptedHttpRequests.length, wsBefore = outboundWsMessages.length;
    await rows.first().click();
    await back.focus();
    await page.keyboard.press('Enter');
    await expect(status).toHaveText(expectedFinalStatus);
    await bothPawns();
    await expect(guide.locator('.rs-table')).toBeVisible();
    expect(interceptedHttpRequests.length).toBe(httpBefore);
    expect(outboundWsMessages.length).toBe(wsBefore);

    await start.click();
    await rows.first().click();
    if (locale === 'en') {
      // Another language keeps the move under review.
      await expect(status).toHaveText('Reviewing e4. Best move: e2e4.');
      await openSettings(page);
      await page.locator('#locale-select').selectOption('ar');
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      await expect(status).toHaveText('جارٍ مراجعة e4. أفضل نقلة: e2e4.');
      await whitesPawnOnly();
      await expect(rows.first()).toHaveAttribute('aria-current', 'step');
      await page.locator('#locale-select').selectOption('en');
      await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
      await expect(status).toHaveText('Reviewing e4. Best move: e2e4.');
      await page.keyboard.press('Escape');
    }

    await rows.first().focus();
    await expect(page.locator('#site-settings')).toBeHidden();
    await page.keyboard.press('Enter');
    // A real SPA route change disposes the private selection before another game mounts.
    await listen.click();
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
    expect(analysisFens).toEqual([FINAL]);
    expect(moveCommands).toEqual([]);
  });
}

/** On a phone the board stays on top; the summary's first line must sit under it, not behind it. */
const verdictUnderBoard = (page: Page) => expect.poll(() => page.evaluate(() => {
  const verdict = document.querySelector('.rg-coach')!.getBoundingClientRect();
  return verdict.top >= document.querySelector('#board')!.getBoundingClientRect().bottom - 1 && verdict.bottom <= innerHeight;
})).toBe(true);

test('a phone opens the review at its first line', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openReview(page, 'ar');
  await verdictUnderBoard(page);
});

for (const width of [1500, 1000, 390]) {
  test(`the step buttons stay under the pointer at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openReview(page, 'ar');
    await page.locator('.rg-start').click();
    const [first, , , next] = await page.locator('.rg-nav button').all();
    await first!.click();
    await page.locator('.sidebar').evaluate((panel) => { panel.scrollTop = innerWidth === 1000 ? 1e5 : 120; });
    const tops = new Set<number>(), heights = new Set<number>();
    for (;;) {
      tops.add(Math.round((await next!.boundingBox())!.y));
      heights.add(Math.round((await page.locator('.rg-coach p').boundingBox())!.height));
      if (await next!.isDisabled()) break;
      await next!.click();
    }
    // The explanation really grew and shrank on the way; the button did not follow it.
    expect(heights.size).toBeGreaterThan(1);
    expect([...tops]).toHaveLength(1);
  });
}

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
    const next = button('Next key moment', 'التالي، النقلة المهمة التالية');
    await expect(next).toBeFocused();
    await expect(guide.locator('.rg-coach')).toContainText('Bishop’s Opening (C23)');
    await expect(guide.locator('.rg-title')).toContainText('1 / 5');
    // The review steps the board itself, so the plain move list and its buttons are out of the way.
    await expect(page.locator('#game-moves')).toBeHidden();
    await next.click();
    await expect(guide.locator('.rg-head')).toContainText('Nf6');
    await expect(guide.locator('.rg-coach p').first()).toHaveText(ar ? 'الحصان يدخل اللعب. لدى الخصم مات إجباري بعد النقلة.' : 'Brings the knight into the game. The opponent now has forced mate.');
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
    await button('Done', 'تم').click();
    await expect(square(page, 'f6')).toHaveCount(1);
    await expect(square(page, 'g6')).toHaveCount(0);
    await expect(button('Explain', 'اشرح')).toBeFocused();

    const best = button('Best', 'الأفضل');
    await best.click();
    await expect(best).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-square=g6] .review-badge [data-grade=best]')).toBeVisible();
    await expect(guide.locator('.rg-lab')).toContainText('+0.10');
    await best.click();
    await expect(page.locator('[data-square=f6] .review-badge [data-grade=blunder]')).toBeVisible();

    // Retry: a wrong move comes back, a hint helps, the best move is accepted.
    await button('Retry', 'حاول مجددًا').click();
    const said = guide.locator('.rg-lab [role=status]');
    await expect(page.locator('#status')).not.toContainText('g7g6');
    await page.locator('[data-square=d7]').click();
    await page.locator('[data-square=d6]').click();
    await expect(said).toContainText(ar ? 'حاول مرة أخرى' : 'Try again');
    await expect(square(page, 'd7')).toHaveCount(1);
    await button('Hint', 'تلميح').click();
    await expect(page.locator('[data-square=g7]')).toHaveClass(/review-square/);
    await button('Hint', 'تلميح').click();
    await expect(page.locator('.review-suggestion')).toHaveCount(1);
    await page.locator('[data-square=g7]').focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-square=g6]').focus();
    await page.keyboard.press('Enter');
    await expect(said).toContainText(ar ? 'أحسنت' : 'Correct');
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
    await button('Retry', 'حاول مجددًا').click();
    await expect(page.locator('#board')).toBeInViewport({ ratio: 0.95 });
    await expect(button('Hint', 'تلميح')).toBeInViewport();
    expect(await sticks()).toBe(true);
    await button('Leave', 'خروج').click();

    await next.click();
    await next.click();
    await button('Summary', 'الملخص').last().click();
    await expect(guide.locator('.rs-table')).toBeVisible();
    await verdictUnderBoard(page);
    await expect(page.locator('.review-badge')).toHaveCount(0);
    expect(await sticks()).toBe(true);
    expect(sent.slice(before)).toEqual([]);
  });
}

test('a short window scrolls the whole summary as one, under its title and over its start button', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 680 });
  await openReview(page, 'ar');
  const panel = page.locator('.sidebar');
  const title = page.locator('.rg-title');
  const start = page.locator('.rg-start');
  expect(await panel.evaluate((root) => [...root.querySelectorAll('*')].filter((node) =>
    node.scrollHeight > node.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(node).overflowY)).length)).toBe(0);
  const place = async () => [(await title.boundingBox())!.y, (await start.boundingBox())!.y].map(Math.round);
  const before = await place();
  await panel.evaluate((root) => { root.scrollTop = 200; });
  expect(await place()).toEqual(before);
  // A number deep in the summary opens its move at the top of the walk.
  await page.locator('.rs-count').last().click();
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.rg-coach')).toBeInViewport({ ratio: 1 });
});

test('a narrow panel keeps its title, its buttons and its moves whole', async ({ page }) => {
  await openReview(page, 'ar');
  await page.locator('.rg-start').click();
  await page.locator('#game-review-moves button').last().click();
  for (const [width, height] of [[980, 840], [760, 700], [390, 844], [320, 640]] as const) {
    await page.setViewportSize({ width, height });
    const cut = await page.locator('.rg-top, .rg-title, .rg-actions .button, #game-review-moves, #game-review-moves button')
      .evaluateAll((nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.className || node.id));
    expect(cut, `${width}px`).toEqual([]);
    expect((await page.locator('.rg-top').boundingBox())!.height, `${width}px`).toBeLessThan(48);
    await expect(page.locator('.rg-nav')).toBeInViewport({ ratio: 1 });
  }
});

test('a clock that ran out to zero is shown as zero at its move', async ({ page }) => {
  await openReview(page, 'en');
  await page.locator('.rg-start').click();
  await page.locator('#game-review-moves button').nth(7).click();
  await expect(page.locator('#clock-black .clock-time')).toHaveText('0:00');
  await expect(page.locator('#clock-white .clock-time')).toHaveText('4:54');
});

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
