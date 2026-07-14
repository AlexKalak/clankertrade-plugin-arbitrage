import { OUTCOMES, VENUES, type Outcome, type Venue } from "../../../domain/types.js";
import { BadRequestError, NotFoundError } from "../../../service/errors.js";
import type { MarketStateStore } from "../../../state/index.js";
import type { ControlPlaneApp } from "../server.js";
import { paramId } from "../validation.js";

function asVenue(raw: string): Venue {
  if ((VENUES as readonly string[]).includes(raw)) return raw as Venue;
  throw new BadRequestError(`invalid venue '${raw}' (expected polymarket|kalshi)`);
}

function asOutcome(raw: string): Outcome {
  if ((OUTCOMES as readonly string[]).includes(raw)) return raw as Outcome;
  throw new BadRequestError(`invalid outcome '${raw}' (expected YES|NO)`);
}

/**
 * `GET /state/:venue/:marketKey/:outcome` — the current `NormalizedBook` from
 * the shared store. 404 when no book has arrived yet for that market.
 */
export function registerStateRoutes(
  app: ControlPlaneApp,
  store: MarketStateStore,
): void {
  app.get("/state/:venue/:marketKey/:outcome", async (request) => {
    const params = request.params as {
      venue: string;
      marketKey: string;
      outcome: string;
    };
    const venue = asVenue(params.venue);
    const outcome = asOutcome(params.outcome);
    const marketKey = paramId({ id: params.marketKey });

    const book = store.getBook(venue, marketKey, outcome);
    if (!book) {
      throw new NotFoundError(
        `no book for ${venue}/${marketKey}/${outcome} (not subscribed or no data yet)`,
      );
    }
    return book;
  });
}
