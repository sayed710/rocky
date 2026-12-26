import type { I18nManager } from '../i18n/manager.js';
import { moveTable } from './analysis-moves.js';
import { mountBoard } from './board.js';
import { castClock } from './broadcast-boards.js';
import { el } from './dom.js';
import { ImportError } from './game-import.js';
import { moveAudio } from './move-sounds.js';
import { lineEnd, moveNumber, parsePgn, pathTo, type MoveNode, type ParsedGame } from './move-tree.js';
import { drawGame, findGames, FULL_MARKS, guessed, HIGHEST, LOWEST, marks, ratingOf, readGuesses, roundOver, type RatedGame } from './rating-games.js';
import { goTo } from './router.js';
import { onStepKeys } from './step-keys.js';

export interface RatingGuessOptions { readonly doc: Document; readonly root: HTMLElement; readonly i18n: I18nManager }

const GAMES = 5;
const STEP = 25;
const MIDDLE = 1500;
const PLAY_MS = 900;
/** Fewer guesses than this say nothing about the guesser. */
const ENOUGH = 5;
/** With so many games waiting, a new round asks for no more. */
const PLENTY = 30;
/** On average this much too high or too low is a habit. */
const HABIT = 60;
interface Answer { readonly game: RatedGame; readonly guess: number; readonly points: number }

/** Watch a real game and say how strong the players are; five games make a round (ADR-0199). */
export function mountRatingGuess({ doc, root: page, i18n }: RatingGuessOptions) {
  const win = doc.defaultView!;
  const sounds = moveAudio(win);
  let pool: readonly RatedGame[] = [];
  let game: RatedGame | null = null;
  let parsed: ParsedGame = parsePgn('');
  let node: MoveNode = parsed.root;
  let guess = MIDDLE;
  /** The slider was used for this game. */
  let chosen = false;
  let answers: readonly Answer[] = [];
  /** The open game has been answered. */
  let told = false;
  let finished = false;
  /** The best round before this one. */
  let toBeat = 0;
  let trouble: unknown = null;
  let looking = false;
  let copied = '';
  let playing: number | undefined;
  let disposed = false;
  let draw = (): void => {};
  let tearDown = (): void => {};

  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const ltr = (text: string): string => `\u2066${text}\u2069`;
  const points = (): number => answers.reduce((sum, one) => sum + one.points, 0);

  function go(to: MoveNode, sound = true): void {
    if (to !== node && sound && to.san) void sounds.play(to.san);
    node = to;
    draw();
  }
  function stop(): void {
    win.clearInterval(playing);
    playing = undefined;
  }
  function run(): void {
    if (playing !== undefined) { stop(); draw(); return; }
    if (!node.children.length) node = parsed.root;
    playing = win.setInterval(() => {
      const next = node.children[0];
      if (!next?.children.length) stop();
      if (next) go(next); else draw();
    }, PLAY_MS);
    draw();
  }
  const step = (to: MoveNode | null | undefined, sound = true): boolean => {
    if (!to) return false;
    stop();
    go(to, sound);
    return true;
  };

  const seen = (): Set<string> => new Set([...readGuesses(win).seen, ...answers.map((one) => one.game.id)]);
  /** A new game whose moves can be played; one that cannot be read is dropped. */
  function deal(): void {
    for (const known = seen(); ;) {
      game = drawGame(pool, known);
      try { parsed = parsePgn(game?.pgn ?? ''); return; } catch { pool = pool.filter((one) => one !== game); }
    }
  }
  /** The next game, as soon as there is one. */
  function open(): void {
    stop();
    deal();
    node = parsed.root;
    guess = MIDDLE;
    told = chosen = false;
    draw();
  }
  function answer(): void {
    if (!game || told) return;
    const real = ratingOf(game);
    told = true;
    answers = [...answers, { game, guess, points: marks(guess, real) }];
    guessed(win, game.id, guess, real);
    if (answers.length === GAMES) roundOver(win, points());
    draw();
  }
  function next(): void {
    if (answers.length < GAMES) {
      open();
      if (!game) void look();
      return;
    }
    finished = true;
    stop();
    draw();
  }
  function start(): void {
    finished = false;
    answers = [];
    copied = '';
    toBeat = readGuesses(win).best;
    // Games left from the round before are shown at once; new ones follow.
    open();
    const known = seen();
    if (pool.filter(({ id }) => !known.has(id)).length < PLENTY) void look();
  }
  async function look(): Promise<void> {
    trouble = null;
    draw();
    if (looking) return;
    looking = true;
    const known = seen();
    try {
      await findGames((found) => {
        if (disposed) return;
        pool = [...pool, ...found];
        if (!game) open();
      }, () => !disposed, (id) => !known.has(id) && !pool.some((one) => one.id === id));
      // What came may have been unreadable, or guessed while the rest was on its way.
      if (!game) trouble = new ImportError('missing');
    } catch (error) {
      if (!game) trouble = error;
    } finally { looking = false; }
    if (!disposed && trouble) draw();
  }

  function share(): void {
    const text = [t(`Guess the rating on Morphy: ${points()}/${GAMES * FULL_MARKS}`, `خمّن التقييم على Morphy: ${ltr(`${points()}/${GAMES * FULL_MARKS}`)}`),
      answers.map((one) => (one.points >= 90 ? '🟩' : one.points >= 50 ? '🟨' : '🟥')).join(''), `${win.location.origin}/guess-the-rating`].join('\n');
    void Promise.resolve(win.navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('no clipboard'))).then(
      () => { copied = t('Copied. Paste it to your friends.', 'نُسخت. الصقها لأصدقائك.'); }, () => { copied = text; },
    ).then(() => { if (!disposed) draw(); });
  }

  function build(): void {
    const button = (text: string, act: () => void, cls = 'button', name = ''): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button', class: cls, ...(name ? { 'aria-label': name, title: name } : {}) }, text);
      made.addEventListener('click', act);
      return made;
    };
    const boardEl = el(doc, 'section', { id: 'guess-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const figure = (name: string): readonly [HTMLElement, HTMLElement] => { const value = el(doc, 'dd'); return [el(doc, 'div', {}, el(doc, 'dt', {}, name), value), value]; };
    const figures = [figure(t('Game', 'المباراة')), figure(t('Points', 'النقاط')), figure(t('Best round', 'أفضل جولة'))];
    const seats = el(doc, 'div', { class: 'cast-seats' });
    const title = el(doc, 'strong'), said = el(doc, 'p', { role: 'status' });

    const slider = el(doc, 'input', { type: 'range', min: String(LOWEST), max: String(HIGHEST), step: String(STEP), dir: 'ltr', 'aria-label': t('Your guess', 'تخمينك') });
    const shown = el(doc, 'output', { dir: 'ltr' });
    const less = button('−', () => nudge(-STEP), 'button', t('Lower', 'أقل')), more = button('+', () => nudge(STEP), 'button', t('Higher', 'أعلى'));
    const ask = el(doc, 'div', { class: 'guess-ask' }, el(doc, 'p', {}, t('How strong are they, on average?', 'ما متوسط تقييم اللاعبَين؟'), ' ', shown),
      el(doc, 'div', { class: 'guess-slide', dir: 'ltr' }, less, slider, more), el(doc, 'div', { class: 'guess-ends', dir: 'ltr', 'aria-hidden': 'true' }, ...[LOWEST, 1100, 1600, 2100, HIGHEST].map((one) => el(doc, 'span', {}, String(one)))));
    const nudge = (by: number): void => { guess = Math.min(HIGHEST, Math.max(LOWEST, guess + by)); chosen = true; draw(); };
    slider.addEventListener('input', () => { guess = Number(slider.value); chosen = true; draw(); });

    const scale = el(doc, 'div', { class: 'guess-scale', dir: 'ltr' });
    const submit = button(t('This is my guess', 'هذا تخميني'), answer, 'button primary');
    const onward = button('', next, 'button primary');
    const again = button(t('Another round', 'جولة أخرى'), start, 'button primary');
    const retry = button(t('Try again', 'حاول مرة أخرى'), () => void look(), 'button primary');
    const analyse = button(t('Analyse', 'حلّلها'), () => { if (game) goTo(win, '/analysis', { analysis: { pgn: game.pgn, at: pathTo(node).map(({ uci }) => uci) } }); });
    const sent = button(t('Copy the result', 'انسخ النتيجة'), share);
    const actions = el(doc, 'div', { class: 'rg-actions solo-actions' }, submit, onward, again, retry, analyse, sent);

    const results = el(doc, 'ol', { class: 'guess-results' });
    const moves = el(doc, 'div', { class: 'lab-moves', role: 'group', 'aria-label': t('Moves', 'النقلات') });
    const first = button('⇤', () => step(parsed.root, false), 'button', t('Start', 'البداية'));
    const back = button('‹', () => step(node.parent, false), 'button', t('Previous move', 'النقلة السابقة'));
    const play = button('▶', run);
    const on = button('›', () => step(node.children[0]), 'button', t('Next move', 'النقلة التالية'));
    const last = button('⇥', () => step(lineEnd(parsed.root)), 'button', t('Last move', 'آخر نقلة'));
    const nav = el(doc, 'div', { class: 'rg-nav', dir: 'ltr', role: 'group', 'aria-label': t('Step through the moves', 'التنقل بين النقلات') }, first, back, play, on, last);
    const credit = el(doc, 'p', { class: 'cast-credit' }, t('Real games from the arenas of ', 'مباريات حقيقية من ساحات '), el(doc, 'a', { href: 'https://lichess.org/tournament', target: '_blank', rel: 'noopener noreferrer' }, t('Lichess', 'Lichess')));
    page.replaceChildren(boardEl, el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Guess the rating', 'خمّن التقييم') },
      el(doc, 'h1', { id: 'rating-guess-title' }, t('Guess the rating', 'خمّن التقييم')), el(doc, 'dl', { class: 'learn-counts' }, ...figures.map(([box]) => box)),
      seats, el(doc, 'div', { class: 'rg-coach learn-said' }, el(doc, 'div', { class: 'rg-head' }, title), said), ask, scale, actions, results, moves, nav, credit));
    const board = mountBoard({ boardEl }, { i18n, playerColor: null });

    const paceText = ({ pace, speed }: RatedGame): string => `${{ blitz: t('Blitz', 'سريع جدًا'), rapid: t('Rapid', 'سريع'), classical: t('Classical', 'كلاسيكي') }[speed]} ${ltr(pace)}`;
    function ending({ winner, ending: how }: RatedGame): string {
      if (!winner) return t('The game was drawn.', 'انتهت المباراة بالتعادل.');
      const who = winner === 'white' ? t('White', 'الأبيض') : t('Black', 'الأسود');
      return how === 'mate' ? t(`${who} won by checkmate.`, `فاز ${who} بكش مات.`) : how === 'time' ? t(`${who} won on time.`, `فاز ${who} بانتهاء الوقت.`) : t(`${who} won by resignation.`, `فاز ${who} باستسلام الخصم.`);
    }
    function habit(): string {
      const { games, off, high } = readGuesses(win);
      if (games < ENOUGH) return '';
      const lean = Math.round(high / games), usual = t(`Over ${games} games you are ${Math.round(off / games)} off on average`, `عدد تخميناتك: ${games}، ومتوسط الفرق: ${Math.round(off / games)}`);
      return `${usual}${Math.abs(lean) < HABIT ? '.' : lean > 0 ? t(', and you usually guess too high.', '، وغالبًا تخمّن أعلى من الحقيقة.') : t(', and you usually guess too low.', '، وغالبًا تخمّن أقل من الحقيقة.')}`;
    }
    function words(): readonly [string, string] {
      if (copied) return [title.textContent ?? '', copied];
      if (trouble) return [t('No games just now', 'لا مباريات الآن'), trouble instanceof ImportError && trouble.reason === 'missing' ? t('You have guessed every game there is right now. New ones come all the time: try again in a few minutes.', 'خمّنت كل المباريات المتاحة الآن. تصل مباريات جديدة باستمرار، فحاول مرة أخرى بعد دقائق.') : trouble instanceof ImportError && trouble.reason === 'busy' ? t('Lichess asks us to slow down. Try again in a minute.', 'طلبات كثيرة على Lichess. حاول مرة أخرى بعد دقيقة.') : t('Lichess did not answer. Check your connection and try again.', 'لم يستجب Lichess. تأكّد من اتصالك ثم حاول مرة أخرى.')];
      if (!game) return [t('Looking for games…', 'نبحث عن مباريات…'), ''];
      if (finished) {
        const all = points();
        const record = all > toBeat ? t('Your best round yet!', 'أفضل جولة لك حتى الآن!') : t(`Your best round is ${toBeat}.`, `أفضل جولة لك ${toBeat}.`);
        return [t(`${all} of ${GAMES * FULL_MARKS} points`, `${all} من ${GAMES * FULL_MARKS} نقطة`), `${record} ${habit()}`.trim()];
      }
      if (told) {
        const { points: got } = answers.at(-1)!, real = ratingOf(game), off = guess - real;
        const head = got === FULL_MARKS ? t('Spot on!', 'في الصميم!') : got >= 75 ? t('Very close', 'قريب جدًا') : got >= 40 ? t('Not far', 'ليس بعيدًا') : t('Far off', 'بعيد');
        const by = off === 0 ? t('Exactly right.', 'مضبوط تمامًا.') : off > 0 ? t(`You guessed ${off} too high.`, `خمّنت أعلى بمقدار ${off}.`) : t(`You guessed ${-off} too low.`, `خمّنت أقل بمقدار ${-off}.`);
        return [`${head} ${ltr(`+${got}`)}`, `${by} ${ending(game)}`];
      }
      const at = node.parent ? ltr(moveNumber(node, true) + node.san) : parsed.tags['Opening'] ? ltr(parsed.tags['Opening']) : t('Start of the game', 'بداية المباراة');
      return [at, `${paceText(game)}. ${node.children.length ? t('Step through the game and guess whenever you like.', 'تابع المباراة وخمّن متى شئت.') : ending(game)}`];
    }

    const clocks = { w: el(doc, 'span', { class: 'watch-clock', dir: 'ltr' }), b: el(doc, 'span', { class: 'watch-clock', dir: 'ltr' }) };
    function drawSeats(): void {
      const row = (side: 'w' | 'b'): HTMLElement => {
        const player = side === 'w' ? game!.white : game!.black, won = told && game!.winner === (side === 'w' ? 'white' : 'black');
        return el(doc, 'div', { class: `watch-seat${won ? ' is-winner' : ''}` }, el(doc, 'i', { class: `watch-side is-${side}`, 'aria-hidden': 'true' }),
          ...(told ? [el(doc, 'bdi', {}, player.name), el(doc, 'span', { class: 'watch-rating' }, String(player.rating))] : [el(doc, 'bdi', {}, side === 'w' ? t('White', 'الأبيض') : t('Black', 'الأسود')), el(doc, 'span', { class: 'watch-rating' }, '؟?'[ar() ? 0 : 1]!)]), clocks[side]);
      };
      seats.classList.toggle('is-told', told);
      seats.replaceChildren(row('b'), row('w'));
    }
    function drawScale(): void {
      if (!told || !game) return;
      const place = (rating: number): string => `inset-inline-start:${(Math.min(HIGHEST, Math.max(LOWEST, rating)) - LOWEST) / (HIGHEST - LOWEST) * 100}%`;
      const real = ratingOf(game), [low, high] = [Math.min(real, guess), Math.max(real, guess)];
      scale.setAttribute('role', 'img');
      scale.setAttribute('aria-label', t(`Your guess ${guess}, the real rating ${real}`, `تخمينك ${guess}، والتقييم الحقيقي ${real}`));
      scale.replaceChildren(el(doc, 'i', { class: 'guess-gap', style: `${place(low)};inline-size:${(Math.min(HIGHEST, high) - Math.max(LOWEST, low)) / (HIGHEST - LOWEST) * 100}%` }),
        el(doc, 'span', { class: 'guess-mine', style: place(guess) }, el(doc, 'bdi', {}, t('You', 'أنت')), ` ${guess}`), el(doc, 'span', { class: 'guess-real', style: place(real) }, el(doc, 'bdi', {}, t('Real', 'الحقيقي')), ` ${real}`));
    }
    function drawResults(): void {
      results.replaceChildren(...answers.map((one) => el(doc, 'li', {},
        el(doc, 'span', {}, t('Real', 'الحقيقي'), ' ', el(doc, 'b', {}, String(ratingOf(one.game)))), el(doc, 'span', {}, t('You', 'أنت'), ' ', String(one.guess)), el(doc, 'strong', {}, ltr(`+${one.points}`)),
        el(doc, 'a', { href: `https://lichess.org/${one.game.id}`, target: '_blank', rel: 'noopener noreferrer', 'aria-label': t('See the game on Lichess', 'شاهد المباراة على Lichess') }, '↗'))));
    }

    let painted: MoveNode | null = null, written: readonly unknown[] = [];
    draw = () => {
      const focused = doc.activeElement, ready = game !== null && !finished;
      const values = [`${Math.min(GAMES, answers.length + (told || finished ? 0 : 1))}/${GAMES}`, String(points()), String(readGuesses(win).best)];
      values.forEach((value, i) => { figures[i]![1].textContent = ltr(value); });
      const [head, text] = words();
      title.textContent = head;
      if (said.textContent !== text) said.textContent = text;
      ask.hidden = !ready || told;
      slider.value = String(guess);
      shown.textContent = chosen ? String(guess) : '؟?'[ar() ? 0 : 1]!;
      scale.hidden = !ready || !told;
      submit.hidden = !ready || told;
      submit.disabled = !chosen;
      onward.hidden = !ready || !told;
      onward.textContent = answers.length < GAMES ? t('Next game', 'المباراة التالية') : t('See the round', 'شاهد نتيجة الجولة');
      again.hidden = sent.hidden = results.hidden = !finished;
      retry.hidden = !trouble;
      analyse.hidden = !ready || !told;
      seats.hidden = moves.hidden = nav.hidden = !ready;
      play.textContent = playing === undefined ? '▶' : '⏸';
      const name = playing === undefined ? t('Play the game', 'شغّل المباراة') : t('Pause', 'إيقاف مؤقت');
      play.setAttribute('aria-label', name);
      play.title = name;
      first.disabled = back.disabled = !node.parent;
      on.disabled = last.disabled = !node.children.length;
      for (const side of ['w', 'b'] as const) {
        const clock = (node.position.turn === side ? node.parent : node)?.clock;
        clocks[side].textContent = clock === undefined ? '' : castClock(clock * 1000);
        clocks[side].classList.toggle('is-running', node.ply > 0 && node.children.length > 0 && node.position.turn === side);
      }
      const now = [game, told, finished];
      if (now.some((value, i) => value !== written[i])) {
        written = now;
        if (game) drawSeats();
        drawScale();
        if (finished) drawResults();
      }
      if (painted === node) return hand(focused);
      moves.replaceChildren(...moveTable(doc, parsed.root, node, () => undefined, (at) => step(at)));
      const current = moves.querySelector<HTMLElement>('[aria-current]');
      if (current) moves.scrollTop += current.getBoundingClientRect().top - moves.getBoundingClientRect().top - moves.clientHeight / 2;
      board.setPosition(node.fen);
      if (node.uci) board.view.showVerdict(node.uci, '', 'var(--last)', node.san.startsWith('O-O'), painted !== null);
      painted = node;
      hand(focused);
    };
    /** A button that went away hands the keyboard to the one that took its place. */
    function hand(focused: Element | null): void {
      if (focused === submit && submit.hidden) onward.focus({ preventScroll: true });
      else if (focused === onward && onward.hidden) (finished ? again : slider).focus({ preventScroll: true });
      else if (focused === again && again.hidden) slider.focus({ preventScroll: true });
    }
    tearDown = () => board.dispose();
    draw();
  }

  build();
  start();
  const offKeys = onStepKeys(doc, (key) => !finished && step({ ArrowRight: node.children[0], ArrowLeft: node.parent, Home: parsed.root, End: lineEnd(parsed.root) }[key], key === 'ArrowRight' || key === 'End'));
  const offLocale = i18n.onLocaleChange(() => { tearDown(); copied = ''; build(); });

  return {
    dispose(): void {
      disposed = true;
      stop();
      offKeys();
      offLocale();
      sounds.close();
      tearDown();
      page.replaceChildren();
    },
  };
}
