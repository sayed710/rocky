import type { AnalysisEngine, AnalysisResponse, AnalyzeRequest } from '../api/models.js';
import { classifyFailure, type AnalysisFailure } from './analysis-controller.js';

export type EngineState = 'idle' | 'thinking' | 'waiting' | Exclude<AnalysisFailure, 'rate-limited'>;
export interface EngineQuestion { readonly fen: string; readonly variant: string; readonly engine?: AnalysisEngine }

/** A quick look: most positions are left again within seconds. */
const THINK_MS = 900;
/** Stepping through a game asks only about the position it stops on. */
const SETTLE_MS = 300;
const RETRY_MS = 4000;
const MAX_KEPT = 400;

/**
 * Asks the server's engine about positions, one at a time and in order, and remembers every answer.
 * A search already running is never cancelled: the server would finish it anyway, and its answer is
 * useful when the player comes back.
 */
export function positionEngine(
  analyse: (body: AnalyzeRequest) => Promise<AnalysisResponse>,
  changed: () => void,
  wait: (run: () => void, ms: number) => () => void = (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
) {
  const answers = new Map<string, { readonly lines: number; readonly response: AnalysisResponse }>();
  let wanted: readonly EngineQuestion[] = [];
  let lines = 1;
  let running = false;
  let state: EngineState = 'idle';
  let cancel = (): void => {};
  let disposed = false;
  const key = ({ fen, variant, engine }: EngineQuestion): string => `${engine ?? ''} ${variant} ${fen}`;
  const known = (question: EngineQuestion): boolean => (answers.get(key(question))?.lines ?? 0) >= lines;

  function report(next: EngineState): void {
    if (disposed) return;
    state = next;
    changed();
  }

  async function run(): Promise<void> {
    if (running || disposed) return;
    const question = wanted.find((one) => !known(one));
    if (!question) { report('idle'); return; }
    running = true;
    const asked = lines;
    report('thinking');
    try {
      const response = await analyse({ ...question, movetimeMs: THINK_MS, multiPv: asked });
      if (answers.size >= MAX_KEPT) answers.clear();
      answers.set(key(question), { lines: asked, response });
      running = false;
      void run();
    } catch (error) {
      running = false;
      // The player moved on while this one ran, and the look they asked for found the engine busy.
      if (asked !== lines || !wanted.some((one) => key(one) === key(question))) { void run(); return; }
      const failure = classifyFailure(error);
      if (failure !== 'rate-limited') { report(failure); return; }
      report('waiting');
      cancel();
      cancel = wait(() => void run(), RETRY_MS);
    }
  }

  return {
    get state() { return state; },
    answer: (question: EngineQuestion): AnalysisResponse | undefined => answers.get(key(question))?.response,
    /** What to look at, most important first. An empty list lets the engine rest. */
    want(questions: readonly EngineQuestion[], count: number): void {
      wanted = questions;
      lines = count;
      cancel();
      if (wanted.every(known)) { if (!running) report('idle'); return; }
      cancel = wait(() => void run(), SETTLE_MS);
    },
    dispose(): void { disposed = true; wanted = []; cancel(); },
  };
}
