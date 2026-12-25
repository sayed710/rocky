/**
 * Playing without an account (ADR-0179): the button that starts it on the sign-in card, and the one
 * in the header that opens that card again, where registering keeps the guest's games.
 */
import { renderInterpolatedText } from '../i18n/bidi.js';
import type { I18nManager } from '../i18n/manager.js';
import type { AuthSession } from './auth-controller.js';

export interface GuestPanel {
  /** Whether a guest has the sign-in card open. */
  readonly joining: boolean;
  /** Open the card for a guest who asked for something that needs an account. Returns what to tell them. */
  accountNeeded(): string;
  session(session: AuthSession | null): void;
  dispose(): void;
}

export function mountGuest(doc: Document, i18n: I18nManager, options: {
  /** Whether playing or analysing is what this page is for. */
  readonly offered: boolean;
  /** Whether this page shows the sign-in card at all. */
  readonly hasCard: boolean;
  readonly start: () => Promise<unknown>;
  readonly onToggle: () => void;
}): GuestPanel {
  const start = doc.getElementById('auth-guest');
  const join = doc.getElementById('auth-join');
  const heading = doc.getElementById('auth-heading');
  const context = doc.getElementById('auth-context');
  let guest: AuthSession | null = null;
  let joining = false;

  const draw = (): void => {
    if (start) start.hidden = guest !== null || !options.offered;
    if (join) {
      join.hidden = guest === null || !options.hasCard;
      join.setAttribute('aria-expanded', String(joining));
    }
    // Registering is what a guest opens the card for, so it leads there and Enter does it.
    doc.getElementById('auth')?.classList.toggle('auth-joining', guest !== null);
    if (heading) heading.textContent = i18n.t(guest ? 'auth.guest.joinHeading' : 'auth.heading');
    if (context) renderInterpolatedText(context, i18n.t(guest ? 'auth.guest.joinContext' : options.offered ? 'auth.guest.context' : 'auth.context'), { handle: guest?.handle ?? '' });
  };
  const open = (next: boolean): void => {
    joining = next;
    draw();
    options.onToggle();
  };
  const begin = (): void => {
    void options.start().then((started) => {
      // The button that was pressed is gone with its card, so say where to go on from.
      if (started) (doc.getElementById('play-bot') ?? doc.getElementById('app-main'))?.focus();
    });
  };
  const toggle = (): void => {
    open(!joining);
    if (!joining) return;
    const handle = doc.getElementById('auth-handle');
    handle?.focus({ preventScroll: true });
    doc.getElementById('auth')?.scrollIntoView({ block: 'start' });
  };
  start?.addEventListener('click', begin);
  join?.addEventListener('click', toggle);
  const offLocale = i18n.onLocaleChange(draw);
  draw();

  return {
    get joining() { return joining; },
    accountNeeded: () => {
      if (guest && !joining) open(true);
      return i18n.t('auth.guest.accountNeeded');
    },
    session: (session) => {
      guest = session?.guest ? session : null;
      joining = false;
      draw();
    },
    dispose: () => {
      offLocale();
      start?.removeEventListener('click', begin);
      join?.removeEventListener('click', toggle);
    },
  };
}
