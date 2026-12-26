/** Real tournaments relayed by Lichess, which these tests stand in for. */
import { expect, test, type Page } from '@playwright/test';
import { Position } from '@chess-platform/core';

const NOW = new Date('2026-12-26T10:05:00.000Z');
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const SESSION = {
  user: { id: 'fan', handle: 'fan', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'fan-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};
const tour = (id: string, name: string, tier = 4) => ({ id, name, tier, info: { location: 'Cairo', tc: '15 min + 10 sec', format: '9-round Swiss' } });
const round = (id: string, name: string, over: object = {}) => ({ id, name, startsAt: NOW.getTime() - 600_000, ongoing: true, ...over });
const over = { ongoing: false, finished: true };
const player = (name: string, clock: number) => ({ name, title: 'GM', rating: 2700, fed: 'EGY', clock });
const OPEN = tour('tourOpen', 'Nile Masters | Open', 5), WOMEN = tour('tourWomn', 'Nile Masters | Women');
const FIRST = round('round001', 'Round 1', over), SECOND = round('round002', 'Round 2');

/** The position after some moves, and the same moves as a file with clocks. */
function played(moves: readonly string[], result = '*') {
  let at = Position.fromFen(START), last = '';
  let text = '';
  moves.forEach((san, i) => {
    const move = at.legalMoves().find((one) => at.toSan(one) === san)!;
    last = at.toUci(move);
    text += `${i % 2 ? '' : `${i / 2 + 1}. `}${san} { [%eval 0.3] [%clk 0:14:${String(50 - i).padStart(2, '0')}] } `;
    at = at.play(move);
  });
  return {
    game: { fen: at.fen(), ...(last ? { lastMove: last } : {}), status: result === '1/2-1/2' ? '½-½' : result },
    pgn: `[White "Amin, Bassem"]\n[Black "Salem, Saleh"]\n[TimeControl "900+10"]\n[Result "${result}"]\n\n${text}${result}\n`,
  };
}
const boards = (first: object) => [
  { id: 'game0001', players: [player('Amin, Bassem', 90_000), player('Salem, Saleh', 60_000)], thinkTime: 5, ...first },
  { id: 'game0002', players: [player('Khaled, Mona', 80_000), player('Wafa, Shahenda', 80_000)], ...played(['d4']).game },
];

interface Relay { moves: string[]; result?: string; state?: object; down?: boolean }

async function relay(page: Page, path: string, now: Relay, { signedIn = false, locale = 'en' } = {}): Promise<void> {
  await page.clock.install({ time: NOW });
  await page.addInitScript(([language, known]) => {
    localStorage.setItem('rookzen_locale_v1', language as string);
    if (known) localStorage.setItem('gambit-session', JSON.stringify({ userId: 'fan', handle: 'fan' }));
  }, [locale, signedIn] as const);
  await page.route('**/v1/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/v1/auth/refresh') return signedIn ? route.fulfill({ json: SESSION }) : route.fulfill({ status: 401, json: {} });
    if (pathname === '/v1/analysis') {
      const { fen } = route.request().postDataJSON() as { fen: string };
      // After 1.e4 the engine likes 1...c5 as much as 1...e5, and 1...a6 much less.
      const liked = fen.includes('4P3') && fen.includes(' b ') ? [['e7e5', -30], ['c7c5', -35], ['a7a6', -120]] as const : [['g1f3', 30]] as const;
      return route.fulfill({ json: { fen, variant: 'standard', applied: { depth: 16, movetimeMs: 1000, multiPv: 5 },
        lines: liked.map(([uci, value], i) => ({ multipv: i + 1, evaluation: { type: 'cp', value }, moves: [uci], depth: 16, nodes: 1, timeMs: 1 })) } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.route('https://lichess.org/**', (route) => {
    if (now.down) return route.abort();
    const { pathname, searchParams } = new URL(route.request().url()), { game, pgn } = played(now.moves, now.result);
    const headers = { 'access-control-allow-origin': '*' };
    const answer = (json: unknown) => route.fulfill({ json, headers });
    if (pathname === '/api/broadcast/top') {
      const page = Number(searchParams.get('page'));
      return answer({
        active: [{ tour: OPEN, round: SECOND }, { tour: WOMEN, round: round('womnrnd2', 'Round 2') }],
        upcoming: [{ tour: tour('tourSoon', 'Delta Cup'), round: { id: 'soonrnd1', name: 'Round 1', startsAt: NOW.getTime() + 7_200_000 } }],
        past: { currentPageResults: [{ tour: tour(`tourPas${page}`, `Finished Cup ${page}`), round: round(`pastrnd${page}`, 'Round 9', over) }], nextPage: page < 2 ? page + 1 : null },
      });
    }
    if (pathname === '/api/broadcast/search') return answer({ currentPageResults: searchParams.get('q') === 'delta' ? [{ tour: tour('tourSoon', 'Delta Cup'), round: round('soonrnd1', 'Round 1') }] : [], nextPage: null });
    if (pathname === '/api/broadcast/tourOpen') return answer({ rounds: [FIRST, SECOND], defaultRoundId: 'round002' });
    if (pathname === '/api/broadcast/tourWomn') return answer({ rounds: [round('womnrnd2', 'Round 2')], defaultRoundId: 'womnrnd2' });
    if (pathname.endsWith('/round001')) return answer({ tour: OPEN, round: FIRST, games: boards(played(['e4'], '1-0').game) });
    if (pathname.endsWith('/round002')) return answer({ tour: OPEN, round: { ...SECOND, ...now.state }, games: boards(game), group: { tours: [OPEN, WOMEN] } });
    if (pathname.endsWith('/womnrnd2')) return answer({ tour: WOMEN, round: round('womnrnd2', 'Round 2', { ongoing: false }), games: [], group: { tours: [OPEN, WOMEN] } });
    if (pathname.endsWith('.pgn')) return route.fulfill({ body: pgn, contentType: 'application/x-chess-pgn', headers });
    return route.fulfill({ status: 404, json: {}, headers });
  });
  await page.goto(path);
}
const move = async (page: Page, from: string, to: string) => {
  await page.locator(`#cast-board [data-square=${from}]`).click();
  await page.locator(`#cast-board [data-square=${to}]`).click();
};
const button = (page: Page, name: string) => page.locator('#broadcast-game').getByRole('button', { name, exact: true });
const said = (page: Page) => page.locator('.learn-said');
/** The page asks again some seconds after an answer. */
const later = async (page: Page, seen: () => Promise<void>) => expect(async () => { await page.clock.runFor(10_000); await seen(); }).toPass();

test('the list shows what is on now, what comes and what is over, and finds a tournament', async ({ page }) => {
  await relay(page, '/broadcasts', { moves: ['e4'] });
  const list = page.locator('#broadcasts');
  await expect(list.getByRole('heading', { name: 'Nile Masters | Open' })).toBeVisible();
  await expect(list.locator('.cast-stage .watch-card')).toHaveCount(2);
  await expect(list.getByRole('link', { name: /Nile Masters \| Women/ })).toHaveAttribute('href', '/broadcasts/womnrnd2');
  await expect(list.getByRole('link', { name: /Delta Cup/ })).toBeVisible();
  await list.getByRole('button', { name: 'Show more' }).click();
  await expect(list.getByRole('link', { name: /Finished Cup 2/ })).toBeVisible();
  await expect(list.getByRole('button', { name: 'Show more' })).toHaveCount(0);

  const field = list.getByRole('searchbox', { name: 'Find a tournament' });
  await field.fill('nothing');
  await field.press('Enter');
  await expect(list).toContainText('No tournament has this name');
  await field.fill('delta');
  await field.press('Enter');
  await expect(list.locator('.cast-event')).toHaveCount(1);
  await field.fill('');
  await field.press('Enter');
  await expect(list.locator('.cast-stage')).toBeVisible();
});

test('the list says when the broadcaster does not answer, and tries again', async ({ page }) => {
  const now: Relay = { moves: ['e4'], down: true };
  await relay(page, '/broadcasts', now);
  await expect(page.locator('#broadcasts')).toContainText('The broadcast did not answer');
  now.down = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('.cast-stage')).toBeVisible();
});

test('a round moves by itself, adds up the points, and leads to its other rounds and sections', async ({ page }) => {
  const now: Relay = { moves: ['e4'] };
  await relay(page, '/broadcasts/round002', now);
  const here = page.locator('#broadcast'), card = here.locator('.watch-card').first();
  await expect(here.getByRole('heading', { level: 1 })).toHaveText('Nile Masters | Open');
  await expect(card).toContainText('Amin B.');
  await expect(card.locator('.is-running')).toHaveText(/^9:5\d$/);
  await card.focus();
  now.moves = ['e4', 'e5'];
  now.result = '1-0';
  await later(page, () => expect(card.locator('.is-winner')).toContainText('Amin B.', { timeout: 300 }));
  await expect(card).toBeFocused();

  await here.getByRole('button', { name: 'Standings' }).click();
  await expect(here.locator('tbody tr').first()).toHaveText(/1.*Amin, Bassem.*2\s*2$/);
  await here.getByRole('combobox', { name: 'Section' }).selectOption({ label: 'Nile Masters | Women' });
  await expect(page).toHaveURL(/\/broadcasts\/womnrnd2$/);
  await page.goBack();
  await here.getByRole('combobox', { name: 'Round' }).selectOption({ label: 'Round 1' });
  await expect(page).toHaveURL(/\/broadcasts\/round001$/);
});

test('a round that has not begun says when it does, and a missing one says so', async ({ page }) => {
  await relay(page, '/broadcasts/womnrnd2', { moves: [] });
  await expect(page.locator('#broadcast')).toContainText('The boards appear here by themselves');
  await page.goto('/broadcasts/nothing1');
  await expect(page.locator('#broadcast')).toContainText('not there any more');
});

test('a game is followed live without pulling a reader away from an earlier move', async ({ page }) => {
  const now: Relay = { moves: ['e4', 'e5'] };
  await relay(page, '/broadcasts/round002', now);
  await page.locator('.watch-card').first().click();
  const shown = page.locator('.lab-move[aria-current]');
  await expect(shown).toHaveText('e5');
  await expect(said(page)).toContainText('This is the last move');
  // What the broadcast itself says about the position needs no account.
  await expect(page.locator('#broadcast-game .eval-number')).toHaveText('0.3');
  now.moves = ['e4', 'e5', 'Nf3'];
  await later(page, () => expect(shown).toHaveText('Nf3', { timeout: 300 }));
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await expect(shown).toHaveText('e4');
  now.moves = ['e4', 'e5', 'Nf3', 'Nc6'];
  await later(page, () => expect(page.locator('.lab-move')).toHaveCount(4, { timeout: 300 }));
  await expect(shown).toHaveText('e4');
  await expect(said(page)).toContainText('The game has gone on');
  await button(page, 'Last move').click();
  await expect(shown).toHaveText('Nc6');
  await button(page, 'Open on the analysis board').click();
  await expect(page).toHaveURL(/\/analysis/);
  await expect(page.locator('.lab-move')).toHaveCount(4);
});

test('the moves of a finished game are guessed, and a move as strong earns points too', async ({ page }) => {
  await relay(page, '/broadcasts/round002/game0001', { moves: ['e4', 'e5', 'Nf3', 'Nc6'], result: '0-1', state: over }, { signedIn: true });
  await expect(page.locator('.lab-move')).toHaveCount(4);
  await button(page, 'Guess the moves before you see them').click();
  // The winner's moves are asked for; the other side plays by itself, and nothing further is told.
  await page.clock.runFor(700);
  await expect(page.locator('.lab-move')).toHaveText(['e4']);
  await expect(said(page)).toContainText('What does Black play?');
  await page.clock.runFor(1000);
  await expect(async () => {
    await page.clock.runFor(200);
    await move(page, 'c7', 'c5');
    await expect(said(page)).toContainText('as strong as the move Salem played', { timeout: 500 });
  }).toPass();
  await expect(page.locator('.cast-score')).toHaveText('2 of 3 points');
  await page.clock.runFor(700);
  await expect(page.locator('.lab-move')).toHaveText(['e4', 'e5', 'Nf3']);
  await move(page, 'b8', 'c6');
  await expect(said(page)).toContainText('exactly what Salem played');
  await expect(said(page)).toContainText('Finished: 5 of 6 points, 1 moves exactly right. Salem, Saleh won.');
  await button(page, 'Stop guessing').click();
  await expect(button(page, 'Open on the analysis board')).toBeVisible();
});

test('the next move of a live game can be foretold', async ({ page }) => {
  const now: Relay = { moves: ['e4'] };
  await relay(page, '/broadcasts/round002/game0001', now);
  await button(page, 'Guess the moves before you see them').click();
  await expect(button(page, 'Show the move')).toBeDisabled();
  await move(page, 'a7', 'a6');
  await expect(said(page)).toContainText('You foretell \u2066a6');
  await move(page, 'e7', 'e5');
  await expect(said(page)).toContainText('You foretell \u2066e5');
  now.moves = ['e4', 'e5'];
  await later(page, () => expect(said(page)).toContainText('exactly what Salem played', { timeout: 300 }));
  await expect(page.locator('.cast-score')).toHaveText('3 of 3 points');
});

test('in Arabic on a phone nothing runs off the page', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await relay(page, '/broadcasts', { moves: ['e4', 'e5'] }, { locale: 'ar' });
  await expect(page.locator('.cast-stage')).toBeVisible();
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  expect(await fits()).toBe(true);
  await page.goto('/broadcasts/round002');
  await expect(page.locator('#broadcast .watch-card')).toHaveCount(2);
  await page.getByRole('button', { name: 'الترتيب' }).click();
  await expect(page.locator('tbody tr').first()).toBeVisible();
  expect(await fits()).toBe(true);
  await page.goto('/broadcasts/round002/game0001');
  await expect(page.locator('.lab-move')).toHaveCount(2);
  expect(await fits()).toBe(true);
});
