import { dateLocale } from '../i18n/metadata.js';
import { el } from './dom.js';
import { accountName, IMPORT_SITES, ImportError, outsideGames, type ImportSite, type OutsideGame, type OutsidePage } from './game-import.js';

const ACCOUNT_KEY = 'morphy.outside-account';
const SITE_NAMES: Readonly<Record<ImportSite, string>> = { 'chess.com': 'Chess.com', lichess: 'Lichess' };

/** The account asked for last time on this device. */
function lastAccount(doc: Document): { readonly site: ImportSite; readonly name: string } {
  try {
    const { site, name } = JSON.parse(doc.defaultView?.localStorage.getItem(ACCOUNT_KEY) ?? '{}') as { site?: ImportSite; name?: unknown };
    if (site && IMPORT_SITES.includes(site) && typeof name === 'string') return { site, name };
  } catch { /* asked for again */ }
  return { site: IMPORT_SITES[0], name: '' };
}

/** Find a finished game of any account on Chess.com or Lichess, and open it. */
export function outsideGamesForm(doc: Document, ar: boolean, open: (game: OutsideGame) => void): HTMLFormElement {
  const t = (en: string, arabic: string): string => (ar ? arabic : en);
  const last = lastAccount(doc);
  const site = el(doc, 'select', { 'aria-label': t('Site', 'الموقع') }, ...IMPORT_SITES.map((id) => el(doc, 'option', { value: id }, SITE_NAMES[id])));
  site.value = last.site;
  const name = el(doc, 'input', { dir: 'ltr', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', required: '', maxlength: '120',
    'aria-label': t('Username there', 'اسم المستخدم هناك'), placeholder: t('Username', 'اسم المستخدم') });
  name.value = last.name;
  const show = el(doc, 'button', { type: 'submit', class: 'button primary' }, t('Show games', 'اعرض المباريات'));
  const status = el(doc, 'p', { class: 'rd-status', role: 'status' }, t('Any public account. No password is needed.', 'أي حساب عام، ولا نحتاج إلى كلمة مرور.'));
  const rows = el(doc, 'div', { class: 'rd-list' });
  const more = el(doc, 'button', { type: 'button', class: 'button', hidden: '' }, t('Older games', 'مباريات أقدم'));
  const form = el(doc, 'form', { class: 'rd-import' }, el(doc, 'div', { class: 'rd-import-account' }, site, name, show), status, rows, more);

  let asked = 0;
  let older: OutsidePage['older'] = null;
  const row = (game: OutsideGame): HTMLElement => {
    const result = game.result === 'draw' ? t('Draw', 'تعادل') : game.result === 'won' ? t('Won', 'فزت') : t('Lost', 'خسرت');
    const day = new Date(game.endedAt).toLocaleDateString(ar ? dateLocale('ar') : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const made = el(doc, 'button', { type: 'button', class: 'rd-row rd-game' }, el(doc, 'strong', { 'data-result': game.result }, result), ' ',
      el(doc, 'span', {}, el(doc, 'bdi', { dir: 'ltr' }, `${game.opponent}${game.rating ? ` (${game.rating})` : ''}`)), ' ',
      el(doc, 'small', {}, `${game.moves} ${t('moves', 'نقلة')} · ${day}`));
    made.addEventListener('click', () => {
      try { open(game); } catch { status.textContent = t('This game could not be read. Choose another one.', 'تعذّرت قراءة هذه المباراة. اختر مباراة أخرى.'); }
    });
    return made;
  };
  async function load(ask: () => Promise<OutsidePage>): Promise<void> {
    const mine = ++asked;
    show.disabled = more.disabled = true;
    status.textContent = t('Loading…', 'جارٍ التحميل…');
    try {
      const page = await ask();
      if (mine !== asked) return;
      const added = page.games.map(row);
      rows.append(...added);
      older = page.older;
      status.textContent = rows.childElementCount ? '' : older ? t('No finished games in the last months. Older games may have some.', 'لا مباريات منتهية في الشهور الأخيرة. جرّب «مباريات أقدم».') : t('No finished games there yet.', 'لا توجد مباريات منتهية هناك بعد.');
      // The button that was pressed may be gone; the keyboard continues at the first new game.
      if (added.length && rows.childElementCount > added.length) added[0]!.focus();
    } catch (error) {
      if (mine !== asked) return;
      const reason = error instanceof ImportError ? error.reason : 'offline';
      status.textContent = reason === 'missing' ? t('There is no account with this name there.', 'لا يوجد حساب بهذا الاسم هناك.')
        : reason === 'busy' ? t('That site asks us to slow down. Try again in a minute.', 'طلبات كثيرة على ذلك الموقع. حاول مرة أخرى بعد دقيقة.')
        : t('That site did not answer. Check your connection and try again.', 'لم يستجب ذلك الموقع. تأكّد من اتصالك ثم حاول مرة أخرى.');
    }
    show.disabled = more.disabled = false;
    more.hidden = !older;
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const player = accountName(name.value);
    if (!player) {
      status.textContent = t('Write the username only, or paste the profile link.', 'اكتب اسم المستخدم فقط، أو الصق رابط الملف الشخصي.');
      name.focus();
      return;
    }
    const from = site.value as ImportSite;
    try { doc.defaultView?.localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ site: from, name: player })); } catch { /* typed again next time */ }
    rows.replaceChildren();
    older = null;
    void load(() => outsideGames(from, player));
  });
  more.addEventListener('click', () => { if (older) void load(older); });
  return form;
}
