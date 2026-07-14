import type { OrderStatus } from "../domain/types.js";
import type { Logger } from "../logger.js";
import type { Order, OrderRepository } from "../repository/index.js";
import type { KillSwitchService } from "../service/index.js";
import type { VenueOpenOrder, VenueServices } from "../venue/index.js";

/** Order statuses that are still "working" in the DB — an executor would treat
 * them as live. Mirrors the executor's `LIVE_STATUSES`. Any row still in one of
 * these at boot is orphaned, because a freshly-started process has no in-memory
 * executor tracking it. */
const WORKING_STATUSES: readonly OrderStatus[] = [
  "pending",
  "open",
  "partial",
  "cancel_failed",
];

export interface StartupReconcilerDeps {
  venues: VenueServices;
  orders: OrderRepository;
  killSwitch: KillSwitchService;
  logger: Logger;
}

/** What the reconciliation pass found and did. Surfaced in logs and returned so
 * the bootstrap can react (and tests can assert). */
export interface ReconcileSummary {
  /** False if a venue open-orders query failed — we could not confirm a flat
   * book, so the kill switch was tripped and no cancellation was attempted. */
  queried: boolean;
  /** Resting venue orders we cancelled (we place only IOC/FAK, so any resting
   * order is a leftover from a previous process). */
  restingCancelled: number;
  /** Cancels the venue did not confirm — leaves a possibly-live leg, so the kill
   * switch is tripped. */
  cancelFailures: number;
  /** DB rows still in a working status that no venue order accounts for; marked
   * `error` for human review. */
  orphanedOrders: number;
  killSwitchTripped: boolean;
}

/**
 * Startup order reconciliation. On boot the executor's in-memory open-order map
 * is empty, but the venue and our DB may still carry state from a previous
 * process that crashed or was restarted mid-flight. This pass brings the three
 * back into agreement before any strategy starts:
 *
 * 1. Query each venue's resting orders. Because every strategy leg is placed
 *    IOC/FAK — it fills immediately or is dropped, never rests — a resting order
 *    at boot is an anomaly. Cancel each to return the account toward flat, and
 *    reconcile the matching DB row to `cancelled`.
 * 2. Any DB order still in a working status that no venue order accounts for is
 *    orphaned (the venue already resolved it while we were down, or it never
 *    reached the venue). Mark it `error` so it leaves the working set and a human
 *    can review — a fresh process would otherwise never touch it again.
 *
 * Fail loud: if a venue query fails we cannot prove the account is flat, so we
 * trip the kill switch and skip cancellation. If a cancel is not confirmed the
 * leg may still be live, so we trip the kill switch too. Either way the process
 * still boots (observability/control-plane stay up), but cancel-only is enforced
 * until a human resets it.
 *
 * Runs for whichever venue bundle is active. In the default (paper) boot the
 * paper venues report no open orders, so this only cleans up orphaned DB rows.
 */
export class StartupReconciler {
  constructor(private readonly deps: StartupReconcilerDeps) {}

  async reconcile(): Promise<ReconcileSummary> {
    const { venues, orders, killSwitch, logger } = this.deps;

    let venueOrders: VenueOpenOrder[];
    try {
      const [pm, kalshi] = await Promise.all([
        venues.polymarket.openOrders(),
        venues.kalshi.openOrders(),
      ]);
      venueOrders = [...pm, ...kalshi];
    } catch (err) {
      killSwitch.trip();
      logger.error(
        { err },
        "STARTUP RECONCILE — could not query venue open orders; cannot confirm a flat book, kill switch tripped",
      );
      return {
        queried: false,
        restingCancelled: 0,
        cancelFailures: 0,
        orphanedOrders: 0,
        killSwitchTripped: true,
      };
    }

    // Cancel every resting venue order and remember which DB rows that accounts
    // for (by our client id, else the venue id).
    const cancelledClientIds = new Set<string>();
    const cancelledExternalIds = new Set<string>();
    let cancelFailures = 0;
    for (const o of venueOrders) {
      logger.warn(
        {
          venue: o.venue,
          externalOrderId: o.externalOrderId,
          clientOrderId: o.clientOrderId,
          marketKey: o.marketKey,
        },
        "STARTUP RECONCILE — unexpected resting venue order (we place only IOC/FAK); cancelling toward flat",
      );
      try {
        await venues.get(o.venue).cancelOrder({
          clientOrderId: o.clientOrderId ?? "",
          externalOrderId: o.externalOrderId,
        });
        cancelledExternalIds.add(o.externalOrderId);
        if (o.clientOrderId) {
          cancelledClientIds.add(o.clientOrderId);
          await orders.updateByClientOrderId(o.clientOrderId, {
            status: "cancelled",
            error: "cancelled during startup reconciliation",
          });
        }
      } catch (err) {
        cancelFailures += 1;
        logger.error(
          { err, venue: o.venue, externalOrderId: o.externalOrderId },
          "STARTUP RECONCILE — failed to cancel a resting order; leg may still be live",
        );
      }
    }

    // Reconcile DB rows still in a working status. A row already cancelled above
    // is skipped; one whose venue twin we cancelled is marked `cancelled`; the
    // rest are genuinely orphaned and marked `error`.
    const working = await this.workingOrders();
    let orphaned = 0;
    for (const row of working) {
      if (cancelledClientIds.has(row.clientOrderId)) continue;
      if (row.externalOrderId && cancelledExternalIds.has(row.externalOrderId)) {
        await orders.updateByClientOrderId(row.clientOrderId, {
          status: "cancelled",
          error: "cancelled during startup reconciliation",
        });
        continue;
      }
      orphaned += 1;
      logger.warn(
        {
          clientOrderId: row.clientOrderId,
          externalOrderId: row.externalOrderId,
          status: row.status,
        },
        "STARTUP RECONCILE — orphaned working order from a previous process; marking error for review",
      );
      await orders.updateByClientOrderId(row.clientOrderId, {
        status: "error",
        error: "orphaned working order at startup; state unknown, human review required",
      });
    }

    if (cancelFailures > 0) killSwitch.trip();

    const summary: ReconcileSummary = {
      queried: true,
      restingCancelled: cancelledExternalIds.size,
      cancelFailures,
      orphanedOrders: orphaned,
      killSwitchTripped: killSwitch.isTripped(),
    };
    if (summary.restingCancelled > 0 || orphaned > 0 || cancelFailures > 0) {
      logger.warn(summary, "STARTUP RECONCILE — completed with anomalies");
    } else {
      logger.info("startup reconciliation: nothing to reconcile (flat)");
    }
    return summary;
  }

  /** All DB orders currently in a working status, deduped by id. */
  private async workingOrders(): Promise<Order[]> {
    const byId = new Map<string, Order>();
    for (const status of WORKING_STATUSES) {
      const rows = await this.deps.orders.list({ status, limit: 1000 });
      for (const row of rows) byId.set(row.id, row);
    }
    return [...byId.values()];
  }
}
