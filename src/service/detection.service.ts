import type {
  Detection,
  DetectionRepository,
  ListDetectionsQuery,
} from "../repository/index.js";

/**
 * Read-only observability access to persisted detections. Keeps the control
 * plane on the `controller → service → repository` path: the HTTP route depends
 * on this interface, not on the repository directly.
 */
export interface DetectionService {
  list(query: ListDetectionsQuery): Promise<Detection[]>;
}

export class DefaultDetectionService implements DetectionService {
  constructor(private readonly repo: DetectionRepository) {}

  list(query: ListDetectionsQuery): Promise<Detection[]> {
    return this.repo.list(query);
  }
}
