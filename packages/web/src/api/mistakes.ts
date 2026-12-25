/** Practice on the mistakes of the caller's own reviewed games (ADR-0182). */
import type { Execute } from './client.js';
import type { MistakeSchedule, MistakeSet } from './models.js';

export class MistakesApi {
  private readonly execute: Execute;

  constructor(execute: Execute) {
    this.execute = execute;
  }

  due(): Promise<MistakeSet> {
    return this.execute<MistakeSet>({ method: 'GET', path: '/v1/me/mistakes', auth: true });
  }

  /** `right` when it was solved at the first try, without help. */
  answer(id: string, right: boolean): Promise<MistakeSchedule> {
    return this.execute<MistakeSchedule>({ method: 'POST', path: `/v1/me/mistakes/${encodeURIComponent(id)}/answer`, auth: true, body: { right } });
  }

  remove(id: string): Promise<void> {
    return this.execute<void>({ method: 'DELETE', path: `/v1/me/mistakes/${encodeURIComponent(id)}`, auth: true });
  }
}
