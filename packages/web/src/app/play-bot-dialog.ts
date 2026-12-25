/**
 * Play vs Computer dialog — the lobby's bot game launcher.
 *
 * A trigger button "Play vs Computer" opens a native `<dialog>` modal with options
 * for the engine (where there is a choice), its level from 1 to 8, side preference (White, Random, Black), and
 * time control presets or the player's own minutes and increment.
 *
 * The same dialog starts a game between two engines for the player to watch. It then asks for the
 * engine and level of each colour, and the choice of the player's own side goes away.
 *
 * It uses native `<dialog>` for built-in focus trapping and Escape handling. The
 * component owns its DOM and form state, delegating submission to `onSubmit`.
 */
import type { AnalysisEngine, BotLevel, SeekColor, TimeControl } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';
import { el } from './dom.js';
import { BOT_ENGINES, BOT_STEPS, DEFAULT_BOT_STEP, ENGINE_NAMES, type BotStep } from './bot-levels.js';
import {
  CUSTOM_LIMITS, CUSTOM_PRESET_ID, DEFAULT_PRESET_ID, TIME_PRESETS, estimateSpeed, presetToTimeControl, validateCustomTime,
} from './time-presets.js';
import { getSpeedLabel } from './variant-labels.js';

export interface CreateBotGameParams {
  readonly level: BotLevel;
  readonly color: SeekColor;
  readonly timeControl: TimeControl;
  /** The engine playing `color` when the player only watches. */
  readonly against?: BotLevel;
}

export interface PlayBotDialogCallbacks {
  /**
   * Create the game. Resolve the new game id on success, or null on failure after calling
   * {@link PlayBotDialog.setError} — the dialog is modal, so its own error region is the only one
   * the player can see while it is open.
   */
  onSubmit: (params: CreateBotGameParams) => Promise<string | null>;
}

export interface PlayBotDialogOptions {
  readonly doc: Document;
  readonly mount: HTMLElement;
  readonly callbacks: PlayBotDialogCallbacks;
  readonly initialAuthenticated?: boolean;
  readonly i18n: I18nManager;
}

interface ColorOption {
  readonly value: SeekColor;
  readonly labelKey: 'bot.color.white' | 'bot.color.random' | 'bot.color.black';
  readonly glyph: string;
}

const COLOR_OPTIONS: readonly ColorOption[] = [
  { value: 'white', labelKey: 'bot.color.white', glyph: '♔' },
  { value: 'random', labelKey: 'bot.color.random', glyph: '½' },
  { value: 'black', labelKey: 'bot.color.black', glyph: '♚' },
];

const MODES = [
  { value: 'play', labelKey: 'bot.mode.play' },
  { value: 'watch', labelKey: 'bot.mode.watch' },
] as const;

/** The engine and level fields of one side; `rival` is asked for only when two engines play. */
type EngineSide = 'pb' | 'pb-rival';

export class PlayBotDialog {
  private readonly doc: Document;
  private readonly callbacks: PlayBotDialogCallbacks;
  private readonly i18n: I18nManager;
  private readonly unsubscribeLocale: () => void;

  private readonly trigger: HTMLButtonElement;
  private readonly dialog: HTMLDialogElement;
  private readonly form: HTMLFormElement;
  private readonly titleEl: HTMLElement;
  private readonly levelLegend: HTMLElement;
  private readonly rivalEngineLegend: HTMLElement;
  private readonly rivalEngineField: HTMLElement;
  private readonly rivalLevelLegend: HTMLElement;
  private readonly rivalLevelField: HTMLElement;
  private readonly colorField: HTMLElement;
  private readonly colorLegend: HTMLElement;
  private readonly timeLegend: HTMLElement;
  private readonly minutes: HTMLInputElement;
  private readonly increment: HTMLInputElement;
  private readonly minutesLabel: HTMLElement;
  private readonly incrementLabel: HTMLElement;
  private readonly customFields: HTMLElement;
  private readonly unratedNote: HTMLElement;
  private readonly engineLegend: HTMLElement;
  private readonly engineField: HTMLElement;
  private readonly engineHint: HTMLParagraphElement;
  private readonly errorEl: HTMLParagraphElement;
  private readonly submitBtn: HTMLButtonElement;
  private readonly cancelBtn: HTMLButtonElement;

  private pending = false;
  private hasLeela = false;
  private authenticated = false;

  constructor(opts: PlayBotDialogOptions) {
    this.doc = opts.doc;
    this.callbacks = opts.callbacks;
    this.i18n = opts.i18n;
    const d = this.doc;

    // --- Trigger ---
    // The default button treatment, deliberately not `.cg-trigger`. That class adds weight 600 and
    // roomier padding, which makes "Create a game" the one emphasised action on the lobby; giving
    // this trigger the same treatment would put two equally loud calls to action side by side.
    // DESIGN.md's rule is that hierarchy comes from placement and copy rather than a second button
    // style, so this one stays default and sits below the seek builder.
    this.trigger = el(d, 'button', {
      id: 'play-bot',
      type: 'button',
    });
    this.trigger.textContent = this.i18n.t('bot.title');

    // --- Title ---
    this.titleEl = el(d, 'h2', { id: 'pb-dialog-title' }, this.i18n.t('bot.title'));

    // --- Play or watch ---
    const modeSeg = el(d, 'div', { class: 'cg-segmented', role: 'group', 'aria-labelledby': 'pb-dialog-title' },
      ...MODES.map((mode) => this.segment('pb-mode', mode.value, this.i18n.t(mode.labelKey), mode.value === 'play')));

    // --- Engine and level fieldsets ---
    this.engineHint = el(d, 'p', { class: 'cg-hint', id: 'pb-engine-hint' });
    const engine = this.engineFields('pb', 'stockfish', DEFAULT_BOT_STEP);
    this.engineLegend = engine.engineLegend;
    this.engineField = engine.engineField;
    this.engineField.append(this.engineHint);
    this.levelLegend = engine.levelLegend;
    for (const radio of this.engineField.querySelectorAll<HTMLInputElement>('input[name="pb-engine"]')) {
      radio.setAttribute('aria-describedby', 'pb-engine-hint');
    }
    // One level above the other side's, so the two always differ to begin with.
    const rival = this.engineFields('pb-rival', 'stockfish', '4');
    this.rivalEngineLegend = rival.engineLegend;
    this.rivalEngineField = rival.engineField;
    this.rivalLevelLegend = rival.levelLegend;
    this.rivalLevelField = rival.levelField;

    // --- Color fieldset ---
    const colorSeg = el(d, 'div', { class: 'cg-segmented' });
    for (const c of COLOR_OPTIONS) {
      colorSeg.append(
        this.segment('pb-color', c.value, this.i18n.t(c.labelKey), c.value === 'random', c.glyph),
      );
    }
    this.colorLegend = el(d, 'legend', {}, this.i18n.t('bot.color'));
    this.colorField = el(
      d,
      'fieldset',
      { class: 'cg-field' },
      this.colorLegend,
      colorSeg,
    );

    // --- Time control fieldset ---
    const presets = el(d, 'div', { class: 'cg-presets' });
    for (const p of TIME_PRESETS) {
      const speed = estimateSpeed(presetToTimeControl(p.minutes, p.increment));
      presets.append(
        this.chip('pb-time', p.id, p.id, p.id === DEFAULT_PRESET_ID, getSpeedLabel(speed, this.i18n)),
      );
    }
    presets.append(this.chip('pb-time', CUSTOM_PRESET_ID, this.i18n.t('lobby.timeCustom'), false));
    const { minMinutes, maxMinutes, minuteStep, minIncrement, maxIncrement } = CUSTOM_LIMITS;
    this.minutes = this.numberInput('pb-minutes', 10, minMinutes, maxMinutes, minuteStep);
    this.increment = this.numberInput('pb-increment', 0, minIncrement, maxIncrement, 1);
    this.minutesLabel = el(d, 'span', {}, this.i18n.t('lobby.minutes'));
    this.incrementLabel = el(d, 'span', {}, this.i18n.t('lobby.incrementSeconds'));
    this.customFields = el(d, 'div', { class: 'cg-custom', hidden: '' },
      el(d, 'label', { class: 'cg-num' }, this.minutesLabel, this.minutes),
      el(d, 'label', { class: 'cg-num' }, this.incrementLabel, this.increment));
    this.timeLegend = el(d, 'legend', {}, this.i18n.t('bot.timeControl'));
    const timeField = el(
      d,
      'fieldset',
      { class: 'cg-field' },
      this.timeLegend,
      presets,
      this.customFields,
    );

    // --- Unrated notice ---
    this.unratedNote = el(
      d,
      'p',
      { class: 'cg-hint pb-unrated-note' },
      this.i18n.t('bot.unratedNote'),
    );

    // --- Error region ---
    this.errorEl = el(d, 'p', {
      class: 'cg-field-error',
      id: 'pb-error',
      role: 'alert',
      hidden: '',
    });

    // --- Actions ---
    this.submitBtn = el(d, 'button', { type: 'submit', class: 'cg-submit' });
    this.submitBtn.textContent = this.i18n.t('bot.start');
    this.cancelBtn = el(d, 'button', { type: 'button', class: 'cg-cancel' });
    this.cancelBtn.textContent = this.i18n.t('bot.cancel');
    const actions = el(d, 'div', { class: 'cg-actions' }, this.submitBtn, this.cancelBtn);

    // --- Form ---
    this.form = el(d, 'form', { class: 'cg-form', novalidate: '' });
    this.form.append(modeSeg, this.engineField, engine.levelField, this.rivalEngineField, this.rivalLevelField, this.colorField, timeField, this.unratedNote, this.errorEl, actions);

    // --- Dialog ---
    this.dialog = el(d, 'dialog', {
      class: 'pb-dialog',
      'aria-labelledby': 'pb-dialog-title',
    });
    this.dialog.append(this.titleEl, this.form);

    // --- Event Handlers ---
    this.trigger.addEventListener('click', () => this.open());
    this.cancelBtn.addEventListener('click', () => this.close());
    // A create request cannot be recalled once sent — the game is either created or it is not — so
    // the dialog stays put until it settles. Letting Esc or Cancel dismiss it mid-flight would clear
    // `pending` while the request continued, and the caller would then navigate a player who had
    // just cancelled into a game they no longer wanted, or let them submit a second one.
    this.dialog.addEventListener('cancel', (e) => {
      if (this.pending) e.preventDefault();
    });
    this.dialog.addEventListener('close', () => {
      this.setError(null);
    });
    this.form.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.submit();
    });
    this.form.addEventListener('change', (e) => {
      const t = e.target;
      if (t instanceof HTMLInputElement && (t.name === 'pb-mode' || t.name === 'pb-engine')) {
        this.setError(null);
        this.updateSides();
      }
      if (t instanceof HTMLInputElement && t.name === 'pb-time') {
        this.setError(null);
        this.customFields.hidden = t.value !== CUSTOM_PRESET_ID;
        if (!this.customFields.hidden) this.minutes.select();
      }
    });

    this.unsubscribeLocale = this.i18n.onLocaleChange(() => {
      this.relocalize();
    });

    opts.mount.replaceChildren(this.trigger, this.dialog);
    this.setAuthenticated(opts.initialAuthenticated ?? false);
    this.updateSides();
  }

  get isOpen(): boolean {
    return this.dialog.open;
  }

  private chip(name: string, value: string, label: string, checked: boolean, speed?: string): HTMLLabelElement {
    const d = this.doc;
    const input = el(d, 'input', { type: 'radio', name, value });
    if (checked) input.checked = true;
    const parts: (Node | string)[] = [input, el(d, 'span', { class: 'cg-chip-label' }, label)];
    if (speed) parts.push(el(d, 'span', { class: 'cg-chip-speed' }, speed));
    return el(d, 'label', { class: 'cg-chip' }, ...parts);
  }

  private numberInput(id: string, value: number, min: number, max: number, step: number): HTMLInputElement {
    const input = el(this.doc, 'input', {
      type: 'number', id, min: String(min), max: String(max), step: String(step),
      inputmode: step < 1 ? 'decimal' : 'numeric', dir: 'ltr', 'aria-describedby': 'pb-error',
    });
    input.value = String(value);
    return input;
  }

  private segment(name: string, value: string, label: string, checked: boolean, glyph?: string): HTMLLabelElement {
    const d = this.doc;
    const input = el(d, 'input', { type: 'radio', name, value });
    if (checked) input.checked = true;
    const inner = el(d, 'span', { class: 'cg-seg-label' });
    if (glyph) inner.append(el(d, 'span', { class: 'cg-seg-glyph', 'aria-hidden': 'true' }, glyph));
    inner.append(label);
    return el(d, 'label', { class: 'cg-seg' }, input, inner);
  }

  private readChecked(name: string): string | null {
    const input = this.form.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`);
    return input ? input.value : null;
  }

  private chosen<T extends string>(name: string, among: readonly T[], fallback: T): T {
    return among.find((value) => value === this.readChecked(name)) ?? fallback;
  }

  private engineFields(side: EngineSide, engine: AnalysisEngine, step: BotStep) {
    const d = this.doc;
    const engineLegend = el(d, 'legend', {});
    const levelLegend = el(d, 'legend', {});
    const engines = BOT_ENGINES.map((e) => this.segment(`${side}-engine`, e, ENGINE_NAMES[e], e === engine));
    const steps = BOT_STEPS.map((s) => this.segment(`${side}-level`, s, s, s === step));
    return {
      engineLegend, levelLegend,
      engineField: el(d, 'fieldset', { class: 'cg-field' }, engineLegend, el(d, 'div', { class: 'cg-segmented' }, ...engines)),
      levelField: el(d, 'fieldset', { class: 'cg-field' }, levelLegend,
        el(d, 'div', { class: 'cg-segmented pb-levels', dir: 'ltr' }, ...steps)),
    };
  }

  private get watching(): boolean {
    return this.readChecked('pb-mode') === 'watch';
  }

  private levelOf(side: EngineSide): BotLevel {
    const engine = this.chosen(`${side}-engine`, BOT_ENGINES, 'stockfish');
    return `${engine}-${this.chosen(`${side}-level`, BOT_STEPS, DEFAULT_BOT_STEP)}`;
  }

  /** Show the fields the chosen mode needs, and name each for the side it is about. */
  private updateSides(): void {
    const { watching, i18n } = this;
    // The choice of engine is shown once the server says that it has both.
    this.engineField.hidden = !this.hasLeela;
    this.rivalEngineField.hidden = !this.hasLeela || !watching;
    this.rivalLevelField.hidden = !watching;
    this.colorField.hidden = watching;
    this.engineHint.hidden = watching;
    this.engineHint.textContent = i18n.t(`bot.engine.${this.chosen('pb-engine', BOT_ENGINES, 'stockfish')}.blurb`);
    this.engineLegend.textContent = i18n.t(watching ? 'bot.engine.white' : 'bot.engine');
    this.levelLegend.textContent = i18n.t(watching ? 'bot.level.white' : 'bot.level');
    this.rivalEngineLegend.textContent = i18n.t('bot.engine.black');
    this.rivalLevelLegend.textContent = i18n.t('bot.level.black');
    this.unratedNote.textContent = i18n.t(watching ? 'bot.watchNote' : 'bot.unratedNote');
  }

  /** Offer Leela beside Stockfish: only a server that has it can play it. */
  offerLeela(): void {
    this.hasLeela = true;
    const rival = this.form.querySelector<HTMLInputElement>('input[name="pb-rival-engine"][value="leela"]');
    // The more interesting pair, unless the player is already choosing one.
    if (rival && !this.watching) rival.checked = true;
    this.updateSides();
  }

  /** The chosen time, or null after saying which of the player's own numbers is out of range. */
  private readTime(): TimeControl | null {
    const id = this.readChecked('pb-time') ?? DEFAULT_PRESET_ID;
    if (id !== CUSTOM_PRESET_ID) {
      const preset = TIME_PRESETS.find((p) => p.id === id) ?? TIME_PRESETS.find((p) => p.id === DEFAULT_PRESET_ID)!;
      return presetToTimeControl(preset.minutes, preset.increment);
    }
    // An empty field is not zero: `valueAsNumber` reads it as NaN, which fails validation.
    const result = validateCustomTime(this.minutes.valueAsNumber, this.increment.valueAsNumber);
    if (result.ok) return result.timeControl;
    this.setError(this.i18n.t(result.field === 'minutes'
      ? 'lobby.createGame.error.customMinutes' : 'lobby.createGame.error.customIncrement'));
    this[result.field].focus();
    return null;
  }

  private gather(): CreateBotGameParams | null {
    const level = this.levelOf('pb');
    const rival = this.watching ? this.levelOf('pb-rival') : undefined;
    if (rival === level) {
      this.setError(this.i18n.t('bot.error.sameEngine'));
      return null;
    }
    const timeControl = this.readTime();
    if (!timeControl) return null;
    if (rival) return { level: rival, against: level, color: 'white', timeControl };
    return { level, color: (this.readChecked('pb-color') ?? 'random') as SeekColor, timeControl };
  }

  private async submit(): Promise<void> {
    if (this.pending) return;
    this.setError(null);
    const params = this.gather();
    if (!params) return;
    this.setPending(true);

    try {
      const gameId = await this.callbacks.onSubmit(params);
      if (!gameId) {
        this.setPending(false);
      }
      // On success, the caller navigates. Leave pending and open so there is no UI flash.
    } catch (err) {
      this.setError(err instanceof Error ? err.message : String(err));
      this.setPending(false);
    }
  }

  open(): void {
    this.dialog.showModal();
    const checked = this.form.querySelector<HTMLInputElement>('input[name="pb-level"]:checked');
    checked?.focus();
  }

  close(): void {
    // Mirrors the `cancel` guard: nothing dismisses the dialog while a create request is settling.
    if (this.pending) return;
    this.dialog.close();
    if (!this.trigger.disabled) {
      this.trigger.focus();
    }
  }

  setError(message: string | null): void {
    if (message) {
      this.errorEl.textContent = message;
      this.errorEl.hidden = false;
    } else {
      this.errorEl.textContent = '';
      this.errorEl.hidden = true;
    }
  }

  setPending(pending: boolean): void {
    this.pending = pending;
    this.submitBtn.disabled = pending;
    this.submitBtn.textContent = pending
      ? this.i18n.t('bot.starting')
      : this.i18n.t('bot.start');
    this.cancelBtn.disabled = pending;
  }

  setAuthenticated(authed: boolean): void {
    this.authenticated = authed;
    this.trigger.disabled = !authed;
    this.trigger.title = authed
      ? ''
      : this.i18n.t('bot.signInToPlay');
    if (!authed && this.dialog.open) {
      this.close();
    }
  }

  relocalize(): void {
    this.trigger.textContent = this.i18n.t('bot.title');
    this.titleEl.textContent = this.i18n.t('bot.title');
    this.colorLegend.textContent = this.i18n.t('bot.color');
    this.timeLegend.textContent = this.i18n.t('bot.timeControl');
    this.cancelBtn.textContent = this.i18n.t('bot.cancel');
    this.submitBtn.textContent = this.pending ? this.i18n.t('bot.starting') : this.i18n.t('bot.start');
    if (!this.authenticated) {
      this.trigger.title = this.i18n.t('bot.signInToPlay');
    }

    for (const mode of MODES) {
      const radio = this.form.querySelector<HTMLInputElement>(`input[name="pb-mode"][value="${mode.value}"]`);
      const label = radio?.closest('label')?.querySelector('.cg-seg-label');
      if (label) label.textContent = this.i18n.t(mode.labelKey);
    }

    // Retranslate color option labels without disturbing checked radio states
    for (const c of COLOR_OPTIONS) {
      const radio = this.form.querySelector<HTMLInputElement>(`input[name="pb-color"][value="${c.value}"]`);
      const segLabel = radio?.closest('label')?.querySelector('.cg-seg-label');
      if (segLabel) {
        segLabel.replaceChildren(
          el(this.doc, 'span', { class: 'cg-seg-glyph', 'aria-hidden': 'true' }, c.glyph),
          this.doc.createTextNode(this.i18n.t(c.labelKey)),
        );
      }
    }

    // Retranslate time preset speed chips without disturbing checked radio states
    for (const p of TIME_PRESETS) {
      const radio = this.form.querySelector<HTMLInputElement>(`input[name="pb-time"][value="${p.id}"]`);
      const speedSpan = radio?.closest('label')?.querySelector('.cg-chip-speed');
      if (speedSpan) {
        const speed = estimateSpeed(presetToTimeControl(p.minutes, p.increment));
        speedSpan.textContent = getSpeedLabel(speed, this.i18n);
      }
    }
    const custom = this.form.querySelector(`input[name="pb-time"][value="${CUSTOM_PRESET_ID}"]`);
    const customLabel = custom?.closest('label')?.querySelector('.cg-chip-label');
    if (customLabel) customLabel.textContent = this.i18n.t('lobby.timeCustom');
    this.minutesLabel.textContent = this.i18n.t('lobby.minutes');
    this.incrementLabel.textContent = this.i18n.t('lobby.incrementSeconds');

    this.updateSides();
  }

  dispose(): void {
    this.unsubscribeLocale();
  }
}
