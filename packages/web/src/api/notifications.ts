/** What the caller should know about, and the browsers that are told (ADR-0185). */
import type { Execute } from './client.js';
import type { NotificationList } from './models.js';

export class NotificationsApi {
  private readonly execute: Execute;

  constructor(execute: Execute) {
    this.execute = execute;
  }

  list(lang: string): Promise<NotificationList> {
    return this.execute<NotificationList>({ method: 'GET', path: `/v1/me/notifications?lang=${encodeURIComponent(lang)}`, auth: true });
  }

  /** Everything, or only what is about one subject. */
  read(subject?: string): Promise<void> {
    return this.execute<void>({ method: 'POST', path: '/v1/me/notifications/read', auth: true, body: subject ? { subject } : {} });
  }

  subscribe(browser: { readonly endpoint: string; readonly p256dh: string; readonly auth: string; readonly locale: string }): Promise<void> {
    return this.execute<void>({ method: 'POST', path: '/v1/me/push', auth: true, body: browser });
  }
}
