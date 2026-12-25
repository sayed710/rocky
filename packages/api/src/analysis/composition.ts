/**
 * @packageDocumentation
 * Composition helpers for the chess analysis engine and service.
 *
 * Configures a dedicated, lazily-warmed {@link EngineManager} and {@link AnalysisService}
 * from environment variables with safe defaults and bounded ceilings.
 */

import { Position } from '@chess-platform/core';
import type {
  AnalysisCache,
  AnalysisOrchestrationObserver,
  CreateEngineManagerOptions,
  EngineManager,
  EnginePlugin,
} from '@chess-platform/engine';
import {
  builtinPlugins,
  createEngineManager,
  InMemoryLruCache,
  lc0Plugin,
} from '@chess-platform/engine';
import { DEFAULT_MISTAKE_THRESHOLDS, MistakePredictor } from '@chess-platform/ai-features';
import { coreFenValidator } from './fen-validator.js';
import { MAX_HOT_CACHE_ENTRIES } from './hot-cache.js';
import type { AnalysisLimitsPolicy } from './limits.js';
import { DEFAULT_ANALYSIS_LIMITS } from './limits.js';
import { AnalysisService } from './service.js';
import type { AnalysisPort } from './service.js';
import { MistakePredictionService } from './mistake-prediction-service.js';
import {
  PUZZLE_ANALYSIS_LIMITS,
  PuzzleGenerationService,
} from './puzzle-generation-service.js';
import { VARIANTS } from '../domain.js';

export interface AnalysisEngineSettings {
  readonly maxWorkers: number;
  readonly queueCapacity: number;
  readonly cacheEntries: number;
  /**
   * UCI `Threads` per worker. Stated rather than inherited, because it is the second factor in the
   * CPU bound and the only one an engine default gets a vote on: `maxWorkers` caps concurrent
   * *processes*, and the worst case is `maxWorkers * threadsPerWorker` cores. Leaving it unset means
   * `UciEngineInstance` never sends `setoption name Threads`, so the ceiling silently becomes
   * whatever the installed build happens to default to. One thread per worker makes the bound
   * exactly `maxWorkers`.
   */
  readonly threadsPerWorker: number;
  /** UCI `Hash` (MB) per worker — the memory bound, explicit for the same reason. */
  readonly hashMbPerWorker: number;
}

function parsePositiveInt(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value.trim() === '') {
    return defaultValue;
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    return defaultValue;
  }
  return num;
}

export function analysisSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AnalysisEngineSettings {
  return {
    maxWorkers: parsePositiveInt(env['ANALYSIS_ENGINE_MAX_WORKERS'], 2),
    queueCapacity: parsePositiveInt(env['ANALYSIS_ENGINE_QUEUE_CAPACITY'], 32),
    cacheEntries: parsePositiveInt(env['ANALYSIS_CACHE_ENTRIES'], DEFAULT_CACHE_ENTRIES),
    threadsPerWorker: parsePositiveInt(env['ANALYSIS_ENGINE_THREADS'], 1),
    hashMbPerWorker: parsePositiveInt(env['ANALYSIS_ENGINE_HASH_MB'], 16),
  };
}

/**
 * Analyses one process keeps in memory, shared by the engine's fallback LRU and the hot tier.
 *
 * Named once rather than repeated at the two call sites that read `ANALYSIS_CACHE_ENTRIES`, so the
 * two tiers cannot drift into disagreeing about what an unset variable means.
 */
const DEFAULT_CACHE_ENTRIES = 500;

/** Days a cache row survives without a stronger search replacing it, and the ceiling on that. */
const DEFAULT_CACHE_TTL_DAYS = 30;
const MAX_CACHE_TTL_DAYS = 365;
const MS_PER_DAY = 86_400_000;

export interface AnalysisCacheSettings {
  /** Whether the durable tier is composed at all. Off means the in-process cache, not no cache. */
  readonly durable: boolean;
  /** Retention window, from the last time a stronger search replaced the row. */
  readonly ttlMs: number;
  /**
   * Entries the process-local hot tier may hold in front of the durable cache (ADR-0139).
   *
   * Read from `ANALYSIS_CACHE_ENTRIES`, the same variable {@link analysisSettingsFromEnv} reads for
   * the engine's fallback LRU, because it is the same question: how many analyses this process keeps
   * in memory. Only one of the two is ever live — the fallback exists when there is no durable
   * cache, the hot tier exists when there is.
   *
   * The two do not resolve it identically, and the difference is worth stating: the fallback takes
   * the configured number as given, while this one is `min(configured, MAX_HOT_CACHE_ENTRIES)`. The
   * hot tier sits in a process that is also holding engine workers and a connection pool, so it is
   * the one that gets a ceiling. A deployment below that ceiling — which is every plausible one —
   * sees the number it tuned on both paths.
   */
  readonly hotEntries: number;
}

/**
 * Read the settings the cache tier exposes, and no more.
 *
 * Everything else it needs — statement timeout, pool size, sweep interval and batch size, and the
 * hot tier's own TTL — is a hardcoded constant in `durable-cache.ts` or `hot-cache.ts`, derived from
 * bounds this codebase already states. They are deliberately not configurable: each one is a safety
 * bound whose only interesting values are the derived one and a wrong one, and an operator raising
 * the statement timeout "to reduce misses" would be trading the guarantee the timeout exists to
 * provide. The hot TTL is the same kind of number, and for a sharper reason — raising it is the one
 * change that could let this process serve an analysis the retention policy meant to retire.
 *
 * The kill switch follows `SEARCH_ENABLED`'s `!== '0'` shape rather than inventing a second
 * convention, so an unset variable means on. Both numbers are clamped rather than validated: this
 * file already resolves a bad number to the default everywhere else, and neither a retention window
 * nor a cache size is worth refusing to boot over.
 */
export function analysisCacheSettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AnalysisCacheSettings {
  const days = Math.min(
    parsePositiveInt(env['ANALYSIS_CACHE_TTL_DAYS'], DEFAULT_CACHE_TTL_DAYS),
    MAX_CACHE_TTL_DAYS,
  );
  return {
    durable: env['ANALYSIS_CACHE_DURABLE'] !== '0',
    ttlMs: days * MS_PER_DAY,
    hotEntries: Math.min(
      parsePositiveInt(env['ANALYSIS_CACHE_ENTRIES'], DEFAULT_CACHE_ENTRIES),
      MAX_HOT_CACHE_ENTRIES,
    ),
  };
}

export function analysisLimitsPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AnalysisLimitsPolicy {
  const maxDepth = Math.min(
    parsePositiveInt(env['ANALYSIS_MAX_DEPTH'], DEFAULT_ANALYSIS_LIMITS.maxDepth),
    DEFAULT_ANALYSIS_LIMITS.maxDepth,
  );
  const maxNodes = Math.min(
    parsePositiveInt(env['ANALYSIS_MAX_NODES'], DEFAULT_ANALYSIS_LIMITS.maxNodes),
    DEFAULT_ANALYSIS_LIMITS.maxNodes,
  );
  const maxTimeMs = Math.min(
    parsePositiveInt(env['ANALYSIS_MAX_TIME_MS'], DEFAULT_ANALYSIS_LIMITS.maxTimeMs),
    DEFAULT_ANALYSIS_LIMITS.maxTimeMs,
  );
  const maxMultiPv = Math.min(
    parsePositiveInt(env['ANALYSIS_MAX_MULTIPV'], DEFAULT_ANALYSIS_LIMITS.maxMultiPv),
    DEFAULT_ANALYSIS_LIMITS.maxMultiPv,
  );

  return {
    maxDepth,
    maxNodes,
    maxTimeMs,
    maxMultiPv,
    defaultDepth: Math.min(DEFAULT_ANALYSIS_LIMITS.defaultDepth, maxDepth),
    defaultTimeMs: Math.min(DEFAULT_ANALYSIS_LIMITS.defaultTimeMs, maxTimeMs),
  };
}

/**
 * The env var `EnvBinaryResolver` will look for when it resolves this plugin's binary.
 * Mirrors the derivation in `packages/engine/src/bootstrap.ts`.
 */
function binaryEnvKey(pluginId: string): string {
  return `${pluginId.replace(/-/g, '_').toUpperCase()}_PATH`;
}

/**
 * Only the engines this deployment actually has a binary for.
 *
 * `createEngineManager` registers both built-in plugins by default, and a pool claims the variants
 * its plugin *expects* before it has ever run — so with only `STOCKFISH_PATH` set, `atomic`,
 * `crazyhouse`, `kingofthehill`, `threecheck`, `horde` and `racingkings` all routed to the
 * Fairy-Stockfish pool, which then failed to spawn. The caller got `503 analysis engine failed`:
 * a message that says the engine is broken about a deployment that is working exactly as
 * configured and simply does not offer that variant.
 *
 * Registering only configured engines makes the routing tell the truth. An unsupported variant
 * finds no pool, raises `NoEngineForVariantError`, and reaches the caller as `422 unsupported
 * variant` — the right status, the right message, and no subprocess spawn attempted. Found in the
 * Qodo review of PR #132.
 */
function configuredPlugins(env: NodeJS.ProcessEnv): readonly EnginePlugin[] {
  return builtinPlugins.filter((plugin) => {
    const configured = env[binaryEnvKey(plugin.id)];
    return typeof configured === 'string' && configured !== '';
  });
}

/** Searches one engine runs at once: `maxWorkers` is the ceiling of all the configured engines together. */
export function workersPerEngine(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(1, Math.floor(analysisSettingsFromEnv(env).maxWorkers / Math.max(1, configuredPlugins(env).length)));
}

export function createAnalysisEngine(
  env: NodeJS.ProcessEnv = process.env,
  options: Partial<CreateEngineManagerOptions> = {},
): EngineManager {
  const settings = analysisSettingsFromEnv(env);
  const plugins = configuredPlugins(env);

  // `EngineManagerOptions` applies `maxWorkers` and `capacityPerClass` to *each* pool it creates,
  // and one pool is created per registered plugin. `maxWorkers: 2` with both engines configured is
  // therefore four concurrent searches and two queues of 32, not the two workers and one short
  // queue this subsystem documents — and the CPU bound is exactly the thing that must not quietly
  // double when someone adds variant support. Dividing keeps the *subsystem* ceiling the number
  // stated: one engine gets 2, two engines get 1 each. Raised in the Qodo review of PR #132.
  // Floor of 1, because a pool that cannot run a single search is not a smaller bound, it is an
  // outage.
  const poolCount = Math.max(1, plugins.length);
  const perPoolQueue = Math.max(1, Math.floor(settings.queueCapacity / poolCount));

  return createEngineManager({
    plugins,
    minWorkers: 0,
    maxWorkers: workersPerEngine(env),
    capacityPerClass: perPoolQueue,
    config: { threads: settings.threadsPerWorker, hashMb: settings.hashMbPerWorker },
    fenValidator: coreFenValidator,
    cache: new InMemoryLruCache(settings.cacheEntries),
    ...options,
  });
}

/**
 * The cache tier behind the engine, and the handle that releases whatever it owns.
 *
 * Declared here rather than beside its only implementation so this module can accept a durable tier
 * without importing one — which is what keeps it free of the `pg` driver and testable with no
 * database. `analysis/durable-cache.ts` builds the Postgres tier that satisfies it.
 */
export interface AnalysisCacheComposition {
  /** Absent means "keep the in-process cache", not "cache nothing". */
  readonly cache: AnalysisCache | undefined;
  readonly observer: AnalysisOrchestrationObserver;
  shutdown(): Promise<void>;
}

/**
 * The analysis subsystem as the composition root has to hold it: the service to serve requests
 * with, and the handle that stops the subprocesses behind it.
 *
 * These travel together because the pool owns OS processes. `AnalysisService` deliberately depends
 * on the `AnalysisProvider` *interface* — that is what lets it be tested against doubles with no
 * binary — so it cannot own shutdown itself without dragging process lifecycle into a class whose
 * whole value is not having any. Returning only the service, as an earlier draft did, left the
 * `EngineManager` unreachable: nothing could drain it, and the engine subprocesses would outlive a
 * SIGTERM until the container was killed. The gateway learned this already and keeps the same kind
 * of handle for its own pool.
 */
export interface AnalysisComposition {
  readonly service: AnalysisService;
  /** Drain in-flight work, reject what is queued, and stop every worker process. */
  shutdown(options?: { deadlineMs?: number }): Promise<void>;
}

/**
 * Build the dedicated analysis subsystem, or `undefined` when no engine binary is configured, so a
 * deployment without one stays entirely engine-free and the capability simply reports off.
 */
export function createAnalysisFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  cacheTier?: () => AnalysisCacheComposition,
): AnalysisComposition | undefined {
  // Any configured engine will do, not `STOCKFISH_PATH` specifically: a deployment that installs
  // only Fairy-Stockfish is a working analysis deployment, and gating on the wrong variable would
  // report the capability off while a usable engine sat there.
  if (configuredPlugins(env).length === 0) return undefined;
  // Called only past that guard, so a deployment with no engine binary opens no connection pool and
  // starts no sweeper for a cache nothing would ever read.
  const tier = cacheTier?.();
  let engine: EngineManager;
  try {
    engine = createAnalysisEngine(env, {
      ...(tier?.cache !== undefined ? { cache: tier.cache } : {}),
      ...(tier !== undefined ? { observer: tier.observer } : {}),
    });
  } catch (error) {
    // The tier is already holding a pool and a running sweeper at this point, and the handle that
    // would release them is the one this function was about to return. Nothing else can reach it.
    void tier?.shutdown();
    throw error;
  }
  const policy = analysisLimitsPolicyFromEnv(env);
  const service = new AnalysisService({
    provider: engine,
    policy,
    // The manager answers this from its registered plugins without warming a pool, so advertising
    // the variant list costs no engine process (ADR-0114 Decision 7).
    supportsVariant: (variant) => engine.supportsVariant(variant),
    supportsMultiPv: (variant, count) => engine.supportsMultiPv(variant, count),
  });
  return {
    service,
    // The engine drains first. Its in-flight searches still write their results through the cache,
    // so releasing the tier before the pools are empty would turn every one of those final writes
    // into an absorbed fault — losing exactly the deep results a graceful shutdown is trying to keep.
    shutdown: async (options = {}) => {
      try {
        await engine.shutdown(options);
      } finally {
        // A worker that refuses to drain must not also cost a leaked connection pool and a timer
        // that goes on sweeping after the process believes it has shut the subsystem down.
        await tier?.shutdown();
      }
    },
  };
}

/** Reading Leela's network from disk takes seconds, on a graphics card that may be busy. */
const LEELA_START_MS = 60_000;

/**
 * Leela Chess Zero (ADR-0177), or `undefined` where `LC0_PATH` is unset. `LC0_WEIGHTS` names the
 * network; without it Leela takes the newest one beside the binary. One worker: it has the graphics
 * card to itself. It starts at once and stays, so no player waits for the network to load.
 */
export function createLeelaEngine(env: NodeJS.ProcessEnv = process.env): EngineManager | undefined {
  if (!env['LC0_PATH']) return undefined;
  const settings = analysisSettingsFromEnv(env);
  const weights = env['LC0_WEIGHTS'];
  const engine = createEngineManager({
    plugins: [lc0Plugin],
    minWorkers: 1,
    maxWorkers: 1,
    capacityPerClass: settings.queueCapacity,
    initTimeoutMs: LEELA_START_MS,
    watchdogMs: LEELA_START_MS,
    config: weights ? { options: { WeightsFile: weights } } : {},
    fenValidator: coreFenValidator,
    cache: new InMemoryLruCache(settings.cacheEntries),
  });
  // Leela reads the network at her first search, not when she starts, so give her one now. If that
  // fails, the first request that needs her tries again and reports it.
  engine.play({ fen: Position.initial().fen(), variant: 'standard', limits: { nodes: 1 } }).catch(() => undefined);
  return engine;
}

/** Leela as a second opinion on the analysis board. Reviews and every other feature stay on the usual engine. */
export function createLeelaFromEnv(env: NodeJS.ProcessEnv = process.env): AnalysisComposition | undefined {
  const engine = createLeelaEngine(env);
  if (!engine) return undefined;
  return {
    service: new AnalysisService({
      provider: engine,
      policy: analysisLimitsPolicyFromEnv(env),
      timeoutGraceMs: LEELA_START_MS,
      supportsVariant: (variant) => engine.supportsVariant(variant),
      supportsMultiPv: (variant, count) => engine.supportsMultiPv(variant, count),
    }),
    shutdown: (options = {}) => engine.shutdown(options),
  };
}

/**
 * Assemble Mistake Prediction over the analysis subsystem it borrows (ADR-0118).
 *
 * Note what is *not* passed to `MistakePredictor`: an engine. It is composed against nothing at all
 * for analysis, so the only path to a chess engine in this process remains the one `AnalysisService`
 * owns. A second pool is not prevented here by convention or by review — there is no parameter
 * through which one could arrive. The same technique ADR-0115 used for `MoveExplainer`.
 *
 * Note also what is not passed: an AI provider. The verdict is a rules-and-engine fact and is
 * complete without prose, so this feature makes no provider call, costs no provider money, and is
 * available on any deployment with an engine. `thresholds` is fixed here because it is server-owned
 * policy, and the request body has no field that reaches it.
 */
export function createMistakePrediction(analysis: AnalysisPort): MistakePredictionService {
  const predictor = new MistakePredictor({
    defaultVariant: 'standard',
    thresholds: DEFAULT_MISTAKE_THRESHOLDS,
  });
  return new MistakePredictionService({ analysis, predictor });
}

/**
 * Assemble puzzle generation over the same bounded analysis subsystem (ADR-0125).
 *
 * The generator receives no engine provider of its own. Its only search is the fixed-policy
 * MultiPV request made through the supplied production {@link AnalysisService}.
 */
export function createPuzzleGeneration(
  analysis: AnalysisPort,
): PuzzleGenerationService | undefined {
  if (!analysis.canSatisfyLimits(PUZZLE_ANALYSIS_LIMITS)) return undefined;
  if (!VARIANTS.some((variant) =>
    analysis.supportsMultiPv(variant, PUZZLE_ANALYSIS_LIMITS.multiPv))) return undefined;
  return new PuzzleGenerationService({ analysis });
}
