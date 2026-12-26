/**
 * Playing without an account (ADR-0179): the button that starts it on the sign-in card, and the one
 * in the header that opens that card, where registering keeps the guest's games. A visitor without
 * even a guest name has the same header button on every page that reads well without signing in.
 */
import { renderInterpolatedText } from '../i18n/bidi.js';
import type { I18nManager } from '../i18n/manager.js';
import type { AuthSession } from './auth-controller.js';

export interface GuestPanel {
  /** Whether the sign-in card is on the page: opened from the header, or there from the start. */
  readonly open: boolean;
  /** Open a closed card for somebody who asked for something that needs an account. Returns what to tell them. */
  accountNeeded(): string;
  /** Who is here. Null once the saved sign-in was tried and there was none, and after signing out. */
  session(session: AuthSession | null): void;
  dispose(): void;
}

export function mountGuest(doc: Document, i18n: I18nManager, options: {
  /** Whether playing or analysing is what this page is for. */
  readonly offered: boolean;
  /** Whether this page shows the sign-in card at all. */
  readonly hasCard: boolean;
  /** Whether the card is there from the start for somebody signed out, or waits behind the button. */
  readonly startsOpen: boolean;
  readonly start: () => Promise<unknown>;
  readonly onToggle: () => void;
}): GuestPanel {
  const start = doc.getElementById('auth-guest');
  const join = doc.getElementById('auth-join');
  const heading = doc.getElementById('auth-heading');
  const context = doc.getElementById('auth-context');
  const status = doc.getElementById('auth-status');
  const main = doc.getElementById('app-main');
  // Undefined until the saved sign-in has been tried: a member must not see "Sign in" flash by.
  let account: AuthSession | null | undefined;
  let joining = false;

  const draw = (): void => {
    const guest = account?.guest ? account : null;
    const waiting = options.hasCard && (guest !== null || (account === null && !options.startsOpen));
    if (start) start.hidden = guest !== null || !options.offered;
    if (join) {
      join.hidden = !waiting;
      join.textContent = i18n.t(guest ? 'auth.register' : 'auth.signIn');
      join.setAttribute('aria-expanded', String(joining));
    }
    // The button says it already, and the header has little room.
    status?.classList.toggle('sr-only', waiting && guest === null);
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
  /** A "Sign in" link in the page leads to the card, so it opens a card that is closed. */
  const follow = (event: Event): void => {
    if (!join || join.hidden || joining || !(event.target as Element).closest('a[href="#auth"]')) return;
    event.preventDefault();
    toggle();
  };
  start?.addEventListener('click', begin);
  join?.addEventListener('click', toggle);
  main?.addEventListener('click', follow);
  const offLocale = i18n.onLocaleChange(draw);
  draw();

  return {
    get open() { return options.hasCard && (joining || (!account && options.startsOpen)); },
    accountNeeded: () => {
      if (join && !join.hidden && !joining) open(true);
      return i18n.t('auth.guest.accountNeeded');
    },
    session: (session) => {
      account = session;
      joining = false;
      draw();
    },
    dispose: () => {
      offLocale();
      start?.removeEventListener('click', begin);
      join?.removeEventListener('click', toggle);
      main?.removeEventListener('click', follow);
    },
  };
}
