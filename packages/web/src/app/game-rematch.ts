/**
 * Rematch on the finished game screen.
 *
 * Against a person this is the existing private challenge with the same terms and swapped colours;
 * against the computer it is a new bot game. The server owns both, so nothing here decides who may
 * play whom. An offer is withdrawn on moving elsewhere in the app and when {@link REMATCH_WINDOW_MS}
 * runs out. A reload finds it again and keeps waiting. Closing the tab cannot withdraw it reliably
 * (the service worker drops requests from a closing page), so it then lapses with the server's own
 * seek lifetime, like any challenge sent from the lobby.
 * The opponent's offers are watched for the same window; after it, offering takes one still open.
 *
 * "New opponent" looks for someone else on the same terms: it takes an open seek that fits, or posts
 * one and leaves the waiting to the lobby.
 */
import type {
  CreateBotGameRequest, CreateSeekRequest, GameSummary, SeekView, TimeControl, Variant,
} from '../api/models.js';
import { renderInterpolatedText } from '../i18n/bidi.js';
import type { I18n, MessageKey } from '../i18n/index.js';
import { HttpError, NetworkError, TimeoutError } from '../net/errors.js';
import type { Players, WsColor } from '../net/ws-protocol.js';
import { botLevelOf } from './game-players.js';

export const REMATCH_POLL_MS = 3_000;
export const REMATCH_WINDOW_MS = 5 * 60_000;
/** A game over for longer than a challenge can stand is one from the archive. */
export const REMATCH_ARCHIVED_AFTER_MS = 10 * 60_000;

export interface RematchGame {
  readonly finished: boolean;
  /** Null for a spectator or a signed-out visitor. */
  readonly myColor: WsColor | null;
  readonly players: Players | null;
  readonly variant: Variant | null;
  readonly timeControl: TimeControl | null;
}

export interface RematchOptions {
  readonly doc: Document;
  readonly i18n: I18n;
  readonly loadInfo: () => Promise<Pick<GameSummary, 'whiteHandle' | 'blackHandle' | 'rated'>>;
  readonly seeks: {
    list(): Promise<readonly SeekView[]>;
    create(body: CreateSeekRequest): Promise<SeekView>;
    cancel(id: string): Promise<void>;
    accept(id: string): Promise<SeekView>;
  };
  readonly createVsBot: (body: CreateBotGameRequest) => Promise<{ readonly id: string }>;
  readonly openGame: (gameId: string) => void;
  readonly openLobby: () => void;
  /** Id of the offer sent from this screen; it outlives a reload, so no other challenge is mistaken for it. */
  readonly ownOffer: { get(): string | null; set(id: string | null): void };
  readonly setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearInterval?: (id: ReturnType<typeof setInterval>) => void;
  readonly now?: () => number;
}

export interface MountedGameRematch {
  setGame(game: RematchGame): void;
  relocalize(): void;
  dispose(): void;
}

interface Terms {
  readonly myId: string;
  readonly opponentId: string;
  readonly variant: Variant;
  readonly timeControl: TimeControl;
  readonly color: 'white' | 'black';
}

function termsOf(game: RematchGame): Terms | null {
  const { finished, myColor, players, variant, timeControl } = game;
  if (!finished || !myColor || !players || !variant || !timeControl) return null;
  return {
    myId: myColor === 'w' ? players.white : players.black,
    opponentId: myColor === 'w' ? players.black : players.white,
    variant,
    timeControl,
    color: myColor === 'w' ? 'black' : 'white',
  };
}

function sameTime(a: TimeControl, b: TimeControl): boolean {
  return a.kind === b.kind && a.initialMs === b.initialMs && a.incrementMs === b.incrementMs && a.delayMs === b.delayMs;
}

/** No answer, or a server failure, says nothing about whether the game was created. */
function isUnanswered(error: unknown): boolean {
  return error instanceof NetworkError || error instanceof TimeoutError || (error instanceof HttpError && error.status >= 500);
}

export function mountGameRematch(options: RematchOptions): MountedGameRematch {
  const { doc, i18n, seeks } = options;
  const startInterval = options.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const stopInterval = options.clearInterval ?? ((id) => clearInterval(id));
  const now = options.now ?? (() => Date.now());
  const byId = (id: string): HTMLElement | null => doc.getElementById(id);
  const section = byId('game-rematch');
  const statusEl = byId('rematch-status');
  const errorEl = byId('rematch-error');
  const buttons = {
    offer: byId('rematch-offer'), cancel: byId('rematch-cancel'),
    accept: byId('rematch-accept'), decline: byId('rematch-decline'), fresh: byId('new-opponent'),
  };

  let terms: Terms | null = null;
  let offer: SeekView | null = null;
  let incoming: SeekView | null = null;
  /** An offer we accepted without hearing back: the game may already exist. */
  let unanswered: SeekView | null = null;
  let accepting: Promise<void> | null = null;
  let opponent = '';
  let note: MessageKey | null = null;
  let failed = false;
  let busy = false;
  let polling = false;
  let opened = false;
  let disposed = false;
  /** Bumped by everything that makes an answer still in flight describe the past. */
  let generation = 0;
  let deadline = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let announced = '';

  /** Live regions are written only when their words change, or every poll would be read aloud again. */
  const announce = (): void => {
    const key = offer ? 'game.rematch.waiting' : incoming ? 'game.rematch.received' : note;
    const template = key ? i18n.t(key) : '';
    const error = failed ? i18n.t('game.rematch.error') : '';
    const next = JSON.stringify([template, opponent, error]);
    if (next === announced) return;
    announced = next;
    if (statusEl) renderInterpolatedText(statusEl, template, { handle: opponent });
    if (errorEl) {
      errorEl.hidden = !failed;
      errorEl.textContent = error;
    }
  };

  const render = (): void => {
    if (section) section.hidden = terms === null;
    if (buttons.offer) buttons.offer.hidden = offer !== null || incoming !== null;
    if (buttons.cancel) buttons.cancel.hidden = offer === null;
    for (const el of [buttons.accept, buttons.decline]) if (el) el.hidden = offer !== null || incoming === null;
    // The computer's level is chosen in the lobby; there is no other opponent to look for here.
    if (buttons.fresh) buttons.fresh.hidden = offer !== null || terms === null || botLevelOf(terms.opponentId) !== undefined;
    // `aria-disabled` rather than `disabled`: a disabled button drops keyboard focus mid-request.
    for (const el of Object.values(buttons)) el?.setAttribute('aria-disabled', String(busy));
    announce();
  };

  const stopPolling = (): void => {
    if (timer !== null) stopInterval(timer);
    timer = null;
  };
  const watch = (): void => {
    deadline = now() + REMATCH_WINDOW_MS;
    timer ??= startInterval(() => {
      if (now() <= deadline || offer || incoming || unanswered) void poll();
      else stopPolling();
    }, REMATCH_POLL_MS);
  };
  const setOffer = (next: SeekView | null): void => {
    offer = next;
    options.ownOffer.set(next?.id ?? null);
  };
  /** Withdrawing is best effort: a seek already gone needs no withdrawing. */
  const withdraw = async (seek: SeekView): Promise<void> => {
    try { await seeks.cancel(seek.id); } catch { /* already matched, declined or expired */ }
  };
  const open = (gameId: string): void => {
    if (opened || disposed) return;
    opened = true;
    stopPolling();
    options.ownOffer.set(null);
    options.openGame(gameId);
  };
  const requestAccept = async (seek: SeekView): Promise<void> => {
    const matched = await seeks.accept(seek.id).catch((error: unknown) => {
      unanswered = !disposed && isUnanswered(error) ? seek : null;
      throw error;
    });
    unanswered = null;
    if (matched.gameId === null) throw new Error('accepted rematch has no game');
    open(matched.gameId);
  };
  /** One acceptance at a time: a button pressed while the poll asks again shares that answer. */
  const accept = (seek: SeekView): Promise<void> =>
    accepting ??= requestAccept(seek).finally(() => { accepting = null; });
  /** Only this opponent's private challenge on the terms just played, colours swapped, is a rematch. */
  const findIncoming = (list: readonly SeekView[], wanted: Terms, rated: boolean): SeekView | null =>
    list.find((seek) => seek.gameId === null && seek.recipientHandle !== undefined
      && seek.creatorId === wanted.opponentId && seek.variant === wanted.variant
      && seek.color === (wanted.color === 'white' ? 'black' : 'white')
      && seek.rated === rated && sameTime(seek.timeControl, wanted.timeControl)) ?? null;

  /** Run one user action at a time; its failure is reported, its late answer is dropped. */
  const act = async (action: (isCurrent: () => boolean) => Promise<void>, focusNext: keyof typeof buttons): Promise<void> => {
    if (busy || disposed || opened || terms === null) return;
    busy = true;
    failed = false;
    note = null;
    const mine = ++generation;
    const isCurrent = (): boolean => mine === generation && !disposed;
    render();
    try {
      await action(isCurrent);
    } catch {
      if (isCurrent()) failed = true;
    }
    if (disposed) return;
    busy = false;
    render();
    const next = buttons[focusNext];
    if (isCurrent() && !opened && next && !next.hidden) next.focus();
  };

  const nameOpponent = async (wanted: Terms): Promise<{ handle: string; rated: boolean }> => {
    const info = await options.loadInfo();
    const handle = wanted.color === 'black' ? info.blackHandle : info.whiteHandle;
    if (!handle) throw new Error('opponent has no public name');
    opponent = handle;
    return { handle, rated: info.rated };
  };

  const poll = async (): Promise<void> => {
    if (polling || busy || disposed || opened || terms === null) return;
    const wanted = terms;
    const mine = generation;
    polling = true;
    try {
      const { rated } = await nameOpponent(wanted);
      if (unanswered) return await accept(unanswered);
      const list = await seeks.list();
      if (mine !== generation || disposed) return;
      if (!offer) {
        const own = options.ownOffer.get();
        offer = (own && list.find((seek) => seek.id === own && seek.creatorId === wanted.myId)) || null;
        if (offer) watch();
      }
      const mineNow = offer && list.find((seek) => seek.id === offer!.id);
      if (mineNow?.gameId) return open(mineNow.gameId);
      incoming = findIncoming(list, wanted, rated);
      if (offer && !mineNow) {
        setOffer(null);
        failed = false;
        note = 'game.rematch.declined';
      }
      if (offer && incoming && offer.id > incoming.id) await settleCrossed(offer, incoming);
      else if (offer && now() > deadline) await expire(offer);
    } catch {
      // A failed poll says nothing about the offer; the next one asks again.
    } finally {
      polling = false;
      if (!disposed) render();
    }
  };

  /** Both asked at once: ids are ordered and seen by both sides, so both keep the lower one. */
  const settleCrossed = (own: SeekView, theirs: SeekView): Promise<void> => act(async (isCurrent) => {
    // A refusal here means the other side took ours first: the next poll opens that game.
    await seeks.cancel(own.id);
    if (!isCurrent()) return;
    setOffer(null);
    await accept(theirs);
  }, 'offer');

  /** The offer stands until the server confirms it is gone: it may be accepted at this very moment. */
  const expire = async (own: SeekView): Promise<void> => {
    const mine = generation;
    await seeks.cancel(own.id);
    if (mine !== generation) return;
    setOffer(null);
    note = 'game.rematch.expired';
  };

  const onOffer = (): Promise<void> => act(async (isCurrent) => {
    const wanted = terms!;
    const { variant, timeControl, color } = wanted;
    const level = botLevelOf(wanted.opponentId);
    if (level) {
      const game = await options.createVsBot({ level, variant, timeControl, color });
      if (isCurrent()) open(game.id);
      return;
    }
    if (unanswered) return accept(unanswered);
    const { handle, rated } = await nameOpponent(wanted);
    const waiting = findIncoming(await seeks.list(), wanted, rated);
    if (!isCurrent()) return;
    if (waiting) return accept(waiting);
    const created = await seeks.create({ opponent: handle, variant, timeControl, rated, color });
    if (!isCurrent()) return withdraw(created);
    setOffer(created);
    watch();
  }, 'cancel');

  const onCancel = (): Promise<void> => act(async () => {
    const own = offer;
    if (!own) return;
    await seeks.cancel(own.id);
    setOffer(null);
  }, 'offer');

  const onAccept = (): Promise<void> => act(async () => {
    const theirs = incoming;
    if (!theirs) return;
    incoming = null;
    await accept(theirs);
  }, 'offer');

  const onDecline = (): Promise<void> => act(async () => {
    const theirs = incoming;
    if (!theirs) return;
    incoming = null;
    await withdraw(theirs);
  }, 'offer');

  const onFresh = (): Promise<void> => act(async (isCurrent) => {
    // The game that acceptance may have made comes before any other.
    if (unanswered) return accept(unanswered);
    const wanted = terms!;
    const { myId, opponentId, variant, timeControl } = wanted;
    const { rated } = await options.loadInfo();
    const list = await seeks.list();
    if (!isCurrent()) return;
    // A reload hides the standing offer until the first poll. Failing to withdraw it stops here: it
    // may have been accepted at this very moment.
    const own = options.ownOffer.get();
    const standing = own && list.find((seek) => seek.id === own && seek.creatorId === myId);
    if (standing && standing.gameId) return open(standing.gameId);
    if (standing) await seeks.cancel(standing.id);
    if (!isCurrent()) return;
    options.ownOffer.set(null);
    const theirs = findIncoming(list, wanted, rated);
    incoming = null;
    if (theirs) await withdraw(theirs);
    const fitting = list.filter((seek) => seek.gameId === null && !seek.recipientHandle
      && seek.variant === variant && seek.rated === rated && sameTime(seek.timeControl, timeControl));
    if (!isCurrent()) return;
    const found = fitting.find((seek) => seek.creatorId !== myId && seek.creatorId !== opponentId);
    if (found) {
      try {
        return await accept(found);
      } catch (error) {
        // No answer may mean a game was made, so the poll asks again rather than making a second one.
        if (isUnanswered(error)) {
          if (isCurrent()) watch();
          throw error;
        }
      }
      // Refused: taken a moment ago, or outside its rating range. Post our own instead.
      if (!isCurrent()) return;
    }
    if (!fitting.some((seek) => seek.creatorId === myId)) {
      const created = await seeks.create({ variant, timeControl, rated, color: 'random' });
      if (!isCurrent()) return withdraw(created);
    }
    opened = true;
    stopPolling();
    options.openLobby();
  }, 'fresh');

  const listeners = [
    [buttons.offer, () => { void onOffer(); }], [buttons.cancel, () => { void onCancel(); }],
    [buttons.accept, () => { void onAccept(); }], [buttons.decline, () => { void onDecline(); }],
    [buttons.fresh, () => { void onFresh(); }],
  ] as const;
  for (const [el, listener] of listeners) el?.addEventListener('click', listener);

  /** Drop everything about the previous game or viewer, withdrawing an offer nobody can now play. */
  const reset = (): void => {
    generation += 1;
    stopPolling();
    if (offer && !opened) {
      void withdraw(offer);
      setOffer(null);
    }
    offer = null;
    incoming = null;
    unanswered = null;
    note = null;
    failed = false;
  };
  render();

  return {
    setGame(game) {
      if (disposed) return;
      const next = termsOf(game);
      if ((next === null) === (terms === null) && next?.opponentId === terms?.opponentId && next?.color === terms?.color) return;
      reset();
      terms = next;
      if (next && !botLevelOf(next.opponentId)) watch();
      render();
    },
    relocalize() {
      if (!disposed) render();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      reset();
      for (const [el, listener] of listeners) el?.removeEventListener('click', listener);
      if (section) section.hidden = true;
    },
  };
}
