import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import { STRATEGY_TYPES, type StrategyType } from "../../domain/types.js";
import { decimalColumn } from "../decimal-column.js";
import { MarketPair } from "./market-pair.entity.js";

/** One strategy instance bound to a pair. Drives what the runtime instantiates. */
@Entity("strategy_configs")
export class StrategyConfig {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "uuid" })
  marketPairId!: string;

  @ManyToOne(() => MarketPair, { onDelete: "CASCADE" })
  @JoinColumn({ name: "marketPairId" })
  marketPair?: MarketPair;

  @Column({ type: "enum", enum: STRATEGY_TYPES })
  type!: StrategyType;

  /** Only enabled strategies trade. */
  @Column({ type: "boolean", default: false })
  enabled!: boolean;

  /** Type-specific parameters: min edge, quote spread, sizes, etc. */
  @Column({ type: "jsonb", default: {} })
  params!: Record<string, unknown>;

  /** Per-strategy minimum position size: an arb whose cap-clamped size falls
   * below this is dropped rather than placed as dust. `0` disables the floor. */
  @Column({ ...decimalColumn(), default: "0" })
  minPositionSize!: string;

  /** Per-strategy position cap. */
  @Column(decimalColumn())
  maxPositionSize!: string;

  /** Per-strategy capital cap. */
  @Column(decimalColumn())
  maxNotional!: string;

  /** Overrides to paper even if `EXECUTION_ENABLED`. */
  @Column({ type: "boolean", default: true })
  dryRun!: boolean;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
