import type { GambitClient } from '../api/client.js';
import { OFFERED_VARIANTS, type NewTournament, type TeamView, type Variant } from '../api/models.js';
import type { I18n } from '../i18n/manager.js';
import { HttpError } from '../net/errors.js';
import { el } from './dom.js';
import { openForm, type FormField, type FormValues } from './page-form.js';
import { presetToTimeControl } from './time-presets.js';
import { getVariantLabel } from './variant-labels.js';

const texts = (i18n: I18n) => (en: string, arabic: string): string => (i18n.locale === 'ar' ? arabic : en);
const leave = (doc: Document, path: string): void => doc.defaultView?.location.assign(path);
const variants = (i18n: I18n): NonNullable<FormField['options']> => OFFERED_VARIANTS.map((variant) => [variant, getVariantLabel(variant, i18n)] as const);

const suffix = (): string => crypto.randomUUID().slice(0, 6);
/** A team's address from its name. A name without Latin letters gets a short code instead. */
export function teamSlug(name: string, code: () => string = suffix): string {
  const slug = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').slice(0, 50).replace(/^-|-$/g, '');
  return slug || `team-${code()}`;
}

/** Two teams may share a name, so an address that is taken gets a short code after it. */
export async function createTeam(api: GambitClient, values: FormValues, code: () => string = suffix): Promise<TeamView> {
  const team = { name: values['name']!, description: values['description'] ?? '', visibility: values['visibility'] as TeamView['visibility'] };
  const slug = teamSlug(team.name, code);
  try {
    return await api.teams.create({ ...team, slug });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409) throw error;
    return api.teams.create({ ...team, slug: `${slug.slice(0, 43).replace(/-$/, '')}-${code()}` });
  }
}

function openCreateTeam(doc: Document, api: GambitClient, i18n: I18n): void {
  const t = texts(i18n);
  openForm(doc, i18n.locale === 'ar', {
    title: t('New team', 'فريق جديد'),
    send: t('Create team', 'اعمل الفريق'),
    fields: [
      { name: 'name', label: t('Team name', 'اسم الفريق'), required: true, max: 100 },
      { name: 'visibility', label: t('Who can join', 'مين يقدر ينضم'), options: [
        ['public', t('Anyone', 'أي حد')],
        ['private', t('Private: only members see it', 'خاص: الأعضاء بس يشوفوه')]] },
      { name: 'description', label: t('About the team (optional)', 'عن الفريق (اختياري)'), type: 'textarea', max: 1000 },
    ],
    submit: async (values) => { leave(doc, `/teams/${encodeURIComponent((await createTeam(api, values)).slug)}`); },
  });
}

function openCreateStudy(doc: Document, api: GambitClient, i18n: I18n): void {
  const t = texts(i18n);
  openForm(doc, i18n.locale === 'ar', {
    title: t('New study', 'دراسة جديدة'),
    send: t('Create study', 'اعمل الدراسة'),
    fields: [
      { name: 'name', label: t('Study name', 'اسم الدراسة'), required: true, max: 100 },
      { name: 'visibility', label: t('Who can see it', 'مين يشوفها'), options: [
        ['private', t('Only me', 'أنا بس')],
        ['unlisted', t('Anyone with the link', 'أي حد معاه الرابط')],
        ['public', t('Everyone', 'كل الناس')]] },
      { name: 'variant', label: t('Variant', 'نوع اللعبة'), options: variants(i18n) },
      { name: 'pgn', label: t('Games as PGN (optional)', 'مباريات بصيغة PGN (اختياري)'), type: 'textarea',
        hint: t('Each game becomes a chapter. Without any, the study starts with one empty chapter.',
          'كل مباراة بتبقى فصل. لو سبتها فاضية الدراسة هتبدأ بفصل واحد فاضي.') },
      { name: 'description', label: t('Description (optional)', 'الوصف (اختياري)'), type: 'textarea', max: 1000 },
    ],
    submit: async (values) => {
      const study = await api.studies.create({
        name: values['name']!, description: values['description'] ?? '',
        visibility: values['visibility'] as 'private' | 'unlisted' | 'public', variant: values['variant'] as Variant,
      }, values['pgn'] || { chapter: t('Chapter 1', 'الفصل 1') });
      leave(doc, `/studies/${encodeURIComponent(study.id)}`);
    },
  });
}

/** The tournament that the director's answers describe. */
export function tournamentFrom(values: FormValues): NewTournament {
  const daily = values['pace'] === 'daily';
  return {
    name: values['name']!,
    format: values['format'] as NewTournament['format'],
    variant: daily ? 'standard' : values['variant'] as Variant,
    timeControl: daily ? { kind: 'daily', initialMs: 86_400_000, incrementMs: 0, delayMs: 0 }
      : presetToTimeControl(Number(values['minutes']), Number(values['increment'])),
    ...(values['rounds'] ? { rounds: Number(values['rounds']) } : {}),
    ...(values['duration'] ? { durationMs: Number(values['duration']) * 60_000 } : {}),
  };
}

export function openCreateTournament(doc: Document, api: GambitClient, i18n: I18n): void {
  const t = texts(i18n);
  const live = (values: FormValues): boolean => values['pace'] !== 'daily';
  openForm(doc, i18n.locale === 'ar', {
    title: t('New tournament', 'بطولة جديدة'),
    send: t('Create tournament', 'اعمل البطولة'),
    fields: [
      { name: 'name', label: t('Tournament name', 'اسم البطولة'), required: true, max: 70 },
      { name: 'format', label: t('Format', 'النظام'), options: [
        ['arena', i18n.t('tournaments.format.arena')],
        ['swiss', i18n.t('tournaments.format.swiss')],
        ['round_robin', i18n.t('tournaments.format.roundRobin')]] },
      { name: 'pace', label: t('Pace', 'سرعة اللعب'), when: (values) => values['format'] !== 'arena', options: [
        ['live', t('Live, on the clock', 'مباشر بالساعة')], ['daily', t('One day per move', 'يوم لكل نقلة')]] },
      { name: 'minutes', label: t('Minutes per player', 'الدقايق لكل لاعب'), type: 'number', value: '5', min: 1, max: 180, required: true, when: live },
      { name: 'increment', label: t('Seconds added per move', 'ثواني زيادة لكل نقلة'), type: 'number', value: '0', min: 0, max: 60, required: true, when: live },
      { name: 'duration', label: t('Length in minutes', 'مدة البطولة بالدقايق'), type: 'number', value: '60', min: 5, max: 720, required: true, when: (values) => values['format'] === 'arena' },
      { name: 'rounds', label: t('Rounds', 'عدد الجولات'), type: 'number', value: '5', min: 1, max: 20, required: true, when: (values) => values['format'] === 'swiss' },
      { name: 'variant', label: t('Variant', 'نوع اللعبة'), options: variants(i18n), when: live },
    ],
    submit: async (values) => { leave(doc, `/tournaments/${encodeURIComponent((await api.tournaments.create(tournamentFrom(values))).id)}`); },
  });
}

const GAME_ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

export function openReport(doc: Document, api: GambitClient, i18n: I18n, player: { readonly id: string; readonly handle: string }): void {
  const t = texts(i18n);
  openForm(doc, i18n.locale === 'ar', {
    title: t(`Report ${player.handle}`, `إبلاغ عن ${player.handle}`),
    send: t('Send report', 'ابعت البلاغ'),
    fields: [
      { name: 'reason', label: t('What happened', 'إيه اللي حصل'), options: [
        ['cheating', t('Cheating', 'غش')],
        ['harassment', t('Insults or harassment', 'إهانة أو مضايقة')],
        ['spam', t('Spam', 'رسايل مزعجة')],
        ['other', t('Something else', 'حاجة تانية')]] },
      { name: 'game', label: t('Link of the game (optional)', 'رابط المباراة (اختياري)') },
      { name: 'detail', label: t('Details (optional)', 'التفاصيل (اختياري)'), type: 'textarea', max: 1000,
        hint: t('Only the moderators read this.', 'المشرفين بس هم اللي بيقروا الكلام ده.') },
    ],
    submit: async ({ reason, game, detail }) => {
      const gameId = game && (GAME_ID.exec(game)?.[0] ?? game);
      await api.users.report({ subjectId: player.id, reason: reason!, ...(gameId ? { gameId } : {}), ...(detail ? { detail } : {}) });
      return t('Report sent. The moderators will look into it.', 'البلاغ اتبعت، والمشرفين هيراجعوه.');
    },
  });
}

/** The "Create" button of the teams and studies pages, for whoever is signed in. */
export function mountCreateButton(doc: Document, api: GambitClient, i18n: I18n, page: 'teams' | 'studies') {
  const host = doc.getElementById(`${page}-create`);
  const t = texts(i18n);
  let user: string | null = null;
  const draw = (): void => {
    if (!host) return;
    host.replaceChildren();
    if (user === null) return;
    const button = el(doc, 'button', { type: 'button', class: 'button primary' },
      page === 'teams' ? t('Create team', 'اعمل فريق') : t('Create study', 'اعمل دراسة'));
    button.addEventListener('click', () => (page === 'teams' ? openCreateTeam : openCreateStudy)(doc, api, i18n));
    host.append(button);
  };
  const off = i18n.onLocaleChange(draw);
  return { session(id: string | null): void { user = id; draw(); }, dispose: off };
}
