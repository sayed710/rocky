import { Position } from '@chess-platform/core';
import type { Square } from '../core/board.js';
import type { I18nManager } from '../i18n/manager.js';
import { GRADE_COLORS, gradeMark } from '../ui/grade-mark.js';
import { mountBoard } from './board.js';
import { el } from './dom.js';
import { ENDGAME_GROUPS, ENDGAMES, type Endgame } from './endgame-catalog.js';
import { goalText } from './endgame-list.js';
import { after, clearlyWon, keeps, otherSideMove, placement } from './endgame-play.js';
import { rememberSolved } from './practice-progress.js';
import { moveAudio } from './move-sounds.js';
import { lineSteps, type LineStep } from './review-tactics.js';
import { legalTargets } from './review-walk.js';
import { analysisPath } from './router.js';
import { askTablebase, type TableAnswer, type TableMove } from './tablebase.js';

export interface EndgameTrainerOptions {
  readonly doc: Document;
  readonly root: HTMLElement;
  readonly i18n: I18nManager;
  readonly endgame: Endgame;
}

type State = 'thinking' | 'failed' | 'asking' | 'slipped' | 'done';

/** The other side answers no faster than this. */
const REPLY_MS = 450;
/** A slower answer than this is explained. */
const SLOW_MS = 1500;
/** A draw held for this many moves is held. */
const HELD = 12;

/** One endgame, played against the tablebase until it is won or held. */
export function mountEndgameTrainer({ doc, root: page, i18n, endgame }: EndgameTrainerOptions) {
  const win = doc.defaultView!;
  const sounds = moveAudio(win);
  const side = endgame.fen.split(' ')[1] as 'w' | 'b';
  let state: State = 'thinking';
  /** Every move played so far, the player's first. */
  let line: readonly LineStep[] = [];
  /** The move of `line` on the board; the latest unless an earlier one was chosen at the end. */
  let shown = 0;
  /** The tablebase on the position in which the player is to move. */
  let table: TableAnswer | null = null;
  let hinted = false;
  /** A hint or a move asked for before the tablebase had answered. */
  let wanted: (() => void) | null = null;
  let slow = false;
  let clean = true;
  /** Put together when shown, so that it follows the language of the page. */
  let message = (): string => '';
  /** Counts the turns, so that a reply that comes too late is dropped. */
  let turn = 0;
  let disposed = false;
  let draw = (): void => {};
  let tearDown = (): void => {};

  const ar = (): boolean => i18n.locale === 'ar';
  const t = (en: string, arabic: string): string => (ar() ? arabic : en);
  const ltr = (text: string): string => `\u2066${text}\u2069`;
  const position = (): string => line.at(-1)?.fen ?? endgame.fen;
  const myMoves = (): number => Math.ceil(line.length / 2);

  /** Ask the tablebase, and go on only if nothing else happened meanwhile. */
  async function step(work: () => Promise<void>): Promise<void> {
    const mine = ++turn;
    state = 'thinking';
    slow = false;
    draw();
    win.setTimeout(() => {
      if (late(mine) || state !== 'thinking') return;
      slow = true;
      draw();
    }, SLOW_MS);
    try {
      await work();
    } catch {
      if (late(mine)) return;
      state = 'failed';
      wanted = null;
      draw();
    }
  }
  const late = (mine: number): boolean => disposed || mine !== turn;

  function restart(): void {
    line = [];
    shown = 0;
    wanted = null;
    clean = true;
    message = () => '';
    void myTurn();
  }

  function myTurn(): Promise<void> {
    return step(async () => {
      const mine = turn, answer = await askTablebase(position());
      if (late(mine)) return;
      table = answer;
      hinted = false;
      state = 'asking';
      const ask = wanted;
      wanted = null;
      if (endgame.goal === 'win' && clearlyWon(position(), endgame.fen, side)) finish();
      else if (ask) ask();
      else draw();
    });
  }

  function theirTurn(): Promise<void> {
    return step(async () => {
      const mine = turn, fen = position(), rest = new Promise((done) => { win.setTimeout(done, REPLY_MS); });
      const seen = new Set([endgame.fen, ...line.map((made) => made.fen)].map(placement));
      const reply = await otherSideMove(fen, await askTablebase(fen), seen, askTablebase);
      // The next answer comes before the move is shown, so that the player can reply at once.
      const next = after(Position.fromFen(fen), reply.uci), over = next.status().over;
      if (!over) await askTablebase(next.fen());
      await rest;
      if (late(mine)) return;
      add(reply.uci);
      if (over) finish();
      else await myTurn();
    });
  }

  function add(uci: string): void {
    const [made] = lineSteps(position(), [uci], 1);
    line = [...line, made!];
    shown = line.length;
    void sounds.play(made!.san);
  }

  function play(uci: string): void {
    const played = table?.moves.find((move) => move.uci === uci);
    if (state !== 'asking' || !played) return;
    const before = table!, best = before.moves[0]!;
    add(uci);
    if (!keeps(endgame.goal, played.outcome)) {
      void slip(played);
      return;
    }
    message = () => praise(before, played, best);
    const status = Position.fromFen(position()).status();
    if (status.over || (endgame.goal === 'draw' && myMoves() >= HELD)) finish();
    else void theirTurn();
  }

  function praise(before: TableAnswer, played: TableMove, best: TableMove): string {
    if (endgame.goal === 'draw') return t(`${ltr(played.san)} holds.`, `${ltr(played.san)} تحفظ التعادل.`);
    if (!played.mate || !best.mate || !before.mate) return t(`${ltr(played.san)} keeps the win.`, `${ltr(played.san)} تحفظ الفوز.`);
    return played.mate <= best.mate ? t(`${ltr(played.san)} is best: mate in ${played.mate}.`, `${ltr(played.san)} هي الأفضل: مات في ${played.mate}.`)
      : t(`${ltr(played.san)} still wins, in ${played.mate} moves. ${ltr(best.san)} was quicker: ${best.mate}.`, `${ltr(played.san)} ما زالت تفوز، في ${played.mate} نقلة. ${ltr(best.san)} كانت أسرع: ${best.mate}.`);
  }

  /** The move gave the goal away. Say so, with the answer to it, and let it be taken back. */
  async function slip(played: TableMove): Promise<void> {
    const mine = ++turn, fen = position();
    clean = false;
    state = 'slipped';
    const status = Position.fromFen(fen).status();
    const lost = (): string => played.outcome === 'loss' ? t(`${ltr(played.san)} loses.`, `${ltr(played.san)} تخسر.`)
      : status.over ? status.reason === 'stalemate' ? t(`${ltr(played.san)} is stalemate, so only a draw.`, `${ltr(played.san)} خنق، فهي تعادل فقط.`)
        : t(`${ltr(played.san)} is a draw.`, `${ltr(played.san)} تعادل.`)
        : t(`${ltr(played.san)} lets the win slip: it is a draw now.`, `${ltr(played.san)} تضيّع الفوز، وأصبحت تعادلًا.`);
    message = lost;
    draw();
    if (status.over) return;
    try {
      const reply = (await askTablebase(fen)).moves[0];
      if (late(mine) || !reply) return;
      message = () => `${lost()} ${t(`The answer is ${ltr(reply.san)}.`, `الرد هو ${ltr(reply.san)}.`)}`;
      draw();
    } catch { /* The verdict stands without the answer. */ }
  }

  function takeBack(): void {
    turn++;
    line = line.slice(0, -1);
    shown = line.length;
    hinted = false;
    message = () => '';
    state = 'asking';
    draw();
  }

  function hint(): void {
    if (state === 'thinking') wanted = hint;
    if (state !== 'asking') return;
    hinted = true;
    clean = false;
    message = () => '';
    draw();
  }
  function reveal(): void {
    if (state === 'thinking') wanted = reveal;
    if (state !== 'asking') return;
    clean = false;
    play(table!.moves[0]!.uci);
  }

  function finish(): void {
    turn++;
    state = 'done';
    rememberSolved(win, 'endgames', endgame.id, clean ? 2 : 1);
    draw();
  }

  function build(): void {
    const button = (text: string, run: () => void, cls = 'button'): HTMLButtonElement => {
      const made = el(doc, 'button', { type: 'button', class: cls }, text);
      made.addEventListener('click', run);
      return made;
    };
    const word = (words: readonly [string, string]): string => words[ar() ? 1 : 0];
    const boardEl = el(doc, 'section', { id: 'endgame-board', 'aria-label': t('Chess board', 'رقعة الشطرنج') });
    const feedback = el(doc, 'p', { class: 'error lab-illegal', role: 'status' });

    const at = ENDGAMES.indexOf(endgame);
    const group = ENDGAME_GROUPS.find(({ endgames }) => endgames.includes(endgame))!;
    const following = ENDGAMES[(at + 1) % ENDGAMES.length]!;
    const badge = el(doc, 'span', { class: 'rg-badge', 'aria-hidden': 'true' });
    const title = el(doc, 'strong');
    const said = el(doc, 'p', { role: 'status' });
    const bubble = el(doc, 'div', { class: 'rg-coach learn-said' }, el(doc, 'div', { class: 'rg-head' }, badge, title), said);

    const help = button(t('Hint', 'تلميح'), hint);
    const show = button(t('Show the move', 'اعرض النقلة'), reveal);
    const back = button(t('Take it back', 'تراجع عنها'), takeBack, 'button primary');
    const retry = button(t('Try again', 'حاول مرة أخرى'), () => void (line.length % 2 ? theirTurn() : myTurn()), 'button primary');
    const next = el(doc, 'a', { class: 'button primary', href: `/endgames/${following.id}`, 'data-route': 'endgame' }, t('Next endgame', 'النهاية التالية'));
    const again = button(t('Play it again', 'العبها مرة أخرى'), restart);
    const analyse = el(doc, 'a', { class: 'button' }, t('Analyse', 'حلّلها'));
    analyse.href = analysisPath({ fen: endgame.fen, flipped: side === 'b' });
    const actions = el(doc, 'div', { class: 'rg-actions' }, help, show, back, retry, next, again, analyse);

    const moves = el(doc, 'div', { class: 'rg-line', dir: 'ltr', role: 'group', 'aria-label': t('The moves', 'النقلات') });
    const idea = el(doc, 'p', { class: 'endgame-idea' }, word(endgame.idea));
    const aside = el(doc, 'aside', { class: 'lab-side', 'aria-label': t('Endgame', 'النهاية') },
      el(doc, 'p', { class: 'endgame-place' },
        el(doc, 'a', { href: '/endgames', 'data-route': 'endgames' }, t('All endgames', 'كل النهايات')), ` · ${word(group.name)} · ${ltr(`${at + 1}/${ENDGAMES.length}`)}`),
      el(doc, 'h1', { id: 'endgame-title' }, word(endgame.name)),
      bubble, actions, moves, idea);
    page.replaceChildren(boardEl, feedback, aside);

    let targets = new Map<string, string[]>();
    const board = mountBoard({ boardEl, feedbackEl: feedback }, {
      i18n, playerColor: side === 'w' ? 'white' : 'black', onMove: play,
      oracle: { setPosition: () => {}, destinations: (from) => (targets.get(from) ?? []) as Square[] },
    });
    board.setOrientation(side === 'w' ? 'white' : 'black');

    let drawn = '';
    function paint(): void {
      const key = [state, line.length, shown, hinted].join();
      if (drawn === key) return;
      drawn = key;
      const made = line[shown - 1], fen = made?.fen ?? endgame.fen;
      board.setInputEnabled(state === 'asking');
      targets = legalTargets(fen);
      board.setPosition(fen);
      board.setLastMove(null, null);
      if (state === 'asking' && hinted) {
        const from = table!.moves[0]!.uci.slice(0, 2);
        board.view.showVerdict(from + from, '', GRADE_COLORS['best']!, false, false);
      } else if (made) {
        const slipped = state === 'slipped';
        board.view.showVerdict(made.uci, slipped ? 'blunder' : '', slipped ? GRADE_COLORS['blunder']! : 'var(--last)', false);
      }
    }

    function words(): string {
      if (state === 'asking' && hinted) {
        const from = ltr(table!.moves[0]!.uci.slice(0, 2));
        return t(`Move the piece on ${from}.`, `حرّك القطعة الموجودة على ${from}.`);
      }
      if (state === 'thinking' && slow) return t('Asking the endgame tablebase…', 'نسأل قاعدة بيانات النهايات…');
      switch (state) {
        case 'failed': return t('The endgame tablebase did not answer.', 'لم تُجب قاعدة بيانات النهايات.');
        case 'slipped': return message();
        case 'done': return `${message()} ${clean ? t('Done without help.', 'أتممتها دون مساعدة.') : t('Done, with help or a move taken back. Play it again to do it alone.', 'أتممتها بمساعدة أو بعد التراجع. العبها مرة أخرى لتتمها وحدك.')}`.trim();
        case 'asking': case 'thinking': return message() || (line.length ? t('Your move.', 'دورك.') : {
          mate: t('Give checkmate.', 'أنهِ المباراة بالمات.'),
          win: t('Play until the win is clear.', 'العب حتى يصبح الفوز واضحًا.'),
          draw: t(`Hold for ${HELD} moves.`, `اصمد ${HELD} نقلة.`),
        }[endgame.goal]);
      }
    }

    function heading(): string {
      if (state === 'done') return endgame.goal === 'draw' ? t('Held', 'تعادلت') : t('Won', 'فزت');
      if (state === 'slipped') return t('That gives it away', 'هذه تضيّعها');
      if (state === 'failed') return '';
      return endgame.goal === 'draw' && line.length ? t(`Draw: ${HELD - myMoves()} to go`, `تعادل: بقي ${HELD - myMoves()}`) : goalText(endgame, ar());
    }

    let spoken = '';
    draw = () => {
      const playing = state === 'asking' || state === 'thinking', done = state === 'done';
      badge.hidden = playing || state === 'failed';
      if (!badge.hidden) badge.replaceChildren(gradeMark(doc, done ? 'best' : 'blunder'));
      title.textContent = heading();
      const text = words();
      if (text !== spoken) said.replaceChildren(el(doc, 'span', {}, text));
      spoken = text;
      const focused = doc.activeElement;
      help.hidden = show.hidden = !playing;
      help.disabled = hinted;
      back.hidden = state !== 'slipped';
      retry.hidden = state !== 'failed';
      next.hidden = analyse.hidden = !done;
      // Always there while playing, so that no button moves under the pointer after the first move.
      again.hidden = !done && !playing;
      again.disabled = !line.length;
      moves.hidden = line.length === 0;
      moves.replaceChildren(...line.map((made, i) => {
        const chip = button(made.san, () => { shown = i + 1; draw(); moves.querySelectorAll('button')[i]?.focus({ preventScroll: true }); }, '');
        if (i === shown - 1) chip.setAttribute('aria-current', 'step');
        chip.disabled = !done;
        return chip;
      }));
      moves.scrollTop = moves.scrollHeight;
      paint();
      if (state === 'slipped' && (focused === show || boardEl.contains(focused))) back.focus({ preventScroll: true });
      else if (done && (focused === show || focused === doc.body || boardEl.contains(focused))) next.focus({ preventScroll: true });
      else if (focused === help && help.disabled) show.focus({ preventScroll: true });
    };
    tearDown = () => board.dispose();
    draw();
  }

  build();
  restart();
  const offLocale = i18n.onLocaleChange(() => { tearDown(); build(); });

  return {
    dispose(): void {
      disposed = true;
      sounds.close();
      offLocale();
      tearDown();
      page.replaceChildren();
    },
  };
}
