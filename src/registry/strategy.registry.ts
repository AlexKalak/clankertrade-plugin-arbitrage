import type { StrategyConfig } from "../repository/index.js";

/**
 * In-memory index of strategy configs, hydrated at startup and kept in sync by
 * the services. The runtime manager (M5) will consult this to decide what to
 * instantiate; for now it backs control-plane reads and the sync invariant.
 */
export interface StrategyRegistry {
  load(strategies: StrategyConfig[]): void;
  upsert(strategy: StrategyConfig): void;
  remove(id: string): void;
  /** Drop every strategy bound to a pair (used when the pair is deleted and the
   * DB cascade removed its strategy rows). Returns the removed ids. */
  removeByMarketPairId(marketPairId: string): string[];
  get(id: string): StrategyConfig | undefined;
  has(id: string): boolean;
  all(): StrategyConfig[];
  byMarketPairId(marketPairId: string): StrategyConfig[];
}

export class InMemoryStrategyRegistry implements StrategyRegistry {
  private readonly byId = new Map<string, StrategyConfig>();

  load(strategies: StrategyConfig[]): void {
    this.byId.clear();
    for (const strategy of strategies) this.byId.set(strategy.id, strategy);
  }

  upsert(strategy: StrategyConfig): void {
    this.byId.set(strategy.id, strategy);
  }

  remove(id: string): void {
    this.byId.delete(id);
  }

  removeByMarketPairId(marketPairId: string): string[] {
    const removed: string[] = [];
    for (const strategy of this.byId.values()) {
      if (strategy.marketPairId === marketPairId) {
        this.byId.delete(strategy.id);
        removed.push(strategy.id);
      }
    }
    return removed;
  }

  get(id: string): StrategyConfig | undefined {
    return this.byId.get(id);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  all(): StrategyConfig[] {
    return [...this.byId.values()];
  }

  byMarketPairId(marketPairId: string): StrategyConfig[] {
    return this.all().filter((s) => s.marketPairId === marketPairId);
  }
}
