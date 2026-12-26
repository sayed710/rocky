import type { GambitClient } from '../api/client.js';
import type { BroadcastGame, BroadcastMoveKinds, BroadcastRoundPage, GameReviewClassification } from '../api/models.js';
import type { Square } from '../core/board.js';
import type { I18nManager } from '../i18n/manager.js';
import { GRADE_COLORS, gradeMark, NEUTRAL_GRADE } from '../ui/grade-mark.js';
import { evaluationOf } from './analysis-format.js';
import { moveTable } from './analysis-moves.js';
import { mountBoard } from './board.js';
import { broadcastPath, followRound, statusOf } from './broadcast-api.js';
import { castClock, clockNow } from './broadcast-boards.js';
import { broadcastWords } from './broadcast-words.js';
import { el } from './dom.js';
import { mountEvalBar, type Evaluation } from './eval-bar.js';
import { gameReviewAnnotation, gradeLabel } from './game-review-annotation.js';
import { GUESS_LINES, GUESS_POINTS, judgeGuess } from './guess-moves.js';
import { moveAudio } from './move-sounds.js';
import { lineEnd, moveNumber, parsePgn, pathTo, type MoveNode, type ParsedGame } from './move-tree.js';
import { positionEngine } from './position-engine.js';
import { onReviewPreferences, reviewPreferences, setReviewPreferences } from './review-preferences.js';
import { goTo } from './router.js';
import { onStepKeys } from './step-keys.js';

export interface BroadcastGameOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly client: GambitClient;
  readonly i18n: I18nManager;
  readonly roundId: string;
  readonly gameId: string;
  readonly restored: Promise<unknown>;
  readonly session: () => unknown;
}

type GuessSide = 'both' | 'w' | 'b';
interface Guessing {
  side: GuessSide;
  /** A move foretold before it was played. */
  foretold: string | null;
  /** A guess that is not the move played, until the engine has said how good it is. */
  checking: string | null;
  asked: number;
  points: number;
  exact: number;
  /** What was said about the last guess, in the language of the page. */
  said: () => string;
}

/** The moves of the side that is not guessed play themselves after this long. */
const REPLY_MS = 600;
/** While moves are still being judged the page asks again after this long; after a trouble, later. */
const JUDGING_MS = 3000;
const JUDGE_AGAIN_MS = 15_000;
const READ_AGAIN_MS = 5000;
/** A guess waits this long for the engine; without it only the move itself earns points. */
const CHECK_MS = 6000;
const ltr = (text: string): string => `\u2066${text}\u2069`;

/** One broadcast game: followed live, stepped through, or guessed move by move. */
export function mountBroadcastGame({ doc, root: page, client, i18n, roundId, gameId, restored, session }: BroadcastGameOptions) {
  const win = doc.defaultView!;
  const sounds = moveAudio(win);
  const words = broadcastWords(doc, i18n), { t } = words;
  let round: BroadcastRoundPage | null = null;
  let game: BroadcastGame | null = null;
  let heardAt = 0;
  let parsed: ParsedGame = parsePgn('');
  let node: MoveNode = parsed.root;
  let trouble: unknown = null;
  /** The position and result the moves on the page were read for. */
  let readFor = '';
  let reading = false;
  /** Why the moves could not be read. */
  let unread: unknown = null;
  let readTimer = 0;
  let guessing: Guessing | null = null;
  let timer = 0;
  /** What kind of move each one was, as far as the server has judged them. */
  let judged: BroadcastMoveKinds['kinds'] = [];
  let judging: 'asking' | 'failed' | 'none' | null = null;
  let judgeTimer = 0;
  let disposed = false;
  let draw = (): void => {};
  let tearDown = (): void => {};

  const engine = positionEngine((body) => client.analysis.analyse(body), () => {
    if (guessing?.checking && (engine.answer(question(node)) || engineFailed())) score(guessing.checking);
    else draw();
  });
  const question = (at: MoveNode) => ({ fen: at.fen, variant: at.position.variant });
  const tip = (): MoveNode => lineEnd(parsed.root);
  const live = (): boolean => game !== null && !game.over;
  const isOver = (at: MoveNode): boolean => at.position.status().over;

  const asksEngine = (): boolean => reviewPreferences(doc).engine && !!session() && !isOver(node);
  const engineFailed = (): boolean => !['idle', 'thinking', 'waiting'].includes(engine.state);
  function look(): void {
    engine.want(asksEngine() ? [question(node)] : [], guessing ? GUESS_LINES : 1);
  }
  function go(to: MoveNode, sound = true): void {
    if (to !== node && sound && to.san) void sounds.play(to.san);
    node = to;
    trouble = null;
    draw();
    look();
  }

  // --- What was played ---

  async function readMoves(): Promise<void> {
    win.clearTimeout(readTimer);
    if (disposed || !game || reading) return;
    const wanted = `${game.fen} ${game.result} ${game.over}`;
    if (wanted === readFor) return;
    reading = true;
    try {
      const next = parsePgn((await client.broadcasts.moves(roundId, gameId)).pgn);
      if (disposed) return;
      readFor = wanted;
      unread = null;
      take(next);
    } catch (error) {
      if (disposed) return;
      unread = error;
      draw();
    } finally { reading = false; }
    // A finished round is not asked about again, and one that goes on may have a newer move than the one just read.
    if (unread) readTimer = win.setTimeout(() => void readMoves(), READ_AGAIN_MS);
    else void readMoves();
  }
  /** The game as it stands now. Whoever stood on the last move stays on the last move; others stay where they are. */
  function take(next: ParsedGame): void {
    const first = !parsed.root.children.length, following = node === tip() && !guessing;
    const before = node.ply, path = pathTo(node).map(({ uci }) => uci);
    // A move the arbiter took back takes its kind with it.
    let same = 0;
    for (let a = parsed.root.children[0], b = next.root.children[0]; a && a.uci === b?.uci; a = a.children[0], b = b.children[0]) same++;
    judged = judged.slice(0, same);
    parsed = next;
    let at = next.root;
    for (const uci of path) {
      if (at.children[0]?.uci !== uci) break;
      at = at.children[0];
    }
    if (guessing) {
      node = at;
      const { foretold, checking } = guessing;
      if (checking && node.children[0]) draw();
      else if (foretold && node.children[0]) settle(foretold);
      else ask();
    } else {
      node = following ? tip() : at;
      if (following && !first && node.ply > before) void sounds.play(node.san);
      draw();
      look();
    }
    void judge();
  }

  // --- What kind of move each one was ---

  /** Ask for the kinds until every move on the page has one. The server judges a game once, for everybody who follows it. */
  async function judge(): Promise<void> {
    win.clearTimeout(judgeTimer);
    if (disposed || judging === 'asking' || !reviewPreferences(doc).kinds || judged.length >= tip().ply || judging === 'none') return;
    if (doc.visibilityState === 'hidden') { judgeTimer = win.setTimeout(() => void judge(), JUDGING_MS); return; }
    judging = 'asking';
    const about = parsed;
    try {
      const { kinds } = await client.broadcasts.kinds(roundId, gameId);
      if (disposed) return;
      judging = null;
      // Asked before the arbiter took a move back: these may be the kinds of moves that are gone.
      if (about !== parsed) { void judge(); return; }
      if (kinds.length !== judged.length || kinds.some(({ kind }, i) => kind !== judged[i]!.kind)) judged = kinds;
    } catch (error) {
      if (disposed) return;
      judging = statusOf(error) === 404 ? 'none' : 'failed';
    }
    draw();
    judgeTimer = win.setTimeout(() => void judge(), judging === 'failed' ? JUDGE_AGAIN_MS : JUDGING_MS);
  }
  const kindOf = (at: MoveNode): GameReviewClassification | undefined => (reviewPreferences(doc).kinds && !guessing && at.ply ? judged[at.ply - 1]?.kind : undefined);
  const kindName = (kind: GameReviewClassification): string => gradeLabel(i18n, gameReviewAnnotation(kind).label);

  // --- Guess the moves ---

  function startGuessing(): void {
    const { result } = game ?? {};
    // The winner's moves teach most. A game still played, or a draw, asks for both sides.
    guessing = { side: result === '1-0' ? 'w' : result === '0-1' ? 'b' : 'both', foretold: null, checking: null, asked: 0, points: 0, exact: 0, said: () => '' };
    // At the end of a finished game there is nothing left to guess.
    if (!live() && !node.children.length) node = parsed.root;
    ask();
  }
  function stopGuessing(): void {
    win.clearTimeout(timer);
    guessing = null;
    draw();
    look();
  }
  const mine = (): boolean => !!guessing && !guessing.checking && !isOver(node) && (guessing.side === 'both' || guessing.side === node.position.turn) && (node.children.length > 0 || live());
  /** The other side's moves play by themselves; the guesser is asked for the rest. */
  function ask(): void {
    win.clearTimeout(timer);
    guessing!.checking = null;
    draw();
    look();
    const next = node.children[0];
    if (!mine() && next) timer = win.setTimeout(() => { void sounds.play(next.san); node = next; ask(); }, REPLY_MS);
  }
  function guess(uci: string): void {
    if (!guessing || !mine()) return;
    if (node.children[0]) { settle(uci); return; }
    guessing.foretold = uci;
    draw();
  }
  function sanOf(at: MoveNode, uci: string): string {
    const move = at.position.legalMoves().find((one) => at.position.toUci(one) === uci);
    return move ? at.position.toSan(move) : uci;
  }
  /** `uci` empty: the guesser asked to see the move. */
  function settle(uci: string): void {
    if (!uci || uci === node.children[0]!.uci || !asksEngine() || engineFailed() || engine.answer(question(node))) { score(uci); return; }
    guessing!.foretold = null;
    guessing!.checking = uci;
    win.clearTimeout(timer);
    timer = win.setTimeout(() => score(uci), CHECK_MS);
    draw();
  }
  function score(uci: string): void {
    const played = node.children[0]!, tried = uci && ltr(sanOf(node, uci)), real = ltr(played.san);
    const verdict = judgeGuess(uci, played.uci, engine.answer(question(node)));
    const { white, black } = game!, who = (node.position.turn === 'w' ? white : black).name.split(',')[0]!;
    guessing!.asked++;
    guessing!.foretold = null;
    guessing!.points += GUESS_POINTS[verdict];
    if (verdict === 'same') guessing!.exact++;
    guessing!.said = () => (!uci ? t(`${who} played ${real}.`, `لعب ${who} ${real}.`)
      : verdict === 'same' ? t(`${real}: exactly what ${who} played.`, `${real}: هذه نقلة ${who} بالضبط.`)
      : verdict === 'as-good' ? t(`${tried} is as strong as the move ${who} played, ${real}.`, `${tried} لا تقل قوة عن نقلة ${who}، وهي ${real}.`)
      : t(`You guessed ${tried}. ${who} played ${real}.`, `توقّعت ${tried}، ولعب ${who} ${real}.`));
    void sounds.play(played.san);
    node = played;
    ask();
  }

  function build(): void {
    const button = (text: string, name: string, run: () => void, cls = 'button'): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button', class: cls, title: name, 'aria-label': name }, text);
      made.addEventListener('click', run);
      return made;
    };
    const boardEl = el(doc, 'section', { id: 'cast-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const feedback = el(doc, 'p', { class: 'error lab-illegal', role: 'status' });
    const back = el(doc, 'a', { href: broadcastPath(roundId), 'data-route': 'broadcast' }, t('All boards', 'كل الرقع'));
    const heading = el(doc, 'h1', { id: 'broadcast-game-title', class: 'sr-only' }, t('Tournament game', 'مباراة بطولة'));
    const seats = el(doc, 'div', { class: 'cast-seats' });
    const title = el(doc, 'strong'), badge = el(doc, 'span', { class: 'rg-badge', hidden: '' });
    const said = el(doc, 'p', { role: 'status' });
    const bubble = el(doc, 'div', { class: 'rg-coach learn-said' }, el(doc, 'div', { class: 'rg-head' }, badge, title), said);
    const total = el(doc, 'p', { class: 'cast-score' });
    const side = el(doc, 'select', { 'aria-label': t('Whose moves to guess', 'نقلات من تتوقّع') },
      ...([['both', t('Both sides', 'اللاعبَين')], ['w', t('White’s moves', 'نقلات الأبيض')], ['b', t('Black’s moves', 'نقلات الأسود')]] as const).map(([value, name]) => el(doc, 'option', { value }, name)));
    side.addEventListener('change', () => { if (guessing) { guessing.side = side.value as GuessSide; guessing.foretold = null; ask(); } });
    const play = button(t('Guess the moves', 'توقّع النقلات'), t('Guess the moves before you see them', 'توقّع النقلات قبل أن تراها'), startGuessing, 'button primary');
    const show = button(t('Show the move', 'اعرض النقلة'), t('Show the move', 'اعرض النقلة'), () => { if (mine() && node.children[0]) settle(''); });
    const stop = button(t('Stop guessing', 'أوقف التوقّع'), t('Stop guessing', 'أوقف التوقّع'), stopGuessing);
    const analyse = button(t('Analyse', 'حلّلها'), t('Open on the analysis board', 'افتحها على رقعة التحليل'), () =>
      void client.broadcasts.moves(roundId, gameId).then(({ pgn }) => { if (!disposed) goTo(win, '/analysis', { analysis: { pgn, at: pathTo(node).map(({ uci }) => uci) } }); }, (error) => { trouble = error; draw(); }));
    const kinds = button('', t('Show what kind of move each one was, on the piece that made it', 'اعرض نوع كل نقلة على القطعة التي لعبتها'), () => {
      setReviewPreferences(doc, { kinds: !reviewPreferences(doc).kinds });
      if (judging !== 'asking') judging = null;
      void judge();
    });
    kinds.replaceChildren(gradeMark(doc, 'brilliant'), t('Move kinds', 'نوع النقلات'));
    const actions = el(doc, 'div', { class: 'rg-actions cast-actions' }, kinds, play, show, stop, side, analyse);
    const moves = el(doc, 'div', { class: 'lab-moves', role: 'group', 'aria-label': t('Moves', 'النقلات') });
    const first = button('⇤', t('Start', 'البداية'), () => go(parsed.root, false));
    const previous = button('‹', t('Previous move', 'النقلة السابقة'), () => { if (node.parent) go(node.parent, false); });
    const next = button('›', t('Next move', 'النقلة التالية'), () => { if (node.children[0]) go(node.children[0]); });
    const last = button('⇥', t('Last move', 'آخر نقلة'), () => go(tip()));
    let flipped = false;
    const flip = button('⇅', t('Flip board', 'اقلب الرقعة'), () => { flipped = !flipped; draw(); });
    const nav = el(doc, 'div', { class: 'rg-nav', dir: 'ltr', role: 'group', 'aria-label': t('Step through the moves', 'التنقل بين النقلات') }, first, previous, next, last, flip);
    const others = el(doc, 'select', { class: 'cast-others', 'aria-label': t('Other boards', 'الرقع الأخرى'), dir: 'auto' });
    others.addEventListener('change', () => goTo(win, broadcastPath(roundId, others.value)));
    const aside = el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Game', 'المباراة') },
      el(doc, 'p', { class: 'endgame-place' }, back), others, seats, bubble, total, actions, moves, nav);
    page.replaceChildren(heading, boardEl, feedback, aside);

    const board = mountBoard({ boardEl, feedbackEl: feedback }, {
      i18n, onMove: guess,
      oracle: { setPosition: () => {}, destinations: (from) => node.position.legalMoves().map((move) => node.position.toUci(move))
        .filter((uci) => uci.startsWith(from)).map((uci) => uci.slice(2, 4) as Square) },
    });
    const bar = mountEvalBar(doc, boardEl, t('Evaluation', 'التقييم'));

    /** Clocks: running at the last move, and as they stood at an earlier one. */
    const clocks = { w: el(doc, 'span', { class: 'watch-clock', dir: 'ltr' }), b: el(doc, 'span', { class: 'watch-clock', dir: 'ltr' }) };
    function drawClocks(): void {
      const atTip = !node.children.length, turn = node.position.turn;
      for (const each of ['w', 'b'] as const) {
        const moved = turn === each ? node.parent : node;
        const left = !game ? null : atTip && live() ? clockNow(game, each, win.performance.now() - heardAt) : moved?.clock === undefined ? null : moved.clock * 1000;
        const say = left === null ? '' : castClock(left);
        if (clocks[each].textContent !== say) clocks[each].textContent = say;
        clocks[each].classList.toggle('is-running', atTip && live() && turn === each && node.ply > 0);
      }
    }
    const ticking = win.setInterval(drawClocks, 1000);

    /** How long the move on the board took. */
    function thought(): string {
      const { spent } = node;
      return spent ? t(`Took ${ltr(castClock(spent * 1000))}.`, `استغرقت ${ltr(castClock(spent * 1000))}.`) : '';
    }
    const resultText = (): string => {
      const { result } = game!;
      if (!result) return t('The boards were switched off before a result was written.', 'أُطفئت الرقع قبل كتابة النتيجة.');
      if (result === '1/2-1/2') return t('The game was drawn.', 'انتهت المباراة بالتعادل.');
      const { name } = result === '1-0' ? game!.white : game!.black;
      return t(`${name} won.`, `فاز ${name}.`);
    };
    function sentence(): string {
      if (!game) return trouble ? words.trouble(trouble) : round ? t('This game is not in this round.', 'هذه المباراة ليست في هذه الجولة.') : t('Loading…', 'جارٍ التحميل…');
      if (guessing) {
        if (!node.children.length && !live()) {
          const { asked, points, exact } = guessing;
          return `${guessing.said()} ${asked ? t(`Finished: ${points} of ${asked * GUESS_POINTS.same} points, ${exact} moves exactly right.`, `انتهت: ${points} من ${asked * GUESS_POINTS.same} نقطة، و${exact} نقلة مطابقة تمامًا.`) : ''} ${resultText()}`.trim();
        }
        if (guessing.checking) return t(`Checking ${ltr(sanOf(node, guessing.checking))}…`, `نتحقق من ${ltr(sanOf(node, guessing.checking))}…`);
        if (guessing.foretold) return t(`You foretell ${ltr(sanOf(node, guessing.foretold))}. Waiting for the move; you may still change your mind.`, `توقّعك ${ltr(sanOf(node, guessing.foretold))}. ننتظر النقلة، ويمكنك تغيير رأيك.`);
        if (!mine()) return `${guessing.said()} ${node.children.length ? '' : t('Waiting for the other side.', 'ننتظر الطرف الآخر.')}`.trim();
        const turn = node.position.turn === 'w' ? t('What does White play?', 'ماذا يلعب الأبيض؟') : t('What does Black play?', 'ماذا يلعب الأسود؟');
        return `${guessing.said()} ${turn}`.trim();
      }
      const wrong = trouble ?? unread;
      const behind = tip().ply - node.ply;
      const state = wrong ? words.trouble(wrong) : !live() ? (behind ? '' : resultText()) : !tip().ply ? t('The game has not started yet.', 'لم تبدأ المباراة بعد.')
        : behind ? t('The game has gone on. Press ⇥ for the last move.', 'المباراة تقدّمت. اضغط ⇥ لآخر نقلة.') : t('This is the last move. The next one appears by itself.', 'هذه آخر نقلة. ستظهر التالية وحدها.');
      const waiting = !reviewPreferences(doc).kinds || !node.ply || judged[node.ply - 1] ? ''
        : judging === 'failed' || judging === 'none' ? t('The kind of this move is not known now.', 'نوع هذه النقلة غير معروف الآن.') : t('Judging this move…', 'جارٍ تقييم هذه النقلة…');
      return [thought(), waiting, state].filter(Boolean).join(' ');
    }

    let painted: MoveNode | null = null, marked: string | undefined;
    function paint(): void {
      const kind = kindOf(node);
      if (painted !== node) {
        board.setPosition(node.fen);
        board.setLastMove(null, null);
      }
      // A kind that comes later is only added; the piece does not slide again.
      if (node.uci && (painted !== node || marked !== kind)) board.view.showVerdict(node.uci, kind ?? '', kind ? GRADE_COLORS[kind] ?? NEUTRAL_GRADE : 'var(--last)', node.san.startsWith('O-O'), painted !== null && painted !== node);
      painted = node;
      marked = kind;
      const { engine: on, arrows } = reviewPreferences(doc);
      board.view.setReviewSuggestion(guessing ? guessing.foretold : on && arrows ? engine.answer(question(node))?.lines[0]?.moves[0] ?? null : null);
    }
    function evaluation(): Evaluation | null {
      const { bar: shown, engine: on } = reviewPreferences(doc);
      const served = node.ply ? judged[node.ply - 1]?.evaluation : null;
      const told = engine.answer(question(node))?.lines[0]?.evaluation
        ?? (served ? { type: served.kind, value: node.position.turn === 'w' ? served.value : -served.value } : null);
      if (guessing || !shown || !on || (!session() && !told)) return null;
      const status = node.position.status();
      if (status.over) {
        const winner = 'winner' in status ? status.winner : null;
        return winner ? { score: winner === 'w' ? 1 : -1, text: winner === 'w' ? '1-0' : '0-1' } : { score: 0, text: '½-½' };
      }
      return told ? evaluationOf(told, node.fen) : { score: 0, text: '…' };
    }

    let listed = '', seated = '', written: unknown[] = [];
    draw = () => {
      board.setOrientation(flipped ? 'black' : 'white');
      board.setInputEnabled(mine());
      if (round) {
        const place = [round.event.name, words.round(round.round.number)];
        if (back.childElementCount !== 2 || back.textContent !== place.join(' · ')) back.replaceChildren(el(doc, 'bdi', {}, place[0]!), ' · ', el(doc, 'bdi', {}, place[1]!));
        const names = round.games.map(({ id, white, black, result }) => ({ id, text: `${white.name} – ${black.name}${result ? ` · ${result.replaceAll('1/2', '½')}` : ''}` }));
        const key = JSON.stringify(names);
        if (key !== listed) {
          listed = key;
          others.replaceChildren(...names.map(({ id, text }) => el(doc, 'option', { value: id }, text)));
          others.value = gameId;
        }
      }
      others.hidden = !round || round.games.length < 2;
      if (game) {
        heading.textContent = `${game.white.name} – ${game.black.name}`;
        const key = JSON.stringify([game.white.name, game.black.name, game.result, flipped, !!guessing]);
        if (key !== seated) {
          seated = key;
          const row = (each: 'w' | 'b'): HTMLElement => el(doc, 'div', { class: `watch-seat${game!.result === (each === 'w' ? '1-0' : '0-1') && !guessing ? ' is-winner' : ''}` },
            el(doc, 'i', { class: `watch-side is-${each}`, 'aria-hidden': 'true' }), ...words.player(each === 'w' ? game!.white : game!.black), clocks[each]);
          seats.replaceChildren(...(flipped ? [row('w'), row('b')] : [row('b'), row('w')]));
        }
      }
      drawClocks();
      const kind = kindOf(node);
      badge.hidden = !kind;
      badge.replaceChildren(...(kind ? [gradeMark(doc, kind)] : []));
      title.textContent = guessing ? t('Guess the move', 'توقّع النقلة') : node.parent ? ltr(moveNumber(node, true) + node.san) + (kind ? ` · ${kindName(kind)}` : '') : t('Start of the game', 'بداية المباراة');
      const say = sentence();
      if (said.textContent !== say) said.textContent = say;
      total.hidden = !guessing?.asked;
      if (guessing) total.textContent = t(`${guessing.points} of ${guessing.asked * GUESS_POINTS.same} points`, `${guessing.points} من ${guessing.asked * GUESS_POINTS.same} نقطة`);
      play.hidden = guessing !== null || !game || (!tip().ply && !live());
      stop.hidden = side.hidden = show.hidden = !guessing;
      side.value = guessing?.side ?? 'both';
      show.disabled = !mine() || !node.children.length;
      analyse.hidden = kinds.hidden = guessing !== null || !tip().ply;
      kinds.setAttribute('aria-pressed', String(reviewPreferences(doc).kinds));
      nav.hidden = guessing !== null;
      first.disabled = previous.disabled = !node.parent;
      next.disabled = last.disabled = !node.children.length;
      last.classList.toggle('primary', live() && node.children.length > 0);
      const now = [parsed, node, guessing !== null, reviewPreferences(doc).kinds && judged];
      if (now.some((value, i) => value !== written[i])) {
        written = now;
        moves.replaceChildren(...moveTable(doc, parsed.root, node, kindOf, (at) => { if (!guessing) go(at); }, guessing ? node : undefined));
        const current = moves.querySelector<HTMLElement>('[aria-current]');
        if (current) moves.scrollTop += current.getBoundingClientRect().top - moves.getBoundingClientRect().top - moves.clientHeight / 2;
      }
      paint();
      bar.set(evaluation());
    };
    tearDown = () => { win.clearInterval(ticking); bar.dispose(); board.dispose(); };
    draw();
  }

  build();
  const stopRound = followRound(win, client.broadcasts, roundId, (heard) => {
    round = heard;
    game = heard.games.find(({ id }) => id === gameId) ?? null;
    heardAt = win.performance.now();
    trouble = null;
    draw();
    void readMoves();
  }, (error) => { trouble = error; draw(); });
  const offKeys = onStepKeys(doc, (key) => {
    const to = guessing ? undefined : { ArrowRight: node.children[0], ArrowLeft: node.parent, Home: parsed.root, End: tip() }[key];
    if (to) go(to, key === 'ArrowRight' || key === 'End');
    return to !== undefined;
  });
  const offLocale = i18n.onLocaleChange(() => { tearDown(); build(); });
  const offPreferences = onReviewPreferences(doc, () => { draw(); look(); void judge(); });
  const signedIn = (): void => { if (!disposed) { draw(); look(); } };
  void restored.then(signedIn, signedIn);
  return {
    onSessionChange: signedIn,
    dispose(): void {
      disposed = true;
      win.clearTimeout(timer);
      win.clearTimeout(judgeTimer);
      win.clearTimeout(readTimer);
      stopRound();
      sounds.close();
      engine.dispose();
      offKeys();
      offLocale();
      offPreferences();
      tearDown();
      page.replaceChildren();
    },
  };
}
