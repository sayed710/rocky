/** `turn`, `hurry`, `started` and `ended` are about daily games. The database writes those itself (migration 0076). */
export type NotificationKind = 'turn' | 'hurry' | 'started' | 'ended' | 'challenge' | 'message' | 'follow';

export interface NewNotification {
  readonly userId: string;
  readonly kind: NotificationKind;
  /** The game, seek, conversation or follower it is about. */
  readonly subject: string;
  readonly actorId: string | null;
  readonly at: Date;
  /** After this it is no longer worth reading. */
  readonly expiresAt?: Date;
}

export interface Notification {
  readonly id: string;
  readonly userId: string;
  readonly kind: NotificationKind;
  readonly subject: string;
  readonly actorId: string | null;
  /** The move for `turn`, the outcome for `ended`. */
  readonly detail: string | null;
  readonly createdAt: Date;
  readonly readAt: Date | null;
}

/** A browser that asked to be told, as the Push API describes it. */
export interface PushSubscriptionRow {
  readonly endpoint: string;
  readonly userId: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly locale: string;
}

/** A browser forgets to say that it is gone, so an account keeps only its latest ones. */
export const MAX_PUSH_SUBSCRIPTIONS = 10;

export interface NotificationsRepository {
  /** Add one. The same news again is unread again, except that nobody is news twice for following. */
  put(notification: NewNotification): Promise<void>;
  /** The latest ones that still matter, newest first. */
  list(userId: string, now: Date, limit: number): Promise<readonly Notification[]>;
  /** Mark everything read, or only what is about one subject. */
  markRead(userId: string, now: Date, subject?: string): Promise<void>;
  remove(userId: string, kind: NotificationKind, subject: string): Promise<void>;
  subscribe(subscription: PushSubscriptionRow, now: Date): Promise<void>;
  subscriptions(userIds: readonly string[]): Promise<readonly PushSubscriptionRow[]>;
  unsubscribe(endpoint: string): Promise<void>;
  /** Warn the players whose time in a daily game runs out before `until`, once for each move. */
  hurry(now: Date, until: Date): Promise<void>;
  /** Take the unread ones made between the two dates that no device was told about. Each is handed out once. */
  takeUnpushed(from: Date, to: Date, limit: number): Promise<readonly Notification[]>;
  prune(before: Date): Promise<void>;
}

interface Kept extends Notification {
  readonly expiresAt: Date | null;
  readonly pushed: boolean;
}

export class InMemoryNotificationsRepository implements NotificationsRepository {
  private rows: readonly Kept[] = [];
  private browsers: readonly PushSubscriptionRow[] = [];
  private made = 0;

  async put({ userId, kind, subject, actorId, at, expiresAt }: NewNotification): Promise<void> {
    const same = (row: Kept): boolean => row.userId === userId && row.kind === kind && row.subject === subject;
    if (kind === 'follow' && this.rows.some(same)) return;
    const id = this.rows.find(same)?.id ?? `00000000-0000-4000-8000-${String(++this.made).padStart(12, '0')}`;
    this.rows = [
      ...this.rows.filter((row) => !same(row)),
      { id, userId, kind, subject, actorId, detail: null, createdAt: at, readAt: null, expiresAt: expiresAt ?? null, pushed: false },
    ];
  }

  async list(userId: string, now: Date, limit: number): Promise<readonly Notification[]> {
    return this.rows.filter((row) => row.userId === userId && (row.expiresAt === null || row.expiresAt > now))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1)).slice(0, limit).map(shown);
  }

  async markRead(userId: string, now: Date, subject?: string): Promise<void> {
    this.rows = this.rows.map((row) =>
      row.userId === userId && row.readAt === null && (subject === undefined || row.subject === subject) ? { ...row, readAt: now } : row);
  }

  async remove(userId: string, kind: NotificationKind, subject: string): Promise<void> {
    this.rows = this.rows.filter((row) => row.userId !== userId || row.kind !== kind || row.subject !== subject);
  }

  async subscribe(subscription: PushSubscriptionRow): Promise<void> {
    const others = this.browsers.filter((row) => row.endpoint !== subscription.endpoint);
    const mine = others.filter((row) => row.userId === subscription.userId).slice(0, MAX_PUSH_SUBSCRIPTIONS - 1);
    this.browsers = [subscription, ...mine, ...others.filter((row) => row.userId !== subscription.userId)];
  }

  async subscriptions(userIds: readonly string[]): Promise<readonly PushSubscriptionRow[]> {
    return this.browsers.filter((row) => userIds.includes(row.userId));
  }

  async unsubscribe(endpoint: string): Promise<void> {
    this.browsers = this.browsers.filter((row) => row.endpoint !== endpoint);
  }

  /** The clocks of daily games are kept by the database alone. */
  async hurry(): Promise<void> {}

  async takeUnpushed(from: Date, to: Date, limit: number): Promise<readonly Notification[]> {
    const taken = this.rows.filter((row) => !row.pushed && row.readAt === null && row.createdAt >= from && row.createdAt <= to
      && (row.expiresAt === null || row.expiresAt > to)).slice(0, limit);
    this.rows = this.rows.map((row) => (taken.includes(row) ? { ...row, pushed: true } : row));
    return taken.map(shown);
  }

  async prune(before: Date): Promise<void> {
    this.rows = this.rows.filter((row) => row.createdAt >= before);
  }
}

function shown({ id, userId, kind, subject, actorId, detail, createdAt, readAt }: Kept): Notification {
  return { id, userId, kind, subject, actorId, detail, createdAt, readAt };
}
