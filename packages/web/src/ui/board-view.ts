/**
 * BoardView — DOM rendering plus pointer and keyboard input for the chess board.
 *
 * All decisions (selection, legality-driven highlights, promotion, premoves)
 * live in the injected {@link BoardInteraction}; this class only turns state into
 * pixels and turns pointer/click gestures into interaction calls. It emits
 * resolved moves/premoves via `onResult` so the app can submit them to the
 * server (authoritative) and optimistically update the position.
 */
import {
  type Color,
  type Square,
  ranksForOrientation,
  filesForOrientation,
  toSquare,
  squareShade,
  rankIndex,
  pixelToSquare,
  isSquare,
} from '../core/board.js';
import { gradeMark } from './grade-mark.js';
import {boardMarks} from './board-marks.js';
import {boardArrow} from './board-arrow.js';
import { boardPockets, type BoardPockets } from './board-pockets.js';
import { droppedRole, parsePlacement, type Piece } from '../core/position.js';
import type { BoardInteraction, GestureResult, PromotionRole } from '../core/interaction.js';
import type { Premove } from '../core/premove.js';
import { createI18n, type I18n } from '../i18n/manager.js';

const PROMO_ROLES: readonly PromotionRole[] = ['q', 'r', 'b', 'n'];

/**
 * Build the accessible label for a grid cell: square name plus piece description,
 * or `"<sq>, empty"` when there is no piece. Screen readers announce this as the
 * cell's name, so it must unambiguously identify both location and occupant.
 */
function squareAccessibleLabel(i18n: I18n, sq: Square, piece?: Piece): string {
  if (!piece) return i18n.t('board.empty', { square: sq });
  return i18n.t('board.occupied', {
    square: sq,
    color: i18n.t(piece.color === 'w' ? 'board.color.white' : 'board.color.black'),
    piece: i18n.t(`board.piece.${piece.role}`),
  });
}

/** Catalogue values are text, including in the string-built grid's attributes. */
function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * CSS class carrying a piece's image, e.g. `cb-p-wk`. The artwork itself (the
 * Cburnett SVG set) is bound to these classes in `style.css`; the renderer only
 * names the piece, keeping image paths out of the DOM layer.
 */
function pieceClass(color: string, role: string): string {
  return `cb-p-${color}${role}`;
}
const DRAG_THRESHOLD = 6;

/**
 * Most click suppressions kept at once. A release's own click arrives within a few events, but a touch
 * drag usually makes no click at all and touch pointer ids are never reused, so without a cap its entry
 * would stay for the life of the board. The oldest entries are evicted first.
 */
const MAX_PENDING_CLICKS = 16;
/** A ring inside a square of the 800-unit board, wound both ways so its middle stays clear. */
const RING = 'M-46 0a46 46 0 1 1 92 0a46 46 0 1 1-92 0M-35 0a35 35 0 1 0 70 0a35 35 0 1 0-70 0';

/**
 * How long after a release its click can still arrive. A browser sends a release's click within a few
 * milliseconds for mouse and pen; for touch it can hold the click back for double-tap detection (around
 * 300 ms). A click later than this is a new activation, never that release's.
 */
const CLICK_WINDOW_MS = 1000;

/** An event's own time, or now for an event without one. */
function eventTime(event: Event): number {
  return typeof event.timeStamp === 'number' ? event.timeStamp : performance.now();
}

/** A resolved user gesture: either a committed move or a queued premove. */
export type ResolvedMove =
  | { readonly kind: 'move'; readonly move: Premove }
  | { readonly kind: 'premove'; readonly premove: Premove };

/**
 * What the player should be told about their last gesture: a locally rejected move, or that an
 * earlier rejection no longer applies because they did something else.
 */
export type MoveFeedback =
  | { readonly kind: 'illegal'; readonly from: Square; readonly to: Square }
  | { readonly kind: 'clear' };

/** Something to say about a piece beyond what it is: a short mark on its square, and the words for a screen reader. */
export interface BoardNote { readonly mark: string; readonly words: string }

/** Construction-time options for {@link BoardView}. */
export interface BoardViewOptions {
  readonly i18n?: I18n;
  readonly interaction: BoardInteraction;
  readonly orientation?: Color;
  readonly onResult?: (result: ResolvedMove) => void;
  /** Separate from `onResult`, which carries only moves to submit or queue. */
  readonly onFeedback?: (feedback: MoveFeedback) => void;
}

/** Only these grades announce themselves; every other badge is simply there. */
const CELEBRATED:ReadonlySet<string>=new Set(['brilliant','great']);

/**
 * DOM-rendering layer for the interactive chess board.
 *
 * Turns {@link BoardInteraction} state into a grid of ARIA-annotated cells and converts
 * pointer/keyboard gestures back into interaction calls. All decisions (legality,
 * promotion, premoves) live in the injected `BoardInteraction`; this class is
 * presentation-only. Emits resolved moves/premoves via `onResult`.
 */
export class BoardView {
  private readonly i18n: I18n;
  private readonly unsubscribeLocale: () => void;
  private readonly root: HTMLElement;
  private readonly marks?:ReturnType<typeof boardMarks>;
  private markFen='';
  private readonly pockets: BoardPockets | null;
  private readonly interaction: BoardInteraction;
  private readonly onResult: (result: ResolvedMove) => void;
  private readonly onFeedback: (feedback: MoveFeedback) => void;
  private orientation: Color;
  /** The arrow of the shown position: the better move, or the reply a brilliant move survives. */
  private suggestion: {uci:string;cls:string} | null = null;
  private verdict: {move:string;grade:string;color:string}|null=null;
  private pieces = new Map<Square, Piece>();
  private notes: ReadonlyMap<Square, BoardNote> = new Map();

  private dragFrom: Square | null = null;
  private dragging = false;
  private startX = 0;
  private startY = 0;
  private pointerId: number | null = null;
  private floatEl: HTMLElement | null = null;
  /**
   * Pointers whose next click must be swallowed: `abandoned` is true for an abandoned gesture's release
   * (begun under a previous owner, or cut short by another pointer) and false for a drag's own release;
   * `at` is the release's time. An entry goes with that click or with the same pointer pressing again.
   */
  private readonly suppressedClicks = new Map<number, { readonly abandoned: boolean; readonly at: number }>();
  /**
   * The pointer released most recently, so a click with no pointer id can be tied to the release that
   * produced it: a browser dispatches a click straight after its own pointer's release.
   */
  private lastReleasedPointer: number | null = null;
  /** Pointers whose gesture was abandoned and whose release is still awaited. */
  private readonly awaitingRelease = new Set<number>();
  private overlay: HTMLElement | null = null;
  private focusedSquare: Square | null = null;
  /** Removes the window listeners of the drag in progress; null when no drag is listening. */
  private releaseDragListeners: (() => void) | null = null;
  // Held as fields so `destroy` can remove the very same references `addEventListener` received.
  private readonly onAwaitedRelease = (e: PointerEvent): void => this.handleAwaitedRelease(e, true);
  private readonly onAwaitedCancel = (e: PointerEvent): void => this.handleAwaitedRelease(e, false);
  private readonly onClick = (e: MouseEvent): void => this.handleClick(e);
  private readonly onContextMenu = (e: MouseEvent): void => this.handleContextMenu(e);
  private readonly onPointerDown = (e: PointerEvent): void => this.handlePointerDown(e, this.squareAt(e.clientX, e.clientY));
  private readonly onKeyDown = (e: KeyboardEvent): void => this.handleKeyDown(e);
  /** Keep promotion dismissal available while focus is anywhere in the owning document. */
  private readonly onPromotionKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !this.overlay) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancelPromotion();
  };

  /** Mount the board into `root`, attaching all pointer and keyboard listeners. */
  constructor(root: HTMLElement, options: BoardViewOptions) {
    this.root = root;
    this.i18n = options.i18n ?? createI18n();
    this.unsubscribeLocale = this.i18n.onLocaleChange(() => this.localizeAccessibility());
    this.interaction = options.interaction;
    this.orientation = options.orientation ?? 'white';
    root.setAttribute('data-orientation', this.orientation);
    this.onResult = options.onResult ?? (() => undefined);
    this.onFeedback = options.onFeedback ?? (() => undefined);
    this.root.classList.add('cb-board');
    this.root.setAttribute('role', 'grid');
    this.root.setAttribute('aria-label', this.i18n.t('game.board.aria'));
    this.root.setAttribute('aria-rowcount', '8');
    this.root.setAttribute('aria-colcount', '8');
    const tools=root.id?root.ownerDocument?.getElementById?.(root.id+'-mark-tools'):null;
    if(tools)this.marks=boardMarks(root,tools,this.i18n);
    this.pockets = boardPockets(root, this.i18n, this.interaction, {
      // A drag released over the board can still click the slot it began on.
      press: (event, origin) => { if (!this.consumeSuppressedClick(event) && !this.overlay) this.dispatch(this.interaction.tap(origin)); },
      grab: (event, origin) => this.handlePointerDown(event, origin),
    });
    this.root.addEventListener('click', this.onClick);
    this.root.addEventListener('contextmenu', this.onContextMenu);
    this.root.addEventListener('pointerdown', this.onPointerDown);
    this.root.addEventListener('keydown', this.onKeyDown);
    this.render();
  }

  /**
   * Detach from the root element.
   *
   * Mounting is not idempotent: the listeners above are bound to the element, not to this
   * instance, so mounting a second view onto the same element leaves the first one's listeners
   * attached and every gesture is handled twice. Sections whose board element outlives the view —
   * anything rendered into markup that `bootstrap` re-runs over — must call this before remounting.
   */
  destroy(): void {
    this.marks?.dispose();
    this.pockets?.dispose();
    this.unsubscribeLocale();
    this.cancelDrag();
    for (const pointerId of [...this.awaitingRelease]) this.stopAwaiting(pointerId);
    this.closeOverlay();
    this.root.removeEventListener('click', this.onClick);
    this.root.removeEventListener('contextmenu', this.onContextMenu);
    this.root.removeEventListener('pointerdown', this.onPointerDown);
    this.root.removeEventListener('keydown', this.onKeyDown);
  }

  /** Notes on squares; they are drawn with the next position. */
  setNotes(notes: ReadonlyMap<Square, BoardNote>): void { this.notes = notes; }

  /** Set the position: updates both the rendered pieces and the interaction. */
  setPosition(fen: string): void {
    this.suggestion=null;
    this.verdict=null;
    const nextPieces = parsePlacement(fen);
    this.markFen=fen;
    const restorePromotionFocus = this.overlay !== null;
    this.closeOverlay();
    this.pieces = nextPieces;
    this.interaction.setPosition(fen);
    this.render();
    if (restorePromotionFocus) this.focusCurrentSquare();
  }

  /** Replace the last-move highlight, or clear it when the game has no last move. */
  setLastMove(from: Square | null, to: Square | null): void {
    this.interaction.setLastMove(from, to);
    this.render();
  }

  /** The review suggestion belongs to this position and follows board flips. */
  setReviewSuggestion(uci:string|null,reply=false):void {
    this.root.querySelector('.review-suggestion')?.remove();
    this.suggestion=uci&&/^([a-h][1-8]|[QRBNP]@)[a-h][1-8][qrbn]?$/.test(uci)
      ?{uci,cls:reply?'review-suggestion review-reply':'review-suggestion'}:null;
    this.drawSuggestion();
  }

  /** Mark a played move. An empty grade tints its squares without a badge. */
  /** `arriving` slides the piece in; without it a grade that came later is only added. */
  showVerdict(move:string,grade:string,color:string,castle:boolean,arriving=true):void {
    this.verdict={move,grade,color};
    this.drawVerdict(CELEBRATED.has(grade));
    this.renderPockets();
    if(!arriving||this.root.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    const slide=(from:string,to:string)=>{
      const find=(sq:string)=>this.root.querySelector<HTMLElement>('[data-square="'+sq+'"]');
      const a=find(from)?.getBoundingClientRect(),cell=find(to),b=cell?.getBoundingClientRect();
      if(a&&b)cell?.querySelector('.cb-piece')?.animate?.([
        {transform:'translate('+(a.left-b.left)+'px,'+(a.top-b.top)+'px)'},{transform:'translate(0,0)'}
      ],{duration:195,easing:'cubic-bezier(.2,.7,.3,1)'});
    };
    slide(move.slice(0,2),move.slice(2,4));
    const rank=move[1];
    if(rank && castle)slide((move[2]==='g'?'h':'a')+rank,(move[2]==='g'?'f':'d')+rank);
  }

  private drawVerdict(celebrate=false):void {
    if(!this.verdict)return;
    const {move,grade,color}=this.verdict;
    this.root.querySelectorAll('.review-badge').forEach(badge=>badge.remove());
    this.root.querySelectorAll('.review-celebrate').forEach(cell=>cell.classList.remove('review-celebrate'));
    for(const offset of [0,2]){
      const cell=this.root.querySelector<HTMLElement>('[data-square="'+move.slice(offset,offset+2)+'"]');
      if(!cell)continue;
      cell.classList.add('review-square');
      cell.style.setProperty('--verdict',color);
      if(offset===0||!grade)continue;
      const badge=this.root.ownerDocument.createElement('span');
      badge.className='review-badge';
      badge.append(gradeMark(this.root.ownerDocument,grade));
      if(celebrate)cell.classList.add('review-celebrate');
      cell.append(badge);
    }
  }

  /** The hands, with the piece to drop marked while a hint asks for it (`N@N@`). */
  private renderPockets():void {
    const hint=/^([QRBNP]@)\1$/.exec(this.verdict?.move??'');
    this.pockets?.render(this.markFen,hint?.[1]);
  }

  private drawSuggestion():void {
    if(!this.suggestion)return;
    const {uci,cls}=this.suggestion;
    const flipped=this.orientation==='black';
    const center=(v:number)=>50+100*(flipped?7-v:v);
    const toX=center(uci.charCodeAt(2)-97),toY=center(8-Number(uci[3]));
    // A dropped piece comes from no square: a ring marks where it lands.
    const drop=uci[1]==='@';
    const x=center(uci.charCodeAt(0)-97),y=center(8-Number(uci[1]));
    if(!drop&&x===toX&&y===toY)return;
    const ns='http://www.w3.org/2000/svg';
    const svg=this.root.ownerDocument.createElementNS(ns,'svg');
    svg.setAttribute('viewBox','0 0 800 800');
    svg.setAttribute('aria-hidden','true');
    svg.setAttribute('class',cls);
    const arrow=this.root.ownerDocument.createElementNS(ns,'path');
    const {transform,d}=drop?{transform:'translate('+toX+' '+toY+')',d:RING}:boardArrow(x,y,toX-x,toY-y);
    arrow.setAttribute('transform',transform);
    arrow.setAttribute('d',d);
    svg.appendChild(arrow);
    this.root.appendChild(svg);
  }

  /** Inform the interaction layer whose turn it is, enabling or disabling move input. */
  setTurn(myTurn: boolean): void {
    this.interaction.setTurn(myTurn);
    // A surviving selection's destinations change with the turn; show and describe them now.
    // Without a selection nothing visible changed, so the DOM is left alone.
    if (this.interaction.highlights().selected !== null) this.render();
    // The caller is still applying the opponent's move; answer it once that is finished.
    if (myTurn && this.interaction.hasPremove) queueMicrotask(() => this.playPremove());
  }

  /** Play the queued premove, or drop it when the opponent's move made it illegal. */
  private playPremove(): void {
    if (this.interaction.hasPremove) this.dispatch(this.interaction.applyPremove());
  }

  /** A right-click takes the queued premove back. */
  private handleContextMenu(event: MouseEvent): void {
    if (!this.interaction.hasPremove) return;
    event.preventDefault();
    this.interaction.clearPremoves();
    this.dispatch({ kind: 'none' });
  }

  /** Accept or ignore move input; disabling also dismisses an open promotion chooser. */
  setInputEnabled(enabled: boolean): void {
    if (!enabled && this.overlay) this.cancelPromotion();
    if (!enabled) this.abandonGesture();
    this.interaction.setInputEnabled(enabled);
    this.render();
  }

  /**
   * Change whose pieces may be moved (`null`: nobody). A drag or promotion chooser opened for the
   * previous owner is abandoned with it; focus and keyboard navigation are untouched.
   */
  setPlayerColor(color: Color | null): void {
    if (color === this.interaction.playerColor) return;
    if (this.overlay) this.cancelPromotion();
    // A pointer gesture still in progress belongs to the previous owner.
    this.abandonGesture();
    this.interaction.setPlayerColor(color);
    this.render();
  }

  /** Toggle the board between white-at-bottom and black-at-bottom orientations. */
  flip(): void {
    this.orientation = this.orientation === 'white' ? 'black' : 'white';
    // The game screen seats each player on their own side of the board from this.
    this.root.setAttribute('data-orientation', this.orientation);
    this.render();
  }

  /** The color whose pieces appear at the bottom of the board. */
  get orientationColor(): Color {
    return this.orientation;
  }

  // ---- input ---------------------------------------------------------------

  private squareAt(clientX: number, clientY: number): Square | null {
    const rect = this.root.getBoundingClientRect();
    return pixelToSquare(
      { x: clientX - rect.left, y: clientY - rect.top },
      rect.width,
      this.orientation,
    );
  }

  private handleClick(event: MouseEvent): void {
    if (this.consumeSuppressedClick(event)) return;
    if (this.overlay) return;
    const sq = this.squareAt(event.clientX, event.clientY);
    if (!sq) return;
    this.focusedSquare = sq;
    this.dispatch(this.interaction.tap(sq));
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (this.overlay || !(event.target instanceof Element)) return;
    const cell = event.target.closest<HTMLElement>('.cb-sq[data-square]');
    if (!cell || !this.root.contains(cell)) return;
    const square = cell.dataset['square'];
    if (square === undefined || !isSquare(square)) return;

    const activatesSquare = event.key === 'Enter'
      || event.key === ' '
      || event.key === 'Spacebar'
      || event.code === 'Space';
    if (activatesSquare) {
      event.preventDefault();
      this.focusedSquare = square;
      this.dispatch(this.interaction.tap(square));
      return;
    }

    const cells = Array.from(this.root.querySelectorAll<HTMLElement>('.cb-sq[data-square]'));
    const currentIndex = cells.indexOf(cell);
    if (currentIndex === -1) return;
    const row = Math.floor(currentIndex / 8);
    const column = currentIndex % 8;
    let nextRow = row;
    let nextColumn = column;
    switch (event.key) {
      case 'ArrowUp': nextRow -= 1; break;
      case 'ArrowDown': nextRow += 1; break;
      case 'ArrowLeft': nextColumn -= 1; break;
      case 'ArrowRight': nextColumn += 1; break;
      case 'Home':
        if (event.ctrlKey) {
          nextRow = 0;
          nextColumn = 0;
        } else {
          nextColumn = 0;
        }
        break;
      case 'End':
        if (event.ctrlKey) {
          nextRow = 7;
          nextColumn = 7;
        } else {
          nextColumn = 7;
        }
        break;
      case 'PageUp':
        nextRow = 0;
        break;
      case 'PageDown':
        nextRow = 7;
        break;
      default: return;
    }

    event.preventDefault();
    if (nextRow < 0 || nextRow > 7 || nextColumn < 0 || nextColumn > 7) return;
    const nextCell = cells[(nextRow * 8) + nextColumn];
    const nextSquare = nextCell?.dataset['square'];
    if (!nextCell || nextSquare === undefined || !isSquare(nextSquare)) return;
    this.focusedSquare = nextSquare;
    for (const candidate of cells) candidate.tabIndex = candidate === nextCell ? 0 : -1;
    nextCell.focus();
  }

  /** `sq` is the square under the pointer, or the pocket piece it pressed (`N@`). */
  private handlePointerDown(event: PointerEvent, sq: Square | null): void {
    if(event.button===2)return;
    if (this.overlay) return;
    if (!sq) return;
    // The same pointer pressing again: its earlier release made no click here, and any wait for it is over.
    this.suppressedClicks.delete(event.pointerId);
    this.stopAwaiting(event.pointerId);
    // A new press ends any gesture still in progress. Another pointer's gesture is abandoned (its
    // release must not tap); the same pointer pressing again means its release was lost.
    if (this.releaseDragListeners && this.pointerId !== event.pointerId) this.abandonGesture();
    else this.cancelDrag();
    this.dragFrom = sq;
    this.dragging = false;
    this.startX = event.clientX;
    this.startY = event.clientY;
    this.pointerId = event.pointerId;
    const move = (e: PointerEvent): void => this.handlePointerMove(e);
    const up = (e: PointerEvent): void => {
      if (e.pointerId !== this.pointerId) return; // another pointer's release is not this drag's
      this.lastReleasedPointer = e.pointerId;
      this.releaseDragListeners?.();
      this.handlePointerUp(e);
    };
    // The browser can take a pointer over (a pan, a system gesture); that pointer then never releases.
    const cancel = (e: PointerEvent): void => {
      if (e.pointerId !== this.pointerId) return;
      const wasDragging = this.dragging;
      this.cancelDrag();
      if (!wasDragging) return;
      this.interaction.cancelPromotion();
      this.render();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    this.releaseDragListeners = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      this.releaseDragListeners = null;
    };
  }

  /**
   * Wait for the release of a pointer whose gesture was abandoned, then swallow that pointer's click
   * whenever it arrives. Any number of pointers can be awaited at once; each waits only for itself.
   */
  private awaitCancelledRelease(pointerId: number): void {
    if (this.awaitingRelease.size === 0) {
      window.addEventListener('pointerup', this.onAwaitedRelease);
      window.addEventListener('pointercancel', this.onAwaitedCancel);
    }
    this.awaitingRelease.add(pointerId);
  }

  private handleAwaitedRelease(event: PointerEvent, released: boolean): void {
    if (!this.awaitingRelease.has(event.pointerId)) return;
    this.stopAwaiting(event.pointerId);
    // A cancelled pointer never clicks, so only a real release leaves a click to swallow.
    if (!released) return;
    // A release off the board makes no click here, so there is nothing to swallow.
    if (this.squareAt(event.clientX, event.clientY)) this.suppressClickFrom(event, true);
  }

  private stopAwaiting(pointerId: number): void {
    if (!this.awaitingRelease.delete(pointerId) || this.awaitingRelease.size > 0) return;
    window.removeEventListener('pointerup', this.onAwaitedRelease);
    window.removeEventListener('pointercancel', this.onAwaitedCancel);
  }

  /** Swallow the next click produced by `pointerId`, whenever it arrives. */
  private suppressClickFrom(release: PointerEvent, abandoned: boolean): void {
    this.suppressedClicks.set(release.pointerId, { abandoned, at: eventTime(release) });
    for (const oldest of this.suppressedClicks.keys()) {
      if (this.suppressedClicks.size <= MAX_PENDING_CLICKS) break;
      this.suppressedClicks.delete(oldest);
    }
  }

  /**
   * If `event` is a click a recorded release produced, return true (and forget that entry, except as
   * described below for an abandoned release on an engine without pointer ids). Modern
   * browsers deliver `click` as a PointerEvent carrying the id of the pointer behind it, whenever it
   * arrives, so the id decides. A click with no pointer (assistive technology, keyboard,
   * `element.click()`) has `pointerType` '' and never counts.
   *
   * On an engine whose clicks carry no pointer fields, a click cannot be attributed to a pointer, so a
   * choice is unavoidable. Only releases within {@link CLICK_WINDOW_MS} can be its own; older records
   * are dropped. Safety first: an abandoned gesture must never act, and its click may come before or
   * after another finger's, so every click within that window of an abandoned release is swallowed,
   * and the record stays until the window closes. At worst a genuine tap within that window is
   * swallowed and simply repeated. Otherwise it is taken to be the last released pointer's.
   */
  private consumeSuppressedClick(event: MouseEvent): boolean {
    if (this.suppressedClicks.size === 0) return false;
    const click = event as Partial<PointerEvent>;
    if (click.pointerType === '') return false;
    if (click.pointerId !== undefined) return this.suppressedClicks.delete(click.pointerId);
    const now = eventTime(event);
    for (const [pointerId, record] of this.suppressedClicks) {
      if (now - record.at > CLICK_WINDOW_MS) this.suppressedClicks.delete(pointerId);
    }
    for (const record of this.suppressedClicks.values()) {
      if (record.abandoned) return true;
    }
    const last = this.lastReleasedPointer;
    return last !== null && this.suppressedClicks.delete(last);
  }

  /**
   * Abandon the pointer gesture in progress without acting on it. Cancelling removes its pointer-up
   * handler, so wait for its release and swallow that click, or it would tap; a drag it started is
   * undone (selection cleared, floating piece removed).
   */
  private abandonGesture(): void {
    if (this.releaseDragListeners && this.pointerId !== null) this.awaitCancelledRelease(this.pointerId);
    const wasDragging = this.dragging;
    this.cancelDrag();
    if (!wasDragging) return;
    this.interaction.cancelPromotion();
    this.render();
  }

  /** Abandon a drag in progress: stop listening, drop the floating piece, forget the gesture. */
  private cancelDrag(): void {
    this.releaseDragListeners?.();
    this.endFloat();
    this.dragging = false;
    this.dragFrom = null;
    this.pointerId = null;
  }

  private handlePointerMove(event: PointerEvent): void {
    if (this.dragFrom === null || event.pointerId !== this.pointerId) return;
    if (!this.dragging) {
      const dist = Math.hypot(event.clientX - this.startX, event.clientY - this.startY);
      if (dist < DRAG_THRESHOLD) return;
      const res = this.interaction.dragStart(this.dragFrom);
      if (res.kind === 'none') {
        this.dragFrom = null;
        return;
      }
      this.dragging = true;
      this.onFeedback({ kind: 'clear' });
      this.beginFloat(this.dragFrom);
      this.render();
    }
    this.moveFloat(event.clientX, event.clientY);
  }

  private handlePointerUp(event: PointerEvent): void {
    if (!this.dragging || this.dragFrom === null) {
      this.dragFrom = null;
      return;
    }
    const target = this.squareAt(event.clientX, event.clientY);
    const from = this.dragFrom;
    this.endFloat();
    this.dragging = false;
    this.dragFrom = null;
    // A drag from the board that ended off it makes no click here.
    if (target || !isSquare(from)) this.suppressClickFrom(event, false);
    if (target) {
      this.dispatch(this.interaction.drop(from, target));
    } else {
      this.interaction.cancelPromotion();
      this.render();
    }
  }

  // ---- gesture results -----------------------------------------------------

  private dispatch(result: GestureResult): void {
    switch (result.kind) {
      case 'none':
        this.onFeedback({ kind: 'clear' });
        this.render();
        return;
      case 'illegal':
        this.render();
        this.onFeedback({ kind: 'illegal', from: result.from, to: result.to });
        return;
      case 'select':
      case 'deselect':
        this.onFeedback({ kind: 'clear' });
        this.render();
        return;
      case 'move':
        this.onFeedback({ kind: 'clear' });
        this.onResult({ kind: 'move', move: result.move });
        this.render();
        return;
      case 'premove':
        this.onFeedback({ kind: 'clear' });
        this.onResult({ kind: 'premove', premove: result.premove });
        this.render();
        return;
      case 'promotion':
        this.onFeedback({ kind: 'clear' });
        this.showPromotion(result.to);
        return;
      default: {
        const unhandled: never = result;
        throw new Error(`unhandled gesture result ${JSON.stringify(unhandled)}`);
      }
    }
  }

  // ---- floating drag piece -------------------------------------------------

  private beginFloat(sq: Square): void {
    const dropped = droppedRole(sq);
    const p = dropped ? { color: this.interaction.ownsPocket('white') ? 'w' : 'b', role: dropped } : this.pieces.get(sq);
    if (!p) return;
    const el = document.createElement('div');
    el.className = `cb-float ${pieceClass(p.color, p.role)}`;
    const cell = this.root.getBoundingClientRect().width / 8;
    el.style.width = `${cell}px`;
    el.style.height = `${cell}px`;
    document.body.appendChild(el);
    this.floatEl = el;
  }

  private moveFloat(x: number, y: number): void {
    if (!this.floatEl) return;
    const half = this.floatEl.offsetWidth / 2;
    this.floatEl.style.left = `${x - half}px`;
    this.floatEl.style.top = `${y - half}px`;
  }

  private endFloat(): void {
    this.floatEl?.remove();
    this.floatEl = null;
  }

  // ---- promotion overlay ---------------------------------------------------

  private showPromotion(to: Square): void {
    this.closeOverlay();
    this.focusedSquare = to;
    const color: Piece['color'] = rankIndex(to) === 7 ? 'w' : 'b';
    const overlay = document.createElement('div');
    overlay.className = 'cb-promotion';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', this.i18n.t('board.promotion.choose'));
    for (const role of PROMO_ROLES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cb-promo-choice ${pieceClass(color, role)}`;
      btn.setAttribute('data-promotion-role', role);
      btn.setAttribute('aria-label', this.i18n.t('board.promotion.to', { piece: this.i18n.t(`board.piece.${role}`) }));
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closeOverlay();
        this.dispatch(this.interaction.resolvePromotion(role));
      });
      overlay.appendChild(btn);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cb-promo-cancel';
    cancel.textContent = '\u2715';
    cancel.setAttribute('aria-label', this.i18n.t('board.promotion.cancel'));
    cancel.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cancelPromotion();
    });
    overlay.appendChild(cancel);
    this.overlay = overlay;
    // Firefox leaves a partly visible focused element where it is; on a short landscape viewport that
    // put most of the focused choice below the fold. Reveal it whole, as Chromium already does.
    overlay.addEventListener('focusin', (event) => {
      if (event.target instanceof HTMLElement) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    // Re-render rather than append: the covered squares leave the tab order while the chooser is open.
    this.render();
    this.root.ownerDocument.addEventListener('keydown', this.onPromotionKeyDown, true);
    const first = overlay.querySelector('button');
    if (first instanceof HTMLElement) first.focus();
  }

  /** Update names in place: a locale switch preserves square/dialog focus and board geometry. */
  private localizeAccessibility(): void {
    this.root.setAttribute('aria-label', this.i18n.t('game.board.aria'));
    const highlights = this.interaction.highlights();
    for (const cell of this.root.querySelectorAll<HTMLElement>('[data-square]')) {
      const sq = cell.dataset.square;
      if (!sq || !isSquare(sq)) continue;
      cell.setAttribute('aria-label', squareAccessibleLabel(this.i18n, sq, this.pieces.get(sq)));
      const states: string[] = [];
      if (highlights.legal.includes(sq)) states.push(this.i18n.t(this.pieces.has(sq) ? 'board.state.capture' : 'board.state.legal'));
      if (highlights.lastMove?.includes(sq)) states.push(this.i18n.t('board.state.last'));
      if (highlights.premove?.includes(sq)) states.push(this.i18n.t('board.state.premove'));
      if (states.length) cell.setAttribute('aria-description', states.join(', '));
      else cell.removeAttribute('aria-description');
    }
    this.renderPockets();
    if (this.overlay) {
      this.overlay.setAttribute('aria-label', this.i18n.t('board.promotion.choose'));
      const choices = this.overlay.querySelectorAll<HTMLButtonElement>('[data-promotion-role]');
      for (const choice of choices) {
        const role = choice.dataset.promotionRole;
        if (role !== 'q' && role !== 'r' && role !== 'b' && role !== 'n') continue;
        choice.setAttribute('aria-label', this.i18n.t('board.promotion.to', { piece: this.i18n.t(`board.piece.${role}`) }));
      }
      this.overlay.querySelector('.cb-promo-cancel')?.setAttribute('aria-label', this.i18n.t('board.promotion.cancel'));
    }
  }

  /** Cancel the pending promotion and return keyboard focus to its destination square. */
  private cancelPromotion(): void {
    this.interaction.cancelPromotion();
    this.closeOverlay();
    this.render();
    this.focusCurrentSquare();
  }

  /** Return focus to the board's current roving-focus square. */
  private focusCurrentSquare(): void {
    if (this.focusedSquare) {
      this.root.querySelector<HTMLElement>(`[data-square="${this.focusedSquare}"]`)?.focus();
    }
  }

  private closeOverlay(): void {
    if (!this.overlay) return;
    this.root.ownerDocument.removeEventListener('keydown', this.onPromotionKeyDown, true);
    this.overlay.remove();
    this.overlay = null;
  }

  // ---- rendering -----------------------------------------------------------

  private render(): void {
    const hl = this.interaction.highlights();
    const legal = new Set(hl.legal);
    const premove = new Set(hl.premove);
    const last = new Set<Square>(hl.lastMove ?? []);
    const lastMoveTo = hl.lastMove ? hl.lastMove[1] : null;
    const ranks = ranksForOrientation(this.orientation);
    const files = filesForOrientation(this.orientation);
    this.focusedSquare ??= toSquare(files[0]!, ranks[0]!);
    const activeElement = this.root.ownerDocument?.activeElement;
    const restoreSquareFocus = activeElement !== undefined
      && activeElement !== null
      && typeof HTMLElement !== 'undefined'
      && activeElement instanceof HTMLElement
      && this.root.contains(activeElement)
      && activeElement.matches('.cb-sq[data-square]');

    const rowElements: string[] = [];
    for (let r = 0; r < ranks.length; r++) {
      const rank = ranks[r]!;
      const rowIndex = r + 1;
      const cellElements: string[] = [];
      for (let c = 0; c < files.length; c++) {
        const file = files[c]!;
        const colIndex = c + 1;
        const sq = toSquare(file, rank);
        const piece = this.pieces.get(sq);
        const classes = ['cb-sq', `cb-${squareShade(sq)}`];
        if (sq === hl.selected) classes.push('cb-selected');
        if (last.has(sq)) classes.push('cb-last');
        if (premove.has(sq)) classes.push('cb-premove');
        if (legal.has(sq)) classes.push(piece ? 'cb-capture' : 'cb-legal');
        const label = escapeAttribute(squareAccessibleLabel(this.i18n, sq, piece));
        const dragged = this.dragging && sq === this.dragFrom ? ' cb-dragging' : '';
        const note = this.notes.get(sq);
        const inner = (piece
          ? `<span class="cb-piece ${pieceClass(piece.color, piece.role)}${dragged}" aria-hidden="true"></span>`
          : '') + (note ? `<span class="cb-note" aria-hidden="true">${escapeAttribute(note.mark)}</span>` : '');
        // Algebraic coordinates belong to the board, so they move with its orientation. Rank labels
        // live on the visible left edge and file labels on the visible bottom edge: exactly once per
        // rank/file, never a second gutter that can desynchronise when the board flips.
        const rankCoordinate = file === files[0]
          ? `<span class="cb-coordinate cb-rank" aria-hidden="true">${rank + 1}</span>`
          : '';
        const fileCoordinate = rank === ranks[7]
          ? `<span class="cb-coordinate cb-file" aria-hidden="true">${String.fromCharCode(97 + file)}</span>`
          : '';

        const states: string[] = note ? [note.words] : [];
        if (legal.has(sq)) {
          states.push(this.i18n.t(piece ? 'board.state.capture' : 'board.state.legal'));
        }
        if (last.has(sq)) {
          states.push(this.i18n.t('board.state.last'));
        }
        if (premove.has(sq)) {
          states.push(this.i18n.t('board.state.premove'));
        }
        
        const descAttr = states.length > 0 ? ` aria-description="${escapeAttribute(states.join(', '))}"` : '';

        const currentAttr = sq === lastMoveTo ? ' aria-current="true"' : '';

        cellElements.push(
          `<div class="${classes.join(' ')}" role="gridcell" data-square="${sq}" aria-label="${label}" aria-selected="${sq === hl.selected}" aria-rowindex="${rowIndex}" aria-colindex="${colIndex}" tabindex="${sq === this.focusedSquare && !this.overlay ? '0' : '-1'}"${descAttr}${currentAttr}>${rankCoordinate}${fileCoordinate}${inner}</div>`,
        );
      }
      rowElements.push(
        `<div class="cb-row" role="row" aria-rowindex="${rowIndex}">${cellElements.join('')}</div>`,
      );
    }
    // Preserve the overlay across re-renders.
    this.root.innerHTML = rowElements.join('');
    this.drawVerdict();
    this.drawSuggestion();
    this.marks?.render(this.orientation==='black',this.markFen);
    this.renderPockets();
    if (this.overlay) this.root.appendChild(this.overlay);
    if (restoreSquareFocus) {
      this.root.querySelector<HTMLElement>(`[data-square="${this.focusedSquare}"]`)?.focus();
    }
  }
}
