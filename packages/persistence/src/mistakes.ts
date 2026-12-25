/** One position in which a review found its player going wrong. */
export interface NewMistakeCard {
  readonly id: string;
  readonly userId: string;
  readonly gameId: string;
  /** The game was played on another site, so there is no page of it here. */
  readonly outside: boolean;
  readonly ply: number;
  readonly fen: string;
  readonly played: string;
  /** The moves that solve it, the best one first. */
  readonly accepted: readonly string[];
  /** How the best move goes on. */
  readonly line: readonly string[];
  readonly grade: string;
  readonly dueAt: Date;
}

export interface MistakeCard extends Omit<NewMistakeCard, 'dueAt'> {
  /** How many times in a row it was solved. */
  readonly box: number;
  /** When it is asked next, or null once it is memorised. */
  readonly dueAt: Date | null;
}

export interface MistakeTotals {
  readonly due: number;
  readonly learning: number;
  readonly memorised: number;
  /** When the next one that is not due yet will be. */
  readonly nextAt: Date | null;
}

export interface MistakesRepository {
  /** Keep new cards. A position the player already has a card for, or removed one for, stays as it is. */
  add(cards: readonly NewMistakeCard[]): Promise<void>;
  /** The cards to ask now, the longest waiting first. */
  due(userId: string, now: Date, limit: number): Promise<readonly MistakeCard[]>;
  totals(userId: string, now: Date): Promise<MistakeTotals>;
  find(userId: string, id: string): Promise<MistakeCard | null>;
  /** Move on a card that is due at `asked`. False when it moved already, as after the same answer sent twice. */
  schedule(userId: string, id: string, asked: Date, box: number, dueAt: Date | null): Promise<boolean>;
  remove(userId: string, id: string): Promise<boolean>;
}

/** The position alone: the same one is one card, whatever the move number was. */
const keyOf = ({ userId, fen }: Pick<NewMistakeCard, 'userId' | 'fen'>): string => `${userId} ${fen.split(' ').slice(0, 4).join(' ')}`;

export class InMemoryMistakesRepository implements MistakesRepository {
  private cards: readonly MistakeCard[] = [];
  private readonly dropped = new Set<string>();

  async add(cards: readonly NewMistakeCard[]): Promise<void> {
    for (const card of cards) {
      if (this.dropped.has(keyOf(card))) continue;
      if (!this.cards.some((kept) => keyOf(kept) === keyOf(card))) this.cards = [...this.cards, { ...card, box: 0 }];
    }
  }

  async due(userId: string, now: Date, limit: number): Promise<readonly MistakeCard[]> {
    return this.cards.filter((card) => card.userId === userId && card.dueAt !== null && card.dueAt <= now)
      .sort((a, b) => a.dueAt!.getTime() - b.dueAt!.getTime() || (a.id < b.id ? -1 : 1)).slice(0, limit);
  }

  async totals(userId: string, now: Date): Promise<MistakeTotals> {
    const mine = this.cards.filter((card) => card.userId === userId);
    const learning = mine.filter((card) => card.dueAt !== null);
    const later = learning.map((card) => card.dueAt!.getTime()).filter((at) => at > now.getTime());
    return {
      due: learning.length - later.length, learning: learning.length, memorised: mine.length - learning.length,
      nextAt: later.length ? new Date(Math.min(...later)) : null,
    };
  }

  async find(userId: string, id: string): Promise<MistakeCard | null> {
    return this.cards.find((card) => card.userId === userId && card.id === id) ?? null;
  }

  async schedule(userId: string, id: string, asked: Date, box: number, dueAt: Date | null): Promise<boolean> {
    const card = await this.find(userId, id);
    if (card?.dueAt?.getTime() !== asked.getTime()) return false;
    this.cards = this.cards.map((kept) => (kept === card ? { ...card, box, dueAt } : kept));
    return true;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const card = await this.find(userId, id);
    if (!card) return false;
    this.dropped.add(keyOf(card));
    this.cards = this.cards.filter((kept) => kept !== card);
    return true;
  }
}
