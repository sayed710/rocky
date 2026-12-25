import { HttpError } from '../net/errors.js';
import { el } from './dom.js';
import { openDialog } from './review-dialogs.js';

export type FormValues = Readonly<Record<string, string>>;

export interface FormField {
  readonly name: string;
  readonly label: string;
  readonly type?: 'text' | 'number' | 'textarea';
  /** Makes the field a list: each entry is its value and its text. */
  readonly options?: readonly (readonly [string, string])[];
  readonly value?: string;
  readonly required?: boolean;
  readonly min?: number;
  /** The largest number, or the most characters. */
  readonly max?: number;
  readonly hint?: string;
  /** Asked only while this holds for the fields above it. */
  readonly when?: (values: FormValues) => boolean;
}

/** What to tell the person when the server says no. */
export function refusal(error: unknown, ar: boolean): string {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  switch (error instanceof HttpError ? error.status : 0) {
    case 401: return t('Sign in again, then try once more.', 'سجّل الدخول من جديد ثم حاول مرة أخرى.');
    case 403: return t('Your account is not allowed to do this.', 'حسابك لا يملك صلاحية هذا الإجراء.');
    case 404: return t('This is not here any more. Refresh the page.', 'لم يعد هذا موجودًا. حدّث الصفحة.');
    case 409: return t('Something changed in the meantime. Refresh the page and try again.', 'تغيّر شيء في هذه الأثناء. حدّث الصفحة وحاول مرة أخرى.');
    case 429: return t('You have done this many times. Wait a little and try again.', 'كررت هذا مرات كثيرة. انتظر قليلًا ثم حاول مرة أخرى.');
    case 400: case 422: return t('The server did not accept this: ', 'لم يقبل الخادم البيانات: ') + (error as Error).message;
    default: return t('It did not go through. Check your connection and try again.', 'لم يصل الطلب. تأكّد من اتصالك بالإنترنت وحاول مرة أخرى.');
  }
}

/** A dialog with one short form. `submit` gives the text to end on, or nothing when it leaves the page. */
export function openForm(doc: Document, ar: boolean, form: {
  readonly title: string;
  readonly send: string;
  readonly fields: readonly FormField[];
  readonly submit: (values: FormValues) => Promise<string | void>;
}): HTMLDialogElement {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const status = el(doc, 'p', { class: 'rd-status', role: 'status' });
  const send = el(doc, 'button', { type: 'submit', class: 'button primary' }, form.send);

  const rows = form.fields.map((field) => {
    const control = field.options
      ? el(doc, 'select', {}, ...field.options.map(([value, text]) => el(doc, 'option', { value }, text)))
      : field.type === 'textarea' ? el(doc, 'textarea', { rows: '4' }) : el(doc, 'input', { type: field.type ?? 'text' });
    control.setAttribute('name', field.name);
    if (!field.options) control.setAttribute('dir', field.type === 'number' ? 'ltr' : 'auto');
    if (field.required) control.setAttribute('required', '');
    if (field.min !== undefined) control.setAttribute('min', String(field.min));
    if (field.max !== undefined) control.setAttribute(field.type === 'number' ? 'max' : 'maxlength', String(field.max));
    control.value = field.value ?? field.options?.[0]?.[0] ?? '';
    const row = el(doc, 'label', {}, field.label, control, ...(field.hint ? [el(doc, 'small', {}, field.hint)] : []));
    return { field, control, row };
  });
  /** The answers, after hiding the questions that the answers above them rule out. */
  const read = (): FormValues => {
    const values: Record<string, string> = {};
    for (const { field, control, row } of rows) {
      const asked = field.when?.(values) ?? true;
      row.hidden = control.disabled = !asked;
      if (asked) values[field.name] = control.value.trim();
    }
    return values;
  };
  read();

  const body = el(doc, 'form', { class: 'rd-form' }, ...rows.map(({ row }) => row), send, status);
  body.addEventListener('change', read);
  body.addEventListener('submit', (event) => {
    event.preventDefault();
    if (send.disabled) return;
    const values = read();
    const blank = rows.find(({ field }) => field.required && values[field.name] === '');
    if (blank) { blank.control.focus(); return; }
    send.disabled = true;
    status.textContent = t('Sending…', 'جارٍ الإرسال…');
    form.submit(values).then((done) => {
      if (!done) return;
      body.replaceChildren(status);
      status.textContent = done;
    }, (error: unknown) => {
      send.disabled = false;
      status.textContent = refusal(error, ar);
    });
  });
  const dialog = openDialog(doc, form.title, t('Close', 'إغلاق'), body);
  rows[0]?.control.focus();
  return dialog;
}
