import type { MarketPair } from "../repository/index.js";

/**
 * In-memory index of market pairs, hydrated from the DB at startup and kept in
 * sync by the services on every mutation. The runtime manager (M5) will read
 * this instead of the DB on the hot path; for now it backs the control-plane
 * reads and proves the sync invariant.
 */
export interface MarketPairRegistry {
  load(pairs: MarketPair[]): void;
  upsert(pair: MarketPair): void;
  remove(id: string): void;
  get(id: string): MarketPair | undefined;
  has(id: string): boolean;
  all(): MarketPair[];
}

export class InMemoryMarketPairRegistry implements MarketPairRegistry {
  private readonly byId = new Map<string, MarketPair>();

  load(pairs: MarketPair[]): void {
    this.byId.clear();
    for (const pair of pairs) this.byId.set(pair.id, pair);
  }

  upsert(pair: MarketPair): void {
    this.byId.set(pair.id, pair);
  }

  remove(id: string): void {
    this.byId.delete(id);
  }

  get(id: string): MarketPair | undefined {
    return this.byId.get(id);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  all(): MarketPair[] {
    return [...this.byId.values()];
  }
}
