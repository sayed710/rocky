import type { Notification, NotificationsRepository, PushSubscriptionRow, UsersRepository } from '@chess-platform/persistence';
import type { Clock } from '../ports/clock';
import type { Logger } from '../ports/logger';
import { pushText } from './text';
import { sendPush, type VapidKeys } from './web-push';

const MINUTE = 60_000;
/** An open page asks every 30 seconds and marks what it shows as read, so no device rings for that. */
const GRACE_MS = 40_000;
/** After a stop, what is older than this is old news. */
const STALE_MS = 60 * MINUTE;
const HURRY_MS = 180 * MINUTE;
const KEEP_MS = 30 * 24 * 60 * MINUTE;
const AT_ONCE = 50;
const DAY_SEC = 86_400;
const CHALLENGE_SEC = 600;
/** When to try again after a push service said that it is busy. */
const RETRY_MS = [30_000, 2 * MINUTE] as const;

interface Delivery { readonly entry: Notification; readonly device: PushSubscriptionRow; readonly actor: string | null; readonly tried: number; readonly due: number }

export interface PushWorkerDeps {
  readonly notifications: NotificationsRepository;
  readonly users: Pick<UsersRepository, 'findByIds'>;
  readonly clock: Clock;
  readonly logger: Pick<Logger, 'warn'>;
  readonly keys: VapidKeys;
  /** Where the operator of a push service can reach us: an https origin or a mailto address. */
  readonly subject: string;
}

/**
 * Tells players' devices what they have not read (ADR-0185). An entry is taken before it is sent, so two servers never
 * ring twice; if one stops in between, the entry still waits behind the bell.
 */
export class PushWorker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private stopping: AbortController | undefined;
  private prunedAt = 0;
  // Lost when the server stops, like anything else between taking an entry and sending it.
  private waiting: readonly Delivery[] = [];

  constructor(private readonly deps: PushWorkerDeps, private readonly pollMs = 5_000, private readonly send: typeof sendPush = sendPush) {}

  start(): void {
    if (this.stopping && !this.stopping.signal.aborted) return;
    const stopping = new AbortController();
    this.stopping = stopping;
    const again = (): void => {
      if (stopping.signal.aborted) return;
      this.timer = setTimeout(() => {
        this.running = this.pass(stopping.signal).catch((error: unknown) => {
          this.deps.logger.warn('notifications were not sent; trying again', { err: String(error) });
        }).finally(again);
      }, this.pollMs);
      this.timer.unref();
    };
    again();
  }

  async stop(): Promise<void> {
    this.stopping?.abort();
    clearTimeout(this.timer);
    await this.running;
  }

  /** One round. Public for tests. */
  async pass(signal?: AbortSignal): Promise<void> {
    const { notifications, clock } = this.deps;
    const now = clock.now();
    if (now - this.prunedAt > 60 * MINUTE) {
      await notifications.prune(new Date(now - KEEP_MS));
      this.prunedAt = now;
    }
    const due = this.waiting.filter((delivery) => delivery.due <= now);
    this.waiting = this.waiting.filter((delivery) => delivery.due > now);
    await Promise.all(due.map((delivery) => this.deliver(delivery, signal)));
    await notifications.hurry(new Date(now), new Date(now + HURRY_MS));
    for (;;) {
      const entries = await notifications.takeUnpushed(new Date(now - STALE_MS), new Date(now - GRACE_MS), AT_ONCE);
      await this.tell(entries, signal);
      if (entries.length < AT_ONCE || signal?.aborted) return;
    }
  }

  private async tell(entries: readonly Notification[], signal?: AbortSignal): Promise<void> {
    const { notifications, users } = this.deps;
    const devices = entries.length === 0 ? [] : await notifications.subscriptions([...new Set(entries.map((entry) => entry.userId))]);
    if (devices.length === 0) return;
    const actors = await users.findByIds([...new Set(entries.flatMap((entry) => entry.actorId ?? []))]);
    const handles = new Map(actors.map((user) => [user.id, user.handle]));
    await Promise.all(entries.flatMap((entry) => devices.filter((device) => device.userId === entry.userId).map((device) =>
      this.deliver({ entry, device, actor: handles.get(entry.actorId ?? '') ?? null, tried: 0, due: 0 }, signal))));
  }

  private async deliver(delivery: Delivery, signal?: AbortSignal): Promise<void> {
    const { notifications, clock, logger, keys, subject } = this.deps;
    const { entry, device, actor, tried } = delivery;
    const message = {
      payload: pushText(entry, actor, device.locale),
      topic: entry.subject.replaceAll('-', ''), ttlSec: entry.kind === 'challenge' ? CHALLENGE_SEC : DAY_SEC,
    };
    try {
      const outcome = await this.send(device, message, { keys, subject }, clock.now(), signal);
      if (outcome === 'sent') return;
      if (outcome === 'gone') return await notifications.unsubscribe(device.endpoint);
      const wait = outcome === 429 || outcome >= 500 ? RETRY_MS[tried] : undefined;
      if (wait === undefined) logger.warn('a push service refused a notification', { host: new URL(device.endpoint).host, status: outcome });
      else this.waiting = [...this.waiting, { ...delivery, tried: tried + 1, due: clock.now() + wait }];
    } catch (error) {
      logger.warn('a notification could not be sent', { host: new URL(device.endpoint).host, err: error instanceof Error ? error.name : 'unknown' });
    }
  }
}
