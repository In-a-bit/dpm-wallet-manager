import { Column, Entity, Index, PrimaryColumn } from "typeorm";

import { isoTimestamp } from "../iso-timestamp";

/**
 * Replay protection for POST endpoints. Survives restart, so a client retrying across one gets
 * the original response instead of a second signature. Keyed by the actor as well as the key, so
 * one caller can neither replay nor probe another's keys.
 */
@Entity("idempotency_keys")
export class IdempotencyKeyEntity {
  /** The API key id, or `user:<id>` for a signed-in UI user. */
  @PrimaryColumn("text", { primaryKeyConstraintName: "PK_idempotency_keys_actor_key" })
  actor!: string;

  @PrimaryColumn("text", { primaryKeyConstraintName: "PK_idempotency_keys_actor_key" })
  key!: string;

  @Column("text", { name: "request_hash" })
  requestHash!: string;

  @Column("text", { name: "response_json" })
  responseJson!: string;

  /** Indexed for the purge, which otherwise scans the whole table every time it runs. */
  @Index("idempotency_keys_created_at")
  @Column("timestamptz", { name: "created_at", transformer: isoTimestamp })
  createdAt!: string;
}
