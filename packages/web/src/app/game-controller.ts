/**
 * Game view controller — a pure, DOM-free orchestrator that bridges
 * {@link GameSync} state to the board UI.
 *
 * It subscribes to {@link GameSync} state changes, projects the current FEN
 * from the authoritative snapshot + live move ledger (using the view-only
 * {@link applyMove} mover), and exposes callbacks for position / status / turn /
 * clock updates. Move submissions are forwarded to {@link GameSync}.
 *
 * This module is the "game view" wiring that M6 requires. It imports from the
 * networking layer (`GameSync`, `GameSyncState`) and the presentation core
 * (`applyMove`) — appropriate for the app composition layer — but never touches
 * the DOM. The concrete DOM wiring (connecting these callbacks to `BoardView`)
 * lands in a later increment.
 */
import type { GameSync, GameSyncState, PresenceInfo } from '../net/game-sync.js';
import type { MoveView, WsColor, Role, Variant, TimeControl } from '../net/ws-protocol.js';
import { applyMove } from '../core/mover.js';
import type { PromotionRole } from '../core/interaction.js';
import { interpolateRemaining } from '@chess-platform/realtime-gateway/latency';
import { isEngineGamePlayers, isHumanGamePlayers } from '@chess-platform/game';
import type { I18nManager } from '../i18n/manager.js';

/**
 * Whether the game is still waiting for a seat's durable readiness before its first move (ADR-0148).
 * The server refuses an early first move on its own; this only keeps the board from offering one.
 */
function awaitingReadiness(state: GameSyncState): boolean {
  const ready = state.ready;
  return ready !== null && state.status?.over === false && state.ply === 0 && !(ready.w && ready.b);
}

/**
 * The unified UI state for game actions, projected from authoritative server state.
 */
export interface GameActionState {
  readonly isPlayer: boolean;
  readonly isHumanGame: boolean;
  /** A finished game is reviewed by its players; one between two engines, by anyone. */
  readonly canReview: boolean;
  readonly connected: boolean;
  readonly isOver: boolean;
  readonly canAbort: boolean;
  readonly drawOffer: 'none' | 'sent' | 'received';
  readonly lastReject: string | null;
  readonly pendingAction: GameSyncState['pendingAction'];
  readonly recovering?: boolean;
  readonly conclusiveJoinRejected?: boolean;
  /** A command awaits its proof (Issue #124): the server refuses every action until it settles. */
  readonly proving?: boolean;
}

export interface GameMetadataState {
  readonly connected: boolean;
  readonly recoveryAvailable: boolean;
  readonly recovering?: boolean;
  readonly role: Role | null;
  readonly myColor: WsColor | null;
  readonly players: { readonly white: string; readonly black: string } | null;
  readonly variant: Variant | null;
  /**
   * The Chess960 starting-position id this game began from, or `null` — for every other variant, for
   * a Chess960 game whose id predates the field, and before the first snapshot arrives.
   *
   * Carried alongside `variant` because it is the same kind of fact: fixed at creation, unchanging
   * for the life of the game, and shown in the metadata strip rather than acted on.
   */
  readonly chess960StartId: number | null;
  readonly timeControl: TimeControl | null;
  readonly presence: PresenceInfo | null;
}

/**
 * Callbacks the controller invokes when the projected game state changes.
 * The consumer (e.g. `bootstrap` or a future game-view module) wires these to
 * the DOM `BoardView` and status elements.
 */
export interface GameControllerCallbacks {
  /** Called when the projected FEN changes (snapshot applied or move replayed). */
  onPosition: (fen: string) => void;
  /** Called when the side-to-move / my-turn status changes. */
  onTurn: (myTurn: boolean) => void;
  onVacation?: (available:boolean, until:number|null)=>void;
  onConditionalTurn?: (ply:number|null) => void;
  /** Called when the clock values change (ms remaining for white / black). */
  /** `active` is the side to move, or null once the game is over. */
  onClock: (whiteMs: number, blackMs: number, daily: boolean, active: WsColor | null) => void;
  /** Called when the game status changes (e.g. "playing", "checkmate 1-0"). */
  onStatus: (text: string) => void;
  /**
   * Called when the last move changes (from/to squares), so the board can
   * highlight it. Called with `null` when there are no moves yet.
   */
  onLastMove?: (from: string | null, to: string | null) => void;
  /**
   * Called when the authoritative move ledger changes, by a move or by a new snapshot. `played` is true
   * when moves were added to a game already on screen, not when the page first shows it.
   */
  onMoves?: (moves: readonly MoveView[], played: boolean) => void;
  /**
   * Called when {@link GameController.lastReplayedMove} changes, including when it becomes `null`.
   *
   * Separate from {@link onPosition} because the two are not the same event: a resync at the
   * position already on screen changes the explainable move without changing the FEN.
   */
  onExplainableChange?: () => void;
  /**
   * Called when server-authorized board ownership changes, including `null`
   * for spectators or a cleared session. Bootstrap also sets orientation here.
   */
  onColor?: (color: WsColor | null) => void;
  /**
   * Called when the availability or status of game actions changes.
   */
  onActionState?: (state: GameActionState) => void;
  /**
   * Called when metadata or presence changes.
   */
  onMetadata?: (state: GameMetadataState) => void;
}

/**
 * Options for constructing a {@link GameController}.
 */
export interface GameControllerOptions {
  readonly gameSync: GameSync;
  readonly callbacks: GameControllerCallbacks;
  /** Injected timer (for tests). */
  readonly setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearInterval?: (id: ReturnType<typeof setInterval>) => void;
  /** Injected clock (for tests). Defaults to Date.now. */
  readonly now?: () => number;
  /** Countdown tick interval in ms (default 100ms). */
  readonly tickIntervalMs?: number;
  readonly i18n: I18nManager;
  readonly onDispose?: (() => void) | undefined;
}

/**
 * Pure, DOM-free game view controller.
 *
 * Create via the composition root, then call {@link GameController.start} to
 * begin listening to `GameSync` state. Call {@link GameController.stop} to
 * unsubscribe. Call {@link GameController.submitMove} to forward a move
 * intention to the server via `GameSync`.
 */
export class GameController {
  private readonly gameSync: GameSync;
  private readonly callbacks: GameControllerCallbacks;
  private readonly _setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  private readonly _clearInterval: (id: ReturnType<typeof setInterval>) => void;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly i18n: I18nManager;
  private readonly onDisposeCallback?: (() => void) | undefined;
  private unsubscribeLocale?: (() => void) | null = null;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private lastState: GameSyncState | null = null;

  private unsubscribe: (() => void) | null = null;
  private currentFen = '';
  /** Backing field for {@link lastReplayedMove}. */
  private lastReplayed: { readonly fen: string; readonly uci: string } | null = null;
  private currentMyTurn: boolean | undefined = undefined;
  private currentLastMove: { from: string; to: string } | null | undefined = undefined;
  private currentMoves: readonly MoveView[] = [];
  /** Whether a ledger from the server has been shown, so that later growth is a played move. */
  private ledgerShown = false;
  private currentClock: { w: number; b: number } | undefined = undefined;
  private lastEmittedSec: { w: number; b: number } | undefined = undefined;
  private currentActionState: GameActionState | undefined = undefined;
  private currentMetadataState: GameMetadataState | undefined = undefined;
  private currentColor: WsColor | null | undefined;

  constructor(options: GameControllerOptions) {
    this.gameSync = options.gameSync;
    this.callbacks = options.callbacks;
    this._setInterval = options.setInterval ?? ((fn, ms) => setInterval(fn, ms));
    this._clearInterval = options.clearInterval ?? ((id) => clearInterval(id));
    this.now = options.now ?? (() => Date.now());
    this.tickIntervalMs = options.tickIntervalMs ?? 100;
    this.i18n = options.i18n;
    this.onDisposeCallback = options.onDispose;
    this.unsubscribeLocale = this.i18n.onLocaleChange(() => {
      if (this.lastState) {
        const statusText = this.statusText(this.lastState);
        this.callbacks.onStatus(statusText);
      }
    });
  }

  /** Start listening to GameSync state changes. */
  start(): void {
    this.unsubscribe = this.gameSync.subscribe((state) => this.handleState(state));
    // Emit the current state immediately (may be pre-join, empty).
    this.handleState(this.gameSync.getState());
  }

  /** Stop listening to state changes and stop GameSync. */
  stop(): void {
    this.stopTimer();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.gameSync.stop();
  }

  /** Teardown the controller (alias for {@link stop}). */
  dispose(): void {
    this.stop();
    this.unsubscribeLocale?.();
    this.unsubscribeLocale = null;
    this.onDisposeCallback?.();
  }

  /** The current projected FEN (valid at the latest applied ply). */
  get fen(): string {
    return this.currentFen;
  }

  /**
   * The last move this controller replayed, with the position it was played from — or `null` when
   * there is no such move.
   *
   * `null` is common and not an error. The server's snapshot is authoritative *at its own ply*, and
   * `MoveView` carries no per-move FEN, so the position before a move is recoverable only for moves
   * this controller applied itself. Joining a game mid-play therefore has nothing to explain until
   * the next move arrives, and a finished game reviewed from a snapshot has nothing to explain at
   * all.
   *
   * That limit is deliberate rather than worked around: recovering earlier positions means either a
   * parallel move-history model on the client or replaying from a starting position the server does
   * not send (and which Chess960 does not have a fixed value for). Explaining arbitrary past moves is
   * its own increment; this is the honest subset that needs no new state.
   */
  get lastReplayedMove(): { readonly fen: string; readonly uci: string } | null {
    return this.lastReplayed;
  }

  /**
   * The full authoritative UCI move sequence from ply 1, or `null` when there is not one.
   *
   * Unlike {@link lastReplayedMove} this is available for a game joined mid-play: the gateway's
   * snapshot carries the whole ledger, so every `MoveView.uci` back to the first is on the wire
   * even when the position each was played from is not.
   *
   * `null` rather than a best effort when the ledger is not a contiguous run from ply 1. An
   * opening is identified by a sequence read from the start, so a gap — or a ledger that begins
   * part-way through — would name an opening for moves that were never played in that order. There
   * is no partial answer to give, and giving one would be wrong rather than incomplete.
   */
  get moveSequence(): readonly string[] | null {
    const state = this.lastState;
    if (state === null || state.snapshot === null) return null;
    const moves = state.moves;
    for (let i = 0; i < moves.length; i++) {
      if (moves[i]!.ply !== i + 1) return null;
    }
    return moves.map((move) => move.uci);
  }

  /**
   * Submit an intended move (UCI) to the server via GameSync. Returns the
   * pending move info, or `null` if the send failed (e.g. not a player or
   * socket not open).
   */
  submitMove(uci: string): { readonly uci: string; readonly clientSeq: number } | null {
    return this.gameSync.submitMove(uci);
  }

  resign(): boolean {
    if (!this.canResign()) return false;
    return this.gameSync.resign();
  }

  abort(): boolean {
    if (!this.canAbort()) return false;
    return this.gameSync.abort();
  }

  vacation():boolean {
    return this.gameSync.vacation();
  }

  offerDraw(): boolean {
    if (!this.canOfferDraw()) return false;
    return this.gameSync.offerDraw();
  }

  acceptDraw(): boolean {
    if (!this.canRespondToDraw()) return false;
    return this.gameSync.acceptDraw();
  }

  declineDraw(): boolean {
    if (!this.canRespondToDraw()) return false;
    return this.gameSync.declineDraw();
  }

  claimFlag(): boolean {
    if (!this.canClaimFlag()) return false;
    return this.gameSync.claimFlag();
  }

  private canResign(): boolean {
    return this.currentActionState?.isPlayer === true &&
           this.currentActionState?.connected === true &&
           !this.currentActionState?.isOver &&
           this.currentActionState?.pendingAction === null &&
           !this.currentActionState?.recovering &&
           !this.currentActionState?.proving;
  }

  private canAbort(): boolean {
    return this.canResign() && this.currentActionState?.canAbort === true;
  }

  private canOfferDraw(): boolean {
    return this.canResign() && this.currentActionState?.drawOffer === 'none';
  }

  private canRespondToDraw(): boolean {
    return this.canResign() && this.currentActionState?.drawOffer === 'received';
  }

  private canClaimFlag(): boolean {
    return this.canResign();
  }

  private startTimer(): void {
    if (this.timerId !== null) return;
    this.timerId = this._setInterval(() => this.tickClock(), this.tickIntervalMs);
  }

  private stopTimer(): void {
    if (this.timerId !== null) {
      this._clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  private tickClock(): void {
    if (this.lastState !== null) {
      this.updateClockDisplay(this.lastState, false);
    }
  }

  private updateClockDisplay(state: GameSyncState, isAuthoritative = false): void {
    if (state.clock === null) return;

    let displayW = state.clock.w;
    let displayB = state.clock.b;

    if (state.status?.over === false && state.turn !== null && state.turnStartedAt !== null) {
      const nowMs = this.now();
      const skewMs = this.gameSync.skew;
      if (state.turn === 'w') {
        displayW = interpolateRemaining(state.clock.w, state.turnStartedAt, nowMs, skewMs);
      } else {
        displayB = interpolateRemaining(state.clock.b, state.turnStartedAt, nowMs, skewMs);
      }
    }

    const used=state.snapshot?.vacationUsed;
    const active=state.status?.over===false && state.turn!==null && !!used;
    const until=active && state.turn && used?.[state.turn] && state.turnStartedAt!==null &&
      state.turnStartedAt>this.now()+this.gameSync.skew ? state.turnStartedAt : null;
    this.callbacks.onVacation?.(!!(active && state.connected && !state.recovering &&
      state.myColor && state.turn===state.myColor && !used?.[state.myColor] && !state.pending &&
      (state.myColor==='w'?displayW:displayB)>0),until);
    // Running out is its own step: the last second also shows as 0 while there is still time on it.
    const shown = (ms: number): number => ms <= 0 ? -1 : Math.floor(ms / 1000);
    const secW = shown(displayW);
    const secB = shown(displayB);

    const shouldEmit = isAuthoritative
      || this.lastEmittedSec === undefined
      || this.lastEmittedSec.w !== secW
      || this.lastEmittedSec.b !== secB;

    if (shouldEmit) {
      this.currentClock = { w: displayW, b: displayB };
      this.lastEmittedSec = { w: secW, b: secB };
      this.callbacks.onClock(displayW, displayB, state.snapshot?.timeControl?.kind === 'daily',
        state.status?.over === false ? state.turn : null);
    }
  }

  /** Project authoritative game state into board, clock, and fair-play control visibility. */
  private handleState(state: GameSyncState): void {
    this.lastState = state;
    // --- Position projection ---
    if (state.snapshot !== null) {
      let fen = state.snapshot.fen;
      // The position immediately before the most recently replayed move, and that move in full.
      // Kept because explaining a move needs the position it was played *from*, and applying a move
      // is one-way — once `fen` advances, the position it came from is gone.
      let previousFen: string | null = null;
      let lastUci: string | null = null;
      // Replay only moves that came after the snapshot ply. The snapshot FEN
      // is already the position at snapshot.ply; the moves ledger includes
      // snapshot moves + live broadcasts, so we must skip the pre-snapshot ones.
      for (const move of state.moves) {
        if (move.ply > state.snapshot.ply) {
          previousFen = fen;
          // The whole UCI, promotion suffix included. The `onLastMove` highlight below deliberately
          // keeps only the two squares because that is all a highlight needs, but `e7e8q` and `e7e8n`
          // are different moves and an explanation of the wrong one would be wrong about everything
          // downstream of it.
          lastUci = move.uci;
          fen = applyMove(fen, {
            from: move.uci.slice(0, 2),
            to: move.uci.slice(2, 4),
            ...(move.uci.length > 4 ? { promotion: move.uci[4] as PromotionRole } : {}),
          });
        }
      }
      const replayed = previousFen !== null && lastUci !== null
        ? { fen: previousFen, uci: lastUci }
        : null;
      // Announced separately from `onPosition`, because the two can change independently. An
      // authoritative snapshot taken at the position already on screen clears the replayed move —
      // there is nothing after the snapshot ply to replay — while the FEN is unchanged, so
      // `onPosition` stays silent and a consumer keyed on it would keep offering to explain a move
      // it can no longer identify. Raised in the Qodo review of PR #135.
      const changed =
        (replayed === null) !== (this.lastReplayed === null) ||
        (replayed !== null &&
          this.lastReplayed !== null &&
          (replayed.fen !== this.lastReplayed.fen || replayed.uci !== this.lastReplayed.uci));
      this.lastReplayed = replayed;
      if (changed) this.callbacks.onExplainableChange?.();
      if (fen !== this.currentFen) {
        this.currentFen = fen;
        this.callbacks.onPosition(fen);
      }
    }

    // Account changes clear ownership before the next server-authorized seat is known.
    if ((state.role !== null || this.currentColor !== undefined) && this.currentColor !== state.myColor) {
      this.currentColor = state.myColor;
      this.callbacks.onColor?.(state.myColor);
    }

    // --- Turn ---
    // Derive myTurn from GameSyncState: it's our turn only when the server
    // assigned us a color, it's our color's turn, and no optimistic move is
    // pending (the pending===null term closes the stale-oracle race during
    // the optimistic window — see M6). Fire onTurn when the *derived* value
    // changes, not just when state.turn changes, because pending toggles
    // while turn stays constant.
    const myTurn = state.turn !== null
      && state.connected
      && state.myColor !== null
      && state.turn === state.myColor
      && state.pending === null
      && !awaitingReadiness(state)
      // While a command awaits its proof the server refuses every other command.
      && state.adjudication !== 'proving'
      && !state.recovering
      // `ended` empties the legal-move map but keeps `turn`: a finished game is nobody's turn.
      && state.status?.over !== true;
    if (myTurn !== this.currentMyTurn) {
      this.currentMyTurn = myTurn;
      this.callbacks.onTurn(myTurn);
    }
    this.callbacks.onConditionalTurn?.(
      state.connected && !state.recovering && state.pending===null && state.status?.over===false &&
      state.turn!==null && state.myColor!==null && state.turn!==state.myColor &&
      state.adjudication!=='proving' && state.snapshot?.timeControl?.kind==='daily' ? state.ply : null
    );

    // --- Clock (with change detection and live countdown timer) ---
    const isLive = state.status?.over === false && state.clock !== null && state.turn !== null && state.turnStartedAt !== null;
    if (isLive) {
      this.startTimer();
    } else {
      this.stopTimer();
    }
    this.updateClockDisplay(state, true);

    // --- Status ---
    const statusText = this.statusText(state);
    this.callbacks.onStatus(statusText);

    // --- Last move ---
    if (this.callbacks.onLastMove) {
      const lastMove = state.moves.length > 0
        ? { from: state.moves[state.moves.length - 1]!.uci.slice(0, 2), to: state.moves[state.moves.length - 1]!.uci.slice(2, 4) }
        : null;
      const changed = (this.currentLastMove === undefined) ||
        (lastMove === null && this.currentLastMove !== null) ||
        (lastMove !== null && (this.currentLastMove === null || this.currentLastMove === undefined ||
          lastMove.from !== this.currentLastMove.from || lastMove.to !== this.currentLastMove.to));
      if (changed) {
        this.currentLastMove = lastMove;
        this.callbacks.onLastMove(lastMove?.from ?? null, lastMove?.to ?? null);
      }
    }

    // --- Move ledger ---
    const previousMoves = this.currentMoves;
    if (state.moves.length !== previousMoves.length ||
        state.moves.some((move, i) => move.ply !== previousMoves[i]!.ply || move.san !== previousMoves[i]!.san)) {
      this.currentMoves = state.moves;
      this.callbacks.onMoves?.(state.moves, this.ledgerShown && state.moves.length > previousMoves.length);
    }
    this.ledgerShown ||= state.snapshot !== null;

    // --- Action State ---
    const isPlayer = state.myColor !== null;
    const players = state.snapshot?.players;
    const isHumanGame = players !== undefined && isHumanGamePlayers(players);
    const canReview = isPlayer || (players !== undefined && isEngineGamePlayers(players));
    const connected = state.connected;
    const isOver = state.status?.over ?? false;
    const canAbort = state.ply < 2 && !state.recovering;
    const drawOffer: 'none' | 'sent' | 'received' = state.myColor === null || state.drawOffer === null || state.recovering
      ? 'none'
      : state.drawOffer === state.myColor
        ? 'sent'
        : 'received';
    const lastReject = state.lastReject ? state.lastReject.message : null;
    const pendingAction = state.pendingAction;
    const recovering = state.recovering;
    const conclusiveJoinRejected = this.gameSync.isConclusiveJoinRejected();
    const proving = state.adjudication === 'proving';

    const actionChanged = this.currentActionState === undefined
      || this.currentActionState.isPlayer !== isPlayer
      || this.currentActionState.isHumanGame !== isHumanGame
      || this.currentActionState.canReview !== canReview
      || this.currentActionState.connected !== connected
      || this.currentActionState.isOver !== isOver
      || this.currentActionState.canAbort !== canAbort
      || this.currentActionState.drawOffer !== drawOffer
      || this.currentActionState.lastReject !== lastReject
      || this.currentActionState.pendingAction !== pendingAction
      || this.currentActionState.recovering !== recovering
      || this.currentActionState.conclusiveJoinRejected !== conclusiveJoinRejected
      || this.currentActionState.proving !== proving;

    if (actionChanged) {
      this.currentActionState = {
        isPlayer,
        isHumanGame,
        canReview,
        connected,
        isOver,
        canAbort,
        drawOffer,
        lastReject,
        pendingAction,
        recovering,
        conclusiveJoinRejected,
        proving,
      };
      if (this.callbacks.onActionState) {
        this.callbacks.onActionState(this.currentActionState);
      }
    }

    // --- Metadata State ---
    const tc1 = this.currentMetadataState?.timeControl ?? null;
    const tc2 = state.snapshot?.timeControl ?? null;
    const timeControlChanged = tc1 === null && tc2 !== null
      || tc1 !== null && tc2 === null
      || (tc1 !== null && tc2 !== null && (
          tc1.kind !== tc2.kind ||
          tc1.initialMs !== tc2.initialMs ||
          tc1.incrementMs !== tc2.incrementMs ||
          tc1.delayMs !== tc2.delayMs
      ));

    const metadataChanged = this.currentMetadataState === undefined
      || this.currentMetadataState.connected !== state.connected
      || this.currentMetadataState.recoveryAvailable !== state.recoveryAvailable
      || this.currentMetadataState.recovering !== state.recovering
      || this.currentMetadataState.role !== state.role
      || this.currentMetadataState.myColor !== state.myColor
      || this.currentMetadataState.players?.white !== state.snapshot?.players.white
      || this.currentMetadataState.players?.black !== state.snapshot?.players.black
      || this.currentMetadataState.variant !== (state.snapshot?.variant ?? null)
      || this.currentMetadataState.chess960StartId !== (state.snapshot?.chess960StartId ?? null)
      || timeControlChanged
      || this.currentMetadataState.presence?.white !== state.presence?.white
      || this.currentMetadataState.presence?.black !== state.presence?.black
      || this.currentMetadataState.presence?.spectators !== state.presence?.spectators;

    if (metadataChanged) {
      this.currentMetadataState = {
        connected: state.connected,
        recoveryAvailable: state.recoveryAvailable,
        recovering: state.recovering,
        role: state.role,
        myColor: state.myColor,
        players: state.snapshot?.players ?? null,
        variant: state.snapshot?.variant ?? null,
        chess960StartId: state.snapshot?.chess960StartId ?? null,
        timeControl: state.snapshot?.timeControl ?? null,
        presence: state.presence ? { ...state.presence } : null,
      };
      if (this.callbacks.onMetadata) {
        this.callbacks.onMetadata(this.currentMetadataState);
      }
    }
  }

  private statusText(state: GameSyncState): string {
    const t = this.i18n.t.bind(this.i18n);
    if (state.status === null) return t('game.status.waiting');
    if (!state.status.over) {
      if (state.turn === null) return t('game.status.waiting');
      // A pending proof outranks readiness: a seat's readiness is itself adjudicated on join.
      if (state.adjudication === 'proving') return t('game.status.adjudicating');
      // Only a genuine stopped snapshot outranks readiness; ordinary unready readiness is unchanged.
      if (state.adjudication === 'stopped') return t('game.status.clocksPaused');
      if (awaitingReadiness(state)) return this.readinessText(state);
      const turnLabel = state.turn === 'w' ? t('game.player.white') : t('game.player.black');
      const turnText = state.turn === state.myColor
        ? t('game.status.yourTurn')
        : t('game.status.turnToMove', { color: turnLabel });
      // SAN comes from the authoritative ledger, including reconnect snapshots.
      // Keep check discoverable without deriving rules from the view-only mover.
      return state.moves.at(-1)?.san.endsWith('+')
        ? t('game.status.inCheck', { turn: turnText, color: turnLabel })
        : turnText;
    }
    // Game over
    const { result, termination, winner } = state.status;
    const winnerLabel = winner === 'w' ? t('game.player.white') : winner === 'b' ? t('game.player.black') : null;
    if (termination === 'checkmate' && winnerLabel) {
      return t('game.status.checkmateWins', { winner: winnerLabel, result });
    }
    if (termination === 'resignation' && winnerLabel) {
      return t('game.status.resignationWins', { winner: winnerLabel, result });
    }
    if (termination === 'timeout' && winnerLabel) {
      return t('game.status.timeoutWins', { winner: winnerLabel, result });
    }
    if (termination === 'stalemate') {
      return t('game.status.stalemateResult', { result });
    }
    if (termination === 'agreement') {
      return t('game.status.agreementResult', { result });
    }
    if (termination === 'insufficient_material') {
      return t('game.status.insufficientMaterialResult', { result });
    }
    if (termination === 'dead_position') {
      return t('game.status.deadPositionResult', { result });
    }
    if (termination === 'fifty_move') {
      return t('game.status.fiftyMoveResult', { result });
    }
    if (termination === 'threefold') {
      return t('game.status.threefoldResult', { result });
    }
    if (termination === 'variant') {
      return t('game.status.variantResult', { result });
    }
    if (termination === 'aborted') {
      return t('game.status.abortedResult');
    }
    if (termination === 'no_show') {
      if (winnerLabel) {
        return t('game.status.noShowWins', { winner: winnerLabel, result });
      }
      return t('game.status.notStarted');
    }
    return `${result}`;
  }

  /** Who the game is waiting for, from the durable readiness the server reported. */
  private readinessText(state: GameSyncState): string {
    const t = this.i18n.t.bind(this.i18n);
    const ready = state.ready!;
    if (state.myColor === null) {
      if (!ready.w && !ready.b) {
        return t('game.status.waitingBoth');
      }
      const colorLabel = ready.w ? t('game.player.black') : t('game.player.white');
      return t('game.status.waitingPlayer', { color: colorLabel });
    }
    if (!ready[state.myColor]) {
      return t('game.status.joining');
    }
    return t('game.status.waitingOpponent');
  }
}
