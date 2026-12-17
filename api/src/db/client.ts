import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  QueryCommand,
  ScanCommand,
  DeleteCommand,
  BatchWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import * as crypto from 'crypto';
import {
  Keys,
  DealItem,
  StoreInstanceItem,
  UserItem,
  UserStoreItem,
  CircularItem,
  candidateWeekIds,
  todayInStoreTz,
  StoreIdentifiers,
  StoreAddress,
  generateStoreInstanceId,
} from '../types/database';
import type { StandardDeal } from '../scraper/types';
import { normalizeDept } from '../scraper/products';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.TABLE_NAME || 'GroceryDeals';

const STORES_CACHE_TTL_MS = 5 * 60 * 1000;
let storesCacheData: StoreInstanceItem[] | null = null;
let storesCacheTime = 0;
function invalidateStoresCache(): void { storesCacheData = null; storesCacheTime = 0; }

const CIRCULARS_CACHE_TTL_MS = 5 * 60 * 1000;
let circularsCacheData: CircularItem[] | null = null;
let circularsCacheTime = 0;
function invalidateCircularsCache(): void { circularsCacheData = null; circularsCacheTime = 0; }

// Generate a unique deal ID from deal content using SHA-256 (truncated)
function generateDealId(deal: StandardDeal): string {
  const normalized = `${deal.name || ''}-${deal.priceDisplay}-${deal.dept}-${deal.details || ''}-${deal.image || ''}`.toLowerCase();
  return crypto.createHash('sha256').update(normalized).digest('hex').substring(0, 12);
}

// Deals
export async function writeDeal(
  storeInstanceId: string,
  weekId: string,
  deal: StandardDeal,
  canonicalProductId?: string
): Promise<void> {
  const now = new Date().toISOString();
  const dealId = generateDealId(deal);

  const item: DealItem = {
    PK: Keys.deal.pk(storeInstanceId, weekId),
    SK: Keys.deal.sk(dealId),
    entityType: 'DEAL',
    dealId,
    storeInstanceId,
    weekId,
    name: deal.name,
    details: deal.details,
    dept: deal.dept ? normalizeDept(deal.dept, deal.name) : deal.dept,
    priceDisplay: deal.priceDisplay,
    priceNumber: deal.priceNumber,
    quantity: deal.quantity,
    loyalty: deal.loyalty,
    image: deal.image,
    canonicalProductId,
    ...(deal.upcs && deal.upcs.length > 0 && { upcs: deal.upcs }),
    ...(deal.priceVariants && deal.priceVariants.length > 0 && {
      priceVariants: deal.priceVariants,
    }),
    createdAt: now,
    updatedAt: now,
    // GSI1 for price history (only if we have a canonical product)
    ...(canonicalProductId && {
      GSI1PK: Keys.gsi1.pk(canonicalProductId),
      GSI1SK: Keys.gsi1.sk(weekId, storeInstanceId),
    }),
  };

  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: item,
  }));
}

export async function writeDeals(
  storeInstanceId: string,
  weekId: string,
  deals: StandardDeal[],
  getCanonicalId?: (deal: StandardDeal) => string | undefined
): Promise<void> {
  // DynamoDB BatchWrite supports max 25 items
  const BATCH_SIZE = 25;
  const now = new Date().toISOString();

  for (let i = 0; i < deals.length; i += BATCH_SIZE) {
    const batch = deals.slice(i, i + BATCH_SIZE);
    const requests = batch.map((deal) => {
      const dealId = generateDealId(deal);
      const canonicalProductId = getCanonicalId?.(deal);

      const item: DealItem = {
        PK: Keys.deal.pk(storeInstanceId, weekId),
        SK: Keys.deal.sk(dealId),
        entityType: 'DEAL',
        dealId,
        storeInstanceId,
        weekId,
        name: deal.name,
        details: deal.details,
        dept: deal.dept ? normalizeDept(deal.dept, deal.name) : deal.dept,
        priceDisplay: deal.priceDisplay,
        priceNumber: deal.priceNumber,
        quantity: deal.quantity,
        loyalty: deal.loyalty,
        image: deal.image,
        canonicalProductId,
        ...(deal.upcs && deal.upcs.length > 0 && { upcs: deal.upcs }),
        ...(deal.priceVariants && deal.priceVariants.length > 0 && {
          priceVariants: deal.priceVariants,
        }),
        createdAt: now,
        updatedAt: now,
        ...(canonicalProductId && {
          GSI1PK: Keys.gsi1.pk(canonicalProductId),
          GSI1SK: Keys.gsi1.sk(weekId, storeInstanceId),
        }),
      };

      return { PutRequest: { Item: item } };
    });

    await docClient.send(new BatchWriteCommand({
      RequestItems: {
        [TABLE_NAME]: requests,
      },
    }));
  }
}

export async function getDealsForStoreWeek(
  storeInstanceId: string,
  weekId: string
): Promise<DealItem[]> {
  const result = await docClient.send(new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
    ExpressionAttributeValues: {
      ':pk': Keys.deal.pk(storeInstanceId, weekId),
      ':skPrefix': 'DEAL#',
    },
  }));

  return (result.Items || []) as DealItem[];
}

type DealUpdates = {
  canonicalProductId?: string | null; // null = clear it
  dept?: string;
};

export async function updateDeal(
  deal: DealItem,
  updates: DealUpdates,
  updatedBy: string
): Promise<DealItem> {
  if (updates.canonicalProductId === undefined && updates.dept === undefined) {
    return deal;
  }
  const now = new Date().toISOString();
  const sets: string[] = ['updatedAt = :now', 'updatedBy = :updatedBy'];
  const removes: string[] = [];
  const expressionAttributeValues: Record<string, unknown> = {
    ':now': now,
    ':updatedBy': updatedBy,
  };

  if (updates.canonicalProductId != null) {
    // GSI1 only indexes items that have both key attributes, and a deal that was
    // unmatched at scrape time has neither — so GSI1SK must be written here too.
    sets.push('canonicalProductId = :cpi', 'GSI1PK = :gsi1pk', 'GSI1SK = :gsi1sk');
    expressionAttributeValues[':cpi'] = updates.canonicalProductId;
    expressionAttributeValues[':gsi1pk'] = Keys.gsi1.pk(updates.canonicalProductId);
    expressionAttributeValues[':gsi1sk'] = Keys.gsi1.sk(deal.weekId, deal.storeInstanceId);
  } else if (updates.canonicalProductId === null) {
    removes.push('canonicalProductId', 'GSI1PK', 'GSI1SK');
  }

  if (updates.dept) {
    sets.push('dept = :dept');
    expressionAttributeValues[':dept'] = normalizeDept(updates.dept, deal.name);
  }

  const updateExpression = [
    `SET ${sets.join(', ')}`,
    removes.length ? `REMOVE ${removes.join(', ')}` : '',
  ].filter(Boolean).join(' ');

  const result = await docClient.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: {
      PK: deal.PK,
      SK: deal.SK,
    },
    UpdateExpression: updateExpression,
    ExpressionAttributeValues: expressionAttributeValues,
    ConditionExpression: 'attribute_exists(PK)',
    ReturnValues: 'ALL_NEW',
  }));
  return result.Attributes as DealItem;
}

export async function getDeal(dealId: string, instanceId: string, weekId: string): Promise<DealItem> {
  const result = await docClient.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: {
      PK: Keys.deal.pk(instanceId, weekId),
      SK: Keys.deal.sk(dealId)
    }
  }));
  return (result.Item as DealItem) || null;
}

// One-shot: add the missing GSI1SK to deals whose canonicalProductId was set by
// updateDeal before it wrote GSI1SK. Those deals have GSI1PK alone, so GSI1 never
// indexed them and they were missing from price history. Delete once run in prod.
export async function backfillDealGsi1Sk(dryRun: boolean): Promise<{
  dryRun: boolean;
  updated: number;
  skipped: number;
  deals: Pick<DealItem, 'storeInstanceId' | 'weekId' | 'dealId' | 'name' | 'canonicalProductId'>[];
}> {
  const deals: DealItem[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const result = await docClient.send(new ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: 'entityType = :et AND attribute_exists(GSI1PK) AND attribute_not_exists(GSI1SK)',
      ExpressionAttributeValues: { ':et': 'DEAL' },
      ExclusiveStartKey: lastKey,
    }));
    deals.push(...((result.Items || []) as DealItem[]));
    lastKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);

  let updated = 0;
  let skipped = 0;
  if (!dryRun) {
    for (const deal of deals) {
      try {
        await docClient.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { PK: deal.PK, SK: deal.SK },
          UpdateExpression: 'SET GSI1SK = :gsi1sk',
          ExpressionAttributeValues: { ':gsi1sk': Keys.gsi1.sk(deal.weekId, deal.storeInstanceId) },
          // Skip deals deleted or re-edited since the scan instead of upserting a stub item
          ConditionExpression: 'attribute_exists(GSI1PK) AND attribute_not_exists(GSI1SK)',
        }));
        updated++;
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
        skipped++;
      }
    }
  }

  return {
    dryRun,
    updated,
    skipped,
    deals: deals.map(({ storeInstanceId, weekId, dealId, name, canonicalProductId }) => ({
      storeInstanceId, weekId, dealId, name, canonicalProductId,
    })),
  };
}

// ===================
// Store Instances
// ===================
export async function getAllStores(): Promise<StoreInstanceItem[]> {
  const now = Date.now();
  if (storesCacheData !== null && now - storesCacheTime < STORES_CACHE_TTL_MS) {
    return storesCacheData;
  }

  // Stores are queried via scan rather than GSI2 because StoreInstanceItem has no
  // weekId attribute (the GSI2 sort key), so store items are not indexed in GSI2.
  // With ~5 stores this scan is negligible and is cached for 5 minutes.
  const items: StoreInstanceItem[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const result = await docClient.send(new ScanCommand({
      TableName: TABLE_NAME,
      FilterExpression: 'entityType = :et',
      ExpressionAttributeValues: { ':et': 'STORE_INSTANCE' },
      ExclusiveStartKey: lastKey,
    }));
    items.push(...((result.Items || []) as StoreInstanceItem[]));
    lastKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastKey);

  storesCacheData = items;
  storesCacheTime = Date.now();
  return storesCacheData;
}

export async function getAllCirculars(): Promise<CircularItem[]> {
  const now = Date.now();
  if (circularsCacheData !== null && now - circularsCacheTime < CIRCULARS_CACHE_TTL_MS) {
    return circularsCacheData;
  }

  const result = await docClient.send(new QueryCommand({
    TableName: TABLE_NAME,
    IndexName: 'GSI2',
    KeyConditionExpression: 'entityType = :et',
    ExpressionAttributeValues: { ':et': 'CIRCULAR' },
  }));

  circularsCacheData = (result.Items || []) as CircularItem[];
  circularsCacheTime = Date.now();
  return circularsCacheData;
}

export async function getStoreInstance(instanceId: string): Promise<StoreInstanceItem | null> {
  const result = await docClient.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: {
      PK: Keys.storeInstance.pk(instanceId),
      SK: Keys.storeInstance.sk(),
    },
  }));

  return (result.Item as StoreInstanceItem) || null;
}


export async function writeStoreInstance(
  identifiers: StoreIdentifiers,
  name: string,
  enabled: boolean = true,
  address?: StoreAddress,
  timezone: string = 'America/Denver'
): Promise<StoreInstanceItem> {
  const now = new Date().toISOString();
  const instanceId = generateStoreInstanceId(identifiers);

  const item: StoreInstanceItem = {
    PK: Keys.storeInstance.pk(instanceId),
    SK: Keys.storeInstance.sk(),
    entityType: 'STORE_INSTANCE',
    instanceId,
    storeType: identifiers.type,
    name,
    identifiers,
    enabled,
    ...(address && { address }),
    timezone,
    createdAt: now,
    updatedAt: now,
  };

  invalidateStoresCache();
  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: item,
  }));

  return item;
}

export async function updateStoreInstance(
  instanceId: string,
  updates: { name: string; address?: StoreAddress; timezone?: string }
): Promise<StoreInstanceItem | null> {
  const now = new Date().toISOString();

  const hasAddress = !!updates.address;
  const hasTimezone = !!updates.timezone;
  const setClauses = ['#name = :name', 'updatedAt = :now'];
  if (hasAddress) setClauses.push('address = :addr');
  if (hasTimezone) setClauses.push('#tz = :tz');
  const updateExpression =
    'SET ' + setClauses.join(', ') + (hasAddress ? '' : ' REMOVE address');

  const expressionAttributeValues: Record<string, unknown> = {
    ':name': updates.name,
    ':now': now,
    ...(hasAddress && { ':addr': updates.address }),
    ...(hasTimezone && { ':tz': updates.timezone }),
  };

  try {
    invalidateStoresCache();
    const result = await docClient.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: Keys.storeInstance.pk(instanceId),
        SK: Keys.storeInstance.sk(),
      },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: {
        '#name': 'name',
        ...(hasTimezone && { '#tz': 'timezone' }),
      },
      ExpressionAttributeValues: expressionAttributeValues,
      ConditionExpression: 'attribute_exists(PK)',
      ReturnValues: 'ALL_NEW',
    }));
    return result.Attributes as StoreInstanceItem;
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) {
      return null;
    }
    throw err;
  }
}

export async function getOrCreateStoreInstance(
  identifiers: StoreIdentifiers,
  name: string
): Promise<StoreInstanceItem> {
  const instanceId = generateStoreInstanceId(identifiers);
  const existing = await getStoreInstance(instanceId);

  if (existing) {
    return existing;
  }

  return writeStoreInstance(identifiers, name);
}

// Users
export async function getUser(userId: string): Promise<UserItem | null> {
  const result = await docClient.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: {
      PK: Keys.user.pk(userId),
      SK: Keys.user.sk(),
    },
  }));

  return (result.Item as UserItem) || null;
}

export async function createUser(userId: string, email: string, name?: string, onboarded?: boolean): Promise<UserItem> {
  const now = new Date().toISOString();

  const item: UserItem = {
    PK: Keys.user.pk(userId),
    SK: Keys.user.sk(),
    entityType: 'USER',
    userId,
    email,
    name,
    ...(onboarded !== undefined && { onboarded }),
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: item,
  }));

  return item;
}

export async function updateUserOnboarded(userId: string): Promise<void> {
  const now = new Date().toISOString();

  await docClient.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: {
      PK: Keys.user.pk(userId),
      SK: Keys.user.sk(),
    },
    UpdateExpression: 'SET onboarded = :onboarded, updatedAt = :now',
    ExpressionAttributeValues: {
      ':onboarded': true,
      ':now': now,
    },
  }));
}


// User Stores
export async function getUserStores(userId: string): Promise<UserStoreItem[]> {
  // Query for new format (STOREINSTANCE#)
  const result = await docClient.send(new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
    ExpressionAttributeValues: {
      ':pk': Keys.user.pk(userId),
      ':skPrefix': 'STOREINSTANCE#',
    },
  }));

  return (result.Items || []) as UserStoreItem[];
}

export async function addUserStore(userId: string, storeInstanceId: string): Promise<UserStoreItem> {
  const now = new Date().toISOString();

  const item: UserStoreItem = {
    PK: Keys.userStore.pk(userId),
    SK: Keys.userStore.sk(storeInstanceId),
    entityType: 'USER_STORE',
    userId,
    storeInstanceId,
    addedAt: now,
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: item,
  }));

  return item;
}

export async function removeUserStore(userId: string, storeInstanceId: string): Promise<void> {
  await docClient.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: {
      PK: Keys.userStore.pk(userId),
      SK: Keys.userStore.sk(storeInstanceId),
    },
  }));
}

export async function getDealsForUserStores(
  userId: string,
  weekId: string
): Promise<DealItem[]> {
  // 1. Get user's store instances
  const userStores = await getUserStores(userId);

  if (userStores.length === 0) {
    return [];
  }

  // 2. Query deals for each store instance (in parallel)
  const dealPromises = userStores.map((us) =>
    getDealsForStoreWeek(us.storeInstanceId, weekId)
  );

  const results = await Promise.all(dealPromises);

  // 3. Merge and return
  return results.flat();
}

// An entry in the active-circular response: either a resolved circular for the
// store's current week, or a null marker explaining why none was found.
export type ActiveCircularEntry =
  | { storeInstanceId: string; weekId: string; startDate: string; endDate: string; dealCount: number; circular?: undefined; reason?: undefined }
  | { storeInstanceId: string; circular: null; reason: 'not_yet_scraped' | 'store_not_found' };

// The circular a store is running today (store-local date), found by date range
// rather than by computing a weekId from the clock. Holiday ads break the Wed→Tue
// pattern: Thanksgiving 2026's ad ran Wed Nov 18 → Thu Nov 26 (stored as W47), so
// on Wed Nov 25 the live circular was still in last week's partition while W48
// already held a pre-scraped ad that didn't start until Fri Nov 27. If two
// circulars both cover today, the one that started most recently wins.
export async function findActiveCircular(
  storeInstanceId: string,
  timezone: string
): Promise<CircularItem | null> {
  return findCircularCovering(storeInstanceId, todayInStoreTz(timezone));
}

// The stored circular whose dates include `date` (store-local "YYYY-MM-DD"), or
// null. Same lookup as findActiveCircular, for a date other than today.
export async function findCircularCovering(
  storeInstanceId: string,
  date: string
): Promise<CircularItem | null> {
  const candidates = await Promise.all(
    candidateWeekIds(date).map((weekId) => getCircular(storeInstanceId, weekId))
  );
  const covering = candidates.filter(
    (c): c is CircularItem => c !== null && c.startDate <= date && date <= c.endDate
  );
  covering.sort((a, b) => b.startDate.localeCompare(a.startDate));
  return covering[0] ?? null;
}

// Resolve each of the user's stores to its currently-active circular (in the
// store's own timezone) and merge the deals. No global weekId: each store's
// circular is found by its own start/end dates, so it flips exactly when that
// store's local date leaves the old circular's range.
export async function getActiveDealsForUserStores(
  userId: string
): Promise<{ circulars: ActiveCircularEntry[]; deals: DealItem[] }> {
  const userStores = await getUserStores(userId);
  if (userStores.length === 0) {
    return { circulars: [], deals: [] };
  }

  const perStore = await Promise.all(
    userStores.map(async (us) => {
      const store = await getStoreInstance(us.storeInstanceId);
      if (!store) {
        return {
          entry: { storeInstanceId: us.storeInstanceId, circular: null, reason: 'store_not_found' } as ActiveCircularEntry,
          deals: [] as DealItem[],
        };
      }

      const circular = await findActiveCircular(us.storeInstanceId, store.timezone);
      if (!circular) {
        return {
          entry: { storeInstanceId: us.storeInstanceId, circular: null, reason: 'not_yet_scraped' } as ActiveCircularEntry,
          deals: [] as DealItem[],
        };
      }

      const deals = await getDealsForStoreWeek(us.storeInstanceId, circular.weekId);

      return {
        entry: {
          storeInstanceId: us.storeInstanceId,
          weekId: circular.weekId,
          startDate: circular.startDate,
          endDate: circular.endDate,
          dealCount: circular.dealCount,
        } as ActiveCircularEntry,
        deals,
      };
    })
  );

  return {
    circulars: perStore.map((p) => p.entry),
    deals: perStore.flatMap((p) => p.deals),
  };
}

// The weekIds of the circulars currently running across a user's stores (each
// resolved in its own timezone). Used to gate historical (?week=) access on /me/deals.
export async function getActiveWeekIds(userId: string): Promise<Set<string>> {
  const userStores = await getUserStores(userId);
  const weekIds = await Promise.all(
    userStores.map(async (us) => {
      const store = await getStoreInstance(us.storeInstanceId);
      if (!store) return null;
      const circular = await findActiveCircular(us.storeInstanceId, store.timezone);
      return circular?.weekId ?? null;
    })
  );
  return new Set(weekIds.filter((w): w is string => w !== null));
}

// Price History
export async function getPriceHistory(
  canonicalProductId: string,
  storeInstanceIds?: string[],
  limit?: number
): Promise<DealItem[]> {
  const result = await docClient.send(new QueryCommand({
    TableName: TABLE_NAME,
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk',
    ExpressionAttributeValues: {
      ':pk': Keys.gsi1.pk(canonicalProductId),
    },
    ScanIndexForward: false, // Most recent first
    ...(limit != null && { Limit: limit }),
  }));

  let items = (result.Items || []) as DealItem[];

  // Filter by store instances if specified
  if (storeInstanceIds && storeInstanceIds.length > 0) {
    items = items.filter((item) => storeInstanceIds.includes(item.storeInstanceId));
  }

  return items;
}

// Circular metadata
export async function getCircular(
  storeInstanceId: string,
  weekId: string
): Promise<CircularItem | null> {
  const result = await docClient.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: {
      PK: Keys.circular.pk(storeInstanceId, weekId),
      SK: Keys.circular.sk(),
    },
  }));
  return (result.Item as CircularItem) || null;
}

export async function writeCircular(
  storeInstanceId: string,
  weekId: string,
  circularId: string,
  startDate: string,
  endDate: string,
  dealCount: number
): Promise<void> {
  invalidateCircularsCache();
  const now = new Date().toISOString();

  const item: CircularItem = {
    PK: Keys.circular.pk(storeInstanceId, weekId),
    SK: Keys.circular.sk(),
    entityType: 'CIRCULAR',
    storeInstanceId,
    weekId,
    circularId,
    startDate,
    endDate,
    dealCount,
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: item,
  }));
}

// Delete circular and all deals for a store/week
export async function deleteCircularAndDeals(
  storeInstanceId: string,
  weekId: string
): Promise<{ deletedCount: number }> {
  const pk = Keys.circular.pk(storeInstanceId, weekId);

  // Query all items with this PK (circular metadata + all deals)
  const result = await docClient.send(new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: 'PK = :pk',
    ExpressionAttributeValues: {
      ':pk': pk,
    },
    ProjectionExpression: 'PK, SK',
  }));

  const items = result.Items || [];
  if (items.length === 0) {
    return { deletedCount: 0 };
  }

  // Batch delete (max 25 items per batch)
  const BATCH_SIZE = 25;
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = items.slice(i, i + BATCH_SIZE);
    const deleteRequests = batch.map((item) => ({
      DeleteRequest: {
        Key: { PK: item.PK, SK: item.SK },
      },
    }));

    await docClient.send(new BatchWriteCommand({
      RequestItems: {
        [TABLE_NAME]: deleteRequests,
      },
    }));
  }

  return { deletedCount: items.length };
}