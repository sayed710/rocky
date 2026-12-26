import { HttpError } from '../net/errors.js';
import { el } from './dom.js';
import { openDialog } from './review-dialogs.js';

/** What stopped the deletion, in words that say what to do next. */
export function deletionProblem(error: unknown, ar: boolean): string {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const reason = error instanceof HttpError ? error.details?.['reason'] : undefined;
  if (reason === 'wrong_password') return t('That password is wrong. Try again.', 'كلمة المرور غير صحيحة. حاول مرة أخرى.');
  if (reason === 'no_password') return t('This account has no password yet. Set one by email first.', 'ليست لهذا الحساب كلمة مرور بعد. عيّن واحدة عبر البريد أولًا.');
  if (reason === 'active_human_game') {
    return t('You are still playing. Finish or resign your games, then try again.', 'ما زالت لديك مباراة جارية. أنهِ مبارياتك أو استسلم فيها ثم حاول مرة أخرى.');
  }
  if (reason === 'in_tournament') {
    return t('You are in a tournament that is not over. Withdraw from it, then try again.', 'أنت مشترك في بطولة لم تنتهِ. انسحب منها ثم حاول مرة أخرى.');
  }
  if (reason === 'owns_team') {
    return t('You own a team that has other members. Hand it over to one of them, then try again.', 'أنت مالك فريق فيه أعضاء آخرون. انقل ملكيته إلى أحدهم ثم حاول مرة أخرى.');
  }
  if (error instanceof HttpError && error.status === 429) return t('Too many attempts. Wait a while, then try again.', 'محاولات كثيرة. انتظر قليلًا ثم حاول مرة أخرى.');
  return t('We could not confirm that your account was deleted. Check your connection and try again.', 'تعذّر التأكد من حذف حسابك. تحقق من اتصالك وحاول مرة أخرى.');
}

/**
 * Says what goes and what stays, asks for the password, and deletes. An account may have no password on a site with
 * sign-in with Google; `emailPassword` then sends its owner a link to set one.
 */
export function openDeleteAccount(doc: Document, ar: boolean, remove: (password: string) => Promise<void>, emailPassword?: () => Promise<void>): void {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const password = el(doc, 'input', { id: 'delete-password', type: 'password', autocomplete: 'current-password', required: '', maxlength: '1024', dir: 'ltr' });
  const problem = el(doc, 'p', { class: 'error', role: 'alert' });
  const submit = el(doc, 'button', { type: 'submit', class: 'button delete-account' }, t('Delete my account', 'احذف حسابي'));
  const cancel = el(doc, 'button', { type: 'button', class: 'button' }, t('Keep my account', 'احتفظ بحسابي'));
  const form = el(doc, 'form', { class: 'delete-form' },
    el(doc, 'p', {}, t('Your name, email, ratings, friends, studies and saved analyses are deleted. This cannot be undone.',
      'يُحذف اسمك وبريدك وتقييماتك وأصدقاؤك ودراساتك وتحليلاتك المحفوظة. لا يمكن التراجع عن ذلك.')),
    el(doc, 'p', {}, t('Games you played, messages you sent and forum posts stay with the other players, without your name.',
      'تبقى المباريات التي لعبتها والرسائل التي أرسلتها ومشاركاتك في المنتديات لدى اللاعبين الآخرين، بدون اسمك.')),
    el(doc, 'p', {}, t('Nobody can use your name again, and neither can you.', 'لن يستطيع أحد استخدام اسمك مرة أخرى، ولا أنت.')),
    el(doc, 'label', { for: 'delete-password' }, t('Your password', 'كلمة المرور')), password,
    ...(emailPassword ? [noPassword(doc, t, emailPassword)] : []),
    problem,
    el(doc, 'div', { class: 'rg-actions' }, cancel, submit));
  const dialog = openDialog(doc, t('Delete your account', 'حذف حسابك'), t('Close', 'إغلاق'), form);
  cancel.addEventListener('click', () => dialog.close());
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    problem.textContent = '';
    submit.disabled = true;
    remove(password.value).then(() => {
      form.replaceWith(
        el(doc, 'p', { role: 'status' }, t('Your account is deleted. Thank you for playing here.', 'حُذف حسابك. شكرًا للعبك معنا.')),
        el(doc, 'a', { class: 'button', href: '/' }, t('Go to the home page', 'اذهب إلى الصفحة الرئيسية')));
    }, (error: unknown) => {
      problem.textContent = deletionProblem(error, ar);
      submit.disabled = false;
      password.select();
    });
  });
  password.focus();
}

/** For someone who has only ever signed in with Google. */
function noPassword(doc: Document, t: (en: string, arabic: string) => string, emailPassword: () => Promise<void>): HTMLElement {
  const send = el(doc, 'button', { type: 'button', class: 'button' }, t('Email me a link', 'أرسل لي رابطًا'));
  const said = el(doc, 'p', { role: 'status' });
  send.addEventListener('click', () => {
    send.disabled = true;
    emailPassword().then(() => {
      said.textContent = t('We sent you a link. Set a password with it, sign in, then come back here.', 'أرسلنا إليك رابطًا. عيّن به كلمة مرور، وسجّل الدخول، ثم عد إلى هنا.');
    }, () => {
      said.textContent = t('The link was not sent. Wait a while, then try again.', 'لم يُرسل الرابط. انتظر قليلًا ثم حاول مرة أخرى.');
      send.disabled = false;
    });
  });
  return el(doc, 'div', { class: 'delete-no-password' },
    el(doc, 'p', {}, t('You sign in with Google and have no password here? Set one by email first.', 'تدخل بحساب Google وليست لديك كلمة مرور هنا؟ عيّن واحدة عبر البريد أولًا.')),
    send, said);
}
