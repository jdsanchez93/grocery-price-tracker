import { writeDeals, writeCircular, getCircular, deleteCircularAndDeals } from '../db/client';
import { SafewayIdentifiers, circularWeekId, todayInStoreTz } from '../types/database';
import { findCanonicalProductId } from './products';
import type { StandardDeal } from './types';
import { NoCircularError, UpstreamRefusedError, isRefusalStatus } from './errors';

export { NoCircularError };

function flippError(status: number, body: string): Error {
  const message = `Flipp API error: ${status} - ${body}`;
  return isRefusalStatus(status) ? new UpstreamRefusedError(message, status) : new Error(message);
}

export interface WeeklyAdMetadata {
  circularId: string;
  startDate: string;
  endDate: string;
}

// Flipp API types
interface FlippPublication {
  id: number;
  external_display_name: string;
  // Both the displayed-to-user "Weekly Ad" string AND a stable internal
  // identifier — `flyer_type_id` is Flipp's canonical publication-type id
  // (10457 = Safeway weekly ad). `name` is the long form like
  // "Weekly Ad - Safeway - Denver". Either can be used to identify a weekly
  // ad even when `external_display_name` is empty (observed in prod 2026-06).
  name?: string;
  flyer_type_id?: number;
  valid_from: string;
  valid_to: string;
  storefront_id: number;
}

// Flipp's canonical id for the Safeway "Weekly Ad" publication type. Both
// current and preview circulars carry this id even when their other labels
// drift.
const FLYER_TYPE_ID_SAFEWAY_WEEKLY_AD = 10457;

interface FlippProduct {
  id: number;
  name: string;
  item_type?: number;
  description?: string;
  categories?: string[];
  pre_price_text?: string;
  price_text?: string;
  post_price_text?: string;
  disclaimer_text?: string;
  image_url?: string;
  sale_story?: string;
  brand?: string;
  // Flipp's ML-generated category hierarchy (up to 7 levels). More precise than `categories`
  // (e.g. l4 = "Ice Cream & Frozen Yogurt" while `categories` = ["Dairy, Eggs & Cheese"]).
  // Could be used as a higher-fidelity input to normalizeDept in place of or alongside `categories`.
  item_categories?: {
    l1?: { category_name: string; google_category_id: number; confidence: number | null } | null;
    l2?: { category_name: string; google_category_id: number; confidence: number | null } | null;
    l3?: { category_name: string; google_category_id: number; confidence: number | null } | null;
    l4?: { category_name: string; google_category_id: number; confidence: number | null } | null;
    l5?: { category_name: string; google_category_id: number; confidence: number | null } | null;
    l6?: { category_name: string; google_category_id: number; confidence: number | null } | null;
    l7?: { category_name: string; google_category_id: number; confidence: number | null } | null;
  };
}

// Default Flipp access token (public token from web)
const DEFAULT_FLIPP_TOKEN = '7749fa974b9869e8f57606ac9477decf';

function getFlippAccessToken(): string {
  return process.env.FLIPP_ACCESS_TOKEN || DEFAULT_FLIPP_TOKEN;
}

/**
 * Fetch available publications (circulars/flyers) from Flipp API
 */
export async function fetchPublications(
  identifiers: SafewayIdentifiers
): Promise<{ weeklyAdPublicationId: number | null; publications: FlippPublication[] }> {
  const { storeId, postalCode } = identifiers;
  const accessToken = getFlippAccessToken();

  const url = new URL('https://api.flipp.com/flyerkit/v4.0/publications/safeway');
  url.searchParams.set('postal_code', postalCode);
  url.searchParams.set('store_code', storeId);
  url.searchParams.set('locale', 'en-US');
  url.searchParams.set('access_token', accessToken);

  const response = await fetch(url.toString(), {
    headers: {
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw flippError(response.status, errorBody);
  }

  const json: FlippPublication[] = await response.json();

  // Find the "Weekly Ad" publication
  const weeklyAd = json.find(
    (pub) => pub.external_display_name === 'Weekly Ad'
  );

  return {
    weeklyAdPublicationId: weeklyAd?.id || null,
    publications: json,
  };
}

/**
 * Extract all Weekly Ad entries from a Flipp publications response, sorted by startDate.
 * Returns multiple entries when Flipp exposes both current and preview ads simultaneously.
 * Dates are store-local calendar dates (Flipp's offset is its server TZ, not the store's).
 *
 * Identifies a "Weekly Ad" by an OR of three signals so we don't silently miss a
 * publication when one upstream label drifts (observed 2026-06-02: Safeway/Flipp
 * cleared `external_display_name` on the preview circular while leaving the
 * other two fields intact, which broke the scheduled scrape and the admin
 * preview-availability button until this filter was broadened):
 *   1. `flyer_type_id === 10457` — Flipp's canonical id for the Safeway weekly
 *      ad; survived the 2026-06 incident and is the strongest signal.
 *   2. `external_display_name === 'Weekly Ad'` — historical label, still set
 *      on the current circular.
 *   3. `name` starts with "Weekly Ad" — Safeway's long-form name is
 *      "Weekly Ad - <chain> - <region>" for both current and preview.
 */
export function extractWeeklyAds(
  publications: FlippPublication[]
): WeeklyAdMetadata[] {
  return publications
    .filter((pub) =>
      pub.flyer_type_id === FLYER_TYPE_ID_SAFEWAY_WEEKLY_AD ||
      pub.external_display_name === 'Weekly Ad' ||
      pub.name?.startsWith('Weekly Ad') === true
    )
    .map((pub) => ({
      circularId: pub.id.toString(),
      startDate: pub.valid_from.split('T')[0],
      endDate: pub.valid_to.split('T')[0],
    }))
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}

/**
 * Pick the weekly ad a scrape targets from `extractWeeklyAds` output (sorted by
 * startDate). `today` is the store-local "YYYY-MM-DD".
 *   - preview: the first ad that starts after today.
 *   - otherwise: the first ad whose date range covers today.
 * Shared by `fetchAndPersistWeeklyDeals` and the live-circular check so the
 * check's "already stored?" answer is about the same ad a scrape would fetch.
 */
export function selectWeeklyAd(
  ads: WeeklyAdMetadata[],
  today: string,
  preview: boolean
): WeeklyAdMetadata | undefined {
  return preview
    ? ads.find((a) => a.startDate > today)
    : ads.find((a) => a.startDate <= today && today <= a.endDate);
}

/**
 * Fetch products for a specific publication from Flipp API
 */
export async function fetchProducts(
  publicationId: string | number
): Promise<FlippProduct[]> {
  const accessToken = getFlippAccessToken();

  const url = new URL(
    `https://dam.flippenterprise.net/flyerkit/publication/${publicationId}/products`
  );
  url.searchParams.set('display_type', 'all');
  url.searchParams.set('locale', 'en');
  url.searchParams.set('access_token', accessToken);

  const response = await fetch(url.toString(), {
    headers: {
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw flippError(response.status, errorBody);
  }

  const json: FlippProduct[] = await response.json();
  return json || [];
}

/**
 * Parse bulk pricing from pre_price_text (e.g., "3 for")
 * Returns quantity if bulk pricing detected, otherwise 1
 */
function parseBulkQuantity(prePriceText?: string): number {
  if (!prePriceText) return 1;

  // Match patterns like "3 for", "2 for", "4/"
  const match = prePriceText.match(/(\d+)\s*(?:for|\/)/i);
  if (match) {
    return parseInt(match[1], 10);
  }

  return 1;
}

/**
 * Extract discount patterns from sale_story, stripping "Member Price"
 */
function parseSaleStoryDiscount(saleStory?: string): string | null {
  if (!saleStory) return null;

  const cleaned = saleStory.replace(/\bmember\s*price\b/gi, '').trim();
  if (!cleaned) return null;

  // Match: "20% off", "$3 off", "$3.00 off"
  const discountMatch = cleaned.match(/\$?\d+(?:\.\d+)?%?\s*off/i);
  if (discountMatch) return discountMatch[0];

  // Match: "BUY 2 | GET 1 FREE" (with optional *, pipes, etc.)
  const bogoMatch = cleaned.match(/buy\s+\d+\s*\|?\s*get\s+\d+\s*free\*?/i);
  if (bogoMatch) return bogoMatch[0].replace(/[|*]/g, '').replace(/\s+/g, ' ').trim();

  // Match: "SAVE $3.50", "BUY 2 SAVE $3.50"
  const saveMatch = cleaned.match(/(?:buy\s+\d+\s*\*?\s*)?save\s+\$\d+(?:\.\d+)?/i);
  if (saveMatch) return saveMatch[0].replace(/\*/g, '').replace(/\s+/g, ' ').trim();

  return null;
}

/**
 * Detect loyalty requirement from post_price_text
 * Safeway uses "member" and "card" keywords
 */
function detectLoyalty(postPriceText?: string, disclaimerText?: string, saleStory?: string): string | undefined {
  const text = `${postPriceText || ''} ${disclaimerText || ''} ${saleStory || ''}`.toLowerCase();

  if (text.includes('member') || text.includes('card') || text.includes('club')) {
    return 'CARD_REQUIRED';
  }

  return undefined;
}

/**
 * Parse price from price_text (e.g., "$2.99", "2.99", "$5")
 */
function parsePrice(priceText?: string): number | null {
  if (!priceText) return null;

  // Remove currency symbols and extract number
  const match = priceText.match(/\$?\s*(\d+\.?\d*)/);
  if (match) {
    return parseFloat(match[1]);
  }

  return null;
}

/**
 * Build display price from Flipp price components
 */
function buildPriceDisplay(
  prePriceText?: string,
  priceText?: string,
  postPriceText?: string
): string {
  const parts: string[] = [];

  if (prePriceText?.trim()) {
    parts.push(prePriceText.trim());
  }

  if (priceText?.trim()) {
    // Ensure price has $ if it's just a number
    let price = priceText.trim();
    if (/^\d/.test(price)) {
      price = `$${price}`;
    }
    parts.push(price);
  }

  if (postPriceText?.trim()) {
    const cleaned = postPriceText.trim().replace(/\bmember\s*price\b/gi, '').trim();
    if (cleaned) {
      parts.push(cleaned);
    }
  }

  return parts.length > 0 ? parts.join(' ') : 'See store for details';
}

/**
 * Standardize a Flipp product to StandardDeal format
 */
export function standardizeSafewayProduct(product: FlippProduct): StandardDeal {
  const name = product.name;
  const details = product.description || product.sale_story;
  const dept = (product.categories || []).join(', ') || 'Uncategorized';

  // Parse pricing
  const prePriceText = product.pre_price_text;
  const priceText = product.price_text;
  const postPriceText = product.post_price_text;

  const quantity = parseBulkQuantity(prePriceText);
  const totalPrice = parsePrice(priceText);

  // Calculate per-unit price for bulk items
  let priceNumber: number | null = null;
  if (totalPrice !== null) {
    priceNumber = quantity > 1 ? totalPrice / quantity : totalPrice;
  }

  let priceDisplay = buildPriceDisplay(prePriceText, priceText, postPriceText);
  if (priceDisplay === 'See store for details') {
    const saleDiscount = parseSaleStoryDiscount(product.sale_story);
    if (saleDiscount) {
      priceDisplay = saleDiscount;
    }
  }
  const loyalty = detectLoyalty(postPriceText, product.disclaimer_text, product.sale_story);

  return {
    store: 'Safeway',
    name,
    details,
    dept,
    priceDisplay,
    priceNumber,
    quantity,
    loyalty,
    image: product.image_url,
  };
}

/**
 * Fetch and standardize weekly deals
 */
export async function fetchWeeklyDeals(
  publicationId: string | number
): Promise<StandardDeal[]> {
  const products = await fetchProducts(publicationId);
  return products
    .filter((p) => p.item_type !== 5)
    .filter((p) => {
      const hasPrice = p.price_text?.trim();
      const hasDiscount = parseSaleStoryDiscount(p.sale_story);
      return hasPrice || hasDiscount;
    })
    .map(standardizeSafewayProduct);
}

/**
 * Low-level: fetch deals for a specific publicationId and persist to DynamoDB.
 * Doesn't pick the publication, doesn't check alreadyScraped — callers (or the
 * high-level wrapper below) handle that.
 */
export async function persistWeeklyDealsByCircular(
  publicationId: string | number,
  storeInstanceId: string,
  weekId: string,
  circularDates: { startDate: string; endDate: string }
): Promise<{ deals: StandardDeal[]; persisted: boolean }> {
  const deals = await fetchWeeklyDeals(publicationId);

  if (deals.length === 0) {
    return { deals, persisted: false };
  }

  // Write deals to DynamoDB with canonical product matching
  await writeDeals(storeInstanceId, weekId, deals, (deal) =>
    findCanonicalProductId(deal.name, deal.details, deal.dept)
  );

  await writeCircular(
    storeInstanceId,
    weekId,
    publicationId.toString(),
    circularDates.startDate,
    circularDates.endDate,
    deals.length
  );

  return { deals, persisted: true };
}

/**
 * High-level entry point — mirrors Kroger's `fetchAndPersistWeeklyDeals`:
 * fetch publications, pick the current or preview ad based on today's
 * store-local date, short-circuit on alreadyScraped, optionally force-delete,
 * then persist. Throws `NoCircularError` if no matching ad exists upstream.
 *
 * Both `/admin/scrape/auto` and the scheduled worker call this so the flow
 * (and the `alreadyScraped` shortcut) only lives in one place.
 */
export async function fetchAndPersistWeeklyDeals(
  identifiers: SafewayIdentifiers,
  storeInstanceId: string,
  timezone: string,
  options: { force?: boolean; preview?: boolean } = {}
): Promise<{
  deals: StandardDeal[];
  persisted: boolean;
  alreadyScraped: boolean;
  circularId: string;
  circularDates: { startDate: string; endDate: string };
  weekId: string;
  existingDealCount?: number;
  deletedCount?: number;
}> {
  const preview = Boolean(options.preview);
  const force = Boolean(options.force);

  const { publications } = await fetchPublications(identifiers);
  const ads = extractWeeklyAds(publications);

  const today = todayInStoreTz(timezone);
  const target = selectWeeklyAd(ads, today, preview);

  if (!target) {
    throw new NoCircularError(
      preview ? 'No preview weekly ad circular found' : 'No active weekly ad circular found'
    );
  }

  const circularId = target.circularId;
  const circularDates = { startDate: target.startDate, endDate: target.endDate };
  const weekId = circularWeekId(target.startDate);

  const existingCircular = await getCircular(storeInstanceId, weekId);
  if (!force && existingCircular && existingCircular.circularId === circularId) {
    return {
      deals: [],
      persisted: false,
      alreadyScraped: true,
      circularId,
      circularDates,
      weekId,
      existingDealCount: existingCircular.dealCount,
    };
  }

  let deletedCount: number | undefined;
  if (force && existingCircular) {
    const deleteResult = await deleteCircularAndDeals(storeInstanceId, weekId);
    deletedCount = deleteResult.deletedCount;
  }

  const result = await persistWeeklyDealsByCircular(
    circularId,
    storeInstanceId,
    weekId,
    circularDates
  );

  return {
    deals: result.deals,
    persisted: result.persisted,
    alreadyScraped: false,
    circularId,
    circularDates,
    weekId,
    deletedCount,
  };
}
