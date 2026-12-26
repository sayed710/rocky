/** What a player's own games say. Lichess is stood in for, and so is the engine. */
import { expect, test, type Page } from '@playwright/test';

const SESSION = {
  user: { id: 'fan', handle: 'fan', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'fan-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};
const DAMIANO = '1. e4 e5 2. Nf3 f6 3. Nxe5 fxe5 4. Qh5+ g6', SICILIAN = '1. e4 c5 2. Nf3 d6 3. d4 cxd4', FRENCH = '1. e4 e6 2. d4 d5 3. Nc3 Nf6';
const START = Date.UTC(2026, 10, 1, 9);
/** Twelve lost with 1…e5 2…f6, twelve won with the Sicilian, some French with White. */
const GAMES = Array.from({ length: 30 }, (_, i) => {
  const [moves, white, result] = i < 12 ? [DAMIANO, false, '1-0'] : i < 24 ? [SICILIAN, false, '0-1'] : [FRENCH, true, i % 2 ? '1-0' : '1/2-1/2'];
  const fan = { user: { id: 'fan', name: 'Fan' }, rating: 1500 }, other = { user: { id: `r${i % 7}`, name: `Rival${i % 7}` }, rating: 1500 + i };
  return {
    variant: 'standard', createdAt: START + i * 86_400_000, players: white ? { white: fan, black: other } : { white: other, black: fan },
    pgn: `[Result "${result}"]\n[WhiteElo "${white ? 1500 : 1500 + i}"]\n[BlackElo "${white ? 1500 + i : 1500}"]\n[TimeControl "${i % 3 ? '300+0' : '600+5'}"]\n\n${moves} ${result}\n`,
  };
});

async function open(page: Page, { signedIn = true, locale = 'en', own = [] as object[], status = 200, busy = false } = {}): Promise<string[]> {
  const asked: string[] = [];
  await page.addInitScript(([language, known]) => {
    localStorage.setItem('rookzen_locale_v1', language as string);
    if (known) localStorage.setItem('gambit-session', JSON.stringify({ userId: 'fan', handle: 'fan' }));
  }, [locale, signedIn] as const);
  await page.route('**/v1/**', (route) => {
    const { pathname, search } = new URL(route.request().url());
    if (pathname === '/v1/auth/refresh') return signedIn ? route.fulfill({ json: SESSION }) : route.fulfill({ status: 401, json: {} });
    if (pathname === '/v1/users/fan/games') { asked.push(pathname + search); return route.fulfill({ json: own }); }
    if (pathname === '/v1/analysis') {
      if (busy) return route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'x', details: { reason: 'active_human_game' } } } });
      const { fen } = route.request().postDataJSON() as { fen: string };
      // 1.e4 e5 2.Nf3: develop the knight. After 2…f6 White wins a pawn and the attack.
      const lines = fen.startsWith('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2') ? [['b8c6', -30], ['d7d6', -40]] as const
        : fen.startsWith('rnbqkbnr/pppp2pp/5p2/4p3') ? [['f3e5', 260]] as const : [['a7a6', 0]] as const;
      return route.fulfill({ json: { fen, variant: 'standard', applied: { depth: 16, movetimeMs: 900, multiPv: 4 },
        lines: lines.map(([uci, value], i) => ({ multipv: i + 1, evaluation: { type: 'cp', value }, moves: [uci], depth: 16, nodes: 1, timeMs: 1 })) } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.route('https://lichess.org/**', (route) => {
    asked.push(route.request().url());
    return route.fulfill({ status, headers: { 'access-control-allow-origin': '*' }, body: status === 200 ? GAMES.map((game) => JSON.stringify(game)).join('\n') : '' });
  });
  await page.goto('/insights');
  return asked;
}
async function study(page: Page, name = 'Fan'): Promise<void> {
  await page.getByLabel('Where the games are').selectOption('lichess');
  await page.getByLabel('Username there').fill(name);
  await page.getByRole('button', { name: 'Study my games' }).click();
}
const bench = (page: Page) => page.locator('#insight-bench');

test('the opening that costs the most is named first, and opens on the board', async ({ page }) => {
  const asked = await open(page);
  await study(page, 'https://lichess.org/@/Fan');
  await expect(page.getByRole('heading', { name: 'Fan: 30 games' })).toBeVisible();
  expect(asked.find((url) => url.includes('lichess.org/api/games/user/Fan'))).toContain('max=100');
  const cards = page.locator('.in-told li');
  await expect(cards.first()).toContainText("Fix first: King's Pawn Game");
  await expect(cards.first()).toContainText('over 12 games');
  await expect(cards.nth(1)).toContainText('Keep playing: Sicilian Defense');
  await cards.first().getByRole('button', { name: 'See where it goes wrong' }).click();
  await expect(bench(page)).toBeFocused();
  await expect(bench(page).locator('.in-name')).toHaveText("King's Pawn Game: Damiano Defense");
  await expect(bench(page).locator('.in-path button')).toHaveText(['1.e4', 'e5', '2.Nf3', 'f6']);
  await expect(bench(page).locator('.cb-board')).toHaveAttribute('data-orientation', 'black');
  await expect(bench(page).getByRole('heading', { name: 'What they answered' })).toBeVisible();
  await bench(page).getByRole('button', { name: /^Nxe5/ }).click();
  await expect(bench(page).getByRole('heading', { name: 'What you played here' })).toBeVisible();
  await expect(bench(page).locator('.in-path button').last()).toHaveText('3.Nxe5');
  await expect(bench(page).locator('.in-list').last().locator('li')).toHaveCount(5);
  await bench(page).getByRole('button', { name: 'From the start' }).click();
  await expect(bench(page).getByRole('heading', { name: 'What they answered' })).toBeVisible();
  await bench(page).getByRole('button', { name: 'You as White' }).click();
  await expect(bench(page).getByRole('heading', { name: 'What you played here' })).toBeVisible();
});

test('a move can be played on the board too, and a game opens in the analysis at that place', async ({ page }) => {
  await open(page);
  await study(page);
  await bench(page).getByRole('button', { name: 'You as White' }).click();
  await bench(page).locator('[data-square=e2]').click();
  await bench(page).locator('[data-square=e4]').click();
  await expect(bench(page).locator('.in-path button')).toHaveText(['1.e4']);
  await bench(page).getByRole('button', { name: /Rival/ }).first().click();
  await expect(page).toHaveURL(/\/analysis$/);
  await expect(page.locator('.lab-moves [aria-current=step]')).toContainText('e4');
});

test('the move that keeps losing is found and practised', async ({ page }) => {
  await open(page);
  await study(page);
  const wrong = page.locator('.in-slips');
  await expect(wrong).toContainText(/You played .?f6.?, better is .?Nc6/, { timeout: 15_000 });
  await expect(wrong).toContainText('1.e4 e5 2.Nf3');
  await wrong.getByRole('button', { name: 'Practise the right moves' }).click();
  await expect(bench(page)).toContainText('You reached this 12 times');
  await bench(page).locator('[data-square=f7]').click();
  await bench(page).locator('[data-square=f6]').click();
  await expect(bench(page).locator('.in-name')).toContainText('is what you always play');
  await bench(page).locator('[data-square=a7]').click();
  await bench(page).locator('[data-square=a6]').click();
  await expect(bench(page).locator('.in-name')).toHaveText('Not this one. Try again.');
  await bench(page).locator('[data-square=d7]').click();
  await bench(page).locator('[data-square=d6]').click();
  await expect(bench(page).locator('.in-name')).toHaveText('Right. Play this next time.');
  await bench(page).getByRole('button', { name: 'Finish' }).click();
  await expect(bench(page).locator('.watch-tabs')).toBeVisible();
  const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('morphy.insights')!) as { slips: { san: string }[]; fix: { family: string } });
  expect([kept.slips.map(({ san }) => san), kept.fix.family]).toEqual([['f6'], "King's Pawn Game"]);
});

test('the speeds split the games, and all of them can be taken away as one file', async ({ page }) => {
  await open(page);
  await study(page);
  await page.getByRole('button', { name: 'Rapid', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Fan: 10 games' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Rapid', exact: true })).toBeFocused();
  const waiting = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download the games (PGN)' }).click();
  const file = await waiting;
  expect(file.suggestedFilename()).toBe('Fan.pgn');
  const text = await (await import('node:fs/promises')).readFile((await file.path())!, 'utf8');
  expect(text.match(/\[Result /g)).toHaveLength(10);
});

test('games of this site are read at once, and with none another site is offered', async ({ page }) => {
  const asked = await open(page);
  await expect(page.locator('.in-status')).toContainText('No finished games here yet');
  await expect(page.getByLabel('Username there')).toBeVisible();
  expect(asked[0]).toContain('pgn=true');
});

test('games of this site go away with the account they belong to', async ({ page }) => {
  const own = GAMES.map(({ pgn, createdAt }, i) => ({ id: `g${i}`, whiteId: i < 24 ? 'other' : 'fan', variant: 'standard', speed: 'blitz', startedAt: new Date(createdAt).toISOString(), endedAt: null, termination: 'resignation', opponentHandle: 'rival', pgn: pgn.replace(/\[(White|Black)Elo[^\n]*\n/g, '') }));
  await open(page, { own: own.slice(0, 29) });
  await expect(page.getByRole('heading', { name: 'fan: 29 games' })).toBeVisible();
  await expect(page.locator('.in-told li').first()).toContainText('fewer than you usually make');
  await page.evaluate(() => (document.getElementById('auth-logout') as HTMLElement).click());
  await expect(page.locator('.in-found')).toBeHidden();
  await expect(page.getByLabel('Username there')).toBeVisible();
});

test('a guest gets everything but the engine, and is told why', async ({ page }) => {
  await open(page, { signedIn: false });
  await study(page);
  await expect(page.locator('.in-slips')).toContainText('Sign in and the engine');
  await expect(page.locator('.in-openings li').first()).toBeVisible();
});

test('an engine that refuses is asked once, not over and over', async ({ page }) => {
  let looks = 0;
  page.on('request', (request) => { if (request.url().endsWith('/v1/analysis')) looks++; });
  await open(page, { busy: true });
  await study(page);
  await expect(page.locator('.in-slips')).toContainText('waits until your live game is over');
  await page.waitForTimeout(1200);
  expect(looks).toBe(1);
});

test('a name nobody has, and one that cannot be a name', async ({ page }) => {
  await open(page, { status: 404 });
  await study(page, 'a b');
  await expect(page.locator('.in-status')).toContainText('Write the username only');
  await study(page, 'nobody');
  await expect(page.locator('.in-status')).toHaveText('There is no account with this name there.');
  await expect(page.locator('.in-found')).toBeHidden();
});

test('on a phone, in Arabic, nothing runs off the side', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await open(page, { locale: 'ar' });
  await page.getByLabel('مكان المباريات').selectOption('lichess');
  await page.getByLabel('اسم المستخدم هناك').fill('Fan');
  await page.getByRole('button', { name: 'حلّل مبارياتي' }).click();
  await expect(page.locator('.in-told li').first()).toContainText('أصلح هذا أولًا');
  await expect(page.locator('.in-slips')).toContainText('والأفضل', { timeout: 15_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});
