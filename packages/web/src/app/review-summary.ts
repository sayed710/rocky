import { gradeMark } from '../ui/grade-mark.js';
import type { GameReviewClassification, GameReviewMove, GameReviewPlayer, GameReviewResponse } from '../api/models.js';
import { gameReviewAnnotation } from './game-review-annotation.js';

type Side = 'white' | 'black';
type Counts = Partial<Record<GameReviewClassification, number>>;
interface Column { readonly side: Side; readonly counts: Counts; readonly player: GameReviewPlayer | null }

/** Best to worst. `quiet` classes wait behind "Show all"; `miss` also counts `missed_win`. */
const CLASSES: readonly { readonly id: GameReviewClassification; readonly quiet?: true }[] = [
  { id: 'brilliant' }, { id: 'great' }, { id: 'best' },
  { id: 'excellent', quiet: true }, { id: 'good', quiet: true }, { id: 'book', quiet: true }, { id: 'inaccuracy', quiet: true },
  { id: 'mistake' }, { id: 'miss' }, { id: 'blunder' },
];
const SLIPS = new Set<GameReviewClassification>(['mistake', 'miss', 'missed_win', 'blunder']);
const PHASES = [
  { id: 'opening', en: 'Opening', ar: 'الافتتاح' },
  { id: 'middlegame', en: 'Middlegame', ar: 'وسط المباراة' },
  { id: 'endgame', en: 'Endgame', ar: 'النهاية' },
] as const;

// Winning chances, 0-1, at which the coach line may use the matching word.
const WINNING = 0.8;
const LOSING = 0.2;
const CONTESTED = 0.4;
const CLOSE_MARGIN = 0.25;
/** Chances one move must give away before it is worth naming. */
const SWING = 0.2;

const moverOf = (move: GameReviewMove): Side => (move.fenBefore.split(' ')[1] === 'w' ? 'white' : 'black');
const isolate = (text: string) => `\u2066${text}\u2069`;
const score = (value: number) => value.toFixed(1);
const percent = (chance: number) => isolate(`${Math.round(chance * 100)}%`);
const moveNumber = (move: GameReviewMove) => Math.ceil(move.ply / 2);
const moveName = (move: GameReviewMove) => isolate(`${moveNumber(move)}${moverOf(move) === 'white' ? '.' : '...'}\u00a0${move.san}`);

/** A move with its evaluations, both seen from the reviewing player's side. */
interface Swing {
  readonly move: GameReviewMove;
  readonly mine: boolean;
  readonly before: number;
  readonly after: number;
  /** What the mover gave away. */
  readonly drop: number;
}

function swingsOf(review: GameReviewResponse): Swing[] {
  return review.moves.flatMap((move) => {
    const { winBefore, winAfter } = move;
    if (winBefore === undefined || winAfter === undefined || !Number.isFinite(winBefore + winAfter)) return [];
    const mine = moverOf(move) === review.playerColor;
    return [{
      move, mine, drop: winBefore - winAfter,
      before: mine ? winBefore : 1 - winBefore, after: mine ? winAfter : 1 - winAfter,
    }];
  });
}

function outcomeOf(review: GameReviewResponse): 'won' | 'lost' | 'drew' {
  if (review.result === '1/2-1/2') return 'drew';
  return (review.result === '1-0') === (review.playerColor === 'white') ? 'won' : 'lost';
}

function outcomeLine(review: GameReviewResponse, ar: boolean): string {
  const t = (en: string, arabic: string) => (ar ? arabic : en);
  const { termination } = review;
  switch (outcomeOf(review)) {
    case 'won': switch (termination) {
      case 'checkmate': return t('You won by checkmate.', 'فزت بكش مات.');
      case 'resignation': return t('You won by resignation.', 'فزت باستسلام الخصم.');
      case 'timeout': return t('You won on time.', 'فزت لانتهاء وقت الخصم.');
      case 'no_show': return t('You won because your opponent did not show up.', 'فزت لغياب الخصم.');
      default: return t('You won.', 'فزت بالمباراة.');
    }
    case 'lost': switch (termination) {
      case 'checkmate': return t('You lost by checkmate.', 'خسرت بكش مات.');
      case 'resignation': return t('You lost by resignation.', 'خسرت بالاستسلام.');
      case 'timeout': return t('You lost on time.', 'خسرت لانتهاء وقتك.');
      default: return t('You lost.', 'خسرت المباراة.');
    }
    case 'drew': switch (termination) {
      case 'stalemate': return t('You drew by stalemate.', 'تعادلت بالخنق.');
      case 'agreement': return t('You drew by agreement.', 'تعادلت بالاتفاق.');
      case 'insufficient_material': return t('You drew: neither side had enough material left.', 'تعادلت لعدم كفاية القطع.');
      case 'fifty_move': return t('You drew by the fifty-move rule.', 'تعادلت بقاعدة الخمسين نقلة.');
      case 'threefold': return t('You drew by threefold repetition.', 'تعادلت بتكرار الوضعية ثلاث مرات.');
      default: return t('You drew.', 'تعادلت.');
    }
  }
}

/** The one story the evaluations support, most telling first; empty when they support none. */
function evaluationStory(review: GameReviewResponse, swings: readonly Swing[], ar: boolean): string {
  const t = (en: string, arabic: string) => (ar ? arabic : en);
  if (!swings.length) return '';
  const outcome = outcomeOf(review);
  const complete = !review.isPartial && swings.length === review.moves.length;
  const bothSides = swings.some((s) => s.mine) && swings.some((s) => !s.mine);
  const costliest = swings.reduce((a, b) => (b.drop > a.drop ? b : a));
  const own = swings.filter((s) => s.mine);
  const best = swings.reduce((a, b) => (Math.max(b.before, b.after) > Math.max(a.before, a.after) ? b : a));
  const worst = swings.reduce((a, b) => (Math.min(b.before, b.after) < Math.min(a.before, a.after) ? b : a));
  const around = (s: Swing) => isolate(String(moveNumber(s.move)));

  if (outcome !== 'lost' && Math.min(worst.before, worst.after) <= LOSING) {
    return outcome === 'won'
      ? t(`You came back from a losing position around move ${around(worst)}.`, `عدت من وضعية خاسرة قرابة النقلة ${around(worst)}.`)
      : t(`You held the draw from a losing position around move ${around(worst)}.`, `أنقذت التعادل من وضعية خاسرة قرابة النقلة ${around(worst)}.`);
  }
  if (outcome !== 'won' && Math.max(best.before, best.after) >= WINNING) {
    const slip = own.filter((s) => s.before >= WINNING && s.after <= 0.5).sort((a, b) => b.drop - a.drop)[0];
    return slip
      ? t(`You were winning before ${moveName(slip.move)}, but that move gave the advantage away.`,
        `كنت فائزًا قبل ${moveName(slip.move)}، لكن هذه النقلة أضاعت الأفضلية.`)
      : t(`You had a winning position around move ${around(best)} but did not convert it.`,
        `كانت لديك وضعية رابحة قرابة النقلة ${around(best)} لكنها لم تتحول إلى فوز.`);
  }
  if (outcome !== 'drew' && complete && isTurningPoint(costliest, swings, outcome)) {
    const name = moveName(costliest.move), from = percent(costliest.before), to = percent(costliest.after);
    return costliest.mine
      ? t(`The game turned on ${name}, when your winning chances fell from ${from} to ${to}.`,
        `حُسمت المباراة عند ${name}: انخفضت فرصتك في الفوز من ${from} إلى ${to}.`)
      : t(`The game turned on your opponent’s ${name}, when your winning chances rose from ${from} to ${to}.`,
        `حُسمت المباراة عند نقلة الخصم ${name}: ارتفعت فرصتك في الفوز من ${from} إلى ${to}.`);
  }
  if (complete && bothSides && costliest.drop < SWING && swings.every((s) => [s.before, s.after].every((c) => Math.abs(c - 0.5) <= CLOSE_MARGIN))) {
    return t('The position stayed close in every move.', 'بقيت الوضعية متقاربة في كل النقلات.');
  }
  const slip = own.reduce<Swing | null>((a, b) => (a && a.drop >= b.drop ? a : b), null);
  if (slip && slip.drop >= SWING) {
    const name = moveName(slip.move), from = percent(slip.before), to = percent(slip.after);
    return t(`Your costliest reviewed move was ${name}: your winning chances fell from ${from} to ${to}.`,
      `أغلى نقلة عليك في المراجعة كانت ${name}: انخفضت فرصتك في الفوز من ${from} إلى ${to}.`);
  }
  if (outcome !== 'drew' && complete && bothSides && costliest.drop < SWING) {
    return t('No single move decided it: the advantage built up step by step.', 'لم تحسمها نقلة واحدة: بُنيت الأفضلية خطوة بخطوة.');
  }
  return '';
}

/** The loser's biggest slip, from a contested position, with no way back in any later move. */
function isTurningPoint(slip: Swing, swings: readonly Swing[], outcome: 'won' | 'lost'): boolean {
  const loserIsMe = outcome === 'lost';
  if (slip.mine !== loserIsMe || slip.drop < SWING) return false;
  const loser = (chance: number) => (loserIsMe ? chance : 1 - chance);
  const later = swings.slice(swings.indexOf(slip) + 1).flatMap((s) => [s.before, s.after]);
  return loser(slip.before) >= CONTESTED && [slip.after, ...later].every((chance) => loser(chance) < CONTESTED);
}

/** What is still true without evaluations: the best phase, otherwise how many moves to revisit. */
function plainStory(review: GameReviewResponse, ar: boolean): string {
  const t = (en: string, arabic: string) => (ar ? arabic : en);
  const phases = review.playerColor ? review.players?.[review.playerColor]?.phases : undefined;
  const [first, second] = PHASES
    .flatMap((phase) => { const value = phases?.[phase.id] ?? null; return value === null ? [] : [{ phase, value }]; })
    .sort((a, b) => b.value - a.value);
  if (first && second && first.value > second.value) {
    return t(`Your strongest phase was the ${first.phase.en.toLowerCase()} (${isolate(score(first.value))}).`,
      `أقوى مراحلك كانت ${first.phase.ar} (${isolate(score(first.value))}).`);
  }
  const own = review.moves.filter((move) => moverOf(move) === review.playerColor);
  if (!own.length) return '';
  const slips = own.filter((move) => SLIPS.has(move.classification)).length;
  return slips
    ? t(`Moves worth another look: ${isolate(String(slips))}.`, `نقلات تستحق مراجعتها: ${isolate(String(slips))}.`)
    : t('No mistakes or blunders in your reviewed moves.', 'لا أخطاء مؤثرة في نقلاتك المراجَعة.');
}

/** The same, about two engines: nobody reading it won or lost, so each side goes by its colour. */
function engineSummary(review: GameReviewResponse, ar: boolean): string {
  const t = (en: string, arabic: string) => (ar ? arabic : en);
  const side = (which: Side) => (which === 'white' ? t('White', 'الأبيض') : t('Black', 'الأسود'));
  const drew = review.result === '1/2-1/2';
  const winner: Side = review.result === '0-1' ? 'black' : 'white';
  const ending = ENDINGS[review.termination];
  const how = ending ? ` ${t(...ending)}` : '';
  const outcome = drew ? t(`The game was drawn${how}.`, `انتهت المباراة بالتعادل${how}.`) : t(`${side(winner)} won${how}.`, `فاز ${side(winner)}${how}.`);

  const swings = swingsOf({ ...review, playerColor: winner });
  if (review.isPartial || !swings.length || swings.length !== review.moves.length) return outcome;
  const costliest = swings.reduce((a, b) => (b.drop > a.drop ? b : a));
  const mover = side(moverOf(costliest.move)), name = moveName(costliest.move);
  const from = percent(costliest.move.winBefore!), to = percent(costliest.move.winAfter!);
  if (costliest.drop >= SWING) {
    return `${outcome} ${!drew && isTurningPoint(costliest, swings, 'won')
      ? t(`It turned on ${name}, when ${mover}’s winning chances fell from ${from} to ${to}.`,
        `حُسمت المباراة عند ${name}: فرصة ${mover} في الفوز انخفضت من ${from} إلى ${to}.`)
      : t(`The costliest move was ${name}: ${mover}’s winning chances fell from ${from} to ${to}.`,
        `أغلى نقلة كانت ${name}: فرصة ${mover} في الفوز انخفضت من ${from} إلى ${to}.`)}`;
  }
  return drew ? outcome
    : `${outcome} ${t('No single move decided it: the advantage built up step by step.', 'لم تحسمها نقلة واحدة: بُنيت الأفضلية خطوة بخطوة.')}`;
}
const ENDINGS: Readonly<Record<string, readonly [string, string] | undefined>> = Object.assign(Object.create(null), {
  checkmate: ['by checkmate', 'بكش مات'],
  timeout: ['on time', 'لانتهاء وقت الخصم'],
  stalemate: ['by stalemate', 'بالخنق'],
  insufficient_material: ['because neither side had enough material left', 'لعدم كفاية القطع'],
  fifty_move: ['by the fifty-move rule', 'بقاعدة الخمسين نقلة'],
  threefold: ['by threefold repetition', 'بتكرار الوضعية ثلاث مرات'],
});

/** One or two factual sentences to the player: how the game ended, and the moment that explains it. */
export function coachSummary(review: GameReviewResponse, ar: boolean): string {
  if (review.playerColor === null) return engineSummary(review, ar);
  const story = evaluationStory(review, swingsOf(review), ar) || plainStory(review, ar);
  return [outcomeLine(review, ar), story].filter(Boolean).join(' ');
}

/** The reviewed sides. An older API sends no `players`, so its counts come from the moves. */
function columnsOf(review: GameReviewResponse): Column[] {
  return (['white', 'black'] as const).flatMap((side): Column[] => {
    if (review.players) {
      const player = review.players[side];
      return player ? [{ side, counts: player.summary, player }] : [];
    }
    const own = review.moves.filter((move) => moverOf(move) === side);
    if (!own.length) return [];
    const counts = Object.fromEntries(CLASSES.map(({ id }) => [id, own.filter((move) => move.classification === id).length]));
    return [{ side, player: null, counts: { ...counts, missed_win: own.filter((move) => move.classification === 'missed_win').length } }];
  });
}

export function reviewSummary(doc: Document, review: GameReviewResponse, ar: boolean, label: (value: string) => string,
  names: { readonly white?: string; readonly black?: string } = {}, jump?: (index: number) => void): HTMLElement {
  const t = (en: string, arabic: string) => (ar ? arabic : en);
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', cls = '') => {
    const node = doc.createElement(tag); node.className = cls; node.textContent = text; return node;
  };
  const root = el('section', '', 'rs');
  root.setAttribute('aria-label', t('Game summary', 'ملخص المباراة'));
  const columns = columnsOf(review);
  if (!columns.length) return root;

  const table = el('table', '', columns.length === 2 ? 'rs-table' : 'rs-table rs-single');
  table.setAttribute('aria-label', t('Both sides compared', 'مقارنة الطرفين'));
  // Two sides share the middle name column between them, so each header can use half the width for a long name.
  const span = columns.length === 2 ? '2' : '1';
  const group = el('colgroup');
  for (const cls of columns.length === 2 ? ['rs-outer', '', '', 'rs-outer'] : ['', 'rs-outer']) group.append(el('col', '', cls));
  table.append(group);
  /** Two sides read count, name, count; a lone side reads name, count. */
  const arrange = (middle: HTMLElement, cells: readonly HTMLElement[]) => {
    const row = el('tr');
    if (cells.length === 2) row.append(cells[0]!, middle, cells[1]!);
    else row.append(middle, ...cells);
    return row;
  };
  const dataRow = (id: string, title: readonly Element[], cell: (column: Column) => HTMLElement) => {
    const name = el('th'); name.id = `rs-${id}`; name.setAttribute('scope', 'row'); name.setAttribute('colspan', span); name.append(...title);
    const row = arrange(name, columns.map((column) => {
      const node = cell(column);
      // The row header sits between its cells, where `scope` alone would miss the first one.
      node.setAttribute('headers', `rs-${column.side} rs-${id}`);
      return node;
    }));
    row.id = `rs-row-${id}`;
    return row;
  };
  const fullWidth = String(columns.length === 2 ? 4 : 2);
  const wideRow = (node: HTMLElement, cls = '') => {
    const row = el('tr'), cell = el('td', '', cls);
    cell.setAttribute('colspan', fullWidth); cell.append(node); row.append(cell);
    return row;
  };
  const numberCell = (value: number | null, text: (value: number) => string) => {
    const cell = el('td', value === null ? '—' : text(value));
    if (value === null) cell.setAttribute('aria-label', t('Not enough to measure', 'لا توجد بيانات كافية'));
    return cell;
  };
  const measured = (pick: (player: GameReviewPlayer) => number | null) =>
    columns.some(({ player }) => player && pick(player) !== null);

  const header = () => {
    const head = el('thead'), row = el('tr');
    if (columns.length === 1) row.append(el('td'));
    row.append(...columns.map(({ side }) => {
      const cell = el('th', '', `rs-side rs-${side}`); cell.id = `rs-${side}`;
      cell.setAttribute('scope', 'col'); cell.setAttribute('colspan', span);
      const colour = side === 'white' ? t('White', 'الأبيض') : t('Black', 'الأسود');
      const name = names[side];
      cell.append(el('bdi', name || colour));
      const note = [name ? colour : '', side === review.playerColor ? t('You', 'أنت') : ''].filter(Boolean).join(' · ');
      if (note) cell.append(el('small', note));
      return cell;
    }));
    head.append(row);
    return head;
  };

  const accuracyRows = () => {
    const body = el('tbody', '', 'rs-accuracy');
    body.append(dataRow('accuracy', [el('span', t('Accuracy', 'الدقة'))],
      ({ player }) => numberCell(player?.accuracy ?? null, score)));
    return body;
  };

  const classRows = () => {
    const body = el('tbody', '', 'rs-classes');
    const quietRows: HTMLElement[] = [];
    for (const { id, quiet } of CLASSES) {
      const grade = gameReviewAnnotation(id);
      const row = dataRow(id, [gradeMark(doc, id), el('span', label(grade.label))], ({ side, counts }) => {
        const count = (counts[id] ?? 0) + (id === 'miss' ? counts.missed_win ?? 0 : 0);
        const first = review.moves.findIndex((move) => moverOf(move) === side
          && (move.classification === id || (id === 'miss' && move.classification === 'missed_win')));
        if (!jump || !count || first < 0) return el('td', String(count), count ? '' : 'rs-zero');
        const cell = el('td'), go = el('button', String(count), 'rs-count');
        go.type = 'button';
        go.title = t('Show the first one', 'اعرض أول واحدة');
        go.onclick = () => jump(first);
        cell.append(go);
        return cell;
      });
      if (quiet) quietRows.push(row);
      body.append(row);
    }
    const toggle = el('button', '', 'rs-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-controls', quietRows.map((row) => row.id).join(' '));
    const expand = (open: boolean) => {
      for (const row of quietRows) row.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.textContent = open ? t('Show fewer', 'عرض أقل') : t('Show all', 'عرض الكل');
    };
    toggle.onclick = () => expand(toggle.getAttribute('aria-expanded') !== 'true');
    expand(false);
    body.append(wideRow(toggle, 'rs-more'));
    return body;
  };

  const ratingRows = () => {
    const body = el('tbody', '', 'rs-rating');
    body.append(dataRow('rating', [el('span', t('Game rating', 'تصنيف المباراة')), el('small', t('estimate', 'تقديري'))],
      ({ player }) => numberCell(player?.gameRating ?? null, String)));
    return body;
  };

  const phases = PHASES.filter(({ id }) => measured((player) => player.phases[id]));
  const book = review.opening ? isolate(`${review.opening.name} · ${review.opening.eco}`) : '';
  const phaseRows = () => {
    const body = el('tbody', '', 'rs-phases');
    if (phases.length) {
      const title = el('tr'), cell = el('th', t('Accuracy by phase', 'الدقة في كل مرحلة'), 'rs-title');
      cell.id = 'rs-phases'; cell.setAttribute('colspan', fullWidth); cell.setAttribute('scope', 'rowgroup');
      title.append(cell); body.append(title);
    }
    for (const phase of phases) {
      body.append(dataRow(phase.id, [el('span', t(phase.en, phase.ar))], ({ player }) => {
        const value = player?.phases[phase.id] ?? null;
        if (value === null) return numberCell(null, score);
        const cell = el('td'), bar = el('span', '', 'rs-bar'), fill = el('span');
        bar.setAttribute('aria-hidden', 'true'); fill.style.inlineSize = `${value}%`; bar.append(fill);
        cell.append(el('span', score(value)), bar);
        return cell;
      }));
      if (phase.id === 'opening' && book) body.append(wideRow(el('span', book), 'rs-line'));
    }
    if (book && !phases.some(({ id }) => id === 'opening')) {
      body.append(wideRow(el('span', `${t('Opening', 'الافتتاح')}: ${book}`), 'rs-line'));
    }
    return body;
  };

  const rated = measured((player) => player.gameRating);
  const explanation = () => {
    const how = el('details');
    how.append(el('summary', t('How is this calculated?', 'كيف تُحسب هذه الأرقام؟')),
      el('p', t('Accuracy, from 0 to 100, measures how much of your winning chances each move kept. The closer to 100, the less your moves gave away.',
        'الدقة رقم من 0 إلى 100 يقيس كم حافظت كل نقلة على فرصتك في الفوز. كلما اقترب من 100 كان ما أضاعته نقلاتك أقل.')));
    if (rated) {
      how.append(el('p', t('Game rating is an estimate from this one game’s accuracy and your rating. It does not change your real rating.',
        'تصنيف المباراة رقم تقديري من دقة هذه المباراة وحدها ومن تصنيفك، ولا يغيّر تصنيفك الحقيقي.')));
    }
    return how;
  };

  table.append(header());
  if (measured((player) => player.accuracy)) table.append(accuracyRows());
  table.append(classRows());
  if (rated) table.append(ratingRows());
  if (phases.length || book) table.append(phaseRows());
  root.append(table);
  // The server keeps these as cards to practise; it does so for ordinary chess only.
  const slips = review.variant === 'standard' && review.playerColor
    ? review.moves.filter((move) => moverOf(move) === review.playerColor && SLIPS.has(move.classification)).length : 0;
  if (slips) {
    const learn = el('a', `${t('Learn from your mistakes', 'تعلّم من أخطائك')} · ${isolate(String(slips))}`, 'button rs-learn');
    learn.href = '/mistakes'; learn.dataset['route'] = 'mistakes';
    root.append(learn);
  }
  if (review.players) root.append(explanation());
  return root;
}
