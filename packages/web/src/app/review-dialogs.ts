import { el } from './dom.js';
import { reviewPreferences, setReviewPreferences, type ReviewPreferences } from './review-preferences.js';

/** A native modal that leaves the page as soon as it closes. */
export function openDialog(doc: Document, title: string, closeLabel: string, ...content: Node[]): HTMLDialogElement {
  const heading = el(doc, 'h2', { id: 'review-dialog-title' }, title);
  const close = el(doc, 'button', { type: 'button', class: 'button rd-close', 'aria-label': closeLabel }, '✕');
  const dialog = el(doc, 'dialog', { class: 'review-dialog', 'aria-labelledby': 'review-dialog-title' },
    el(doc, 'div', { class: 'rd-head' }, heading, close), ...content);
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove());
  doc.body.append(dialog);
  dialog.showModal();
  return dialog;
}

const check = (doc: Document, text: string, checked: boolean, change: (on: boolean) => void): HTMLLabelElement => {
  const input = el(doc, 'input', { type: 'checkbox', role: 'switch' });
  input.checked = checked;
  input.addEventListener('change', () => change(input.checked));
  return el(doc, 'label', { class: 'rd-switch' }, el(doc, 'span', {}, text), input);
};

/** `walking` adds what only the move-by-move review uses. */
export function openReviewSettings(doc: Document, ar: boolean, walking = true): void {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const now = reviewPreferences(doc);
  const toggle = (text: string, name: 'arrows' | 'marks' | 'bar' | 'times' | 'voice'): HTMLLabelElement =>
    check(doc, text, now[name], (on) => setReviewPreferences(doc, { [name]: on }));
  const delay = el(doc, 'select', {}, ...([1, 2, 3] as const).map((seconds) =>
    el(doc, 'option', { value: String(seconds) }, t(seconds === 1 ? '1 second' : `${seconds} seconds`, ['ثانية', 'ثانيتين', '3 ثوانٍ'][seconds - 1]!))));
  delay.value = String(now.delay);
  delay.addEventListener('change', () => setReviewPreferences(doc, { delay: Number(delay.value) as ReviewPreferences['delay'] }));
  openDialog(doc, walking ? t('Review settings', 'إعدادات المراجعة') : t('Board settings', 'إعدادات الرقعة'), t('Close', 'إغلاق'),
    toggle(t('Arrows on the board', 'الأسهم على الرقعة'), 'arrows'),
    toggle(t('Move grades on the board', 'نوع النقلة على الرقعة'), 'marks'),
    toggle(t('Evaluation bar', 'شريط التقييم'), 'bar'),
    ...(!walking ? [] : [
    toggle(t('Time spent on each move', 'وقت كل نقلة'), 'times'),
    toggle(t('Read explanations aloud', 'قراءة الشرح بصوت'), 'voice'),
    el(doc, 'label', { class: 'rd-switch' }, el(doc, 'span', {}, t('Pause between moves when playing', 'الوقفة بين النقلات في التشغيل')), delay)]));
}
