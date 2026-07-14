import type { DetectionResult } from "../domain/detection.js";
import type { Logger } from "../logger.js";
import type { DetectionRepository } from "../repository/index.js";

/**
 * Sink for emitted `DetectionResult`s. Strategies push every result here; the
 * recorder decides what to persist. Fire-and-forget from the strategy's
 * perspective — persistence never blocks or throws into the hot path.
 */
export interface DetectionRecorder {
  record(result: DetectionResult): void;
}

/** Stable fingerprint of the "interesting" fields of a detection. Two results
 * with the same signature describe the same market situation. */
function signature(result: DetectionResult): string {
  return [
    result.kind,
    result.reason ?? "",
    result.grossEdge,
    result.netEdge,
    result.maxSize,
  ].join("|");
}

/** Parse a venue-reported source timestamp (epoch-ms string or RFC3339) into a
 * `Date`, or `null` if absent/unparseable. */
function toDate(ts: string | null): Date | null {
  if (ts === null) return null;
  const asEpoch = /^\d+$/.test(ts) ? new Date(Number(ts)) : new Date(ts);
  return Number.isNaN(asEpoch.getTime()) ? null : asEpoch;
}

/**
 * Debounced persistence of detections. Book streams tick constantly, so writing
 * a row per evaluation would flood the table. This recorder persists a
 * strategy's result only when the situation *changes* (a different kind, reason,
 * or edge/size than the last row written for that strategy) **and** at most once
 * per `debounceMs` per strategy. A change out of a settled state lands promptly
 * (the last write is already older than the window); a burst of rapid changes is
 * rate-capped — intermediate flickers are coalesced and the next qualifying tick
 * persists the then-current state. Unchanged steady state is written once, not
 * resampled.
 */
export class DebouncedDetectionRecorder implements DetectionRecorder {
  private readonly last = new Map<string, { signature: string; at: number }>();

  constructor(
    private readonly repo: DetectionRepository,
    private readonly logger: Logger,
    private readonly debounceMs = 1000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  record(result: DetectionResult): void {
    const sig = signature(result);
    const now = this.now();
    const prev = this.last.get(result.strategyId);
    if (prev) {
      // Nothing changed vs. the last persisted row → don't resample.
      if (prev.signature === sig) return;
      // Changed, but within the rate floor → coalesce; a later tick persists it.
      if (now - prev.at < this.debounceMs) return;
    }

    this.last.set(result.strategyId, { signature: sig, at: now });
    void this.persist(result);
  }

  private async persist(result: DetectionResult): Promise<void> {
    try {
      await this.repo.create({
        strategyId: result.strategyId,
        marketPairId: result.marketPairId,
        kind: result.kind,
        grossEdge: result.grossEdge,
        netEdge: result.netEdge,
        maxSize: result.maxSize,
        legs: result.legs,
        polymarketSourceTs: toDate(result.bookSourceTimestamps.polymarket),
        kalshiSourceTs: toDate(result.bookSourceTimestamps.kalshi),
        detectedAt: new Date(result.at),
      });
    } catch (err) {
      this.logger.error(
        { err, strategyId: result.strategyId },
        "failed to persist detection",
      );
    }
  }
}
