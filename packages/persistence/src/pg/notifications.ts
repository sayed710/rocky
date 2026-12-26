import type { Pool } from 'pg';
import { MAX_PUSH_SUBSCRIPTIONS } from '../notifications';
import type { NewNotification, Notification, NotificationKind, NotificationsRepository, PushSubscriptionRow } from '../notifications';

const COLUMNS = `id, user_id AS "userId", kind, subject, actor_id AS "actorId", detail, created_at AS "createdAt", read_at AS "readAt"`;

/** Postgres-backed {@link NotificationsRepository}. */
export class PgNotificationsRepository implements NotificationsRepository {
  constructor(private readonly pool: Pool) {}

  async put({ userId, kind, subject, actorId, at, expiresAt }: NewNotification): Promise<void> {
    await this.pool.query(
      `INSERT INTO notifications (user_id, kind, subject, actor_id, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, kind, subject) DO UPDATE
         SET actor_id = EXCLUDED.actor_id, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, read_at = NULL, pushed_at = NULL
         WHERE EXCLUDED.kind <> 'follow'`,
      [userId, kind, subject, actorId, at, expiresAt ?? null]);
  }

  async list(userId: string, now: Date, limit: number): Promise<readonly Notification[]> {
    const { rows } = await this.pool.query<Notification>(
      `SELECT ${COLUMNS} FROM notifications WHERE user_id = $1 AND (expires_at IS NULL OR expires_at > $2)
       ORDER BY created_at DESC, id DESC LIMIT $3`, [userId, now, limit]);
    return rows;
  }

  async markRead(userId: string, now: Date, subject?: string): Promise<void> {
    await this.pool.query(
      'UPDATE notifications SET read_at = $2 WHERE user_id = $1 AND read_at IS NULL AND ($3::uuid IS NULL OR subject = $3)',
      [userId, now, subject ?? null]);
  }

  async remove(userId: string, kind: NotificationKind, subject: string): Promise<void> {
    await this.pool.query('DELETE FROM notifications WHERE user_id = $1 AND kind = $2 AND subject = $3', [userId, kind, subject]);
  }

  async subscribe({ endpoint, userId, p256dh, auth, locale }: PushSubscriptionRow, now: Date): Promise<void> {
    await this.pool.query(
      `INSERT INTO push_subscriptions (endpoint, user_id, p256dh, auth, locale, created_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
         locale = EXCLUDED.locale, created_at = EXCLUDED.created_at`,
      [endpoint, userId, p256dh, auth, locale, now]);
    await this.pool.query(
      `DELETE FROM push_subscriptions WHERE endpoint IN (
         SELECT endpoint FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at DESC, endpoint OFFSET $2)`,
      [userId, MAX_PUSH_SUBSCRIPTIONS]);
  }

  async subscriptions(userIds: readonly string[]): Promise<readonly PushSubscriptionRow[]> {
    const { rows } = await this.pool.query<PushSubscriptionRow>(
      'SELECT endpoint, user_id AS "userId", p256dh, auth, locale FROM push_subscriptions WHERE user_id = ANY($1::uuid[])', [userIds]);
    return rows;
  }

  async unsubscribe(endpoint: string): Promise<void> {
    await this.pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  }

  async hurry(now: Date, until: Date): Promise<void> {
    await this.pool.query(
      `INSERT INTO notifications (user_id, kind, subject, actor_id, created_at, expires_at)
       SELECT t.user_id, 'hurry', t.subject, t.actor_id, $1::timestamptz, to_timestamp(d.due_ms / 1000.0)
       FROM flag_deadlines d JOIN notifications t ON t.subject = d.game_id AND t.kind = 'turn'
       WHERE d.due_ms > $2 AND d.due_ms <= $3
       ON CONFLICT (user_id, kind, subject) DO UPDATE
         SET created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at, read_at = NULL, pushed_at = NULL
         -- A vacation moved the deadline since the last warning. Small corrections of it are no news.
         WHERE EXCLUDED.expires_at > notifications.expires_at + interval '1 hour'`,
      [now, now.getTime(), until.getTime()]);
  }

  async takeUnpushed(from: Date, to: Date, limit: number): Promise<readonly Notification[]> {
    const { rows } = await this.pool.query<Notification>(
      `UPDATE notifications SET pushed_at = $2 WHERE id IN (
         SELECT id FROM notifications
         WHERE pushed_at IS NULL AND read_at IS NULL AND created_at BETWEEN $1 AND $2 AND (expires_at IS NULL OR expires_at > $2)
         ORDER BY created_at LIMIT $3 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}`, [from, to, limit]);
    return rows;
  }

  async prune(before: Date): Promise<void> {
    await this.pool.query('DELETE FROM notifications WHERE created_at < $1', [before]);
  }
}
