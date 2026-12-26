import { expect, test, type Page } from '@playwright/test';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
const row = (id: string, white: string, over: object = {}) => ({
  id, variant: 'standard', rated: true, speed: 'blitz', whiteId: `u-${white}`, blackId: 'u-omar', whiteHandle: white, blackHandle: 'omar',
  whiteRating: 1810.4, blackRating: 1755, result: null, termination: null, plyCount: 12, startedAt: '2026-12-26T10:00:00.000Z', endedAt: null, ...over,
});
const playing = (id: string, white: string, over: object = {}) => ({ game: row(id, white), fen: START, lastMove: null, clock: { w: 65_000, b: 300_000 }, running: 'w', ...over });
const ended = (id: string, white: string, result = '1-0') => ({ game: row(id, white, { result, termination: 'resignation' }), fen: E4, lastMove: 'e2e4', clock: { w: 60_000, b: 300_000 }, running: null });
type Answer = { live: object[]; finished: object[] };

async function watch(page: Page, answer: (query: URLSearchParams) => Answer | null, { path = '/watch', locale = 'en' } = {}): Promise<void> {
  await page.clock.install({ time: new Date('2026-12-26T10:05:00.000Z') });
  await page.addInitScript((value) => localStorage.setItem('rookzen_locale_v1', value), locale);
  await page.route('**/v1/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/v1/games/live') {
      const json = answer(url.searchParams);
      return json ? route.fulfill({ json }) : route.fulfill({ status: 500, json: {} });
    }
    if (url.pathname === '/v1/users/rana') return route.fulfill({ json: { user: { id: 'u-rana', handle: 'rana', country: null, createdAt: '2026-01-01T00:00:00.000Z' }, ratings: [] } });
    if (url.pathname === '/v1/users/rana/games') return route.fulfill({ json: [] });
    return route.fulfill({ status: url.pathname === '/v1/auth/refresh' ? 401 : 404, json: {} });
  });
  await page.goto(path);
}

test('games move by themselves, and an ended one says so before another takes its place', async ({ page }) => {
  let answer: Answer = { live: [playing('g1', 'rana'), playing('g2', 'sara')], finished: [ended('g0', 'tariq', '1/2-1/2')] };
  await watch(page, () => answer);
  const cards = page.locator('.watch-games').first().locator('.watch-card'), first = cards.first();
  await expect(cards).toHaveCount(2);
  await expect(first).toHaveAttribute('href', '/game/g1');
  await expect(first).toContainText('rana1810');
  await expect(first.locator('.cb-last')).toHaveCount(0);
  await page.clock.runFor(2_000);
  await expect(first.locator('.watch-clock.is-running')).toHaveText(/^1:0[1-3]$/);
  await expect(page.getByRole('heading', { name: 'Just finished' })).toBeVisible();
  await expect(page.locator('.watch-past .watch-card')).toContainText('½-½');

  await cards.nth(1).focus();
  answer = { ...answer, live: [playing('g1', 'rana', { fen: E4, lastMove: 'e2e4', running: 'b' }), playing('g2', 'sara')] };
  await page.clock.runFor(3_000);
  await expect(first.locator('.cb-last')).toHaveCount(2);
  await expect(cards.nth(1)).toBeFocused();

  answer = { live: [playing('g2', 'sara'), playing('g3', 'nour')], finished: [ended('g1', 'rana')] };
  await page.clock.runFor(3_000);
  await expect(first).toContainText('1-0');
  await expect(first.locator('.is-winner')).toContainText('rana');
  await expect(first).toHaveAttribute('href', '/game/g1');
  // One look at a time: the page asks again only after an answer.
  await expect(async () => {
    await page.clock.runFor(3_000);
    await expect(first).toHaveAttribute('href', '/game/g3', { timeout: 300 });
  }).toPass();
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(1)).toBeFocused();
  await expect(cards.nth(1)).toHaveAttribute('href', '/game/g2');
});

test('the finished games are renewed, and the page empties when all have ended', async ({ page }) => {
  let answer: Answer | null = { live: [playing('g1', 'rana')], finished: [ended('g0', 'tariq')] };
  await watch(page, () => answer);
  const past = page.locator('.watch-past .watch-card');
  await expect(past).toHaveCount(1);

  answer = { live: [], finished: [ended('g1', 'rana'), ended('g0', 'tariq')] };
  await page.clock.runFor(3_000);
  await expect(page.locator('.watch-games').first()).toContainText('1-0');
  await expect(past).toHaveCount(2);
  await expect(past.first()).toHaveAttribute('href', '/game/g1');
  await expect(async () => {
    await page.clock.runFor(3_000);
    await expect(page.getByText('Nobody is playing here right now.')).toBeVisible({ timeout: 300 });
  }).toPass();

  answer = null;
  await expect(async () => {
    await page.clock.runFor(3_000);
    await expect(page.getByText('The games have stopped updating. Trying again…')).toBeVisible({ timeout: 200 });
  }).toPass();
  answer = { live: [playing('g2', 'sara')], finished: [] };
  await page.clock.runFor(11_000);
  await expect(page.locator('.watch-games').first().locator('.watch-card')).toHaveCount(1);
  await expect(page.locator('.watch-note')).toBeEmpty();
});

test('on a full page a game that ends still shows its result, and one that made room does not', async ({ page }) => {
  const many = Array.from({ length: 24 }, (_, i) => playing(`g${i}`, `p${i}`));
  let answer: Answer = { live: many, finished: [] };
  await watch(page, () => answer);
  const cards = page.locator('.watch-games').first().locator('.watch-card');
  await expect(cards).toHaveCount(24);
  // g0 ended and g1 made room; the end of g0 is known one answer later.
  answer = { live: [...many.slice(2), playing('n1', 'new1'), playing('n2', 'new2')], finished: [] };
  await page.clock.runFor(3_000);
  await expect(cards.first()).toHaveAttribute('href', '/game/g0');
  answer = { ...answer, finished: [ended('g0', 'p0')] };
  await expect(async () => {
    await page.clock.runFor(1_000);
    await expect(cards.first()).toContainText('1-0', { timeout: 200 });
  }).toPass();
  await expect(cards.nth(1)).toHaveAttribute('href', /\/game\/n[12]$/);
  await expect(cards).toHaveCount(24);
});

test('a speed can be chosen, and stays in the address', async ({ page }) => {
  const asked: (string | null)[] = [];
  await watch(page, (query) => { asked.push(query.get('speed')); return { live: query.get('speed') === 'rapid' ? [] : [playing('g1', 'rana')], finished: [] }; });
  await expect(page.locator('.watch-card')).toHaveCount(1);
  await page.getByRole('button', { name: 'Rapid' }).click();
  await expect(page.getByRole('button', { name: 'Rapid' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Nobody is playing here right now.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Play a game' })).toHaveAttribute('href', '/');
  await expect(page).toHaveURL(/\/watch\?speed=rapid$/);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Rapid' })).toHaveAttribute('aria-pressed', 'true');
  expect(new Set(asked)).toEqual(new Set([null, 'rapid']));
});

test('a failure is said once and the page recovers by itself', async ({ page }) => {
  let up = false;
  await watch(page, () => (up ? { live: [playing('g1', 'rana')], finished: [] } : null), { locale: 'ar' });
  // The client itself tries a few times before giving up.
  await expect(async () => {
    await page.clock.runFor(2_000);
    await expect(page.getByText('تعذّر تحميل المباريات. نحاول مجددًا…')).toBeVisible({ timeout: 200 });
  }).toPass();
  up = true;
  await page.clock.runFor(11_000);
  await expect(page.locator('.watch-card')).toHaveCount(1);
  await expect(page.locator('.watch-note')).toBeEmpty();
});

test('a profile leads to the game its player is in, and the lobby to all of them', async ({ page }) => {
  await watch(page, (query) => ({ live: query.get('player') === 'rana' || !query.has('player') ? [playing('g1', 'rana')] : [], finished: [] }), { path: '/profile/rana' });
  await expect(page.getByRole('link', { name: 'Playing now against omar (Blitz) Watch' })).toHaveAttribute('href', '/game/g1');
  await page.goto('/');
  await page.locator('#lobby').getByRole('link', { name: 'Watch live games' }).click();
  await expect(page).toHaveURL(/\/watch$/);
  await expect(page).toHaveTitle(/Watch live games/);
  await expect(page.locator('.watch-card')).toHaveCount(1);
});
