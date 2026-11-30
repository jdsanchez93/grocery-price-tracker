import type { StoreInstanceItem } from '../types/database';
import { circularWeekId, todayInStoreTz } from '../types/database';
import {
  fetchCircularsList,
  scrapableCirculars,
  fetchAndPersistWeeklyDeals as fetchAndPersistKingSoopersWeeklyDeals,
} from '../scraper/kingsoopers';
import {
  fetchPublications as fetchSafewayPublications,
  extractWeeklyAds as extractSafewayWeeklyAds,
  selectWeeklyAd as selectSafewayWeeklyAd,
  fetchAndPersistWeeklyDeals as fetchAndPersistSafewayWeeklyDeals,
} from '../scraper/safeway';

export type PersistResult = Awaited<ReturnType<typeof fetchAndPersistKingSoopersWeeklyDeals>>;

/** An ad listed upstream that a scrape can fetch. */
export interface StoreAd {
  circularId: string;
  startDate: string; // store-local YYYY-MM-DD
  endDate: string;   // store-local YYYY-MM-DD
  weekId: string;    // partition the scrape below writes to
  scrape: () => Promise<PersistResult>;
}

/**
 * The current and upcoming ads listed upstream for a store that haven't ended,
 * earliest first. Costs one metadata request (Kroger circulars list via the
 * scraper-worker, or Flipp publications); no deals are fetched. Only lists ads
 * the chain's scrape would actually select, so a missing one can be scraped.
 */
export async function fetchStoreAds(store: StoreInstanceItem): Promise<StoreAd[]> {
  const today = todayInStoreTz(store.timezone);
  const { identifiers, instanceId, timezone } = store;
  let ads: StoreAd[];

  switch (identifiers.type) {
    case 'kingsoopers':
      ads = scrapableCirculars(await fetchCircularsList(identifiers)).map(({ previewCircular, ...ad }) => ({
        ...ad,
        // The scraper-worker picks a circular by its preview flag, so pass the
        // ad's own: Kroger may still flag an ad as preview after it starts.
        scrape: () => fetchAndPersistKingSoopersWeeklyDeals(identifiers, instanceId, { preview: previewCircular }),
      }));
      break;
    case 'safeway': {
      const { publications } = await fetchSafewayPublications(identifiers);
      const weeklyAds = extractSafewayWeeklyAds(publications);
      ads = [false, true].flatMap((preview) => {
        const ad = selectSafewayWeeklyAd(weeklyAds, today, preview);
        if (!ad) return [];
        return [{
          ...ad,
          weekId: circularWeekId(ad.startDate),
          scrape: () => fetchAndPersistSafewayWeeklyDeals(identifiers, instanceId, timezone, { preview }),
        }];
      });
      break;
    }
    case 'sprouts':
      return []; // no scraper yet
  }

  return ads
    .filter((ad) => ad.endDate >= today)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}
