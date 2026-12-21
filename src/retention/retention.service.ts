import { Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";

import { DpmWalletClient } from "../clients/dpm-wallet.client";
import { AuditRepository } from "../db/repositories/audit.repo";
import { IdempotencyRepository } from "../db/repositories/idempotency.repo";
import { OperationRepository } from "../db/repositories/operation.repo";
import { StorageSampleRepository } from "../db/repositories/storage-sample.repo";
import { UiSessionRepository } from "../db/repositories/ui-session.repo";
import { RETENTION_MIN_DAYS } from "../config";
import { logError, logInfo } from "../observability/log";
import { RetentionSettingsService } from "../settings/retention-settings.service";

export const RETENTION_BATCH = 5000;
export const RETENTION_MAX_BATCHES = 100;
const FIRST_RUN_MS = 60_000;
const INTERVAL_MS = 60 * 60_000;
/**
 * How soon the next run starts when this one stopped at the batch cap with rows still due. An
 * hourly cap alone is about 139 rows a second per table — barely above a sustained 100 orders a
 * second — so a pause or a burst could leave a backlog that never drains. Coming back after a
 * short rest instead keeps each run's deletes bounded while letting the cleanup catch up.
 */
export const RETENTION_BACKLOG_DELAY_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Storage samples are only read for a 7-day slope and a recent chart. */
const STORAGE_SAMPLE_DAYS = 30;

/**
 * Background trimming of routine records, in this service and in dpm-wallet.
 *
 * The first run is 60 s after start (so boot is not slowed), then hourly. Settings are read at the
 * start of each run, so a dashboard change applies to the next one. Important records (withdraws,
 * denials, key and user events) are never touched here; only an archive the operator confirmed
 * deletes them.
 */
@Injectable()
export class RetentionService implements OnModuleInit, OnModuleDestroy {
  /**
   * Replaces the routine days when it returns a number: how storage-pressure tightening shortens
   * retention without changing the configured value.
   */
  routineDaysOverride: (() => number | undefined) | undefined;

  private firstRun: NodeJS.Timeout | undefined;
  private hourly: NodeJS.Timeout | undefined;
  private followUp: NodeJS.Timeout | undefined;
  /** Set by a run that stopped at the batch cap for some table: rows are still due. */
  private backlog = false;
  private running = false;
  /** Set on shutdown: a run in flight finishes its current batch and exits quietly. */
  private stopped = false;

  constructor(
    private readonly settings: RetentionSettingsService,
    private readonly operations: OperationRepository,
    private readonly audit: AuditRepository,
    private readonly idempotency: IdempotencyRepository,
    private readonly sessions: UiSessionRepository,
    private readonly upstream: DpmWalletClient,
    private readonly storageSamples: StorageSampleRepository,
  ) {}

  onModuleInit(): void {
    // unref: the timers must never be what keeps a process (or a test run) alive.
    this.firstRun = setTimeout(() => {
      void this.tick();
      this.hourly = setInterval(() => void this.tick(), INTERVAL_MS);
      this.hourly.unref();
    }, FIRST_RUN_MS);
    this.firstRun.unref();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    clearTimeout(this.firstRun);
    clearInterval(this.hourly);
    clearTimeout(this.followUp);
    this.firstRun = undefined;
    this.hourly = undefined;
    this.followUp = undefined;
  }

  /**
   * Starts a run now rather than at the next hour, unless one is already going. Storage
   * pressure calls this when it shortens retention, so the shorter window takes effect at once.
   */
  runSoon(): void {
    if (this.stopped) return;
    void this.tick();
  }

  /** One timer fire: skipped while a run is still going, and never throws. */
  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (err) {
      logError("retention.failed", { stage: "run", err });
    } finally {
      this.running = false;
    }
    this.scheduleFollowUp();
  }

  /** After a run that left rows due, one more run soon; at most one is ever pending. */
  private scheduleFollowUp(): void {
    if (!this.backlog || this.stopped || this.followUp) return;
    this.followUp = setTimeout(() => {
      this.followUp = undefined;
      void this.tick();
    }, RETENTION_BACKLOG_DELAY_MS);
    this.followUp.unref();
  }

  /** Whether the last run stopped at the batch cap with rows still due. */
  hasBacklog(): boolean {
    return this.backlog;
  }

  /**
   * Trims once and returns the rows deleted per table. Returns `{}` while retention is disabled.
   * A failure in one target is logged and the others still run.
   */
  async runOnce(now: Date = new Date()): Promise<Record<string, number>> {
    const effective = await this.settings.effective();
    if (!effective.enabled) return {};

    // Clamped: an override at or below zero would otherwise delete every routine row.
    const override = this.routineDaysOverride?.();
    const routineDays =
      override === undefined || !Number.isFinite(override)
        ? effective.routineDays
        : Math.min(Math.max(Math.ceil(override), RETENTION_MIN_DAYS), effective.routineDays);
    const cutoff = new Date(now.getTime() - routineDays * DAY_MS).toISOString();
    // Routed orders keep their longer window, but never a shorter one than routine.
    const routedCutoff = new Date(
      now.getTime() - Math.max(effective.routedOrderDays, routineDays) * DAY_MS,
    ).toISOString();

    const deleted: Record<string, number> = {};
    this.backlog = false;
    const targets: [string, () => Promise<number>][] = [
      [
        "operations",
        () =>
          this.batched(deleted, "operations", () =>
            this.operations.purgeRoutine(cutoff, routedCutoff, RETENTION_BATCH),
          ),
      ],
      [
        "audit_events",
        () =>
          this.batched(deleted, "audit_events", () =>
            this.audit.purgeRoutine(cutoff, RETENTION_BATCH),
          ),
      ],
      ["idempotency_keys", () => this.idempotency.purgeExpired(now)],
      ["ui_sessions", () => this.sessions.purgeExpired(now.toISOString())],
      [
        "storage_samples",
        () =>
          this.storageSamples.trimOlderThan(
            new Date(now.getTime() - STORAGE_SAMPLE_DAYS * DAY_MS).toISOString(),
          ),
      ],
      [
        "dpm_wallet_audit_events",
        () =>
          this.batched(
            deleted,
            "dpm_wallet_audit_events",
            async () => (await this.upstream.purgeRoutineAudit(cutoff, RETENTION_BATCH)).deleted,
          ),
      ],
    ];
    for (const [table, work] of targets) {
      if (this.stopped) break;
      try {
        // Batched targets add to `deleted` as they go, so a mid-way failure keeps what was done.
        deleted[table] = await work();
      } catch (err) {
        deleted[table] ??= 0;
        // A failure caused by shutting down (the pool closing) is not worth a log line.
        if (!this.stopped) logError("retention.failed", { table, err });
      }
    }
    logInfo("retention.run", this.backlog ? { ...deleted, backlog: true } : deleted);
    return deleted;
  }

  /** Repeats `deleteBatch` until a batch comes back short, up to the per-run batch cap. */
  private async batched(
    deleted: Record<string, number>,
    table: string,
    deleteBatch: () => Promise<number>,
  ): Promise<number> {
    deleted[table] = 0;
    for (let i = 0; i < RETENTION_MAX_BATCHES && !this.stopped; i++) {
      const n = await deleteBatch();
      deleted[table] += n;
      if (n < RETENTION_BATCH) return deleted[table];
    }
    // Every batch came back full: there are very likely more rows due than one run may delete.
    if (!this.stopped) this.backlog = true;
    return deleted[table];
  }
}
