import type {
  Fill,
  FillRepository,
  ListFillsQuery,
} from "../repository/index.js";

/**
 * Read-only observability access to persisted fills. Routes depend on this
 * interface, not the repository. Fills are *written* only by the executor
 * reconciling the venues' user-trade feeds, never here.
 */
export interface FillService {
  list(query: ListFillsQuery): Promise<Fill[]>;
}

export class DefaultFillService implements FillService {
  constructor(private readonly repo: FillRepository) {}

  list(query: ListFillsQuery): Promise<Fill[]> {
    return this.repo.list(query);
  }
}
