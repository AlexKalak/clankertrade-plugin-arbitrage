import { describe, expect, it } from "vitest";
import type { DetectionResult } from "../domain/detection.js";
import type {
  CreateDetectionInput,
  Detection,
  DetectionRepository,
  ListDetectionsQuery,
} from "../repository/index.js";
import { silentLogger } from "../testing/logger.js";
import { DebouncedDetectionRecorder } from "./detection-recorder.js";

/** Fake repo that records create() inputs synchronously before resolving, so
 * assertions right after `record()` see the write. */
function fakeRepo() {
  const created: CreateDetectionInput[] = [];
  const repo: DetectionRepository = {
    create: (input) => {
      created.push(input);
      return Promise.resolve({ id: String(created.length) } as Detection);
    },
    list: (_q?: ListDetectionsQuery) => Promise.resolve([]),
  };
  return { repo, created };
}

function result(
  overrides: Partial<DetectionResult> = {},
): DetectionResult {
  return {
    strategyId: "s1",
    marketPairId: "p1",
    kind: "no_edge",
    reason: "below_min_edge",
    legs: [],
    grossEdge: "0",
    netEdge: "0",
    maxSize: "0",
    bookSourceTimestamps: { polymarket: null, kalshi: null },
    at: 1_000,
    ...overrides,
  };
}

describe("DebouncedDetectionRecorder", () => {
  it("persists the first detection for a strategy", () => {
    const { repo, created } = fakeRepo();
    const rec = new DebouncedDetectionRecorder(repo, silentLogger, 1000, () => 0);
    rec.record(result());
    expect(created).toHaveLength(1);
  });

  it("suppresses identical consecutive detections within the debounce window", () => {
    let now = 0;
    const { repo, created } = fakeRepo();
    const rec = new DebouncedDetectionRecorder(repo, silentLogger, 1000, () => now);
    rec.record(result());
    now = 500;
    rec.record(result());
    expect(created).toHaveLength(1);
  });

  it("does not resample unchanged steady state after the window elapses", () => {
    let now = 0;
    const { repo, created } = fakeRepo();
    const rec = new DebouncedDetectionRecorder(repo, silentLogger, 1000, () => now);
    rec.record(result());
    now = 5000;
    rec.record(result());
    expect(created).toHaveLength(1);
  });

  it("persists a change promptly when the last write is older than the window", () => {
    let now = 0;
    const { repo, created } = fakeRepo();
    const rec = new DebouncedDetectionRecorder(repo, silentLogger, 1000, () => now);
    rec.record(result({ kind: "no_edge", reason: "below_min_edge" }));
    now = 2000;
    rec.record(result({ kind: "arb_edge", reason: undefined, netEdge: "0.05" }));
    expect(created).toHaveLength(2);
  });

  it("rate-caps a burst of rapid changes to one write per window", () => {
    let now = 0;
    const { repo, created } = fakeRepo();
    const rec = new DebouncedDetectionRecorder(repo, silentLogger, 1000, () => now);
    rec.record(result({ netEdge: "0.05" }));
    // Rapid changes within the window are coalesced, not written per tick.
    now = 100;
    rec.record(result({ netEdge: "0.06" }));
    now = 200;
    rec.record(result({ netEdge: "0.07" }));
    expect(created).toHaveLength(1);
    // Once the window elapses, the then-current state persists.
    now = 1000;
    rec.record(result({ netEdge: "0.08" }));
    expect(created).toHaveLength(2);
    expect(created[1]!.netEdge).toBe("0.08");
  });

  it("debounces per strategy independently", () => {
    const { repo, created } = fakeRepo();
    const rec = new DebouncedDetectionRecorder(repo, silentLogger, 1000, () => 0);
    rec.record(result({ strategyId: "s1" }));
    rec.record(result({ strategyId: "s2" }));
    expect(created.map((c) => c.strategyId)).toEqual(["s1", "s2"]);
  });

  it("maps source timestamps (epoch-ms and RFC3339) and detectedAt to Dates", () => {
    const { repo, created } = fakeRepo();
    const rec = new DebouncedDetectionRecorder(repo, silentLogger, 1000, () => 0);
    rec.record(
      result({
        at: 1_700_000_000_000,
        bookSourceTimestamps: {
          polymarket: "1700000000000",
          kalshi: "2023-11-14T22:13:20.000Z",
        },
      }),
    );
    const [input] = created;
    expect(input!.detectedAt).toEqual(new Date(1_700_000_000_000));
    expect(input!.polymarketSourceTs).toEqual(new Date(1_700_000_000_000));
    expect(input!.kalshiSourceTs).toEqual(new Date("2023-11-14T22:13:20.000Z"));
  });

  it("stores null for absent or unparseable source timestamps", () => {
    const { repo, created } = fakeRepo();
    const rec = new DebouncedDetectionRecorder(repo, silentLogger, 1000, () => 0);
    rec.record(
      result({
        bookSourceTimestamps: { polymarket: null, kalshi: "not-a-date" },
      }),
    );
    expect(created[0]!.polymarketSourceTs).toBeNull();
    expect(created[0]!.kalshiSourceTs).toBeNull();
  });
});
