import type { Logger } from "../logger.js";

/**
 * Global kill switch state. When tripped, the runtime (M5/M6) drives every
 * executor to cancel-only / no-new-orders. In M2 there are no executors yet, so
 * this is state only — but it is the authoritative flag the runtime will honor.
 */
export interface KillSwitchService {
  isTripped(): boolean;
  trip(): void;
  reset(): void;
  /**
   * Observe trip events. The listener fires on a not-tripped → tripped
   * transition so subscribers (executors, via their strategy) can cancel-only
   * immediately instead of waiting for the next detection tick. Returns an
   * unsubscribe function. If the switch is already tripped when subscribing, the
   * listener is *not* invoked retroactively — callers gate new work on
   * `isTripped()`.
   */
  onTrip(listener: () => void): () => void;
}

export class InMemoryKillSwitchService implements KillSwitchService {
  private tripped: boolean;
  private readonly listeners = new Set<() => void>();

  constructor(
    initial: boolean,
    private readonly logger: Logger,
  ) {
    this.tripped = initial;
    if (initial) {
      this.logger.warn("kill switch is TRIPPED at startup (cancel-only)");
    }
  }

  isTripped(): boolean {
    return this.tripped;
  }

  trip(): void {
    if (this.tripped) return; // already tripped — don't re-notify
    this.tripped = true;
    this.logger.warn("kill switch TRIPPED");
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        this.logger.error({ err }, "kill switch trip listener threw");
      }
    }
  }

  reset(): void {
    if (this.tripped) this.logger.info("kill switch reset");
    this.tripped = false;
  }

  onTrip(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
