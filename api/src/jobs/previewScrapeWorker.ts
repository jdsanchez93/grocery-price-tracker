import type { Handler } from 'aws-lambda';
import { logger } from '../logger';
import { findCircularCovering, getCircular, getStoreInstance } from '../db/client';
import { todayInStoreTz, type StoreInstanceItem } from '../types/database';
import { NoCircularError, UpstreamRefusedError } from '../scraper/errors';
import { fetchAndPersistWeeklyDeals as fetchAndPersistKingSoopersWeeklyDeals } from '../scraper/kingsoopers';
import { fetchAndPersistWeeklyDeals as fetchAndPersistSafewayWeeklyDeals } from '../scraper/safeway';
import { fetchStoreAds, type PersistResult, type StoreAd } from './storeAds';
import {
  addDays,
  createWorkerSchedule,
  nextPlannerDate,
  pickRandomFireTime,
  scheduleWindow,
  workerScheduleName,
  type WorkerEvent,
} from './workerSchedule';

export type { WorkerEvent };

export type WorkerOutcome =
  | { result: 'scraped'; weekId: string; alreadyScraped?: boolean; dealCount?: number }
  // Nothing new upstream yet. retryAt is null when no retry was scheduled.
  | { result: 'no_preview_available'; retryAt: string | null }
  // Retry only: stored ads already reach the next planner run (e.g. scraped by
  // hand since). No upstream request was made.
  | { result: 'already_covered' }
  // Retry only: the missing ad's partition holds a different circular.
  | { result: 'partition_conflict'; weekId: string; circularId: string; storedCircularId: string }
  | { result: 'store_not_found' }
  | { result: 'disabled' }
  | { result: 'not_implemented' };

/**
 * Scrape one store's next circular, and if it can't be had yet, schedule one
 * retry for tomorrow.
 *
 * The weekly run (retry 0) asks for the preview ad. Retries list the ads
 * upstream first (one request) and scrape only one that isn't stored.
 *
 * - Ad not published (`NoCircularError`): retry tomorrow.
 * - Refused upstream (`UpstreamRefusedError`): no retry. Throws.
 * - Anything else: retry tomorrow, and throw so it shows in the Errors metric.
 *
 * The Lambda has async retries turned off (see app-stack.ts), so throwing never
 * causes an immediate second attempt.
 */
export async function runWorker(event: WorkerEvent, workerArn: string): Promise<WorkerOutcome> {
  const { instanceId, retry = 0 } = event;
  const store = await getStoreInstance(instanceId);
  if (!store) {
    logger.warn({ instanceId }, 'worker: store not found');
    return { result: 'store_not_found' };
  }
  if (!store.enabled) {
    logger.info({ instanceId }, 'worker: store disabled; skipping');
    return { result: 'disabled' };
  }
  if (store.identifiers.type === 'sprouts') {
    logger.warn({ instanceId }, 'sprouts not implemented; skipping');
    return { result: 'not_implemented' };
  }

  try {
    return retry === 0 ? await scrapePreview(store) : await scrapeMissingAd(store, retry);
  } catch (err) {
    if (err instanceof NoCircularError) {
      // `instanceId` carries the chain (e.g. "safeway:xxx" vs "kingsoopers:xxx").
      logger.info({ instanceId, retry, reason: err.message }, 'no preview available yet');
      return { result: 'no_preview_available', retryAt: await scheduleRetry(store, retry, workerArn) };
    }
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof UpstreamRefusedError) {
      logger.error({ instanceId, retry, status: err.status, err: message }, 'upstream refused the request; not retrying');
      throw err;
    }
    logger.error({ instanceId, retry, err: message }, 'preview scrape failed');
    await scheduleRetry(store, retry, workerArn);
    throw err;
  }
}

async function scrapePreview(store: StoreInstanceItem): Promise<WorkerOutcome> {
  const { identifiers, instanceId, timezone } = store;
  switch (identifiers.type) {
    case 'kingsoopers':
      return scraped(instanceId, 0, await fetchAndPersistKingSoopersWeeklyDeals(identifiers, instanceId, { preview: true }));
    case 'safeway':
      return scraped(instanceId, 0, await fetchAndPersistSafewayWeeklyDeals(identifiers, instanceId, timezone, { preview: true }));
    case 'sprouts':
      return { result: 'not_implemented' };
  }
}

/**
 * Scrape the earliest ad upstream that isn't stored: the live ad if it's
 * missing, else the upcoming one. Preview mode alone would miss an ad on its
 * start day, when it's no longer a preview.
 */
async function scrapeMissingAd(store: StoreInstanceItem, retry: number): Promise<WorkerOutcome> {
  const { instanceId, timezone } = store;

  if (await findCircularCovering(instanceId, nextPlannerDate(todayInStoreTz(timezone)))) {
    logger.info({ instanceId, retry }, 'retry: stored ads already reach the next planner run');
    return { result: 'already_covered' };
  }

  let conflict: { ad: StoreAd; storedCircularId: string } | undefined;
  for (const ad of await fetchStoreAds(store)) {
    const stored = await getCircular(instanceId, ad.weekId);
    if (!stored) return scraped(instanceId, retry, await ad.scrape());
    if (stored.circularId !== ad.circularId) conflict = { ad, storedCircularId: stored.circularId };
  }

  if (conflict) {
    // A non-force scrape would mix two ads' deals in one partition, and waiting
    // won't change that, so stop retrying.
    const { ad: { weekId, circularId }, storedCircularId } = conflict;
    logger.warn(
      { instanceId, retry, weekId, circularId, storedCircularId },
      'retry: partition holds a different circular; not scraping (use /admin/scrape/auto?force=true to replace it)',
    );
    return { result: 'partition_conflict', weekId, circularId, storedCircularId };
  }
  throw new NoCircularError('No unstored weekly ad listed upstream');
}

function scraped(instanceId: string, retry: number, res: PersistResult): WorkerOutcome {
  const { weekId, alreadyScraped, deals } = res;
  logger.info({ instanceId, retry, weekId, dealCount: deals.length, alreadyScraped }, 'preview scrape done');
  return { result: 'scraped', weekId, alreadyScraped, dealCount: deals.length };
}

/**
 * Schedule one retry for tomorrow, at a random time in the planner's window.
 * Returns its fire time, or null if there's no point: the planner runs tomorrow
 * anyway, or stored ads already last until it does (e.g. a two-week ad).
 */
async function scheduleRetry(store: StoreInstanceItem, retry: number, workerArn: string): Promise<string | null> {
  const { instanceId, timezone } = store;
  const now = new Date();
  const today = todayInStoreTz(timezone, now);
  const tomorrow = addDays(today, 1);
  const nextRun = nextPlannerDate(today);

  if (tomorrow >= nextRun) {
    logger.warn({ instanceId, retry }, 'no retry: the next planner run takes over tomorrow');
    return null;
  }
  if (await findCircularCovering(instanceId, nextRun)) {
    logger.info({ instanceId, retry }, 'no retry: stored ads already reach the next planner run');
    return null;
  }

  const invokeRoleArn = process.env.SCHEDULER_INVOKE_ROLE_ARN;
  if (!invokeRoleArn) throw new Error('SCHEDULER_INVOKE_ROLE_ARN env var is required');

  const { startHour, endHour } = scheduleWindow();
  const fireAtUtc = pickRandomFireTime(timezone, startHour, endHour, now, tomorrow);
  if (!fireAtUtc) throw new Error(`Invalid schedule window ${startHour}-${endHour}`);

  // One name per store and store-local day, so a duplicate invocation can't
  // start a second chain of retries. (Not the UTC day: the window crosses UTC
  // midnight.)
  const scheduleName = workerScheduleName('retry', instanceId, tomorrow);
  const created = await createWorkerSchedule({
    name: scheduleName,
    fireAtUtc,
    event: { instanceId, retry: retry + 1 },
    workerArn,
    invokeRoleArn,
  });
  logger.info({ instanceId, retry: retry + 1, fireAt: fireAtUtc.toISOString(), scheduleName, created }, 'retry scheduled');
  return fireAtUtc.toISOString();
}

// The worker schedules itself, so its ARN comes from the invocation: an env var
// holding its own ARN would be a circular reference in CloudFormation.
export const handler: Handler<WorkerEvent, WorkerOutcome> = async (event, context) => {
  return runWorker(event, context.invokedFunctionArn);
};
