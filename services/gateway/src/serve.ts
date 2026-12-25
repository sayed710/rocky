/**
 * @packageDocumentation
 * Production entry point for the realtime gateway service (M14).
 *
 * Creates a WebSocket server that wraps the `RealtimeGateway` behind the
 * `Connection` interface, using `InMemoryPubSub` for single-node operation
 * or `RedisPubSub` for multi-node fanout (when `REDIS_URL` is set).
 * Token verification is shared with the API via the same `ACCESS_TOKEN_SECRET`
 * — the gateway constructs its own `AccessTokenService` (from `@chess-platform/api`)
 * to verify tokens without a network round-trip to the API.
 *
 * Config via environment:
 * - `PORT` (default 4175) — WebSocket listen port
 * - `HOST` (default 0.0.0.0) — WebSocket listen host
 * - `ACCESS_TOKEN_SECRET` (required) — HMAC secret, must match the API
 * - `ACCESS_TOKEN_TTL_SEC` (default 900) — token lifetime, must match the API
 * - `TRUST_PROXY` (optional, default false) — trusted reverse proxy hop count
 *   ("1", "2", ...) or boolean ("true", "false"). Determines how client IP
 *   is resolved from X-Forwarded-For for per-IP connection limits (ADR-0141).
 * - `DATABASE_URL` (optional) — when set, the authority persists game events
 *   to the shared Postgres event store; when absent, falls back to in-memory
 *   (state lost on restart).
 * - `REDIS_URL` (optional) — when set, uses Redis pub/sub for multi-node
 *   fanout AND Redis-based command routing (ownership + forwarding);
 *   when absent, falls back to single-node (InMemoryPubSub + LocalCommandRouter).
 * - `NODE_ID` (optional) — unique node identifier for Redis origin tagging
 *   and ownership registry; defaults to a random UUID.
 * - `CMD_FORWARD_TIMEOUT_MS` (default 5000) — timeout for forwarded command
 *   responses when this node is not the owner.
 * - `OWNERSHIP_LEASE_TTL_SEC` (default 30) — TTL for game ownership leases.
 * - `OWNERSHIP_RENEWAL_INTERVAL_SEC` (default 15) — how often the owner
 *   renews its leases.
 * - `TOURNAMENT_REPORTER` (optional, "1" to enable) — hosts the tournament
 *   result reporter (ADR-0025) in this process; requires `DATABASE_URL`.
 * - `TOURNAMENT_REPORTER_SCAN_MS` (default 30000) — how often the reporter
 *   re-scans running tournaments for games launched by other processes.
 * - `DAILY_ARENA` (optional, "0" to disable) — the reporter's process keeps one open arena a day
 *   (ADR-0180).
 * - `BOT_AUTO_ANALYZE`, `ANTICHEAT_AUTO_ANALYZE` — refused here. Trust analysis runs only in the
 *   dedicated trust worker (`trust-worker.ts`, ADR-0152); a gateway Deployment cannot vary env per
 *   pod, so hosting it here would analyze every game once per replica.
 * - `SEARCH_INDEXER` (optional, "1" to enable) — hosts the live search index
 *   worker (ADR-0056); requires `DATABASE_URL`. Dedup is process-local, so set
 *   this on exactly ONE replica: every replica that enables it will index every
 *   finished game. Indexing is an idempotent upsert, so extra replicas waste a
 *   read + write per game rather than corrupting the index.
 * - `SEARCH_ENABLED` (optional, "0" to disable) — absolute kill switch for
 *   search (ADR-0055); when `0`, `SEARCH_INDEXER` is suppressed too.
 * - `SEMANTIC_SEARCH_ENABLED` (optional, "0" to disable) — when "0", search
 *   indexer writes only to the keyword index (`search_documents`), skipping
 *   vector embedding generation (`search_embeddings`).
 * - `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (optional) — signal-specific OTLP/HTTP
 *   traces endpoint URL (used verbatim).
 * - `OTEL_EXPORTER_OTLP_ENDPOINT` (optional) — base OTLP collector URL
 *   (`/v1/traces` is appended).
 * - `OTEL_TRACES_SAMPLER_ARG` (optional) — sampling probability ratio in [0, 1];
 *   when absent, defaults to 1.0 (always-on).
 * - `NO_SHOW_TOURNAMENT_MS` (default 300000) — the pregame no-show deadline recorded on tournament
 *   games this process launches (ADR-0148); the API reads it and `NO_SHOW_SEEK_MS` for the games it
 *   creates. Positive integers. Each game keeps the deadline it was created with.
 * - `NO_SHOW_SCAN_MS` (default 5000) — how often the no-show worker looks for due games. Every
 *   replica with `DATABASE_URL` runs the expiry.
 * - `FLAG_SCAN_MS` (default 1000) — how often the flag worker looks for games whose running clock
 *   has run out (ADR-0149). Every replica with `DATABASE_URL` runs it. It bounds how long an
 *   untouched flagged game stays open, never the outcome: any command reaching the owner after the
 *   flag records the timeout itself.
 * - `ADJUDICATION_ENABLED` (default off; `1` enables, requires `DATABASE_URL`) — Issue #124 durable
 *   adjudication (ADR-0176): every command is accepted as an adjudication obligation, settled by the
 *   adjudication worker on every replica, and published by the game's owner. Off by default; enabling
 *   it requires migrations 0053/0054 and the owner's rollout approval.
 * - `ADJUDICATION_RULES_VERSION` (default `rocky-adjudication@1`) — the rules lineage recorded on
 *   every adjudication; changing it mid-game is refused by the domain.
 *
 * Durable event log: ADR-0007 (M14 inc 2).
 * Redis pub/sub: ADR-0008 (M14 inc 3).
 * Command routing: ADR-0010 (M14 inc 5).
 * Tracing: ADR-0062 (M13 inc 6).
 */

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, type VerifyClientCallbackSync, type WebSocket } from 'ws';
import { parseDurableTimeoutEnv } from './durable-timeouts.js';
import { createPublishFailureLogger } from './publish-failure-log.js';
import {
  GameAuthority,
  InMemoryPubSub,
  LocalCommandRouter,
  RealtimeGateway,
  type CommandRouter,
  type Connection,
  type ClientMessage,
  type ServerMessage,
  type TokenVerifier,
  type EventLog,
  type PubSub,
  encode,
  decode,
} from '@chess-platform/realtime-gateway';
import {
  AccessTokenService,
  systemClock,
  uuidv7Generator,
  JsonLogger,
  InMemoryMetrics,
  LoggingSpanExporter,
  resolveOtlpTracesEndpoint,
  MultiSpanExporter,
  BatchSpanProcessor,
  OtlpJsonSpanExporter,
  FetchSpanTransport,
  RecordingTracer,
  spanSinkFromExporter,
  resolveTracesSampler,
  resolveClientIp,
  resolveTrustProxyEnv,
} from '@chess-platform/api';
import type { TournamentResultReporter } from '@chess-platform/api';
import { createReportingLauncher } from './reporting-launcher.js';
import type { EventStore } from '@chess-platform/persistence';
import type { RatingOutcome } from '@chess-platform/persistence/pg';

/** A TokenVerifier backed by the API's AccessTokenService (shared secret). */
class SharedSecretTokenVerifier implements TokenVerifier {
  private readonly tokens: AccessTokenService;

  /**
   * `onFailure` fires when a supplied token fails to verify. The gateway only
   * calls `verify` when a token is present (anonymous spectators skip it), so a
   * null result is a genuine authentication failure worth counting.
   */
  constructor(secret: string, ttlSec: number, private readonly onFailure: () => void = () => {}) {
    this.tokens = new AccessTokenService({
      secret,
      ttlSec,
      clock: systemClock,
      ids: uuidv7Generator,
    });
  }

  /** Verifies the access token and returns the userId, or null and fires onFailure if invalid. */
  verify(token: string): { readonly userId: string } | null {
    const identity = this.tokens.identify(token);
    if (!identity) {
      this.onFailure();
      return null;
    }
    return { userId: identity.userId };
  }
}

/**
 * Bootstrap entry point for the realtime gateway service.
 *
 * Reads configuration from environment variables, initialises all subsystems
 * (event log, pub/sub, command router, optional workers), starts the WebSocket
 * server and HTTP health/metrics server, and wires graceful-shutdown handlers.
 */
async function main(): Promise<void> {
  const port = Number(process.env['PORT'] ?? 4175);
  const healthPort = Number(process.env['HEALTH_PORT'] ?? port + 1);
  const host = process.env['HOST'] ?? '0.0.0.0';
  const secret = process.env['ACCESS_TOKEN_SECRET'] ?? '';
  const ttlSec = Number(process.env['ACCESS_TOKEN_TTL_SEC'] ?? 15 * 60);
  const redisUrl = process.env['REDIS_URL'];
  const nodeId = process.env['NODE_ID'] ?? `gw-${randomUUID()}`;
  const cmdForwardTimeoutMs = Number(process.env['CMD_FORWARD_TIMEOUT_MS'] ?? 5000);
  const ownershipLeaseTtlSec = Number(process.env['OWNERSHIP_LEASE_TTL_SEC'] ?? 30);
  const ownershipRenewalIntervalSec = Number(process.env['OWNERSHIP_RENEWAL_INTERVAL_SEC'] ?? 15);
  const maxPayload = positiveIntEnv('WS_MAX_PAYLOAD_BYTES', 32 * 1024);
  const maxConnections = positiveIntEnv('WS_MAX_CONNECTIONS', 10_000);
  const maxConnectionsPerIp = positiveIntEnv('WS_MAX_CONNECTIONS_PER_IP', 20);
  const maxMessagesPerWindow = positiveIntEnv('WS_MAX_MESSAGES_PER_WINDOW', 60);
  const messageWindowMs = positiveIntEnv('WS_MESSAGE_WINDOW_MS', 10_000);
  const joinTimeoutMs = positiveIntEnv('WS_JOIN_TIMEOUT_MS', 10_000);
  const heartbeatIntervalMs = positiveIntEnv('WS_HEARTBEAT_INTERVAL_MS', 30_000);
  const maxRoomsPerConnection = positiveIntEnv('WS_MAX_ROOMS_PER_CONNECTION', 4);
  const noShowScanMs = positiveIntEnv('NO_SHOW_SCAN_MS', 5_000);
  const flagScanMs = positiveIntEnv('FLAG_SCAN_MS', 1_000);
  const trustProxy = resolveTrustProxyEnv(process.env['TRUST_PROXY']);

  const logger = new JsonLogger({ service: 'realtime-gateway', nodeId });

  let durableReadTimeoutMs: number;
  let durableWriteTimeoutMs: number;
  try {
    // experimental default pending owner approval; see PR #119
    durableReadTimeoutMs = parseDurableTimeoutEnv(
      process.env['GATEWAY_DURABLE_READ_TIMEOUT_MS'],
      'GATEWAY_DURABLE_READ_TIMEOUT_MS',
      5000,
    );
    // experimental default pending owner approval; see PR #119
    durableWriteTimeoutMs = parseDurableTimeoutEnv(
      process.env['GATEWAY_DURABLE_WRITE_TIMEOUT_MS'],
      'GATEWAY_DURABLE_WRITE_TIMEOUT_MS',
      5000,
    );
  } catch (err) {
    logger.error((err as Error).message);
    process.exit(1);
  }

  // A leftover "0" asks for nothing, so it is tolerated; anything else would expect analysis here.
  for (const moved of ['BOT_AUTO_ANALYZE', 'ANTICHEAT_AUTO_ANALYZE']) {
    if (process.env[moved] !== undefined && process.env[moved] !== '0') {
      logger.error(`${moved} is not a gateway setting: trust analysis runs only in the trust worker (trust-worker.js, ADR-0152)`);
      process.exit(1);
    }
  }
  const metrics = new InMemoryMetrics();

  const logExporter = new LoggingSpanExporter(logger);
  const otlpTracesUrl = resolveOtlpTracesEndpoint(
    process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'],
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'],
  );
  // Held in a variable so the shutdown handler can drain it. Without that call the queued spans —
  // the ones describing whatever the pod was doing as it went down, which is exactly when you want
  // them — are discarded by the process.exit below.
  const batchSpanProcessor = otlpTracesUrl
    ? new BatchSpanProcessor(
        new OtlpJsonSpanExporter(new FetchSpanTransport(otlpTracesUrl), {
          serviceName: 'realtime-gateway',
          scopeName: '@chess-platform/gateway-service',
          scopeVersion: '0.1.0',
        }),
        { metrics },
      )
    : undefined;
  const exporter = batchSpanProcessor
    ? new MultiSpanExporter([logExporter, batchSpanProcessor])
    : logExporter;

  const { sampler, warning: samplerWarning } = resolveTracesSampler(
    process.env['OTEL_TRACES_SAMPLER_ARG'],
  );
  if (samplerWarning) {
    logger.warn(samplerWarning);
  }

  const tracer = new RecordingTracer({
    sink: spanSinkFromExporter(exporter),
    sampler,
  });

  if (otlpTracesUrl) {
    logger.info(`traces export: OTLP (${otlpTracesUrl})`);
  } else {
    logger.info('traces export: log-only');
  }
  logger.info(`trusted proxy: ${typeof trustProxy === 'number' ? `${trustProxy} hops` : trustProxy ? '1 hop' : 'disabled (direct socket)'}`);

  const connectionsCounter = metrics.counter('gateway_connections_opened_total');
  const messagesCounter = metrics.counter('gateway_messages_received_total');
  const authFailuresCounter = metrics.counter('gateway_auth_failures_total');
  const ownedGamesGauge = metrics.gauge('gateway_owned_games');
  const forwardedCommandsCounter = metrics.counter('gateway_forwarded_commands_total');
  const forwardTimeoutsCounter = metrics.counter('gateway_forward_timeouts_total');
  const claimsCounter = metrics.counter('gateway_ownership_claims_total');
  const releasesCounter = metrics.counter('gateway_ownership_releases_total');
  const renewalFailuresCounter = metrics.counter('gateway_ownership_renewal_failures_total');
  const ownershipCheckFailuresCounters = {
    timeout: metrics.counter('gateway_ownership_check_failures_total', { reason: 'timeout' }),
    error: metrics.counter('gateway_ownership_check_failures_total', { reason: 'error' }),
    mismatch: metrics.counter('gateway_ownership_check_failures_total', { reason: 'mismatch' }),
    invalidated: metrics.counter('gateway_ownership_check_failures_total', { reason: 'invalidated' }),
  };
  const ownershipCheckLatencyHistogram = metrics.histogram('gateway_ownership_check_duration_seconds', [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5]);
  const fastPathCommandsCounter = metrics.counter('gateway_fast_path_commands_total');
  const forwardLatencyHistogram = metrics.histogram('gateway_forward_latency_seconds', [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5]);
  if (!secret || secret.length < 32) {
    logger.error('ACCESS_TOKEN_SECRET is required and must be at least 32 bytes');
    process.exit(1);
  }

  // --- Durable event log (M14 inc 2) ---
  let store: EventLog | undefined;
  let eventStore: EventStore | undefined;
  let pgPool: ReturnType<typeof import('@chess-platform/persistence/pg')['createPool']> | undefined;
  let pingDatabase: (() => Promise<void>) | undefined;
  let closeDatabase: (() => Promise<void>) | undefined;
  if (process.env['DATABASE_URL']) {
    const { createPool, PostgresEventStore } = await import('@chess-platform/persistence/pg');
    const pool = createPool();
    pgPool = pool;
    const pgEventStore = new PostgresEventStore(pool);
    store = pgEventStore;
    eventStore = pgEventStore;
    pingDatabase = async () => { await pool.query('SELECT 1'); };
    closeDatabase = async () => { await pool.end(); };
    logger.info('durable event log: Postgres');
  } else {
    logger.info('durable event log: in-memory (state lost on restart)');
  }

  // --- PubSub: Redis (multi-node) or InMemory (single-node) (M14 inc 3) ---
  let pubsub: PubSub;
  let closePubSub: (() => Promise<void>) | undefined;
  let pingRedis: (() => Promise<void>) | undefined;

  if (redisUrl) {
    const { createRedisPubSub } = await import('./redis-pubsub.js');
    const redis = createRedisPubSub({ url: redisUrl, nodeId });
    pubsub = redis.pubsub;
    closePubSub = redis.close;
    pingRedis = redis.ping;
    logger.info(`pub/sub: Redis`);
  } else {
    pubsub = new InMemoryPubSub();
    logger.info('pub/sub: in-memory (single-node)');
  }
  // A failed Redis publish loses that broadcast for other nodes; make it visible (throttled).
  pubsub.onPublishFailed?.(createPublishFailureLogger((channel) => logger.warn('Redis publish failed', { channel })));

  // --- Durable adjudication (Issue #124, ADR-0176): off unless ADJUDICATION_ENABLED=1 ---
  let adjudicationStore: import('@chess-platform/persistence/pg').PgAdjudicationStore | undefined;
  if (process.env['ADJUDICATION_ENABLED'] === '1') {
    if (!pgPool) throw new Error('ADJUDICATION_ENABLED requires DATABASE_URL');
    const { PgAdjudicationStore } = await import('@chess-platform/persistence/pg');
    adjudicationStore = new PgAdjudicationStore(pgPool);
    logger.info('Durable adjudication is enabled');
  }
  const adjudicationRulesVersion = process.env['ADJUDICATION_RULES_VERSION'] ?? 'rocky-adjudication@1';

  const authority = new GameAuthority(pubsub, () => Date.now(), store, {
    ...(adjudicationStore
      ? {
          adjudication: {
            rulesVersion: adjudicationRulesVersion,
            clockPolicy: 'observed-release-v1' as const,
            start: (params) => adjudicationStore.startAdjudication(params),
          },
        }
      : {}),
    durableReadTimeoutMs,
    durableWriteTimeoutMs,
    onDurableWriteStalled: (gameId, op) => logger.warn('Durable write stalled', { gameId, op }),
    onDurableWriteSettled: (gameId, op, outcome) => logger.info('Durable write settled', { gameId, op, outcome }),
  });

  // --- Tournament Result Reporter (M9 inc 13, ADR-0025) ---
  let reporter: TournamentResultReporter | undefined;
  let arenaDeadlines: import('@chess-platform/api').ArenaDeadlineWorker | undefined;
  let dailyArena: import('@chess-platform/api').DailyArena | undefined;
  if (process.env['TOURNAMENT_REPORTER'] === '1') {
    if (!pgPool || !eventStore) {
      logger.warn('TOURNAMENT_REPORTER requires DATABASE_URL to be set');
    } else {
      const { PgTournamentsRepository } = await import('@chess-platform/persistence/pg');
      const api = await import('@chess-platform/api');

      const tournamentsRepo = new PgTournamentsRepository(pgPool);
      const durableLauncher = new api.DurableGameLauncher(eventStore, systemClock, api.resolveNoShowDeadlines().tournamentMs);

      // Games launched by THIS process are watched immediately; games launched
      // by API replicas are picked up by the reporter's periodic scan.
      const reportingLauncher = createReportingLauncher(durableLauncher,
        (tournamentId, gameId) => reporter?.watch(tournamentId, gameId));

      const tournamentService = new api.TournamentService(tournamentsRepo, reportingLauncher);
      const arenaService = new api.ArenaService(tournamentsRepo, reportingLauncher, undefined, logger);
      arenaDeadlines = new api.ArenaDeadlineWorker(tournamentsRepo, arenaService, { logger, metrics });
      arenaDeadlines.start();
      if (process.env['DAILY_ARENA'] !== '0') {
        dailyArena = new api.DailyArena(arenaService, logger);
        dailyArena.start();
      }

      reporter = new api.TournamentResultReporter(pubsub, tournamentsRepo, tournamentService, arenaService, eventStore, {
        scanIntervalMs: positiveIntEnv('TOURNAMENT_REPORTER_SCAN_MS', 30_000),
      });
      reporter.start().catch((err: unknown) => {
        logger.error('Failed to start TournamentResultReporter', { err: err instanceof Error ? (err.stack ?? err.message) : String(err) });
      });
      logger.info('TournamentResultReporter is enabled');
    }
  }

  // Shared engine instance provider helper
  let sharedEngineProvider: ReturnType<typeof import('@chess-platform/api')['createEngineProviderFromEnv']> | undefined;
  let engineCreated = false;
  const getSharedEngine = async () => {
    if (!engineCreated) {
      engineCreated = true;
      const api = await import('@chess-platform/api');
      sharedEngineProvider = api.createEngineProviderFromEnv();
    }
    return sharedEngineProvider;
  };

  // --- Search Index Worker (M11 inc 8, ADR-0056) ---
  let searchIndexWorker: { stop(): void; drain(): Promise<void> } | undefined;
  if (process.env['SEARCH_INDEXER'] === '1') {
    if (process.env['SEARCH_ENABLED'] === '0') {
      logger.info('SEARCH_INDEXER is suppressed because SEARCH_ENABLED=0');
    } else if (!pgPool) {
      logger.warn('SEARCH_INDEXER requires DATABASE_URL to be set');
    } else {
      const { PgSearchRepository, PgSearchBackfillSource, PgSemanticSearchRepository } = await import('@chess-platform/persistence/pg');
      const { gamesProjectedEndedChannel } = await import('@chess-platform/realtime-gateway');
      const { HashingEmbeddingProvider, SEARCH_EMBEDDING_DIMENSIONS } = await import('@chess-platform/search');
      const api = await import('@chess-platform/api');

      const searchRepo = new PgSearchRepository(pgPool);
      const backfillSource = new PgSearchBackfillSource(pgPool);

      const semanticEnabled = process.env['SEMANTIC_SEARCH_ENABLED'] !== '0';
      const semantic = semanticEnabled
        ? {
            repository: new PgSemanticSearchRepository(pgPool),
            embeddingProvider: new HashingEmbeddingProvider(SEARCH_EMBEDDING_DIMENSIONS),
          }
        : undefined;

      // Woken after the `games` row it reads has committed, not by the authority's earlier broadcast.
      const worker = new api.SearchIndexWorker(
        pubsub,
        gamesProjectedEndedChannel(),
        backfillSource,
        searchRepo,
        semantic ? { semantic } : {},
      );
      worker.start();
      searchIndexWorker = worker;
      // Dedup is process-local: if more than one replica enables SEARCH_INDEXER, each
      // one indexes every finished game. Harmless (upsert) but wasteful — see ADR-0056.
      logger.info(
        `SearchIndexWorker is enabled (${semantic ? 'semantic mode: search_documents + search_embeddings' : 'keyword mode: search_documents only'}; run on a single replica; dedup is process-local)`
      );
    }
  }

  // --- Achievements Award Worker (M10 inc 5, ADR-0070) ---
  let achievementsAwardWorker: { stop(): void; drain(): Promise<void> } | undefined;
  // Opt-in, like SEARCH_INDEXER and BOT_AUTO_ANALYZE above, not opt-out. A worker that writes to
  // the database on every finished game should not appear in every deployment because a commit
  // landed; and defaulting it on means every gateway without a DATABASE_URL logs a warning about a
  // subsystem nobody asked for. A warning is worth reading when it answers a request.
  if (process.env['ACHIEVEMENTS_ENABLED'] === '1') {
    if (!pgPool) {
      logger.warn('ACHIEVEMENTS_ENABLED requires DATABASE_URL to be set');
    } else {
      const { PgAchievementsRepository, PgAchievementsGameSource } = await import('@chess-platform/persistence/pg');
      const { gamesProjectedEndedChannel } = await import('@chess-platform/realtime-gateway');
      const api = await import('@chess-platform/api');

      const achievementsRepo = new PgAchievementsRepository(pgPool);
      const gameSource = new PgAchievementsGameSource(pgPool);

      // Woken after the `games` row it reads has committed, not by the authority's earlier broadcast.
      const worker = new api.AchievementsAwardWorker(
        pubsub,
        gamesProjectedEndedChannel(),
        gameSource,
        achievementsRepo,
      );
      worker.start();
      achievementsAwardWorker = worker;
      logger.info('AchievementsAwardWorker is enabled');
    }
  }

  // --- Games projection (ADR-0147) ---
  // Always on with a database: `games` is only truthful while something folds the event log into it.
  // Every replica runs one; a checkpoint row lock lets exactly one work at a time. Started after the
  // search and achievements workers above subscribe, so this process's first wakes have listeners.
  let gamesProjection: { stop(): Promise<void> } | undefined;
  if (pgPool) {
    const { PgGamesProjector, GamesProjectionWorker } = await import('@chess-platform/persistence/pg');
    const { gamesProjectedEndedChannel } = await import('@chess-platform/realtime-gateway');
    const worker = new GamesProjectionWorker(new PgGamesProjector(pgPool), {
      onBatch: (batch) => {
        if (batch.rewound) logger.warn('Games projection checkpoint was ahead of this database; replaying the event log from the start');
        for (const failure of batch.failures) {
          logger.error('Games projection failed for a game stream; it stays pending and is retried', { gameId: failure.gameId, error: failure.error });
        }
        for (const ending of batch.endings) {
          pubsub.publish(gamesProjectedEndedChannel(), {
            t: 'ended',
            gameId: ending.gameId,
            stateRevision: ending.stateRevision,
            result: ending.result,
            termination: ending.termination,
            winner: ending.result === '1-0' ? 'w' : ending.result === '0-1' ? 'b' : null,
            serverTs: ending.endedAt.getTime(),
          });
        }
      },
      onError: (error) => logger.error('Games projection batch failed; retrying with backoff', { error: String(error) }),
    });
    worker.start();
    gamesProjection = worker;
    logger.info('Games projection is enabled');
  }

  // --- Ratings (ADR-0150) ---
  // Always on with a database: every rated result must reach both players exactly once. Every replica
  // runs one; the checkpoint row lock lets exactly one apply at a time, and each poll re-reads the
  // committed log, so no wake is needed and none can be lost.
  let ratingsApplier: { stop(): Promise<void> } | undefined;
  if (pgPool) {
    const { PgRatingsApplier, GamesProjectionWorker } = await import('@chess-platform/persistence/pg');
    const outcomes = ['applied', 'already_applied', 'ineligible', 'blocked', 'already_blocked'] as const satisfies readonly RatingOutcome[];
    const outcomeCounters = new Map(outcomes.map((outcome) => [outcome, metrics.counter('ratings_games_total', { outcome })]));
    const batchFailures = metrics.counter('ratings_batch_failures_total');
    const backlogAge = metrics.gauge('ratings_oldest_pending_ending_age_seconds');
    const backlogSampleFailures = metrics.counter('ratings_backlog_sample_failures_total');
    const applier = new PgRatingsApplier(pgPool);
    let backlogSample: Promise<void> | undefined;
    const sampleBacklog = (): void => {
      if (backlogSample) return;
      backlogSample = applier.oldestPendingEndingAgeSeconds()
        .then((age) => backlogAge.set(age))
        .catch((error: unknown) => {
          backlogSampleFailures.inc();
          logger.warn('Ratings backlog sample failed', { error: String(error) });
        })
        .finally(() => { backlogSample = undefined; });
    };
    const backlogTimer = setInterval(sampleBacklog, 10_000);
    backlogTimer.unref();
    sampleBacklog();
    const worker = new GamesProjectionWorker(applier, {
      onBatch: (batch) => {
        if (batch.rewound) logger.warn('Ratings checkpoint was ahead of this database; replaying endings from the start (the ledger skips applied games)');
        for (const outcome of outcomes) {
          if (batch.outcomes[outcome] > 0) outcomeCounters.get(outcome)!.inc(batch.outcomes[outcome]);
        }
        for (const blocked of batch.blocked) {
          logger.error('A finished game could not be proven rateable; it is recorded in rating_blocked_games and will not be rated', { gameId: blocked.gameId, error: blocked.error });
        }
      },
      onError: (error) => {
        batchFailures.inc();
        logger.error('Ratings batch failed; nothing was applied and it is retried with backoff', {
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        });
      },
    });
    worker.start();
    ratingsApplier = { stop: async () => {
      clearInterval(backlogTimer);
      await worker.stop();
      await backlogSample;
    } };
    logger.info('Ratings applier is enabled');
  }

  // --- Command router: local (single-node) or Redis (multi-node) (M14 inc 5) ---
  let commandRouter: CommandRouter;
  let botMoveOwnership: import('./engine-bot.js').BotMoveOwnership | undefined;
  let ownershipRegistry: import('./ownership.js').OwnershipRegistry | undefined;
  let commandConsumer: import('./command-forwarder.js').OwnerCommandConsumer | undefined;
  let closeCommandRedis: (() => Promise<void>) | undefined;

  if (redisUrl) {
    const { OwnershipRegistry } = await import('./ownership.js');
    const { RedisCommandRouter, OwnerCommandConsumer } = await import('./command-forwarder.js');
    const { Redis } = await import('ioredis');
    // Separate Redis connection for command queues / ownership so BLPOP
    // never blocks the pub/sub publish connection path.
    const cmdRedis = new Redis(redisUrl, { lazyConnect: false, maxRetriesPerRequest: null });
    closeCommandRedis = async () => { await cmdRedis.quit(); };
    const registry = new OwnershipRegistry({
      redis: cmdRedis,
      nodeId,
      leaseTtlSec: ownershipLeaseTtlSec,
      renewalIntervalSec: ownershipRenewalIntervalSec,
      claimsCounter,
      releasesCounter,
      renewalFailuresCounter,
      ownershipCheckFailuresCounters,
      ownershipCheckLatencyHistogram,
      ownedGamesGauge,
    });
    // Consumer must exist before the router so ownership hooks can start it.
    const consumer = new OwnerCommandConsumer(authority, cmdRedis, tracer);
    // Not wrapped in TracingCommandRouter: RedisCommandRouter spans itself, because only it knows
    // whether a command was applied locally or forwarded to the owning node.
    const redisRouter = new RedisCommandRouter({
      authority,
      registry,
      redis: cmdRedis,
      nodeId,
      forwardTimeoutMs: cmdForwardTimeoutMs,
      consumer,
      tracer,
      forwardedCommandsCounter,
      forwardTimeoutsCounter,
      fastPathCommandsCounter,
      forwardLatencyHistogram,
    });
    commandRouter = redisRouter;
    botMoveOwnership = redisRouter;
    commandConsumer = consumer;
    ownershipRegistry = registry;
    registry.startRenewal();
    logger.info(`command routing: Redis (forwardTimeout=${cmdForwardTimeoutMs}ms, leaseTtl=${ownershipLeaseTtlSec}s)`);
  } else {
    const { TracingCommandRouter } = await import('./command-forwarder.js');
    commandRouter = new TracingCommandRouter(new LocalCommandRouter(authority), tracer);
    logger.info('command routing: local (single-node)');
  }

  // --- Engine Bot Mover (M14 inc 13, ADR-0080) ---
  let leelaEngine: ReturnType<typeof import('@chess-platform/api')['createLeelaEngine']>;
  let engineBotMover: import('./engine-bot.js').EngineBotMover | undefined;
  let botAccountByUserId: typeof import('@chess-platform/api').botAccountByUserId | undefined;
  if (process.env['ENGINE_BOT'] === '1') {
    const engine = await getSharedEngine();
    if (!engine) {
      logger.warn('ENGINE_BOT requires an engine binary (set STOCKFISH_PATH)');
    } else {
      const api = await import('@chess-platform/api');
      botAccountByUserId = api.botAccountByUserId;
      const { EngineBotMover } = await import('./engine-bot.js');
      leelaEngine = api.createLeelaEngine();
      const movesCounter = metrics.counter('gateway_bot_moves_total');
      const failuresCounter = metrics.counter('gateway_bot_move_failures_total');
      const moveSecondsHistogram = metrics.histogram('gateway_bot_move_seconds', [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]);

      engineBotMover = new EngineBotMover({
        authority,
        router: commandRouter,
        pubsub,
        provider: engine,
        leela: leelaEngine,
        ownership: botMoveOwnership,
        nonOwnerRecheckMs: ownershipLeaseTtlSec * 1000,
        logger,
        movesCounter,
        failuresCounter,
        moveSecondsHistogram,
      });
      logger.info('EngineBotMover is enabled');
    }
  }

  const tokenVerifier = new SharedSecretTokenVerifier(secret, ttlSec, () => authFailuresCounter.inc());
  const gateway = new RealtimeGateway(
    authority,
    pubsub,
    tokenVerifier,
    () => Date.now(),
    commandRouter,
    (gameId, state) => {
      if (engineBotMover && botAccountByUserId) {
        const whiteBot = botAccountByUserId(state.players.white);
        const blackBot = botAccountByUserId(state.players.black);
        if (whiteBot || blackBot) {
          engineBotMover.registerGame(gameId);
        }
      }
    },
    (gameId) => engineBotMover?.localSessionsGone(gameId),
    (gameId, error) => {
      logger.warn('State refresh failed', {
        gameId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
    {
      onSubscriptionUnconfirmed: (gameId, reason) => logger.warn('Redis subscription unconfirmed', { gameId, reason }),
      onSubscriptionConfirmed: (gameId) => logger.info('Redis subscription confirmed late', { gameId }),
    },
  );
  // A forwarded server expiry must not evict a game someone here is watching (ADR-0149).
  commandConsumer?.watchLocalSessions((gameId) => gateway.hasLocalSessions(gameId));

  // --- Pregame no-show expiry (ADR-0148) ---
  // On every replica with a database, like the projection whose rows it scans: correctness comes from
  // the owner's command lock and the event log's sequence check, not from running it in one place.
  let noShowWorker: { stop(): Promise<void> } | undefined;
  if (pgPool && store) {
    const { PgNoShowCandidates } = await import('@chess-platform/persistence/pg');
    const { NoShowExpiryWorker, routedNoShowExpiry } = await import('./no-show-expiry.js');
    const worker = new NoShowExpiryWorker({
      candidates: new PgNoShowCandidates(pgPool),
      events: store,
      expire: routedNoShowExpiry({
        authority,
        router: commandRouter,
        ...(ownershipRegistry ? { ownership: ownershipRegistry } : {}),
        hasLocalSessions: (gameId) => gateway.hasLocalSessions(gameId),
      }),
      pollMs: noShowScanMs,
      logger,
      expiredCounter: metrics.counter('gateway_no_show_expired_total'),
      failuresCounter: metrics.counter('gateway_no_show_failures_total'),
    });
    worker.start();
    noShowWorker = worker;
    logger.info('No-show expiry is enabled');
  }

  // --- In-play flag expiry (ADR-0149) ---
  // Same placement and the same reasons as the no-show worker: every replica with a database, with
  // correctness from the owner's command lock and the log's sequence check.
  let flagWorker: { stop(): Promise<void> } | undefined;
  if (pgPool && store) {
    const { PgFlagCandidates } = await import('@chess-platform/persistence/pg');
    const { FlagExpiryWorker, routedFlagExpiry } = await import('./flag-expiry.js');
    const worker = new FlagExpiryWorker({
      candidates: new PgFlagCandidates(pgPool),
      events: store,
      expire: routedFlagExpiry({
        authority,
        router: commandRouter,
        ...(ownershipRegistry ? { ownership: ownershipRegistry } : {}),
        hasLocalSessions: (gameId) => gateway.hasLocalSessions(gameId),
      }),
      pollMs: flagScanMs,
      logger,
      expiredCounter: metrics.counter('gateway_flag_expired_total'),
      failuresCounter: metrics.counter('gateway_flag_failures_total'),
    });
    worker.start();
    flagWorker = worker;
    logger.info('Flag expiry is enabled');
  }

  // --- Adjudication worker (Issue #124, ADR-0175/0176) ---
  // Every replica with adjudication enabled: correctness comes from the database leases and permits.
  let adjudicationWorker: { stop(): Promise<void> } | undefined;
  let adjudicationResync: { stop(): Promise<void> } | undefined;
  if (adjudicationStore) {
    const { AdjudicationWorker, routedAdjudicationChange } = await import('./adjudication-worker.js');
    const worker = new AdjudicationWorker({
      store: adjudicationStore,
      executorId: randomUUID(),
      publish: routedAdjudicationChange({
        authority,
        router: commandRouter,
        ...(ownershipRegistry ? { ownership: ownershipRegistry } : {}),
        hasLocalSessions: (gameId) => gateway.hasLocalSessions(gameId),
      }),
      logger,
      settledCounter: metrics.counter('gateway_adjudication_settled_total'),
      releasedCounter: metrics.counter('gateway_adjudication_released_total'),
      failuresCounter: metrics.counter('gateway_adjudication_failures_total'),
    });
    worker.start();
    adjudicationWorker = worker;
    // Delivery does not rest on the worker's notices: the owner re-reads every game it shows
    // proving or stopped (ADR-0176).
    const { AdjudicationResync } = await import('./adjudication-resync.js');
    const resync = new AdjudicationResync({
      authority,
      router: commandRouter,
      ...(ownershipRegistry ? { ownership: ownershipRegistry } : {}),
      watched: gateway,
      logger,
      failuresCounter: metrics.counter('gateway_adjudication_resync_failures_total'),
    });
    resync.start();
    adjudicationResync = resync;
    logger.info('Adjudication worker is enabled');
  } else if (pgPool) {
    // Vacation is a state-only change. Recover missed notifications even
    // without the adjudication worker, scanning only watched daily rooms.
    const { AdjudicationResync } = await import('./adjudication-resync.js');
    const dailyResync = new AdjudicationResync({
      authority, router:commandRouter,
      watched:{
        localGameIds:()=>gateway.watchedDailyGames(),
        observedRevisionFor:id=>gateway.observedRevisionFor(id),
        sendStateToRoom:(id,state)=>gateway.sendStateToRoom(id,state),
      },
      intervalMs:5000,
      logger,
      failuresCounter:metrics.counter('gateway_daily_resync_failures_total'),
    });
    dailyResync.start();
    adjudicationResync=dailyResync;
  }

  // --- HTTP health server ---
  const healthServer = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        service: 'realtime-gateway',
        pubsub: redisUrl ? 'redis' : 'memory',
        eventLog: process.env['DATABASE_URL'] ? 'postgres' : 'memory',
        commandRouting: redisUrl ? 'redis' : 'local',
        ownedGames: ownershipRegistry?.ownedCount ?? 0,
        ownershipRegistry: redisUrl ? 'redis' : 'local',
      }));
      return;
    }
    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      res.end(metrics.render());
      return;
    }
    if (req.url === '/ready') {
      void Promise.all([
        pingDatabase?.() ?? Promise.resolve(),
        pingRedis?.() ?? Promise.resolve(),
      ]).then(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ready', service: 'realtime-gateway' }));
      }).catch((err) => {
        logger.warn('readiness check failed', { err: err instanceof Error ? (err.stack ?? err.message) : String(err) });
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ status: 'unavailable', service: 'realtime-gateway' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // --- WebSocket server ---
  const allowedOrigins = new Set(
    (process.env['WS_ALLOWED_ORIGINS'] ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
  const verifyClient: VerifyClientCallbackSync = ({ origin, req }) =>
    originAllowed(origin, req.headers.host, allowedOrigins);
  const wss = new WebSocketServer({
    port,
    host,
    maxPayload,
    verifyClient,
  });
  const connectionsByIp = new Map<string, number>();
  const alive = new WeakSet<WebSocket>();

  wss.on('connection', (ws: WebSocket, request) => {
    const ip = resolveClientIp(request, trustProxy);
    if (ip === null) {
      ws.close(1008, 'client identity unavailable');
      return;
    }
    const ipConnections = connectionsByIp.get(ip) ?? 0;
    if (wss.clients.size > maxConnections || ipConnections >= maxConnectionsPerIp) {
      ws.close(1013, 'connection limit exceeded');
      return;
    }
    connectionsByIp.set(ip, ipConnections + 1);
    connectionsCounter.inc();
    
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    ws.on('error', () => undefined);

    let windowStartedAt = Date.now();
    let messagesInWindow = 0;
    const joinedGames = new Set<string>();
    const joinTimer = setTimeout(() => ws.close(1008, 'join timeout'), joinTimeoutMs);
    ws.once('close', () => {
      clearTimeout(joinTimer);
      const remaining = (connectionsByIp.get(ip) ?? 1) - 1;
      if (remaining <= 0) connectionsByIp.delete(ip);
      else connectionsByIp.set(ip, remaining);
    });

    const conn: Connection = {
      id: `ws-${crypto.randomUUID()}`,
      send: (msg: ServerMessage) => {
        if (ws.readyState === ws.OPEN) ws.send(encode(msg));
      },
      onMessage: (handler: (msg: ClientMessage) => void) => {
        ws.on('message', (data: Buffer, isBinary: boolean) => {
          const now = Date.now();
          if (now - windowStartedAt >= messageWindowMs) {
            windowStartedAt = now;
            messagesInWindow = 0;
          }
          messagesInWindow += 1;
          if (messagesInWindow > maxMessagesPerWindow) {
            ws.close(1008, 'message rate exceeded');
            return;
          }
          if (isBinary) {
            ws.close(1003, 'binary frames are not supported');
            return;
          }
          const msg = decode(data.toString());
          messagesCounter.inc();
          
          if (!msg) {
            ws.close(1008, 'malformed client message');
            return;
          }
          // Token verification (and thus auth-failure counting) happens inside
          // the gateway's join handling via the wrapped TokenVerifier above.
          if (msg.t === 'join' && !joinedGames.has(msg.gameId)) {
            if (joinedGames.size >= maxRoomsPerConnection) {
              ws.close(1008, 'room limit exceeded');
              return;
            }
            joinedGames.add(msg.gameId);
            clearTimeout(joinTimer);
          }
          handler(msg);
        });
      },
      onClose: (handler: () => void) => {
        ws.on('close', handler);
      },
      close: (code = 1000, reason?: string) => ws.close(code, reason),
    };
    gateway.handleConnection(conn);
  });

  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve);
    wss.once('error', reject);
  });

  await new Promise<void>((resolve, reject) => {
    healthServer.once('error', reject);
    healthServer.listen(healthPort, host, () => resolve());
  });

  logger.info(`WS listening on ws://${host}:${port}`);
  logger.info(`Health on http://${host}:${healthPort}/health`);

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (!alive.has(client)) {
        client.terminate();
        continue;
      }
      alive.delete(client);
      client.ping();
    }
  }, heartbeatIntervalMs);
  heartbeat.unref();

  // Graceful shutdown — close active client sockets first, then command
  // routing, then pub/sub.
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(heartbeat);
    reporter?.stop();
    const arenaDeadlinesStopped = arenaDeadlines?.stop();
    const dailyArenaStopped = dailyArena?.stop();
    engineBotMover?.stop();
    // No new no-show or flag pass starts from here; an in-flight one may still be routing a command
    // through Redis and the database, so it is awaited below before either closes.
    const noShowStopped = noShowWorker?.stop();
    const flagStopped = flagWorker?.stop();
    const adjudicationStopped = adjudicationWorker?.stop();
    const resyncStopped = adjudicationResync?.stop();
    // No new projection batch starts from here. The in-flight one is awaited before the wake consumers
    // unsubscribe and before pub/sub and the pool close, so a wake it publishes still has listeners.
    const projectionStopped = gamesProjection?.stop();
    // An in-flight rating batch commits or rolls back before the pool closes.
    const ratingsStopped = ratingsApplier?.stop();
    // Start engine (subprocess) shutdown now so it runs concurrently with the
    // socket drain, but await it below before process.exit so cleanup can't be cut short.
    const engineShutdown = Promise.all([sharedEngineProvider?.shutdown(), leelaEngine?.shutdown()]).catch((err: unknown) =>
      logger.error('Engine shutdown failed', { err: err instanceof Error ? (err.stack ?? err.message) : String(err) }),
    );
    logger.info('Shutdown signal received — closing');
    for (const client of wss.clients) {
      client.terminate();
    }
    wss.close(() => {
      healthServer.close(async () => {
        await engineShutdown; // ensure engine subprocesses are cleaned up before exit
        await noShowStopped;
        await flagStopped;
        await adjudicationStopped;
        await resyncStopped;
        await arenaDeadlinesStopped;
        await dailyArenaStopped;
        if (commandConsumer) commandConsumer.stop();
        if (ownershipRegistry) {
          ownershipRegistry.stopRenewal();
          await ownershipRegistry.releaseAll();
        }
        await projectionStopped;
        await ratingsStopped;
        searchIndexWorker?.stop();
        achievementsAwardWorker?.stop();
        // Indexing or awarding started by the last wake must finish before the pool closes.
        await Promise.all([searchIndexWorker?.drain(), achievementsAwardWorker?.drain()]);
        if (closePubSub) await closePubSub();
        if (closeCommandRedis) await closeCommandRedis();
        if (closeDatabase) await closeDatabase();
        // Last, so the spans covering this shutdown are queued before the drain. shutdown()
        // cancels the periodic flush and force-flushes what is left; without it process.exit
        // below discards the queue and aborts any OTLP request already in flight.
        batchSpanProcessor?.shutdown();
        process.exit(0);
      });
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main().catch((err: unknown) => {
  // Use console.error here as we might not have initialized the logger yet
  console.error('Failed to start realtime gateway:', err);
  process.exit(1);
});

/**
 * Reads an environment variable as a positive integer, falling back to `fallback` when absent.
 *
 * @param name - The environment variable name.
 * @param fallback - Default value used when the variable is not set.
 * @returns Parsed positive integer value.
 * @throws Error if the value is present but not a safe positive integer.
 */
function positiveIntEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}


/**
 * Checks whether an incoming WebSocket upgrade origin is permitted.
 *
 * Non-browser clients (e.g. native apps, curl) omit the `Origin` header; those are always
 * allowed. When an explicit allow-list is configured, the origin must be in the set.
 * Otherwise the origin's host must equal the HTTP `Host` header (same-origin policy).
 *
 * @param origin - The `Origin` header value from the upgrade request, or undefined.
 * @param hostHeader - The `Host` header value from the upgrade request, or undefined.
 * @param allowed - Explicit set of allowed origin strings (empty = same-origin check).
 * @returns `true` if the origin is permitted, `false` otherwise.
 */
function originAllowed(origin: string | undefined, hostHeader: string | undefined, allowed: ReadonlySet<string>): boolean {
  if (!origin) return true; // Non-browser clients do not send Origin.
  if (allowed.size > 0) return allowed.has(origin);
  if (!hostHeader) return false;
  try {
    return new URL(origin).host === hostHeader;
  } catch {
    return false;
  }
}
