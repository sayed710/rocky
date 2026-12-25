import type { AnalysisOutcome, AnalysisPort, AnalyzeInput } from './service.js';
import type { RequestedAnalysisLimits } from './limits.js';

/**
 * The shared analysis service, asked for at most `limit` searches at a time.
 *
 * A search's own timeout starts when it is requested and includes its wait for a worker, so a
 * caller that wants many positions must hold the rest back here, where waiting costs them nothing.
 */
export class LimitedAnalysis implements AnalysisPort {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly inner: AnalysisPort, private readonly limit: number) {}

  supportsVariant(variant: string): boolean {
    return this.inner.supportsVariant(variant);
  }

  supportsMultiPv(variant: string, count: number): boolean {
    return this.inner.supportsMultiPv(variant, count);
  }

  canSatisfyLimits(requested: RequestedAnalysisLimits): boolean {
    return this.inner.canSatisfyLimits(requested);
  }

  async analyze(input: AnalyzeInput): Promise<AnalysisOutcome> {
    while (this.running >= this.limit) await new Promise<void>((free) => { this.waiting.push(free); });
    this.running += 1;
    try {
      input.signal?.throwIfAborted();
      return await this.inner.analyze(input);
    } finally {
      this.running -= 1;
      this.waiting.shift()?.();
    }
  }
}
