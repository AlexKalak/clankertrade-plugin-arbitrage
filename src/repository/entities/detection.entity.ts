import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from "typeorm";
import { decimalColumn } from "../decimal-column.js";
import { MarketPair } from "./market-pair.entity.js";
import { StrategyConfig } from "./strategy-config.entity.js";

/**
 * Historical record of an emitted `DetectionResult` (debounced by the runtime).
 * Append-only: written once, never updated. `marketPairId` is a deliberate
 * snapshot of the strategy's pair at detection time (see DATA_MODEL notes) —
 * set at write time, never mutated.
 */
@Entity("detections")
@Index("idx_detections_strategy_detected_at", ["strategyId", "detectedAt"])
export class Detection {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "uuid" })
  strategyId!: string;

  @ManyToOne(() => StrategyConfig, { onDelete: "CASCADE" })
  @JoinColumn({ name: "strategyId" })
  strategy?: StrategyConfig;

  @Column({ type: "uuid" })
  marketPairId!: string;

  @ManyToOne(() => MarketPair, { onDelete: "CASCADE" })
  @JoinColumn({ name: "marketPairId" })
  marketPair?: MarketPair;

  /** e.g. `arb_edge`, `no_edge`, `mm_quote`. */
  @Column({ type: "varchar" })
  kind!: string;

  /** Per-share edge before fees. */
  @Column(decimalColumn())
  grossEdge!: string;

  /** Per-share edge after fees. */
  @Column(decimalColumn())
  netEdge!: string;

  /** Depth-bounded executable size. */
  @Column(decimalColumn())
  maxSize!: string;

  /** Snapshot of the intended legs at detection time. */
  @Column({ type: "jsonb" })
  legs!: unknown[];

  /** Freshness of the Polymarket leg's book (venue-reported time). */
  @Column({ type: "timestamptz", nullable: true })
  polymarketSourceTs!: Date | null;

  /** Freshness of the Kalshi leg's book (venue-reported time). */
  @Column({ type: "timestamptz", nullable: true })
  kalshiSourceTs!: Date | null;

  @Column({ type: "timestamptz" })
  detectedAt!: Date;
}
