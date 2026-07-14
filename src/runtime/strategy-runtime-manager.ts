import type { Logger } from "../logger.js";
import type { MarketPairRegistry } from "../registry/market-pair.registry.js";
import type { StrategyRegistry } from "../registry/strategy.registry.js";
import type { MarketPair, StrategyConfig } from "../repository/index.js";
import type { Strategy } from "../strategy/index.js";
import type { OpenOrderState } from "../venue/index.js";

/** Builds a runnable strategy for a config/pair, or `null` if the config's type
 * has no implementation yet (e.g. `market_making` before M8). */
export type StrategyFactory = (
  config: StrategyConfig,
  pair: MarketPair,
) => Strategy | null;

export interface StrategyRuntimeManagerDeps {
  strategies: StrategyRegistry;
  marketPairs: MarketPairRegistry;
  createStrategy: StrategyFactory;
  logger: Logger;
}

/** A running strategy plus a fingerprint of the config it was built from, so a
 * later reconcile can tell whether the config changed and the strategy must be
 * rebuilt (its executor/venue selection bakes in `dryRun`, caps, params). */
interface RunningStrategy {
  strategy: Strategy;
  fingerprint: string;
}

/**
 * Stable fingerprint of the runtime-affecting fields of a strategy config.
 * `enabled` is deliberately excluded — enable/disable transitions are handled by
 * the enabled-set diff, not by restart. Object keys are sorted so a differing
 * `params` key order never looks like a change.
 */
function configFingerprint(config: StrategyConfig): string {
  return JSON.stringify(
    {
      type: config.type,
      marketPairId: config.marketPairId,
      dryRun: config.dryRun,
      minPositionSize: config.minPositionSize,
      maxPositionSize: config.maxPositionSize,
      maxNotional: config.maxNotional,
      params: config.params ?? {},
    },
    (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
          )
        : value,
  );
}

/**
 * Instantiates and supervises one `Strategy` per enabled strategy config.
 * `reconcile()` diffs the enabled set against the running set: it starts newly
 * enabled strategies and stops ones that were disabled or removed. It is
 * idempotent and is called after any control-plane mutation that can change the
 * enabled set.
 *
 * Crash isolation: a strategy that throws while starting is logged and skipped
 * without aborting the others; per-update throws are already contained by the
 * state store's per-listener try/catch, so one bad pair can't stall another.
 *
 * Supersedes the M3 `PairSubscriptionCoordinator`: running strategies own their
 * own store subscriptions, and the store still dedupes overlapping markets down
 * to one upstream stream.
 */
export class StrategyRuntimeManager {
  private readonly running = new Map<string, RunningStrategy>();

  constructor(private readonly deps: StrategyRuntimeManagerDeps) { }

  reconcile(): void {
    const enabled = this.deps.strategies.all().filter((s) => s.enabled);
    const enabledIds = new Set(enabled.map((s) => s.id));

    // Stop strategies that are no longer enabled/present.
    for (const [id, entry] of this.running) {
      if (enabledIds.has(id)) continue;
      this.safeStop(id, entry.strategy);
      this.running.delete(id);
    }

    // Start newly-enabled strategies; restart running ones whose config changed
    // so the rebuilt strategy/executor picks up new dryRun/caps/params/venues.
    for (const config of enabled) {
      const entry = this.running.get(config.id);
      if (entry) {
        if (entry.fingerprint === configFingerprint(config)) continue;
        this.deps.logger.info(
          { strategyId: config.id },
          "strategy config changed; restarting runtime",
        );
        this.safeStop(config.id, entry.strategy);
        this.running.delete(config.id);
      }
      this.tryStart(config);
    }
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  runningCount(): number {
    return this.running.size;
  }

  runningIds(): string[] {
    return [...this.running.keys()];
  }

  /** A running strategy's executor open orders; empty if it isn't running. */
  openOrders(id: string): OpenOrderState[] {
    return this.running.get(id)?.strategy.openOrders() ?? [];
  }

  /** Stop every running strategy immediately (abrupt teardown — releases
   * subscriptions but does not drain in-flight executor work). Prefer
   * `shutdown()` for a graceful stop. */
  close(): void {
    for (const [id, entry] of this.running) this.safeStop(id, entry.strategy);
    this.running.clear();
  }

  /**
   * Graceful shutdown: drain every running strategy (stop subscriptions, drive
   * its executor cancel-only, and await in-flight placements/cancels/fills)
   * before returning, so the process exits with no order left half-placed and no
   * working order left resting. Strategies drain concurrently; one that throws is
   * logged and does not block the others.
   */
  async shutdown(): Promise<void> {
    const draining = [...this.running.entries()].map(([id, entry]) =>
      entry.strategy.drain().catch((err) => {
        this.deps.logger.error({ err, strategyId: id }, "error draining strategy");
      }),
    );
    await Promise.all(draining);
    this.running.clear();
    this.deps.logger.info({ drained: draining.length }, "runtime shutdown complete");
  }

  private tryStart(config: StrategyConfig): void {
    const pair = this.deps.marketPairs.get(config.marketPairId);
    if (!pair) {
      this.deps.logger.warn(
        { strategyId: config.id, marketPairId: config.marketPairId },
        "enabled strategy has no market pair in registry; skipping",
      );
      return;
    }
    try {
      const strategy = this.deps.createStrategy(config, pair);
      if (!strategy) {
        this.deps.logger.warn(
          { strategyId: config.id, type: config.type },
          "no runtime implementation for strategy type; skipping",
        );
        return;
      }
      strategy.start();
      this.running.set(config.id, {
        strategy,
        fingerprint: configFingerprint(config),
      });
      this.deps.logger.info(
        { strategyId: config.id, marketPairId: pair.id },
        "strategy runtime started",
      );
    } catch (err) {
      // Crash isolation: one strategy failing to start must not stop the rest.
      this.deps.logger.error(
        { err, strategyId: config.id },
        "failed to start strategy; skipping",
      );
    }
  }

  private safeStop(id: string, strategy: Strategy): void {
    try {
      strategy.stop();
      this.deps.logger.info({ strategyId: id }, "strategy runtime stopped");
    } catch (err) {
      this.deps.logger.error({ err, strategyId: id }, "error stopping strategy");
    }
  }
}
