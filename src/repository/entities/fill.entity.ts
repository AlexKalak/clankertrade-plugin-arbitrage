import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from "typeorm";
import {
  OUTCOMES,
  SIDES,
  VENUES,
  type Outcome,
  type Side,
  type Venue,
} from "../../domain/types.js";
import { decimalColumn } from "../decimal-column.js";
import { Order } from "./order.entity.js";
import { StrategyConfig } from "./strategy-config.entity.js";

/**
 * A trade/fill received from a venue's user-trades provider, tied to an order.
 * Unique on `(venue, externalTradeId)` to dedupe replayed fill streams.
 */
@Entity("fills")
@Unique("uq_fill_venue_trade", ["venue", "externalTradeId"])
@Index("idx_fills_strategy_filled_at", ["strategyId", "filledAt"])
export class Fill {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  /** Linked by client/external order id; null if not yet matched to an order. */
  @Column({ type: "uuid", nullable: true })
  orderId!: string | null;

  @ManyToOne(() => Order, { onDelete: "SET NULL", nullable: true })
  @JoinColumn({ name: "orderId" })
  order?: Order | null;

  @Column({ type: "uuid" })
  strategyId!: string;

  @ManyToOne(() => StrategyConfig, { onDelete: "CASCADE" })
  @JoinColumn({ name: "strategyId" })
  strategy?: StrategyConfig;

  @Column({ type: "enum", enum: VENUES })
  venue!: Venue;

  @Column({ type: "varchar" })
  marketKey!: string;

  @Column({ type: "enum", enum: OUTCOMES })
  outcome!: Outcome;

  @Column({ type: "enum", enum: SIDES })
  side!: Side;

  @Column(decimalColumn())
  price!: string;

  @Column(decimalColumn())
  size!: string;

  /** Venue fee on this fill. */
  @Column(decimalColumn())
  fee!: string;

  /** Venue trade id — the dedupe key. */
  @Column({ type: "varchar" })
  externalTradeId!: string;

  /** Exact venue payload for this fill, preserved verbatim for reconciliation
   * and debugging. Never read on the hot path. */
  @Column({ type: "jsonb", nullable: true })
  metadata!: Record<string, unknown> | null;

  @Column({ type: "timestamptz" })
  filledAt!: Date;
}
