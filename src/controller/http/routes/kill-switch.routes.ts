import type { KillSwitchService } from "../../../service/index.js";
import type { ControlPlaneApp } from "../server.js";

/**
 * `/kill-switch` safety endpoints. State only in M2 — tripping sets the flag the
 * runtime (M5/M6) will honor by forcing every executor to cancel-only.
 */
export function registerKillSwitchRoutes(
  app: ControlPlaneApp,
  killSwitch: KillSwitchService,
): void {
  app.get("/kill-switch", async () => {
    return { tripped: killSwitch.isTripped() };
  });

  app.post("/kill-switch/trip", async () => {
    killSwitch.trip();
    return { tripped: killSwitch.isTripped() };
  });

  app.post("/kill-switch/reset", async () => {
    killSwitch.reset();
    return { tripped: killSwitch.isTripped() };
  });
}
