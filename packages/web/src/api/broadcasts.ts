import type { Execute } from './client.js';
import type { BroadcastEntry, BroadcastMoveKinds, BroadcastRoundPage } from './models.js';

/** Tournaments played on real boards (ADR-0200). Anybody may follow them. */
export class BroadcastsApi {
  constructor(private readonly execute: Execute) {}

  private get<T>(path: string, timeoutMs: number): Promise<T> {
    return this.execute<T>({ method: 'GET', path: `/v1/broadcasts${path}`, timeoutMs });
  }

  /** The first question after the server starts waits until the tournaments are found. */
  list(): Promise<{ readonly broadcasts: readonly BroadcastEntry[] }> { return this.get('', 45_000); }
  /** `round` is the id of a round, or of a tournament for its present round. */
  round(round: string): Promise<BroadcastRoundPage> { return this.get(`/${round}`, 30_000); }
  moves(round: string, game: string): Promise<{ readonly pgn: string }> { return this.get(`/${round}/${game}`, 30_000); }
  /** The kind of every move judged so far; asking keeps the server judging. */
  kinds(round: string, game: string): Promise<BroadcastMoveKinds> { return this.get(`/${round}/${game}/kinds`, 30_000); }
}
