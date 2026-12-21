import { statfs as nodeStatfs } from "node:fs/promises";

import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";

import { RETENTION_MIN_DAYS, type Config } from "../config";
import {
  StorageSampleRepository,
  type StorageSample,
} from "../db/repositories/storage-sample.repo";
import { logInfo, logWarn } from "../observability/log";
import { RetentionService } from "../retention/retention.service";
import { RetentionSettingsService } from "../settings/retention-settings.service";
import { assertWebhookTarget, WebhookTargetError } from "./webhook-target";
import { maskWebhookUrl, StorageSettingsService } from "../settings/storage-settings.service";
import { CONFIG } from "../tokens";
import { daysToFull, growthPerDay, levelFor, shortGrowthPerDay, type StorageLevel } from "./growth";

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
const FIRST_SAMPLE_MS = 10_000;
const SAMPLE_INTERVAL_MS = 15 * MIN_MS;
const HISTORY_DAYS = 7;
/** At critical, routine records are kept this long; if it is still critical a day later, less. */
const TIGHTENED_DAYS = 30;
const TIGHTENED_DAYS_ESCALATED = 7;
/**
 * Disk use at which routine records are cut to the minimum retention at once, whatever else
 * holds. Past this point there is no room left to wait a day for the escalation, and a full disk
 * stops every write — orders included.
 */
export const EMERGENCY_PERCENT = 95;

export type DiskInfo = { totalBytes: number; freeBytes: number };
export type StorageView = {
  at: string;
  disk: { totalBytes: number; freeBytes: number; usedPercent: number } | null;
  databases: { wallet: number | null; manager: number };
  tables: { db: string; name: string; bytes: number; estRows: number }[];
  growthBytesPerDay: number | null;
  daysToFull: number | null;
  level: StorageLevel;
  tightened: { routineDays: number; since: string } | null;
  oldestImportantAt: string | null;
  archiveSuggested: boolean;
};

/**
 * Samples the disk and the databases every 15 minutes, derives growth and a level, tells the
 * operator (log line, optional webhook) when the level changes, and tells retention to keep
 * routine records for less time while the disk is critical.
 *
 * Nothing here may throw out of a timer or slow a request: a monitor that breaks the service it
 * watches is worse than none.
 */
@Injectable()
export class StorageMonitorService implements OnModuleInit, OnModuleDestroy {
  // Injectable for tests.
  clock: () => Date = () => new Date();
  statfs: (path: string) => Promise<DiskInfo> = async (path) => {
    const s = await nodeStatfs(path);
    return {
      totalBytes: Number(s.blocks) * Number(s.bsize),
      freeBytes: Number(s.bavail) * Number(s.bsize),
    };
  };
  fetchImpl: typeof fetch = (...args) => fetch(...args);
  /** Seam for tests: the addresses a webhook host resolves to. */
  resolveHost: ((host: string) => Promise<string[]>) | undefined;
  webhookTimeoutMs = 5000;
  storagePath: string;

  private firstTimer: NodeJS.Timeout | undefined;
  private interval: NodeJS.Timeout | undefined;
  private stopped = false;
  private inflight: Promise<void> | undefined;
  private warnedUnavailable = false;

  private loaded = false;
  private level: StorageLevel = "ok";
  private lastNotifiedAt: number | undefined;
  /** When the current unbroken run of critical samples began. */
  private criticalSince: number | undefined;
  /** When tightening began; it lasts until the level is ok again. */
  private tightenedSince: number | undefined;
  private lastLoggedOverride: number | undefined;
  /** Routine days as configured, refreshed with each sample; caps what counts as tightening. */
  private configuredDays: number | undefined;
  /** Disk use at the latest sample, or null without a disk. */
  private usedPercent: number | null = null;

  constructor(
    private readonly samples: StorageSampleRepository,
    private readonly storageSettings: StorageSettingsService,
    private readonly retentionSettings: RetentionSettingsService,
    private readonly retention: RetentionService,
    @Inject(CONFIG) private readonly config: Config,
  ) {
    this.storagePath = config.storagePath;
  }

  onModuleInit(): void {
    this.retention.routineDaysOverride = () => this.currentOverride();
    this.firstTimer = setTimeout(() => {
      void this.tick();
      this.interval = setInterval(() => void this.tick(), SAMPLE_INTERVAL_MS);
      this.interval.unref();
    }, FIRST_SAMPLE_MS);
    this.firstTimer.unref();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    clearTimeout(this.firstTimer);
    clearInterval(this.interval);
    this.firstTimer = undefined;
    this.interval = undefined;
  }

  private async tick(): Promise<void> {
    if (this.inflight || this.stopped) return;
    try {
      await this.sampleGuarded();
    } catch (err) {
      if (!this.stopped) logWarn("storage.sample_failed", { err });
    }
  }

  /** One sample at a time: a caller arriving mid-sample waits for it instead of starting another. */
  private sampleGuarded(): Promise<void> {
    this.inflight ??= this.sampleOnce().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /** Takes one sample, stores it and acts on the level. Exposed for tests and the first request. */
  async sampleOnce(): Promise<void> {
    const now = this.clock();
    await this.restoreState(now);

    const disk = await this.readDisk();
    const [sizes, tables, settings] = await Promise.all([
      this.samples.databaseSizes(),
      this.samples.tableStats(),
      this.storageSettings.effective(),
    ]);

    const usedPercent = disk ? ((disk.totalBytes - disk.freeBytes) / disk.totalBytes) * 100 : null;
    // Disk-used and database-bytes readings are different quantities; the slope uses only the
    // samples on the same basis as the newest one.
    const basis = (h: { diskTotalBytes: number | null; diskFreeBytes: number | null }) =>
      h.diskTotalBytes !== null && h.diskFreeBytes !== null ? "disk" : "db";
    const reading = (h: {
      diskTotalBytes: number | null;
      diskFreeBytes: number | null;
      walletDbBytes: number | null;
      managerDbBytes: number;
    }) =>
      basis(h) === "disk"
        ? (h.diskTotalBytes as number) - (h.diskFreeBytes as number)
        : (h.walletDbBytes ?? 0) + h.managerDbBytes;
    const current = {
      diskTotalBytes: disk?.totalBytes ?? null,
      diskFreeBytes: disk?.freeBytes ?? null,
      walletDbBytes: sizes.wallet,
      managerDbBytes: sizes.manager,
    };
    const history = await this.samples.since(
      new Date(now.getTime() - HISTORY_DAYS * DAY_MS).toISOString(),
    );
    const series = [
      ...history
        .filter((h) => basis(h) === basis(current))
        .map((h) => ({ at: h.at, usedBytes: reading(h) })),
      { at: now.toISOString(), usedBytes: reading(current) },
    ];
    const longGrowth = growthPerDay(series);
    const shortGrowth = shortGrowthPerDay(series);
    const freeBytes = disk?.freeBytes ?? null;
    // The projection shown is the more urgent of the two; the short one alone is not stored as
    // the growth rate once a week's slope exists, since it swings with every burst.
    const growth = longGrowth ?? shortGrowth;
    const days = minDefined(daysToFull(freeBytes, longGrowth), daysToFull(freeBytes, shortGrowth));
    const level = levelFor({ usedPercent, freeBytes }, longGrowth, settings, shortGrowth);

    const oldestImportantAt = await this.samples.oldestImportantAt().catch(() => null);
    this.configuredDays = (await this.retentionSettings.effective()).routineDays;

    const sample: StorageSample = {
      at: now.toISOString(),
      diskTotalBytes: disk?.totalBytes ?? null,
      diskFreeBytes: disk?.freeBytes ?? null,
      diskUsedPercent: usedPercent,
      walletDbBytes: sizes.wallet,
      managerDbBytes: sizes.manager,
      tables,
      growthBytesPerDay: growth,
      daysToFull: days,
      level,
      oldestImportantAt,
    };
    await this.samples.insert(sample);

    const previous = this.level;
    const overrideBefore = this.computeOverride();
    this.level = level;
    this.usedPercent = usedPercent;
    if (level === "critical") this.criticalSince ??= now.getTime();
    else this.criticalSince = undefined;
    if (level === "critical") this.tightenedSince ??= now.getTime();
    else if (level === "ok") this.tightenedSince = undefined;
    this.refreshTightening();

    // A shorter window applies at the next retention run, which can be most of an hour away;
    // under pressure that hour matters, so the run starts now.
    const overrideAfter = this.computeOverride();
    if (
      overrideAfter !== undefined &&
      (overrideBefore === undefined || overrideAfter < overrideBefore)
    ) {
      this.retention.runSoon();
    }

    await this.announce(sample, previous, settings.alertWebhookUrl);
  }

  /**
   * The cached latest sample plus what changes between samples. The first call on a fresh install
   * takes a sample, so the page is not empty for the first 10 seconds.
   */
  async view(): Promise<StorageView> {
    let latest = await this.samples.latest();
    if (!latest) {
      await this.sampleGuarded();
      latest = await this.samples.latest();
    }
    const sample = latest as StorageSample;
    const oldestImportantAt = sample.oldestImportantAt;
    const retention = await this.retentionSettings.effective();
    const reminderMs = retention.archiveReminderDays * DAY_MS;
    return {
      at: sample.at,
      disk:
        sample.diskTotalBytes !== null &&
        sample.diskFreeBytes !== null &&
        sample.diskUsedPercent !== null
          ? {
              totalBytes: sample.diskTotalBytes,
              freeBytes: sample.diskFreeBytes,
              usedPercent: sample.diskUsedPercent,
            }
          : null,
      databases: { wallet: sample.walletDbBytes, manager: sample.managerDbBytes },
      tables: sample.tables,
      growthBytesPerDay: sample.growthBytesPerDay,
      daysToFull: sample.daysToFull,
      level: sample.level as StorageLevel,
      tightened: await this.tightening(),
      oldestImportantAt,
      archiveSuggested:
        oldestImportantAt !== null &&
        this.clock().getTime() - Date.parse(oldestImportantAt) > reminderMs,
    };
  }

  /** The routine days now in force because of storage pressure, or null when not tightened. */
  async tightening(): Promise<{ routineDays: number; since: string } | null> {
    this.configuredDays = (await this.retentionSettings.effective()).routineDays;
    const override = this.currentOverride();
    if (override === undefined || this.tightenedSince === undefined) return null;
    return { routineDays: override, since: new Date(this.tightenedSince).toISOString() };
  }

  /** Days retention should use now, or undefined for the configured value. */
  private currentOverride(): number | undefined {
    this.refreshTightening();
    return this.computeOverride();
  }

  private computeOverride(): number | undefined {
    if (this.tightenedSince === undefined) return undefined;
    const emergency =
      this.level === "critical" &&
      this.usedPercent !== null &&
      this.usedPercent >= EMERGENCY_PERCENT;
    const escalated =
      this.level === "critical" &&
      this.criticalSince !== undefined &&
      this.clock().getTime() - this.criticalSince >= DAY_MS;
    const days = emergency
      ? RETENTION_MIN_DAYS
      : Math.max(escalated ? TIGHTENED_DAYS_ESCALATED : TIGHTENED_DAYS, RETENTION_MIN_DAYS);
    // Not tightening at all when the configured days are already this short or shorter.
    return this.configuredDays !== undefined && this.configuredDays <= days ? undefined : days;
  }

  /** Logs `retention.tightened` whenever the days in force change (null: back to configured). */
  private refreshTightening(): void {
    const override = this.computeOverride();
    if (override === this.lastLoggedOverride) return;
    this.lastLoggedOverride = override;
    logInfo("retention.tightened", {
      routineDays: override ?? null,
      since: this.tightenedSince === undefined ? null : new Date(this.tightenedSince).toISOString(),
    });
  }

  /** After a restart: pick up the last known level and how long it has been critical. */
  private async restoreState(now: Date): Promise<void> {
    if (this.loaded) return;
    const recent = await this.samples.since(new Date(now.getTime() - 2 * DAY_MS).toISOString());
    this.loaded = true;
    const last = recent[recent.length - 1];
    if (!last) return;
    this.level = last.level as StorageLevel;
    this.usedPercent = last.diskUsedPercent;
    let since: number | undefined;
    for (let i = recent.length - 1; i >= 0 && recent[i]!.level === "critical"; i--) {
      since = Date.parse(recent[i]!.at);
    }
    this.criticalSince = since;
    if (this.level === "critical") this.tightenedSince = since;
    else if (this.level === "warning" && recent.some((s) => s.level === "critical")) {
      // Still between critical and ok: tightening has not been lifted yet.
      const firstCritical = recent.find((s) => s.level === "critical");
      this.tightenedSince = firstCritical ? Date.parse(firstCritical.at) : undefined;
    }
  }

  private async readDisk(): Promise<DiskInfo | null> {
    try {
      const disk = await this.statfs(this.storagePath);
      return disk.totalBytes > 0 ? disk : null;
    } catch (err) {
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        logWarn("storage.unavailable", { path: this.storagePath, err });
      }
      return null;
    }
  }

  /** Logs a level change (and once a day while not ok), and POSTs the webhook for each. */
  private async announce(
    sample: StorageSample,
    previous: StorageLevel,
    webhook: string | null,
  ): Promise<void> {
    const level = sample.level as StorageLevel;
    const at = Date.parse(sample.at);
    const changed = level !== previous;
    const daily =
      !changed &&
      level !== "ok" &&
      // After a restart nothing is remembered about the last notice, so the first sample is due.
      (this.lastNotifiedAt === undefined || at - this.lastNotifiedAt >= DAY_MS);
    if (!changed && !daily) return;
    if (level === "ok" && !changed) return;
    this.lastNotifiedAt = at;

    const fields = {
      level,
      previous,
      usedPercent: sample.diskUsedPercent,
      daysToFull: sample.daysToFull,
      dbBytes: sample.managerDbBytes + (sample.walletDbBytes ?? 0),
    };
    if (level === "ok") logInfo("storage.level", fields);
    else logWarn("storage.level", fields);

    // The daily reminder goes to the webhook only while critical; a level change always does.
    if (webhook && (changed || level === "critical")) {
      await this.postWebhook(webhook, sample);
    }
  }

  private async postWebhook(url: string, sample: StorageSample): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.webhookTimeoutMs);
    try {
      await assertWebhookTarget(url, this.resolveHost);
      const response = await this.fetchImpl(url, {
        method: "POST",
        // A redirect is not followed: a receiver (or whoever controls the name) could bounce the
        // request to an internal address the check above never saw.
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          install: installName(this.config.managerPublicUrl),
          level: sample.level,
          usedPercent: sample.diskUsedPercent,
          daysToFull: sample.daysToFull,
          dbBytes: sample.managerDbBytes + (sample.walletDbBytes ?? 0),
          at: sample.at,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        logWarn("storage.webhook_failed", { target: maskWebhookUrl(url), status: response.status });
      }
    } catch (err) {
      // The error text can carry the URL; keep only its kind.
      logWarn("storage.webhook_failed", {
        target: maskWebhookUrl(url),
        reason: controller.signal.aborted
          ? "timeout"
          : err instanceof WebhookTargetError
            ? "forbidden target"
            : err instanceof Error
              ? err.name
              : "error",
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

function minDefined(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/** The host of MANAGER_PUBLIC_URL, which tells a webhook receiver which install is talking. */
function installName(publicUrl: string | undefined): string {
  try {
    return (publicUrl && new URL(publicUrl).host) || "install";
  } catch {
    return "install";
  }
}
