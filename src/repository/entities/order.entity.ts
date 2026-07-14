import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import {
  ORDER_STATUSES,
  ORDER_TYPES,
  OUTCOMES,
  SIDES,
  VENUES,
  type OrderStatus,
  type OrderType,
  type Outcome,
  type Side,
  type Venue,
} from "../../domain/types.js";
import { decimalColumn } from "../decimal-column.js";
import { StrategyConfig } from "./strategy-config.entity.js";

/** An order the executor placed (or attempted), mirrored from the venue. */
@Entity("orders")
@Index("idx_orders_strategy_created_at", ["strategyId", "createdAt"])
export class Order {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "uuid" })
  strategyId!: string;

  @ManyToOne(() => StrategyConfig, { onDelete: "CASCADE" })
  @JoinColumn({ name: "strategyId" })
  strategy?: StrategyConfig;

  /** Executor-generated idempotency key. */
  @Column({ type: "varchar", unique: true })
  clientOrderId!: string;

  /** Venue order id once acked. */
  @Column({ type: "varchar", nullable: true })
  externalOrderId!: string | null;

  @Column({ type: "enum", enum: VENUES })
  venue!: Venue;

  @Column({ type: "varchar" })
  marketKey!: string;

  @Column({ type: "enum", enum: OUTCOMES })
  outcome!: Outcome;

  @Column({ type: "enum", enum: SIDES })
  side!: Side;

  @Column({ type: "enum", enum: ORDER_TYPES })
  orderType!: OrderType;

  @Column(decimalColumn({ nullable: true }))
  limitPrice!: string | null;

  @Column(decimalColumn())
  requestedSize!: string;

  @Column({ ...decimalColumn(), default: "0" })
  filledSize!: string;

  @Column({ type: "enum", enum: ORDER_STATUSES, default: "pending" })
  status!: OrderStatus;

  @Column({ type: "boolean" })
  dryRun!: boolean;

  @Column({ type: "text", nullable: true })
  error!: string | null;

  /** Exact venue payload behind this order (placement request/ack), preserved
   * verbatim for reconciliation and debugging. Never read on the hot path. */
  @Column({ type: "jsonb", nullable: true })
  metadata!: Record<string, unknown> | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
