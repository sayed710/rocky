/** Tournaments on real boards, whose server these tests stand in for. */
import { expect, test, type Page } from '@playwright/test';
import { Position } from '@chess-platform/core';

const NOW = new Date('2026-12-26T10:05:00.000Z');
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const SESSION = {
  user: { id: 'fan', handle: 'fan', country: null, createdAt: '2026-01-01T00:00:00Z', roles: ['user'] },
  tokens: { accessToken: 'fan-token', tokenType: 'Bearer', expiresIn: 900, refreshExpiresAt: '2030-01-01T00:00:00Z' },
};
const HOUR = 3_600_000;
const id = (letter: string): string => `${letter.repeat(8)}-0000-4000-8000-000000000000`;
const OPEN = id('a'), WOMEN = id('b'), SOON = id('c'), PAST = id('d');
const event = (key: string, name: string, place = 'Cairo') => ({ id: key, name, place, country: 'EG', pace: '15 min + 10 sec', page: 'https://example.org/cup' });
const round = (key: string, number: number, state = 'live', startsAt = NOW.getTime() - 600_000) => ({ id: `${key}-${number}`, number, state, startsAt, boards: 2 });
const player = (name: string, clockMs: number) => ({ name, title: 'GM', country: 'EGY', clockMs });

/** The position after some moves, and the same moves as a file with clocks. */
function played(moves: readonly string[], result = '*') {
  let at = Position.fromFen(START), last = '';
  let text = '';
  moves.forEach((san, i) => {
    const move = at.legalMoves().find((one) => at.toSan(one) === san)!;
    last = at.toUci(move);
    text += `${i % 2 ? '' : `${i / 2 + 1}. `}${san} {[%clk 0:14:${String(50 - i).padStart(2, '0')}][%emt 0:00:12]} `;
    at = at.play(move);
  });
  return {
    game: { fen: at.fen(), lastMove: last || null, result: result === '*' ? null : result, over: result !== '*' },
    pgn: `[White "Amin, Bassem"]\n[Black "Salem, Saleh"]\n[Result "${result}"]\n\n${text}${result}\n`,
  };
}
const boards = (first: object) => [
  { id: '1', white: player('Amin, Bassem', 900_000), black: player('Salem, Saleh', 600_000), thinkingMs: 5000, ...first },
  { id: '2', white: player('Khaled, Mona', 800_000), black: player('Wafa, Shahenda', 800_000), thinkingMs: 0, ...played(['d4']).game },
];

/** `kinds`: what the server has judged so far. */
interface Relay { moves: string[]; result?: string; state?: string; down?: boolean; /** The boards answer, but not with the moves of a game. */ unread?: boolean; kinds?: string[] }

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
    const [, , tournaments, address, board, kinds] = pathname.split('/');
    if (tournaments !== 'broadcasts') return route.fulfill({ status: 404, json: {} });
    if (now.down) return route.fulfill({ status: 503, json: {} });
    const { game, pgn } = played(now.moves, now.result);
    if (!address) return route.fulfill({ json: { broadcasts: [
      { event: event(OPEN, 'Nile Masters Open'), round: round(OPEN, 2, now.state) }, { event: event(WOMEN, 'Nile Masters Women'), round: round(WOMEN, 2) },
      { event: event(SOON, 'Delta Cup', 'Tántá'), round: round(SOON, 1, 'soon', NOW.getTime() + 48 * HOUR) },
      ...Array.from({ length: 20 }, (_, i) => ({ event: event(PAST, `Finished Cup ${i + 1}`), round: round(PAST, i + 1, 'over', NOW.getTime() - (i + 2) * 24 * HOUR) })),
    ].filter(({ round: { state } }) => now.state !== 'over' || state !== 'live') } });
    if (board && !kinds && now.unread) return route.fulfill({ status: 503, json: {} });
    if (board) return route.fulfill({ json: !kinds ? { pgn } : {
      total: now.moves.length, kinds: (now.kinds ?? []).map((kind, i) => ({ kind, evaluation: { kind: 'cp', value: 30 + i * 100 } })),
    } });
    const page = (key: string, number: number, games: object[], state = 'live') => route.fulfill({ json: {
      event: event(key, key === OPEN ? 'Nile Masters Open' : 'Delta Cup'), round: round(key, number, state), games,
      rounds: [round(key, 1, 'over'), ...(key === OPEN ? [round(key, 2, now.state)] : [])],
    } });
    if (address === `${OPEN}-1`) return page(OPEN, 1, boards(played(['e4'], '1-0').game), 'over');
    if (address === OPEN || address === `${OPEN}-2`) return page(OPEN, 2, boards(game), now.state);
    if (address === SOON || address === `${SOON}-1`) return page(SOON, 1, boards(played([]).game), 'soon');
    return route.fulfill({ status: 404, json: {} });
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
  await expect(list.getByRole('heading', { name: 'Nile Masters Open' })).toBeVisible();
  await expect(list.locator('.cast-stage .watch-card')).toHaveCount(2);
  await expect(list.getByRole('link', { name: /Nile Masters Women/ })).toHaveAttribute('href', `/broadcasts/${WOMEN}-2`);
  await expect(list.getByRole('link', { name: /Delta Cup/ })).toContainText('Monday 28 December');
  await expect(list.getByRole('link', { name: /Finished Cup/ })).toHaveCount(15);
  await list.getByRole('button', { name: 'Show more' }).click();
  await expect(list.getByRole('link', { name: /Finished Cup/ })).toHaveCount(20);
  await expect(list.getByRole('button', { name: 'Show more' })).toHaveCount(0);

  const field = list.getByRole('searchbox', { name: 'Find a tournament' });
  await field.fill('nothing');
  await expect(list).toContainText('No tournament has this name');
  // Letters count without their marks.
  await field.fill('tanta');
  await expect(list.locator('.cast-event')).toHaveCount(1);
  await field.fill('');
  await expect(list.locator('.cast-stage')).toBeVisible();
  await field.fill(`https://view.livechesscloud.com/#${SOON}`);
  await expect(page).toHaveURL(new RegExp(`/broadcasts/${SOON}$`));
});

test('with nothing on now the latest tournament stands at the top', async ({ page }) => {
  await relay(page, '/broadcasts', { moves: ['e4'], state: 'over' });
  await expect(page.locator('#broadcasts')).toContainText('No tournament is being played right now');
  await expect(page.locator('.cast-stage')).toContainText('Nile Masters Open');
});

test('the list says when the boards do not answer, and tries again', async ({ page }) => {
  const now: Relay = { moves: ['e4'], down: true };
  await relay(page, '/broadcasts', now);
  await later(page, () => expect(page.locator('#broadcasts')).toContainText('do not answer now', { timeout: 300 }));
  now.down = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('.cast-stage')).toBeVisible();
});

test('a round moves by itself, adds up the points, and leads to its other rounds', async ({ page }) => {
  const now: Relay = { moves: ['e4'] };
  await relay(page, `/broadcasts/${OPEN}`, now);
  const here = page.locator('#broadcast'), card = here.locator('.watch-card').first();
  await expect(here.getByRole('heading', { level: 1 })).toHaveText('Nile Masters Open');
  await expect(here.getByRole('link', { name: 'Tournament website' })).toHaveAttribute('href', 'https://example.org/cup');
  await expect(card).toContainText('Amin B.');
  await expect(card.locator('.is-running')).toHaveText(/^9:5\d$/);
  await card.focus();
  now.moves = ['e4', 'e5'];
  now.result = '1-0';
  await later(page, () => expect(card.locator('.is-winner')).toContainText('Amin B.', { timeout: 300 }));
  await expect(card).toBeFocused();

  await here.getByRole('button', { name: 'Standings' }).click();
  await expect(here.locator('tbody tr').first()).toHaveText(/1.*Amin, Bassem.*2\s*2$/);
  await here.getByRole('combobox', { name: 'Round' }).selectOption({ label: 'Round 1' });
  await expect(page).toHaveURL(new RegExp(`/broadcasts/${OPEN}-1$`));
});

test('a round that has not begun says so, and a missing one too', async ({ page }) => {
  await relay(page, `/broadcasts/${SOON}`, { moves: [] });
  await expect(page.locator('#broadcast')).toContainText('The moves appear here by themselves');
  await page.goto(`/broadcasts/${id('e')}`);
  await expect(page.locator('#broadcast')).toContainText('not on any board we can read');
});

test('a game is followed live without pulling a reader away from an earlier move', async ({ page }) => {
  const now: Relay = { moves: ['e4', 'e5'] };
  await relay(page, `/broadcasts/${OPEN}-2`, now);
  await page.locator('.watch-card').first().click();
  const shown = page.locator('.lab-move[aria-current]');
  await expect(shown).toHaveText('e5');
  await expect(said(page)).toContainText('This is the last move');
  await expect(said(page)).toContainText('Took \u20660:12\u2069');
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

test('a button shows what kind of move each one was, on the piece that made it, also while the game goes on', async ({ page }) => {
  const now: Relay = { moves: ['e4', 'e5', 'Nf3'], kinds: ['book', 'best'] };
  await relay(page, `/broadcasts/${OPEN}-2/1`, now);
  const kinds = button(page, 'Show what kind of move each one was, on the piece that made it');
  const mark = (square: string, kind: string) => page.locator(`#cast-board [data-square=${square}] .review-badge [data-grade=${kind}]`);
  await expect(kinds).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.review-badge')).toHaveCount(0);
  await kinds.click();
  // The last move is still being judged; the ones before it are known.
  await expect(said(page)).toContainText('Judging this move');
  await expect(page.locator('.lab-move [data-grade]')).toHaveCount(2);
  now.kinds = ['book', 'best', 'brilliant'];
  await later(page, () => expect(mark('f3', 'brilliant')).toBeVisible({ timeout: 300 }));
  await expect(page.locator('.learn-said strong')).toContainText('Brilliant');
  // The server's own evaluation fills the bar without an account.
  await expect(page.locator('#broadcast-game .eval-number')).toHaveText('2.3');

  now.moves = ['e4', 'e5', 'Nf3', 'Nc6'];
  now.kinds = ['book', 'best', 'brilliant', 'blunder'];
  await later(page, () => expect(mark('c6', 'blunder')).toBeVisible({ timeout: 300 }));
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(mark('e5', 'best')).toBeVisible();
  await expect(page.locator('.review-badge')).toHaveCount(1);

  // Nothing is given away while the moves are guessed, and the choice is kept for the next game.
  await button(page, 'Guess the moves before you see them').click();
  await expect(page.locator('.review-badge, .lab-move [data-grade]')).toHaveCount(0);
  await page.reload();
  await expect(mark('c6', 'blunder')).toBeVisible();
  await kinds.click();
  await expect(page.locator('.review-badge, .lab-move [data-grade]')).toHaveCount(0);
});

test('the moves of a finished game are guessed, and a move as strong earns points too', async ({ page }) => {
  await relay(page, `/broadcasts/${OPEN}-2/1`, { moves: ['e4', 'e5', 'Nf3', 'Nc6'], result: '0-1', state: 'over' }, { signedIn: true });
  await expect(page.locator('.lab-move')).toHaveCount(4);
  await button(page, 'Guess the moves before you see them').click();
  // The winner's moves are asked for; the other side plays by itself, and nothing further is told.
  await page.clock.runFor(700);
  await expect(page.locator('.lab-move')).toHaveText(['e4']);
  await expect(said(page)).toContainText('What does Black play?');
  // Quicker than the engine: the guess waits for what it says.
  await move(page, 'c7', 'c5');
  await expect(said(page)).toContainText('as strong as the move Salem played');
  await expect(page.locator('.cast-score')).toHaveText('2 of 3 points');
  await page.clock.runFor(700);
  await expect(page.locator('.lab-move')).toHaveText(['e4', 'e5', 'Nf3']);
  await move(page, 'b8', 'c6');
  await expect(said(page)).toContainText('exactly what Salem played');
  await expect(said(page)).toContainText('Finished: 5 of 6 points, 1 moves exactly right. Salem, Saleh won.');
  await button(page, 'Stop guessing').click();
  await expect(button(page, 'Open on the analysis board')).toBeVisible();
});

test('the moves of a finished game are asked for again when they did not come', async ({ page }) => {
  const now: Relay = { moves: ['e4', 'e5'], result: '1-0', state: 'over', unread: true };
  await relay(page, `/broadcasts/${OPEN}-2/1`, now);
  await expect(said(page)).toContainText('do not answer now');
  now.unread = false;
  await page.clock.runFor(5500);
  await expect(page.locator('.lab-move')).toHaveCount(2);
  await expect(said(page)).toContainText('Amin, Bassem won.');
});

test('the next move of a live game can be foretold', async ({ page }) => {
  const now: Relay = { moves: ['e4'] };
  await relay(page, `/broadcasts/${OPEN}-2/1`, now);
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
  await page.goto(`/broadcasts/${OPEN}-2`);
  await expect(page.locator('#broadcast .watch-card')).toHaveCount(2);
  await page.getByRole('button', { name: 'الترتيب' }).click();
  await expect(page.locator('tbody tr').first()).toBeVisible();
  expect(await fits()).toBe(true);
  await page.goto(`/broadcasts/${OPEN}-2/1`);
  await expect(page.locator('.lab-move')).toHaveCount(2);
  expect(await fits()).toBe(true);
});
