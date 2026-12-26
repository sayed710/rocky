import { Position } from '@chess-platform/core';
import type { GambitClient } from '../api/client.js';
import type { Square } from '../core/board.js';
import type { I18nManager } from '../i18n/manager.js';
import { mountBoard } from './board.js';
import { el } from './dom.js';
import { accountName, IMPORT_SITES, ImportError } from './game-import.js';
import { bestOpening, branches, facts, findings, habits, milestones, openingToFix, openingsOf, tally, type PlayedOpening, type Tally } from './insight-facts.js';
import { positionKey, readGames, type GameSource, type Pace, type StudiedGame } from './insight-games.js';
import { miniBoard } from './mini-board.js';
import { mistakesAmong, rememberedInsights, rememberInsights, SLIPS_CHECKED, type Slip } from './insight-slips.js';
import { factWords, findingWords, gamesWord, PACE_NAMES, percent, pointsWord } from './insight-words.js';
import { moveAudio } from './move-sounds.js';
import { arabicFamily, loadOpeningNames, type NameOpening } from './opening-names.js';
import { positionEngine } from './position-engine.js';
import { goTo } from './router.js';
import { didExercise, readTraining, slipId, slipsOfTheDay } from './training-day.js';

export interface InsightPageOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly client: GambitClient;
  readonly i18n: I18nManager;
  /** Settles once the saved sign-in has been tried. */
  readonly restored: Promise<unknown>;
  readonly session: () => { readonly userId: string; readonly handle: string } | null;
}

const AMOUNTS = [100, 300, 1000] as const;
const SHOWN_OPENINGS = 6;
const SHOWN_GAMES = 5;
const LINES = 4;
const ACCOUNT_KEY = 'morphy.insight-account';
const SITE_NAMES: Readonly<Record<GameSource, string>> = { morphy: 'Morphy', 'chess.com': 'Chess.com', lichess: 'Lichess' };
const COUNTERS = ' 0 1';
const ltr = (text: string): string => `\u2066${text}\u2069`;

/** What a player's own games say about their openings, their habits and the mistakes they repeat (ADR-0195). */
export function mountInsightPage({ doc, root, client, i18n, restored, session }: InsightPageOptions) {
  const win = doc.defaultView!;
  const sounds = moveAudio(win);
  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);

  let games: readonly StudiedGame[] = [];
  let names: NameOpening = () => null;
  let pace: Pace | null = null;
  let openings: readonly PlayedOpening[] = [];
  let slips: readonly Slip[] | null = null;
  let candidates: ReturnType<typeof habits> = [];
  let asked: { source: GameSource; name: string; most: number } = remembered();
  let run = 0;
  let studied = false;
  /** Whose session the games were read in. */
  let owner: string | null = null;
  /** What the engine was last asked to look at. */
  let looking = '';
  let disposed = false;
  let allOpenings = false;

  /** The board: the moves that led to where it stands, or the slip being practised. */
  let path: string[] = [];
  let white = true;
  let practising: { readonly at: number; readonly state: 'asking' | 'solved' | 'shown'; readonly tried: string } | null = null;

  /** Sent here by today's training for some of the mistakes found before, and nothing else. */
  const kept = new URLSearchParams(win.location.search).has('practise') ? rememberedInsights(win)?.slips : undefined;
  const lesson = kept?.length ? slipsOfTheDay(kept, readTraining(win).today) : [];

  const shown = (): readonly StudiedGame[] => (pace ? games.filter((game) => game.pace === pace) : games);
  const engine = positionEngine((body) => client.analysis.analyse(body), () => checkSlips());

  function remembered(): typeof asked {
    try {
      const { source, name, most } = JSON.parse(win.localStorage.getItem(ACCOUNT_KEY) ?? '{}') as Partial<typeof asked>;
      if (source && source in SITE_NAMES && typeof name === 'string') return { source, name, most: AMOUNTS.find((amount) => amount === most) ?? AMOUNTS[1] };
    } catch { /* asked for again */ }
    return { source: 'morphy', name: '', most: AMOUNTS[1] };
  }

  // --- The page's parts, each drawn by itself so that nothing else moves ---

  const form = el(doc, 'form', { class: 'in-form' });
  const status = el(doc, 'div', { class: 'in-status', role: 'status' });
  const bar = el(doc, 'progress', { hidden: '' });
  const top = el(doc, 'div', { class: 'in-top' });
  const told = el(doc, 'section', { class: 'in-told' });
  const table = el(doc, 'section', { class: 'in-openings' });
  const bench = el(doc, 'section', { class: 'in-bench', id: 'insight-bench', tabindex: '-1' });
  const wrong = el(doc, 'section', { class: 'in-slips' });
  const more = el(doc, 'section', { class: 'in-facts' });
  const best = el(doc, 'section', { class: 'in-best' });
  const found = el(doc, 'div', { class: 'in-found', hidden: '' }, top, told, table, bench, wrong, best, more);
  root.replaceChildren(form, status, bar, found);

  const button = (text: string, press: () => void, cls = 'button'): HTMLButtonElement => {
    const made = el(doc, 'button', { type: 'button', class: cls }, text);
    made.addEventListener('click', press);
    return made;
  };
  const familyName = (family: string): HTMLElement => el(doc, 'bdi', {}, ar() ? arabicFamily(family) : family);
  /** Won, drawn and lost as one bar, said in words for whoever cannot see it. */
  function meter({ wins, draws, losses, score }: Tally): HTMLElement {
    const part = (kind: string, count: number): HTMLElement[] => (count ? [el(doc, 'i', { class: `rt-${kind}`, style: `flex-grow:${count}` })] : []);
    const words = t(`${wins} won, ${draws} drawn, ${losses} lost`, `فوز ${wins}، تعادل ${draws}، خسارة ${losses}`);
    return el(doc, 'span', { class: 'in-meter', title: words }, el(doc, 'span', { class: 'rt-bar', role: 'img', 'aria-label': words }, ...part('win', wins), ...part('draw', draws), ...part('loss', losses)),
      el(doc, 'strong', { dir: 'ltr' }, percent(score)));
  }

  function drawForm(): void {
    const own = session();
    const source = el(doc, 'select', { 'aria-label': t('Where the games are', 'مكان المباريات') },
      ...([...(own ? ['morphy' as const] : []), ...IMPORT_SITES]).map((id) => el(doc, 'option', { value: id }, id === 'morphy' ? t('My games here', 'مبارياتي هنا') : SITE_NAMES[id])));
    source.value = asked.source === 'morphy' && !own ? IMPORT_SITES[0] : asked.source;
    const name = el(doc, 'input', { dir: 'ltr', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '120', placeholder: t('Username', 'اسم المستخدم'), 'aria-label': t('Username there', 'اسم المستخدم هناك') });
    name.value = asked.source === 'morphy' ? '' : asked.name;
    const most = el(doc, 'select', { 'aria-label': t('How many games', 'عدد المباريات') }, ...AMOUNTS.map((amount) => el(doc, 'option', { value: String(amount) }, t(`Last ${amount} games`, `آخر ${amount} مباراة`))));
    most.value = String(asked.most);
    const show = (): void => { name.hidden = source.value === 'morphy'; name.required = !name.hidden; };
    source.addEventListener('change', show);
    show();
    form.replaceChildren(source, name, most, el(doc, 'button', { type: 'submit', class: 'button primary' }, t('Study my games', 'حلّل مبارياتي')));
    form.onsubmit = (event) => {
      event.preventDefault();
      const from = source.value as GameSource, player = from === 'morphy' ? session()?.handle ?? '' : accountName(name.value);
      if (!player) { status.textContent = t('Write the username only, or paste the profile link.', 'اكتب اسم المستخدم فقط، أو الصق رابط الملف الشخصي.'); name.focus(); return; }
      asked = { source: from, name: player, most: Number(most.value) };
      try { win.localStorage.setItem(ACCOUNT_KEY, JSON.stringify(asked)); } catch { /* typed again next time */ }
      void study();
    };
  }

  async function study(): Promise<void> {
    owner = session()?.userId ?? null;
    studied = true;
    const mine = ++run, alive = (): boolean => !disposed && mine === run;
    games = [];
    engine.want([], 1);
    found.hidden = true;
    bar.hidden = false;
    bar.max = asked.most;
    bar.removeAttribute('value');
    bar.setAttribute('aria-label', t('Games read', 'المباريات المقروءة'));
    status.textContent = t('Asking for the games…', 'جارٍ طلب المباريات…');
    try {
      const [read, table] = await Promise.all([
        readGames(client, asked, session()?.userId ?? null, alive, (count) => {
          if (!alive()) return;
          bar.value = count;
          status.textContent = t(`Read ${count} games…`, `قرأنا ${gamesWord(count, true)}…`);
        }),
        loadOpeningNames(),
      ]);
      if (!alive()) return;
      games = read;
      names = table;
      pace = null;
      allOpenings = false;
      status.textContent = games.length ? '' : asked.source === 'morphy'
        ? t('No finished games here yet. Play one, or read your games from another site.', 'لا مباريات منتهية هنا بعد. العب مباراة، أو اقرأ مبارياتك من موقع آخر.')
        : t('No finished games of ordinary chess there.', 'لا مباريات شطرنج عادية منتهية هناك.');
      found.hidden = !games.length;
      if (games.length) count();
      // Nothing here yet: the next thing to try is another site.
      else if (asked.source === 'morphy') { asked = { source: 'lichess', name: '', most: asked.most }; drawForm(); }
    } catch (error) {
      if (!alive()) return;
      const reason = error instanceof ImportError ? error.reason : (error as { status?: unknown } | null)?.status === 429 ? 'busy' : 'offline';
      status.textContent = reason === 'missing' ? t('There is no account with this name there.', 'لا يوجد حساب بهذا الاسم هناك.')
        : reason === 'busy' ? t('Many requests at once. Try again in a minute.', 'طلبات كثيرة في وقت واحد. حاول مرة أخرى بعد دقيقة.')
        : t('The games did not load. Check your connection and try again.', 'تعذّر تحميل المباريات. تأكّد من اتصالك ثم حاول مرة أخرى.');
    } finally { if (alive()) bar.hidden = true; }
  }

  /** Count what is shown now, for one speed or all, and start again from the first position. */
  function count(): void {
    // Whatever stopped the engine before may be over by now.
    engine.want([], 1);
    looking = '';
    openings = openingsOf(shown(), names);
    candidates = habits(shown()).slice(0, SLIPS_CHECKED);
    slips = null;
    practising = null;
    path = [];
    const [whites, blacks] = [true, false].map((side) => shown().filter((game) => game.white === side).length) as [number, number];
    white = whites >= blacks;
    draw();
    checkSlips();
  }

  function draw(): void {
    drawTop();
    drawTold();
    drawOpenings();
    drawBench();
    drawSlips();
    drawBest();
    drawFacts();
  }

  function drawTop(): void {
    const paces = (Object.keys(PACE_NAMES) as Pace[]).filter((one) => games.some((game) => game.pace === one));
    const tab = (which: Pace | null, text: string): HTMLButtonElement => {
      const made = button(text, () => { pace = which; count(); }, '');
      made.setAttribute('aria-pressed', String(pace === which));
      return made;
    };
    const focused = [...top.querySelectorAll('.watch-tabs button')].indexOf(doc.activeElement!);
    const file = el(doc, 'a', { class: 'button', href: '#', download: `${asked.name}.pgn` }, t('Download the games (PGN)', 'نزّل المباريات (PGN)'));
    file.addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([shown().map(({ pgn }) => pgn.trim()).join('\n\n') + '\n'], { type: 'application/x-chess-pgn' }));
      file.href = url;
      win.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    });
    const all = tally(shown());
    top.replaceChildren(
      el(doc, 'div', { class: 'in-sum' }, el(doc, 'h3', {}, el(doc, 'bdi', {}, asked.name), `: ${gamesWord(all.games, ar())}`), meter(all)),
      ...(paces.length > 1 ? [el(doc, 'div', { class: 'watch-tabs', role: 'group', 'aria-label': t('Speed', 'السرعة') }, tab(null, t('All', 'الكل')), ...paces.map((one) => tab(one, PACE_NAMES[one][ar() ? 1 : 0])))] : []), file);
    if (focused >= 0) (top.querySelectorAll<HTMLElement>('.watch-tabs button')[focused])?.focus();
  }

  /** The few things worth knowing first. */
  function drawTold(): void {
    const card = (kind: 'good' | 'bad' | 'plain', title: (Node | string)[], text: string, ...inside: Node[]): HTMLElement =>
      el(doc, 'li', { class: `in-card is-${kind}` }, el(doc, 'strong', {}, ...title), el(doc, 'p', {}, text), ...inside);
    const side = (one: PlayedOpening): string => (one.white ? t('White', 'الأبيض') : t('Black', 'الأسود'));
    // Unrated games promise nothing: there the player's usual result is all there is to compare with.
    const than = ({ games: met }: PlayedOpening): readonly [string, string] => (met.some(({ rating, opponentRating }) => rating !== null && opponentRating !== null)
      ? ['your rating promises', 'مما يعد به تقييمك'] : ['you usually make', 'مما تجمعه عادةً']);
    const points = (value: number): string => pointsWord(Math.round(Math.abs(value) * 2) / 2, ar());
    const fix = openingToFix(openings), best = bestOpening(openings);
    const cards = [
      ...(fix ? [card('bad', [t('Fix first: ', 'أصلح هذا أولًا: '), familyName(fix.family)],
        t(`With ${side(fix)} you made ${points(fix.against)} fewer than ${than(fix)[0]}, over ${fix.record.games} games.`, `باللون ${side(fix)} جمعت ${points(fix.against)} أقل ${than(fix)[1]}، في ${gamesWord(fix.record.games, true)}.`),
        meter(fix.record), button(t('See where it goes wrong', 'انظر أين تتعثر'), () => explore(fix)))] : []),
      ...(best ? [card('good', [t('Keep playing: ', 'استمر في لعب: '), familyName(best.family)],
        t(`With ${side(best)} you made ${points(best.against)} more than ${than(best)[0]}, over ${best.record.games} games.`, `باللون ${side(best)} جمعت ${points(best.against)} أكثر ${than(best)[1]}، في ${gamesWord(best.record.games, true)}.`), meter(best.record))] : []),
      ...findings(facts(shown())).slice(0, 4).map((finding) => {
        const { title, text } = findingWords(finding, ar());
        return card(finding.record.score < finding.rest.score ? 'bad' : 'good', [title], text, meter(finding.record), meter(finding.rest));
      }),
    ];
    told.replaceChildren(el(doc, 'h3', {}, t('What stands out', 'أهم ما وجدناه')), cards.length ? el(doc, 'ul', { class: 'in-cards' }, ...cards)
      : el(doc, 'p', { class: 'cast-hint' }, t('Nothing differs by more than chance yet. More games would tell more.', 'لا فرق واضح أكبر من الصدفة حتى الآن. مباريات أكثر تكشف أكثر.')));
  }

  function drawOpenings(): void {
    const column = (side: boolean): HTMLElement => {
      const mine = openings.filter((one) => one.white === side);
      return el(doc, 'div', {}, el(doc, 'h4', {}, el(doc, 'i', { class: `watch-side is-${side ? 'w' : 'b'}`, 'aria-hidden': 'true' }), side ? t('With White', 'بالأبيض') : t('With Black', 'بالأسود')),
        el(doc, 'ul', { class: 'in-list' }, ...(allOpenings ? mine : mine.slice(0, SHOWN_OPENINGS)).map((one) => {
          const row = button('', () => explore(one), 'in-row');
          row.append(el(doc, 'span', {}, familyName(one.family), el(doc, 'small', {}, gamesWord(one.record.games, ar()))), meter(one.record));
          return el(doc, 'li', {}, row);
        })));
    };
    const hidden = [true, false].some((side) => openings.filter((one) => one.white === side).length > SHOWN_OPENINGS);
    table.replaceChildren(el(doc, 'h3', {}, t('Your openings', 'افتتاحياتك')), el(doc, 'p', { class: 'cast-hint' }, t('Choose one to walk through your own games in it.', 'اختر واحدًا لتمشي في مبارياتك أنت فيه.')),
      el(doc, 'div', { class: 'in-pair' }, column(true), column(false)),
      ...(hidden && !allOpenings ? [button(t('Show all', 'اعرض الكل'), () => { allOpenings = true; drawOpenings(); })] : []));
  }

  function drawFacts(): void {
    const all = facts(shown());
    more.replaceChildren(...(all.length ? [el(doc, 'h3', {}, t('Your games from other sides', 'مبارياتك من زوايا أخرى')), el(doc, 'div', { class: 'in-pair' }, ...all.map(({ name, groups }) => {
      const words = factWords(name, ar());
      return el(doc, 'div', {}, el(doc, 'h4', {}, words.title), el(doc, 'ul', { class: 'in-list' }, ...groups.map(({ key, record }) =>
        el(doc, 'li', { class: 'in-row' }, el(doc, 'span', {}, words.groups[key] ?? key, el(doc, 'small', {}, gamesWord(record.games, ar()))), meter(record)))));
    }))] : []));
  }

  /** What there is to be proud of, and who is met most. */
  function drawBest(): void {
    const { bestWins, streak, rivals } = milestones(shown());
    const block = (title: string, ...inside: Node[]): HTMLElement => el(doc, 'div', {}, el(doc, 'h4', {}, title), ...inside);
    const day = (game: StudiedGame): string => new Date(game.endedAt).toLocaleDateString(ar() ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const blocks = [
      ...(bestWins.length ? [block(t('Best wins', 'أقوى انتصاراتك'), el(doc, 'ul', { class: 'in-list' }, ...bestWins.map((game) => el(doc, 'li', {}, gameLink(game)))))] : []),
      ...(streak.length > 1 ? [block(t('Longest winning streak', 'أطول سلسلة فوز'), el(doc, 'p', { class: 'in-streak' }, el(doc, 'strong', {}, gamesWord(streak.length, ar())), el(doc, 'small', {}, `${day(streak[0]!)} – ${day(streak.at(-1)!)}`)))] : []),
      ...(rivals.length ? [block(t('Whom you meet most', 'أكثر من تواجهه'), el(doc, 'ul', { class: 'in-list' }, ...rivals.map(({ name, record }) =>
        el(doc, 'li', { class: 'in-row' }, el(doc, 'span', {}, el(doc, 'bdi', {}, name), el(doc, 'small', {}, gamesWord(record.games, ar()))), meter(record)))))] : []),
    ];
    best.replaceChildren(...(blocks.length ? [el(doc, 'h3', {}, t('Your best moments', 'أفضل لحظاتك')), el(doc, 'div', { class: 'in-pair' }, ...blocks)] : []));
  }

  // --- The board ---

  function explore(opening: PlayedOpening): void {
    practising = null;
    white = opening.white;
    path = opening.moves.map(({ uci }) => uci);
    drawBench();
    bench.scrollIntoView({ block: 'start', behavior: win.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    bench.focus({ preventScroll: true });
  }
  const stand = (): Position => path.reduce((at, uci) => at.play(uci), Position.initial());

  let board: ReturnType<typeof mountBoard> | null = null;
  let benchSide = el(doc, 'div');
  function buildBench(): void {
    board?.dispose();
    const boardEl = el(doc, 'section', { id: 'insight-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const feedback = el(doc, 'p', { class: 'error lab-illegal', role: 'status' });
    benchSide = el(doc, 'div', { class: 'in-side' });
    bench.replaceChildren(el(doc, 'h3', {}, lesson.length ? t('Mistakes you repeat', 'أخطاء تكررها') : t('Your games on the board', 'مبارياتك على الرقعة')), el(doc, 'div', { class: 'in-board' }, el(doc, 'div', {}, boardEl, feedback), benchSide));
    board = mountBoard({ boardEl, feedbackEl: feedback }, {
      i18n, onMove: played,
      oracle: { setPosition: () => {}, destinations: (from) => {
        const at = position();
        return at.legalMoves().map((move) => at.toUci(move)).filter((uci) => uci.startsWith(from)).map((uci) => uci.slice(2, 4) as Square);
      } },
    });
  }
  const position = (): Position => (practising && slips ? Position.fromFen(slips[practising.at]!.position + COUNTERS) : stand());

  function played(uci: string): void {
    const at = position(), san = at.toSan(at.legalMoves().find((move) => at.toUci(move) === uci)!);
    if (practising) {
      if (practising.state !== 'asking') return;
      const right = slips![practising.at]!.accepted.includes(uci);
      if (right) { void sounds.play(san); didExercise(win, 'slips', slipId(slips![practising.at]!)); }
      practising = { ...practising, state: right ? 'solved' : 'asking', tried: uci };
      drawBench();
      return;
    }
    void sounds.play(san);
    path = [...path, uci];
    drawBench();
  }

  function drawBench(): void {
    if (!board) buildBench();
    const at = position(), slip = practising && slips ? slips[practising.at]! : null;
    const side = slip ? slip.white : white;
    board!.setOrientation(side ? 'white' : 'black');
    board!.setPosition(at.fen());
    board!.setLastMove(null, null);
    board!.setInputEnabled(!practising || practising.state === 'asking');
    if (slip) drawPractice(slip);
    else drawPath(at);
  }

  function drawPath(at: Position): void {
    const last = path.at(-1);
    if (last) board!.view.showVerdict(last, '', 'var(--last)', false, false);
    board!.view.setReviewSuggestion(null);
    const mine = shown().filter((game) => game.white === white), next = branches(mine, positionKey(at.fen()));
    const name = names(path), here = next.flatMap((branch) => branch.games);
    let walked = Position.initial();
    const steps = path.map((uci, i) => {
      const move = walked.legalMoves().find((one) => walked.toUci(one) === uci)!, san = walked.toSan(move);
      walked = walked.play(uci);
      return button(`${i % 2 ? '' : `${i / 2 + 1}.`}${san}`, () => { path = path.slice(0, i + 1); drawBench(); }, 'lab-move');
    });
    const swap = (to: boolean, text: string): HTMLButtonElement => {
      const made = button(text, () => { white = to; path = []; drawBench(); }, '');
      made.setAttribute('aria-pressed', String(white === to));
      return made;
    };
    const mover = (at.snapshot().turn === 'w') === white;
    const kept = benchSide.contains(doc.activeElement);
    benchSide.replaceChildren(
      el(doc, 'div', { class: 'watch-tabs', role: 'group', 'aria-label': t('Your colour', 'لونك') }, swap(true, t('You as White', 'أنت بالأبيض')), swap(false, t('You as Black', 'أنت بالأسود'))),
      el(doc, 'p', { class: 'in-name' }, ...(name ? [el(doc, 'bdi', { dir: 'ltr' }, name.name)] : [t('Start of the game', 'بداية المباراة')])),
      el(doc, 'div', { class: 'in-path', dir: 'ltr' }, ...steps),
      el(doc, 'div', { class: 'in-back' }, ...(path.length ? [button(t('Back one move', 'ارجع نقلة'), () => { path = path.slice(0, -1); drawBench(); }), button(t('From the start', 'من البداية'), () => { path = []; drawBench(); })] : [])),
      el(doc, 'h4', {}, next.length ? (mover ? t('What you played here', 'ما لعبته أنت هنا') : t('What they answered', 'ما ردّ به خصومك')) : t('None of these games went on from here.', 'لم تكمل أي مباراة من هنا.')),
      el(doc, 'ul', { class: 'in-list' }, ...next.map(({ uci, san, record }) => {
        const row = button('', () => played(uci), 'in-row');
        row.append(el(doc, 'span', {}, el(doc, 'b', { dir: 'ltr' }, san), el(doc, 'small', {}, gamesWord(record.games, ar()))), meter(record));
        row.addEventListener('pointerenter', () => board!.view.setReviewSuggestion(uci));
        row.addEventListener('pointerleave', () => board!.view.setReviewSuggestion(null));
        row.addEventListener('focus', () => board!.view.setReviewSuggestion(uci));
        row.addEventListener('blur', () => board!.view.setReviewSuggestion(null));
        return el(doc, 'li', {}, row);
      })),
      ...(path.length && here.length ? [el(doc, 'h4', {}, t('Latest games from here', 'أحدث المباريات من هنا')), el(doc, 'ul', { class: 'in-list' }, ...here.sort((a, b) => b.endedAt - a.endedAt).slice(0, SHOWN_GAMES).map((game) => el(doc, 'li', {}, gameLink(game))))] : []));
    if (kept) (benchSide.querySelector<HTMLElement>('.in-list button') ?? benchSide.querySelector<HTMLElement>('.in-back button') ?? bench).focus();
  }

  function gameLink(game: StudiedGame): HTMLElement {
    const result = game.score === 1 ? t('Won', 'فزت') : game.score ? t('Drew', 'تعادلت') : t('Lost', 'خسرت');
    const text = [el(doc, 'span', {}, `${result} `, el(doc, 'bdi', { dir: 'ltr' }, `${game.opponent}${game.opponentRating ? ` (${game.opponentRating})` : ''}`)), el(doc, 'small', {}, new Date(game.endedAt).toLocaleDateString(ar() ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' }))];
    if (game.id) return el(doc, 'a', { class: 'in-row', href: `/game/${game.id}`, 'data-route': 'game' }, ...text);
    const made = button('', () => goTo(win, '/analysis', { analysis: { pgn: game.pgn, at: path } }), 'in-row');
    made.append(...text);
    return made;
  }

  // --- Mistakes that come back ---

  const willing = (): boolean => ['idle', 'thinking', 'waiting'].includes(engine.state);
  function checkSlips(): void {
    if (disposed || !games.length || slips) return;
    if (!session() || !candidates.length) { drawSlips(); return; }
    const { ready, questions, checked } = mistakesAmong(candidates, (fen) => engine.answer({ fen: fen + COUNTERS, variant: 'standard' }), names);
    if (questions.length) {
      // The engine tells of every step, and asking again on each would start it over. After a refusal it rests.
      const list = questions.join();
      if (list !== looking && willing()) { looking = list; engine.want(questions.map((fen) => ({ fen: fen + COUNTERS, variant: 'standard' })), LINES); }
    } else {
      slips = ready;
      const fix = openingToFix(openings);
      rememberInsights(win, { at: Date.now(), slips: ready, ...(fix ? { fix: { family: fix.family, white: fix.white, moves: fix.moves.map(({ uci }) => uci) } } : {}) });
    }
    drawSlips(ready, checked);
  }

  function drawSlips(ready: readonly Slip[] = slips ?? [], checked = 0): void {
    const over = slips !== null, stuck = !over && !willing();
    const note = !session() ? t('Sign in and the engine will find the moves you repeat that lose.', 'سجّل الدخول ليكشف لك المحرك النقلات التي تكررها وتضرّك.')
      : stuck ? (engine.state === 'active-game' ? t('The engine waits until your live game is over.', 'ينتظر المحرك حتى تنتهي مباراتك الجارية.') : t('The engine did not answer. Study the games again to retry.', 'لم يستجب المحرك. حلّل المباريات مرة أخرى للمحاولة.'))
      : !candidates.length ? t('No move came back often enough to judge.', 'لم تتكرر نقلة بما يكفي للحكم عليها.')
      : !over ? t(`The engine has looked at ${checked} of ${candidates.length} positions you keep reaching…`, `فحص المحرك ${checked} من ${candidates.length} وضعًا تصل إليه كثيرًا…`)
      : !ready.length ? t('None of the moves you repeat is a mistake. Well done.', 'لا خطأ في النقلات التي تكررها. أحسنت.') : '';
    wrong.replaceChildren(el(doc, 'h3', {}, t('Mistakes you repeat', 'أخطاء تكررها')), ...(note ? [el(doc, 'p', { class: 'cast-hint' }, note)] : []),
      ...(ready.length ? [el(doc, 'ul', { class: 'in-wrong' }, ...ready.map((slip, i) => {
        const card = button('', () => practise(i), 'in-slip');
        // Only a finished list can be practised: until then the numbers still move.
        card.disabled = !over;
        const after = Position.fromFen(slip.position + COUNTERS).play(slip.uci);
        card.append(miniBoard(doc, after.fen(), { lastMove: slip.uci }, !slip.white),
          el(doc, 'strong', {}, t(`You played ${ltr(slip.san)}, better is ${ltr(slip.best)}`, `لعبت ${ltr(slip.san)}، والأفضل ${ltr(slip.best)}`)),
          el(doc, 'small', {}, `${gamesWord(slip.games, ar())}. `, el(doc, 'bdi', { dir: 'ltr' }, slip.line)), meter(slip.record));
        return el(doc, 'li', {}, card);
      }))] : []),
      ...(over && ready.length ? [button(t('Practise the right moves', 'تدرّب على النقلات الصحيحة'), () => practise(0), 'button primary')] : []));
  }

  function practise(at: number): void {
    practising = { at, state: 'asking', tried: '' };
    drawBench();
    bench.scrollIntoView({ block: 'start' });
    bench.focus({ preventScroll: true });
  }
  function drawPractice(slip: Slip): void {
    const { at, state, tried } = practising!, last = at === slips!.length - 1;
    const over = state !== 'asking', move = state === 'solved' ? tried : slip.accepted[0]!;
    if (over) {
      board!.setPosition(position().play(move).fen());
      board!.view.showVerdict(move, 'best', 'var(--accent)', false);
    } else if (tried) board!.view.showVerdict(slip.uci.slice(0, 2).repeat(2), '', 'var(--last)', false, false);
    const text = state === 'solved' ? t('Right. Play this next time.', 'صحيح. العب هذه في المرة القادمة.')
      : state === 'shown' ? t(`The move is ${ltr(slip.best)}.`, `النقلة هي ${ltr(slip.best)}.`)
      : tried === slip.uci ? t(`${ltr(slip.san)} is what you always play. Find a better one.`, `${ltr(slip.san)} هي ما تلعبه دائمًا. ابحث عن أفضل منها.`)
      : tried ? t('Not this one. Try again.', 'ليست هذه. جرّب مرة أخرى.')
      : t(`You reached this ${slip.games} times and played ${ltr(slip.san)}. What is better?`, `وصلت إلى هنا في ${gamesWord(slip.games, true)} ولعبت ${ltr(slip.san)}. ما الأفضل؟`);
    benchSide.replaceChildren(el(doc, 'h4', {}, t(`Mistake ${at + 1} of ${slips!.length}`, `الخطأ ${at + 1} من ${slips!.length}`)), el(doc, 'p', { class: 'in-name', role: 'status' }, text),
      el(doc, 'p', { class: 'in-path', dir: 'ltr' }, slip.line),
      el(doc, 'div', { class: 'in-back' },
        ...(over ? (last ? [] : [button(t('Next', 'التالي'), () => practise(at + 1), 'button primary')]) : [button(t('Show the move', 'اعرض النقلة'), () => { practising = { at, state: 'shown', tried: '' }; didExercise(win, 'slips', slipId(slip)); drawBench(); })]),
        button(over && last ? t('Finish', 'إنهاء') : t('Stop', 'توقّف'), () => { if (lesson.length) { goTo(win, '/training'); return; } practising = null; drawBench(); }, over && last ? 'button primary' : 'button')));
  }

  const signedIn = (): void => {
    if (disposed || lesson.length) return;
    // Another player's games go away with their account, also those still on their way.
    if (studied && asked.source === 'morphy' && owner !== (session()?.userId ?? null)) {
      run++;
      studied = false;
      games = [];
      engine.want([], 1);
      found.hidden = bar.hidden = true;
      status.textContent = '';
    }
    drawForm();
    checkSlips();
    // The games of this site need no question: whoever is signed in sees theirs at once.
    if (!studied && asked.source === 'morphy' && session()) { asked = { ...asked, name: session()!.handle }; void study(); }
  };
  drawForm();
  if (lesson.length) {
    form.hidden = true;
    found.replaceChildren(bench);
    found.hidden = false;
    slips = lesson;
    practising = { at: 0, state: 'asking', tried: '' };
    drawBench();
  }
  void restored.then(signedIn, signedIn);
  const offLocale = i18n.onLocaleChange(() => {
    drawForm();
    status.textContent = '';
    if (lesson.length) { buildBench(); drawBench(); return; }
    if (!games.length) return;
    buildBench();
    draw();
    checkSlips();
  });
  return {
    onSessionChange: signedIn,
    dispose(): void {
      disposed = true;
      engine.dispose();
      sounds.close();
      offLocale();
      board?.dispose();
      root.replaceChildren();
    },
  };
}
