import type { Variant } from '@chess-platform/core';
import type { GameReviewResponse } from '../api/models.js';
import { gradeMark } from '../ui/grade-mark.js';
import { el } from './dom.js';
import { gameReviewAnnotation } from './game-review-annotation.js';
import type { MoveAudio } from './move-sounds.js';
import { reviewActions, type ReviewStage } from './review-actions.js';
import { openReviewSettings } from './review-dialogs.js';
import { reviewGraph } from './review-graph.js';
import { onReviewPreferences, reviewPreferences } from './review-preferences.js';
import { coachSummary, reviewSummary } from './review-summary.js';
import { reviewVoice } from './review-voice.js';
import { onStepKeys } from './step-keys.js';
import { keyMoments, moveReason, whiteEvaluation, whiteToMove } from './review-walk.js';

export interface ReviewGuideHost {
  /** Put move `index` on the board and select it here. */ readonly visit: (index: number) => void;
  /** Back to the final position and the summary. */ readonly finish: () => void;
  /** Something the board shows was switched on or off. */ readonly refresh: () => void;
  /** Open the free analysis board where the review stands. */ readonly analyse?: () => void;
  readonly stage: ReviewStage;
  readonly sounds: MoveAudio;
  readonly names?: { readonly white?: string; readonly black?: string };
  /** What to call the game when it is nobody's own and not between two engines. */ readonly title?: string;
}

/** The guide beside a finished game: first its story, then one move at a time. */
export function mountReviewGuide(root: HTMLElement, review: GameReviewResponse, ar: boolean,
  label: (value: string) => string, host: ReviewGuideHost) {
  const doc = root.ownerDocument;
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const button = (text: string, name: string, run: () => void, cls = 'button'): HTMLButtonElement => {
    const node = el(doc, 'button', { type: 'button', class: cls, title: name, 'aria-label': name }, text);
    node.addEventListener('click', run);
    return node;
  };
  const { moves } = review;
  const last = moves.length - 1;
  const moments = keyMoments(moves);
  let current = -1;
  let timer: ReturnType<typeof setInterval> | undefined;
  let advancing = false;

  // --- Title bar ---
  const back = button('‹', t('Summary', 'الملخص'), () => leave(), 'button rg-icon');
  const heading = el(doc, 'strong', { class: 'rg-title' });
  const sound = button('', t('Move sounds', 'صوت النقلات'), () => { host.sounds.toggle(); renderSound(); }, 'button rg-icon');
  const renderSound = (): void => {
    sound.setAttribute('aria-pressed', String(host.sounds.on));
    sound.textContent = host.sounds.on ? '♫' : '♫ ×';
  };
  renderSound();
  const settings = button('⚙', t('Review settings', 'إعدادات المراجعة'), () => openReviewSettings(doc, ar), 'button rg-icon');
  const analyse = button(t('Analysis', 'تحليل'), t('Analyse this position freely', 'حلّل هذا الوضع بحرية'), () => host.analyse?.(), 'button rg-analyse');
  analyse.hidden = !host.analyse;
  const top = el(doc, 'div', { class: 'rg-top' }, back, heading, analyse, sound, settings);

  // --- What there is to say about the game or the move ---
  const badge = el(doc, 'span', { class: 'rg-badge', 'aria-hidden': 'true' });
  const title = el(doc, 'strong');
  const chip = el(doc, 'strong', { class: 'rg-chip', dir: 'ltr', role: 'img' });
  const sentence = el(doc, 'p');
  const spoken = el(doc, 'div', { class: 'rg-spoken', 'aria-live': 'polite' },
    el(doc, 'div', { class: 'rg-head' }, badge, title, chip), sentence);
  const voice = reviewVoice(doc, ar, () => `${title.textContent}. ${sentence.textContent}`, () => stop());
  const coach = el(doc, 'div', { class: 'rg-coach', tabindex: '0' }, spoken, voice.button, voice.status);

  // --- Actions, summary, graph and steps ---
  const actions = reviewActions(root, ar, host.stage, {
    enter() { voice.stop(); stop(); },
    back() { host.visit(current); },
    refocus() { key.focus({ preventScroll: true }); },
  });
  const key = button('', '', () => {
    const next = moments.find((i) => i > current);
    if (next === undefined) leave();
    else jump(next);
  }, 'button primary rg-next');
  actions.row.append(key);
  const start = button(t('Start review', 'ابدأ المراجعة'), t('Start review', 'ابدأ المراجعة'), () => {
    jump(moments[0]!);
    key.focus({ preventScroll: true });
  }, 'button primary rg-start');
  const summary = reviewSummary(doc, review, ar, label, host.names, (index) => jump(index));
  const graph = reviewGraph(doc, moves, t('Explore evaluations', 'تصفّح تقييم النقلات'), (index) => jump(index));
  const first = button('⇤', t('First move', 'أول نقلة'), () => jump(0));
  const previous = button('‹', t('Previous move', 'النقلة السابقة'), () => jump(current - 1));
  const play = button('▶', t('Play moves', 'تشغيل النقلات'), () => { if (timer === undefined) run(); else stop(); });
  const next = button('›', t('Next move', 'النقلة التالية'), () => jump(current + 1));
  const end = button('⇥', t('Last move', 'آخر نقلة'), () => jump(last));
  const nav = el(doc, 'div', { class: 'rg-nav', dir: 'ltr', role: 'group', 'aria-label': t('Moves', 'النقلات') }, first, previous, play, next, end);
  play.disabled = last === 0;

  function run(): void {
    voice.stop();
    if (current < 0 || current === last) host.visit(0);
    play.textContent = 'Ⅱ';
    play.title = t('Pause', 'إيقاف مؤقت');
    play.setAttribute('aria-label', play.title);
    timer = setInterval(() => {
      if (!root.isConnected || current >= last) { stop(); return; }
      advancing = true;
      try { host.visit(current + 1); } finally { advancing = false; }
    }, reviewPreferences(doc).delay * 1000);
  }
  function stop(): void {
    clearInterval(timer);
    timer = undefined;
    play.textContent = '▶';
    play.title = t('Play moves', 'تشغيل النقلات');
    play.setAttribute('aria-label', play.title);
  }
  function jump(index: number): void {
    stop();
    if (index >= 0 && index <= last) host.visit(index);
  }
  function leave(): void {
    host.finish();
    start.focus({ preventScroll: true });
  }

  /** Show move `index`, or the summary for -1. `emit` also plays its sound. */
  function select(index: number, emit = false): void {
    actions.reset();
    voice.stop();
    current = index;
    if (!advancing || index === last) stop();
    const move = moves[index];
    const turned = root.classList.contains('rg-playing') !== !!move;
    root.classList.toggle('rg-playing', !!move);
    summary.hidden = start.hidden = !!move;
    actions.row.hidden = back.hidden = badge.hidden = chip.hidden = !move;
    first.disabled = previous.disabled = index <= 0;
    next.disabled = end.disabled = index === last;
    actions.offer(move, review.variant as Variant);
    if (!move) {
      title.textContent = host.title ?? (review.playerColor ? t('Your game', 'مباراتك') : t('The engines’ game', 'مباراة المحركين'));
      heading.textContent = t('Game review', 'مراجعة المباراة');
      sentence.textContent = coachSummary(review, ar);
      graph.select(-1, t('Game overview', 'ملخص المباراة'));
      if (turned) coach.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    const done = moments.every((i) => i <= index);
    key.textContent = done ? t('Summary', 'الملخص') : t('Next', 'التالي');
    key.title = done ? t('Summary', 'الملخص') : t('Next key moment', 'التالي، النقلة المهمة التالية');
    key.setAttribute('aria-label', key.title);
    heading.replaceChildren(el(doc, 'span', {}, t('Key moments', 'النقلات المهمة')), ' ',
      el(doc, 'bdi', { dir: 'ltr' }, `${moments.filter((i) => i <= index).length} / ${moments.length}`));
    const { label: name, tone } = gameReviewAnnotation(move.classification);
    badge.replaceChildren(gradeMark(doc, tone));
    title.textContent = `\u2066${Math.ceil(move.ply / 2)}${whiteToMove(move) ? '. ' : '... '}${move.san}\u2069 · ${label(name)}`;
    sentence.textContent = moveReason(review, index, ar);
    const evaluation = whiteEvaluation(move, true);
    chip.textContent = evaluation.text;
    chip.dataset['ahead'] = evaluation.score < 0 ? 'black' : 'white';
    chip.title = t('After the move, from White’s side', 'بعد النقلة، من ناحية الأبيض');
    chip.setAttribute('aria-label', `${chip.title} ${evaluation.text}`);
    graph.select(index, title.textContent);
    // However far down the summary was read, the walk opens at its first line, and the other way round.
    if (turned) coach.scrollIntoView?.({ block: 'nearest' });
    if (!emit) return;
    void host.sounds.play(move.san, move.classification);
    if (reviewPreferences(doc).voice && !advancing) voice.read();
  }

  const offKeys = onStepKeys(doc, (pressed) => {
    if ((pressed !== 'ArrowRight' && pressed !== 'ArrowLeft') || actions.busy) return false;
    jump(current + (pressed === 'ArrowRight' ? 1 : -1));
    return true;
  });
  const offPreferences = onReviewPreferences(doc, host.refresh);

  root.replaceChildren(top, coach, actions.row, actions.panel, summary, start, graph.root, nav);
  root.hidden = false;
  select(-1);
  return {
    select,
    /** Retry is waiting for the answer, so nothing else may show it. */
    get quizzing() { return actions.asking; },
    get busy() { return actions.busy; },
    dispose(): void {
      offPreferences();
      offKeys();
      actions.reset();
      voice.stop();
      stop();
      root.classList.remove('rg-playing');
      root.replaceChildren();
      root.hidden = true;
    },
  };
}
