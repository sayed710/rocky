import { HttpError } from '../net/errors.js';
import { el } from './dom.js';
import { openDialog } from './review-dialogs.js';

/** How a visit to Google ended (ADR-0189): signed in, no account yet, an address already in use here, or not at all. */
export type GoogleOutcome = 'in' | 'name' | 'taken' | 'failed';
const OUTCOMES: readonly string[] = ['in', 'name', 'taken', 'failed'];

/** What the address says after Google sent the visitor back. Said once: reloading the page must not say it again. */
export function takeGoogleOutcome(doc: Document): GoogleOutcome | null {
  const view = doc.defaultView;
  const url = view ? new URL(view.location.href) : null;
  const outcome = url?.searchParams.get('google');
  if (!view || !url || !outcome || !OUTCOMES.includes(outcome)) return null;
  url.searchParams.delete('google');
  view.history.replaceState(view.history.state, '', url);
  return outcome as GoogleOutcome;
}

/** Why the name was not accepted, in words that say what to do next. */
export function nameProblem(error: unknown, ar: boolean): string {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  if (error instanceof HttpError) {
    const reason = error.details?.['reason'];
    if (reason === 'google_expired') return t('That took too long. Close this window and continue with Google again.', 'مضى وقت طويل. أغلق هذه النافذة وتابع بحساب Google مرة أخرى.');
    if (reason === 'google_taken') return t('You already have an account here. Close this window and continue with Google again to open it.', 'لديك حساب هنا بالفعل. أغلق هذه النافذة وتابع بحساب Google مرة أخرى لفتحه.');
    if (error.status === 409) return t('Someone else has that name. Try another one.', 'هذا الاسم مستخدم. جرّب اسمًا آخر.');
    if (error.status === 422) return t('Use 3 to 30 English letters, digits, _ or -.', 'استخدم من 3 إلى 30 حرفًا إنجليزيًا أو رقمًا أو _ أو -.');
    if (error.status === 429) return t('Too many attempts. Wait a while, then try again.', 'محاولات كثيرة. انتظر قليلًا ثم حاول مرة أخرى.');
  }
  return t('Your account could not be created. Check your connection and try again.', 'تعذّر إنشاء حسابك. تحقق من اتصالك وحاول مرة أخرى.');
}

/** The one thing Google cannot tell us: what to call the player. */
export function openChooseName(doc: Document, ar: boolean, register: (handle: string) => Promise<unknown>): void {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const name = el(doc, 'input', {
    id: 'google-name', type: 'text', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: '',
    minlength: '3', maxlength: '30', dir: 'ltr', 'aria-describedby': 'google-name-hint',
  });
  const problem = el(doc, 'p', { class: 'error', role: 'alert' });
  const submit = el(doc, 'button', { type: 'submit', class: 'button' }, t('Create my account', 'أنشئ حسابي'));
  const form = el(doc, 'form', { class: 'delete-form' },
    el(doc, 'p', { id: 'google-name-hint' }, t('Other players see this name. Use 3 to 30 English letters, digits, _ or -.',
      'يرى اللاعبون الآخرون هذا الاسم. استخدم من 3 إلى 30 حرفًا إنجليزيًا أو رقمًا أو _ أو -.')),
    el(doc, 'label', { for: 'google-name' }, t('Your player name', 'اسمك كلاعب')), name, problem,
    el(doc, 'div', { class: 'rg-actions' }, submit));
  const dialog = openDialog(doc, t('One last step', 'خطوة أخيرة'), t('Close', 'إغلاق'), form);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    problem.textContent = '';
    submit.disabled = true;
    register(name.value.trim()).then(() => dialog.close(), (error: unknown) => {
      problem.textContent = nameProblem(error, ar);
      submit.disabled = false;
      name.select();
    });
  });
  name.focus();
}
