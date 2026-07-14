/**
 * Shared harness for the manual venue order tests (`cmd/test-*-orders.ts`).
 *
 * These scripts exist to exercise the *live* order path — placement, the ack,
 * the WebSocket fill feed, open-order readback, and cancellation — against a
 * real venue with real money. They are deliberately outside `src/`: nothing in
 * the plugin imports them, and they are never part of a boot.
 *
 * Because both live venues implement `VenueService`, the whole exercise is
 * venue-agnostic; each script only supplies a constructed venue and a hardcoded
 * `PlaceOrderCommand`.
 *
 * Safety: placing is opt-in. Without `--place` the script connects, reads back
 * open orders, prints the exact command it *would* send, and exits having
 * touched nothing. This makes the default invocation safe to run by accident.
 */
import { randomUUID } from "node:crypto";
import type { Logger } from "../src/logger.js";
import type {
  PlaceOrderCommand,
  VenueFill,
  VenueService,
} from "../src/venue/index.js";

const delay = (ms: number): Promise<void> => {
  return new Promise(res => setTimeout(res, ms))
}

export interface Flags {
  /** Actually send the order. Absent ⇒ inspect-only. */
  place: boolean;
  /** How long to wait for fills after the ack, in ms. */
  waitMs: number;
}

export function parseFlags(argv: string[] = process.argv.slice(2)): Flags {
  const waitArg = argv.find((a) => a.startsWith("--wait="));
  return {
    place: argv.includes("--place"),
    waitMs: waitArg ? Number(waitArg.slice("--wait=".length)) : 600_000,
  };
}

/** A fresh idempotency key, tagged so these orders are identifiable at the venue. */
export function manualClientOrderId(): string {
  return `manual-test:${randomUUID()}`;
}

function banner(line: string): void {
  console.log(`\n${"─".repeat(72)}\n${line}\n${"─".repeat(72)}`);
}

/** Pretty-print without ever truncating decimal strings into numbers. */
function show(label: string, value: unknown): void {
  console.log(`${label}:`, JSON.stringify(value, null, 2));
}

/**
 * Drive one venue through the full order lifecycle and report what happened.
 *
 * The exit contract matters: this script owns a live order for the duration of
 * its run, so the `finally` block always attempts to cancel anything of ours
 * still resting and always closes the socket. A leg left resting because the
 * script crashed is exactly the naked-leg state the executor exists to prevent.
 */
export async function exerciseVenue(
  venue: VenueService,
  cmd: PlaceOrderCommand,
  flags: Flags,
  logger: Logger,
): Promise<void> {
  banner(`${venue.venue.toUpperCase()} — manual order test`);
  show("order command (hardcoded)", cmd);

  if (!flags.place) {
    console.log(
      "\nInspect-only. Nothing was sent. Re-run with --place to submit this " +
      "order for real money.\n",
    );
    // Still prove the read path works: credentials, auth, and open orders.
    const resting = await venue.openOrders();
    show("open orders at venue", resting);
    return;
  }

  const fills: VenueFill[] = [];
  let ackedOrderId: string | null = null;
  const unsubscribe = venue.onFill((fill) => {
    // The account feed carries every fill, not just ours.
    const ours =
      fill.clientOrderId === cmd.clientOrderId ||
      (ackedOrderId !== null && fill.externalOrderId === ackedOrderId);
    show(ours ? "FILL (ours)" : "fill (other order, ignored)", fill);
    if (ours) fills.push(fill);
  });

  try {
    console.log("\nstarting fill feed…");
    await venue.start();
    console.log("waiting for 3s...")
    await delay(3000)
    console.log("3s passed.")

    console.log("fill feed status:", venue.status());

    show("open orders BEFORE", await venue.openOrders());

    banner("PLACING LIVE ORDER — real money");
    const ack = await venue.placeOrder(cmd);
    ackedOrderId = ack.externalOrderId;
    show("ack", ack);

    if (ack.status === "rejected") {
      console.log("\nVenue rejected the order; nothing is live. Done.");
      return;
    }

    console.log(`\nwaiting ${flags.waitMs}ms for fills…`);
    await waitForFills(fills, cmd.size, flags.waitMs);

    show("fills received", fills);
    show("open orders AFTER", await venue.openOrders());
  } finally {
    unsubscribe();
    // Both venues place IOC/FAK, so nothing *should* rest. Cancel regardless —
    // an unexpected resting order is precisely the case worth cleaning up, and
    // cancelling an already-done order is a documented no-op.
    if (ackedOrderId !== null) {
      console.log("\ncancelling (no-op if already filled or killed)…");
      await venue
        .cancelOrder({ clientOrderId: cmd.clientOrderId, externalOrderId: ackedOrderId })
        .catch((err) => logger.error({ err }, "cancel failed — CHECK THE VENUE"));
    }
    await venue.close();
    banner("done");
  }
}

/** Resolve once the fills sum to the requested size, or the timeout elapses. */
async function waitForFills(
  fills: VenueFill[],
  requestedSize: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const target = Number(requestedSize);
  while (Date.now() < deadline) {
    const filled = fills.reduce((sum, f) => sum + Number(f.size), 0);
    if (filled >= target) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Run a script body, printing failures and exiting non-zero. */
export function main(fn: () => Promise<void>): void {
  fn().catch((err) => {
    console.error("\nFAILED:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
