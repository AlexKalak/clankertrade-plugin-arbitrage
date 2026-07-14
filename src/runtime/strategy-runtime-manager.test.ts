import { describe, expect, it, vi } from "vitest";
import { InMemoryMarketPairRegistry } from "../registry/market-pair.registry.js";
import { InMemoryStrategyRegistry } from "../registry/strategy.registry.js";
import type { MarketPair, StrategyConfig } from "../repository/index.js";
import type { Strategy } from "../strategy/index.js";
import { silentLogger } from "../testing/logger.js";
import {
  StrategyRuntimeManager,
  type StrategyFactory,
} from "./strategy-runtime-manager.js";

const pair = { id: "pair-1" } as MarketPair;

function strategyConfig(
  id: string,
  enabled: boolean,
  over: Partial<StrategyConfig> = {},
): StrategyConfig {
  return {
    id,
    marketPairId: pair.id,
    type: "arbitrage",
    enabled,
    ...over,
  } as StrategyConfig;
}

/** A fake Strategy that records start/stop/drain calls. */
function fakeStrategy(
  config: StrategyConfig,
): Strategy & { started: number; stopped: number; drained: number } {
  let running = false;
  return {
    id: config.id,
    marketPairId: config.marketPairId,
    started: 0,
    stopped: 0,
    drained: 0,
    start() {
      this.started += 1;
      running = true;
    },
    stop() {
      this.stopped += 1;
      running = false;
    },
    async drain() {
      this.drained += 1;
      running = false;
    },
    onBookUpdate() {},
    isRunning: () => running,
    openOrders: () => [],
  };
}

function setup(createStrategy: StrategyFactory) {
  const strategies = new InMemoryStrategyRegistry();
  const marketPairs = new InMemoryMarketPairRegistry();
  marketPairs.load([pair]);
  const manager = new StrategyRuntimeManager({
    strategies,
    marketPairs,
    createStrategy,
    logger: silentLogger,
  });
  return { strategies, marketPairs, manager };
}

describe("StrategyRuntimeManager", () => {
  it("starts a strategy for each enabled config on reconcile", () => {
    const built = new Map<string, ReturnType<typeof fakeStrategy>>();
    const { strategies, manager } = setup((c) => {
      const s = fakeStrategy(c);
      built.set(c.id, s);
      return s;
    });
    strategies.load([strategyConfig("s1", true), strategyConfig("s2", false)]);
    manager.reconcile();

    expect(manager.runningIds()).toEqual(["s1"]);
    expect(manager.runningCount()).toBe(1);
    expect(built.get("s1")!.started).toBe(1);
    expect(built.has("s2")).toBe(false);
  });

  it("stops a strategy when it is disabled", () => {
    const built = new Map<string, ReturnType<typeof fakeStrategy>>();
    const { strategies, manager } = setup((c) => {
      const s = fakeStrategy(c);
      built.set(c.id, s);
      return s;
    });
    strategies.load([strategyConfig("s1", true)]);
    manager.reconcile();
    strategies.upsert(strategyConfig("s1", false));
    manager.reconcile();

    expect(manager.isRunning("s1")).toBe(false);
    expect(built.get("s1")!.stopped).toBe(1);
  });

  it("does not restart an already-running strategy across reconciles", () => {
    const built = new Map<string, ReturnType<typeof fakeStrategy>>();
    const { strategies, manager } = setup((c) => {
      const s = fakeStrategy(c);
      built.set(c.id, s);
      return s;
    });
    strategies.load([strategyConfig("s1", true)]);
    manager.reconcile();
    manager.reconcile();
    manager.reconcile();
    expect(built.get("s1")!.started).toBe(1);
  });

  it("restarts a running strategy when its config changes (e.g. dryRun)", () => {
    const built: Array<ReturnType<typeof fakeStrategy>> = [];
    const { strategies, manager } = setup((c) => {
      const s = fakeStrategy(c);
      built.push(s);
      return s;
    });
    strategies.load([strategyConfig("s1", true, { dryRun: true })]);
    manager.reconcile();

    // Operator flips dryRun off on the still-enabled strategy.
    strategies.upsert(strategyConfig("s1", true, { dryRun: false }));
    manager.reconcile();

    expect(built).toHaveLength(2); // rebuilt with the new config
    expect(built[0]!.stopped).toBe(1); // old instance stopped
    expect(built[1]!.started).toBe(1); // new instance started
    expect(manager.isRunning("s1")).toBe(true);
  });

  it("does not restart a running strategy when its config is unchanged", () => {
    const built: Array<ReturnType<typeof fakeStrategy>> = [];
    const { strategies, manager } = setup((c) => {
      const s = fakeStrategy(c);
      built.push(s);
      return s;
    });
    strategies.load([strategyConfig("s1", true, { dryRun: true })]);
    manager.reconcile();
    // A reconcile after an unrelated change re-upserts an equivalent config.
    strategies.upsert(strategyConfig("s1", true, { dryRun: true }));
    manager.reconcile();

    expect(built).toHaveLength(1);
    expect(built[0]!.stopped).toBe(0);
    expect(built[0]!.started).toBe(1);
  });

  it("skips a config whose type has no implementation (factory returns null)", () => {
    const { strategies, manager } = setup(() => null);
    strategies.load([strategyConfig("s1", true)]);
    manager.reconcile();
    expect(manager.runningCount()).toBe(0);
  });

  it("skips an enabled strategy whose pair is missing", () => {
    const create = vi.fn<StrategyFactory>(() => fakeStrategy(strategyConfig("x", true)));
    const { strategies, manager } = setup(create);
    strategies.load([
      { id: "s1", marketPairId: "ghost", type: "arbitrage", enabled: true } as StrategyConfig,
    ]);
    manager.reconcile();
    expect(create).not.toHaveBeenCalled();
    expect(manager.runningCount()).toBe(0);
  });

  it("isolates a strategy that throws on start from the others", () => {
    const good = fakeStrategy(strategyConfig("good", true));
    const { strategies, manager } = setup((c) => {
      if (c.id === "bad") {
        return {
          ...fakeStrategy(c),
          start() {
            throw new Error("boom");
          },
        };
      }
      return good;
    });
    strategies.load([strategyConfig("bad", true), strategyConfig("good", true)]);
    manager.reconcile();

    expect(manager.isRunning("bad")).toBe(false);
    expect(manager.isRunning("good")).toBe(true);
    expect(good.started).toBe(1);
  });

  it("stops all running strategies on close", () => {
    const built = new Map<string, ReturnType<typeof fakeStrategy>>();
    const { strategies, manager } = setup((c) => {
      const s = fakeStrategy(c);
      built.set(c.id, s);
      return s;
    });
    strategies.load([strategyConfig("s1", true), strategyConfig("s2", true)]);
    manager.reconcile();
    manager.close();

    expect(manager.runningCount()).toBe(0);
    expect(built.get("s1")!.stopped).toBe(1);
    expect(built.get("s2")!.stopped).toBe(1);
  });

  it("drains all running strategies on shutdown", async () => {
    const built = new Map<string, ReturnType<typeof fakeStrategy>>();
    const { strategies, manager } = setup((c) => {
      const s = fakeStrategy(c);
      built.set(c.id, s);
      return s;
    });
    strategies.load([strategyConfig("s1", true), strategyConfig("s2", true)]);
    manager.reconcile();
    await manager.shutdown();

    expect(manager.runningCount()).toBe(0);
    expect(built.get("s1")!.drained).toBe(1);
    expect(built.get("s2")!.drained).toBe(1);
  });

  it("isolates a strategy that throws while draining on shutdown", async () => {
    const built = new Map<string, ReturnType<typeof fakeStrategy>>();
    const { strategies, manager } = setup((c) => {
      const s = fakeStrategy(c);
      if (c.id === "bad") s.drain = async () => {
        throw new Error("drain boom");
      };
      built.set(c.id, s);
      return s;
    });
    strategies.load([strategyConfig("bad", true), strategyConfig("good", true)]);
    manager.reconcile();
    await expect(manager.shutdown()).resolves.toBeUndefined();

    expect(manager.runningCount()).toBe(0);
    expect(built.get("good")!.drained).toBe(1);
  });
});
