import { logger } from '../logger';
import { getAllStores, getStoreInstance, getCircular } from '../db/client';
import { todayInStoreTz, type StoreInstanceItem } from '../types/database';
import { NoCircularError, UpstreamRefusedError } from '../scraper/errors';
import { fetchStoreAds } from './storeAds';

export interface LiveCheckOptions {
  dryRun?: boolean;
  /** Check only this store instead of every store. */
  instanceId?: string;
}

export type LiveCheckResult =
  // The ad covering today is already stored. No deal fetch happened.
  | { instanceId: string; result: 'already_scraped'; circularId: string; weekId: string }
  // dryRun: the ad covering today is missing and a real run would scrape it.
  | { instanceId: string; result: 'would_scrape'; circularId: string; weekId: string; startDate: string; endDate: string }
  | { instanceId: string; result: 'scraped'; circularId: string; weekId: string; dealCount: number; persisted: boolean }
  // Nothing upstream covers today (ad not published yet, or a gap between ads).
  | { instanceId: string; result: 'no_live_ad'; message: string }
  // The live ad's partition already holds a different circular. A non-force
  // scrape would mix both ads' deals in one partition, so leave it for a human.
  | { instanceId: string; result: 'partition_conflict'; circularId: string; weekId: string; storedCircularId: string }
  | { instanceId: string; result: 'skipped'; reason: 'disabled' | 'sprouts' | 'store_not_found' | 'chain_refused' }
  // The upstream refused the request (403/429). Other stores of the same chain
  // are then skipped as chain_refused.
  | { instanceId: string; result: 'refused'; status: number; message: string }
  | { instanceId: string; result: 'error'; message: string };

export interface LiveCheckReport {
  dryRun: boolean;
  results: LiveCheckResult[];
}

async function checkStore(store: StoreInstanceItem, dryRun: boolean): Promise<LiveCheckResult> {
  const { instanceId } = store;
  if (!store.enabled) return { instanceId, result: 'skipped', reason: 'disabled' };
  if (store.identifiers.type === 'sprouts') return { instanceId, result: 'skipped', reason: 'sprouts' };

  try {
    const today = todayInStoreTz(store.timezone);
    // Ads are sorted earliest first; if two cover today, the newest wins.
    const live = (await fetchStoreAds(store)).filter((ad) => ad.startDate <= today).at(-1);
    if (!live) {
      logger.info({ instanceId }, 'live check: no ad covering today upstream');
      return { instanceId, result: 'no_live_ad', message: 'No ad covering today upstream' };
    }

    const { circularId, weekId, startDate, endDate } = live;
    const stored = await getCircular(instanceId, weekId);
    if (stored?.circularId === circularId) {
      logger.info({ instanceId, weekId, circularId }, 'live check: already scraped');
      return { instanceId, result: 'already_scraped', circularId, weekId };
    }
    if (stored) {
      logger.warn(
        { instanceId, weekId, circularId, storedCircularId: stored.circularId, startDate, endDate },
        'live check: partition holds a different circular; not scraping (use /admin/scrape/auto?force=true to replace it)',
      );
      return { instanceId, result: 'partition_conflict', circularId, weekId, storedCircularId: stored.circularId };
    }

    if (dryRun) {
      logger.info({ instanceId, weekId, circularId, startDate, endDate, dryRun }, 'live check: would scrape');
      return { instanceId, result: 'would_scrape', circularId, weekId, startDate, endDate };
    }

    const res = await live.scrape();
    if (res.alreadyScraped) {
      // Someone else stored it between the peek and the scrape.
      return { instanceId, result: 'already_scraped', circularId: res.circularId, weekId: res.weekId };
    }
    if (res.circularId !== circularId) {
      logger.warn(
        { instanceId, expectedCircularId: circularId, scrapedCircularId: res.circularId, weekId: res.weekId },
        'live check: scrape returned a different circular than the one covering today',
      );
    }
    logger.info(
      { instanceId, weekId: res.weekId, circularId: res.circularId, dealCount: res.deals.length, persisted: res.persisted },
      'live circular scraped',
    );
    return {
      instanceId,
      result: 'scraped',
      circularId: res.circularId,
      weekId: res.weekId,
      dealCount: res.deals.length,
      persisted: res.persisted,
    };
  } catch (err) {
    if (err instanceof NoCircularError) {
      // The ad vanished between the peek and the scrape.
      logger.info({ instanceId, reason: err.message }, 'live check: no ad covering today upstream');
      return { instanceId, result: 'no_live_ad', message: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof UpstreamRefusedError) {
      logger.error({ instanceId, status: err.status, err: message }, 'live check: upstream refused the request');
      return { instanceId, result: 'refused', status: err.status, message };
    }
    logger.error({ instanceId, err: message }, 'live check: failed');
    return { instanceId, result: 'error', message };
  }
}

/**
 * Manual check: for each enabled store (or one), is the ad covering today
 * (store-local date) stored? Scrape it if it isn't. Not scheduled: it runs only
 * from POST /admin/scheduler/live-check-now. The automatic recovery for a missed
 * ad is the preview-scrape worker's retry.
 *
 * The "already stored?" check uses metadata only and looks in the partition the
 * scrape would write to, so a store whose live ad is stored costs one upstream
 * metadata call and one DDB read. Stores run sequentially.
 *
 * Per-store failures are reported in the results and don't stop the other
 * stores, except that a refusal (403/429) stops the rest of that chain. In
 * dryRun mode nothing is written (upstream metadata is still read).
 */
export async function runLiveCircularCheck(opts: LiveCheckOptions = {}): Promise<LiveCheckReport> {
  const dryRun = opts.dryRun ?? false;

  let stores: StoreInstanceItem[];
  if (opts.instanceId) {
    const store = await getStoreInstance(opts.instanceId);
    if (!store) {
      return { dryRun, results: [{ instanceId: opts.instanceId, result: 'skipped', reason: 'store_not_found' }] };
    }
    stores = [store];
  } else {
    stores = await getAllStores();
  }

  const results: LiveCheckResult[] = [];
  const refusedChains = new Set<string>();
  for (const store of stores) {
    const chain = store.identifiers.type;
    if (refusedChains.has(chain)) {
      results.push({ instanceId: store.instanceId, result: 'skipped', reason: 'chain_refused' });
      continue;
    }
    const result = await checkStore(store, dryRun);
    if (result.result === 'refused') refusedChains.add(chain);
    results.push(result);
  }

  const counts: Record<string, number> = {};
  for (const r of results) counts[r.result] = (counts[r.result] ?? 0) + 1;
  logger.info({ dryRun, counts }, 'live check done');

  return { dryRun, results };
}
