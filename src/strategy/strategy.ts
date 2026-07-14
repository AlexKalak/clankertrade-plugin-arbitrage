import type { NormalizedBook } from "../domain/normalized-book.js";
import type { OpenOrderState } from "../venue/index.js";

/**
 * A self-contained, event-driven, per-pair trading unit. Composes a pure
 * detector (decision) with a stateful executor (order mechanics) and owns its
 * book subscriptions **and** its account fill subscriptions. The runtime manager
 * instantiates one per enabled strategy config and supervises its lifecycle.
 *
 * `start` opens the pair's book subscriptions (feeding the detector) and the
 * venues' user-fill subscriptions (feeding the executor). Each book update runs
 * the detector, whose result is recorded (debounced) and handed to the executor;
 * each fill is reconciled by the executor. In dry-run the executor's venues are
 * paper, so the full cycle runs without placing real orders.
 */
export interface Strategy {
  readonly id: string;
  readonly marketPairId: string;
  /** Open subscriptions and begin evaluating on each update. Idempotent. */
  start(): void;
  /** Release subscriptions and stop evaluating. Idempotent. */
  stop(): void;
  /** Graceful drain for shutdown: stop taking new work, drive the executor
   * cancel-only (cancel working orders), and await every in-flight reaction so
   * no placement/cancel is left half-done. Call after `stop()`. Idempotent. */
  drain(): Promise<void>;
  /** Feed a fresh book. Normally wired to the state store; exposed so tests can
   * drive the strategy without the store. */
  onBookUpdate(book: NormalizedBook): void;
  isRunning(): boolean;
  /** The executor's current working orders (observability). */
  openOrders(): OpenOrderState[];
}
