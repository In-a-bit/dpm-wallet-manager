import { Inject, Injectable } from "@nestjs/common";
import type { Repository } from "typeorm";

import { DB } from "../../tokens";
import type { Db } from "../client";
import { IdempotencyKeyEntity } from "../entities";

export type IdempotencyRecord = { requestHash: string; responseJson: string };

/**
 * A key is honoured for this long (documented on the `Idempotency-Key` header), and a record is
 * purged — hourly by retention and at boot — as soon as it falls outside it. Keeping it longer buys
 * nothing, since `find` no longer answers with it, and at a sustained 100 orders/s each extra day
 * held costs ~12 GB.
 */
const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Rows the purge deletes per statement. Small enough that each delete holds its locks and writes
 * its WAL briefly, so a large backlog — after an outage, or the first purge after an upgrade — is
 * worked off in steps instead of one statement that stalls the table.
 */
export const IDEMPOTENCY_PURGE_BATCH = 5_000;

@Injectable()
export class IdempotencyRepository {
  private readonly records: Repository<IdempotencyKeyEntity>;

  constructor(@Inject(DB) private readonly db: Db) {
    this.records = db.getRepository(IdempotencyKeyEntity);
  }

  async find(
    actor: string,
    key: string,
    now: Date = new Date(),
  ): Promise<IdempotencyRecord | undefined> {
    const row = await this.records.findOneBy({ actor, key });
    if (!row) return undefined;
    if (Date.parse(row.createdAt) < now.getTime() - WINDOW_MS) return undefined;
    return { requestHash: row.requestHash, responseJson: row.responseJson };
  }

  /**
   * First writer wins. Two concurrent retries of the same request must not both be treated as the
   * original, so the insert ignores a conflict rather than overwriting — the loser then reads the
   * winner's stored response on its next attempt.
   */
  async save(actor: string, key: string, record: IdempotencyRecord, now: string): Promise<void> {
    // An expired row still occupies the key, so it is replaced rather than ignored.
    await this.records
      .createQueryBuilder()
      .delete()
      .where("actor = :actor AND key = :key AND created_at < :cutoff", {
        actor,
        key,
        cutoff: new Date(Date.parse(now) - WINDOW_MS).toISOString(),
      })
      .execute();
    await this.records
      .createQueryBuilder()
      .insert()
      .values({ actor, key, ...record, createdAt: now })
      .orIgnore()
      .execute();
  }

  /** Deletes every record outside the window, a batch at a time; returns how many. */
  async purgeExpired(now: Date = new Date(), batch = IDEMPOTENCY_PURGE_BATCH): Promise<number> {
    const cutoff = new Date(now.getTime() - WINDOW_MS).toISOString();
    let purged = 0;
    for (;;) {
      const [, affected]: [unknown, number] = await this.db.query(
        `DELETE FROM "idempotency_keys" WHERE ("actor", "key") IN (
           SELECT "actor", "key" FROM "idempotency_keys" WHERE "created_at" < $1 LIMIT $2
         )`,
        [cutoff, batch],
      );
      purged += affected;
      if (affected < batch) return purged;
    }
  }
}
