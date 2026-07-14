import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from "typeorm";
import { ORIENTATIONS, type Orientation } from "../../domain/types.js";

/** Operator-managed link between an equivalent Polymarket and Kalshi market. */
@Entity("market_pairs")
@Unique("uq_market_pair_keys", ["polymarketConditionId", "kalshiMarketTicker"])
export class MarketPair {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  /** The shared real-world event, human label. */
  @Column({ type: "varchar" })
  label!: string;

  @Column({ type: "varchar" })
  polymarketConditionId!: string;

  @Column({ type: "varchar" })
  polymarketYesTokenId!: string;

  @Column({ type: "varchar" })
  polymarketNoTokenId!: string;

  @Column({ type: "varchar" })
  kalshiMarketTicker!: string;

  @Column({ type: "enum", enum: ORIENTATIONS })
  orientation!: Orientation;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
