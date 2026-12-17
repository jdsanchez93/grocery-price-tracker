import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db/client', () => ({
  getStoreInstance: vi.fn(),
  getCircular: vi.fn(),
  findCircularCovering: vi.fn(),
}));

// Keep the real ad pickers; mock only the network calls and the full scrape.
vi.mock('../../src/scraper/kingsoopers', async () => {
  const actual = await vi.importActual<typeof import('../../src/scraper/kingsoopers')>('../../src/scraper/kingsoopers');
  return { ...actual, fetchCircularsList: vi.fn(), fetchAndPersistWeeklyDeals: vi.fn() };
});

vi.mock('../../src/scraper/safeway', async () => {
  const actual = await vi.importActual<typeof import('../../src/scraper/safeway')>('../../src/scraper/safeway');
  return { ...actual, fetchPublications: vi.fn(), fetchAndPersistWeeklyDeals: vi.fn() };
});

const { mockSchedulerSend } = vi.hoisted(() => ({ mockSchedulerSend: vi.fn() }));

vi.mock('@aws-sdk/client-scheduler', () => ({
  SchedulerClient: vi.fn(() => ({ send: mockSchedulerSend })),
  CreateScheduleCommand: vi.fn((input: unknown) => ({ input })),
  FlexibleTimeWindowMode: { OFF: 'OFF' },
  ActionAfterCompletion: { DELETE: 'DELETE' },
}));

import { runWorker, handler } from '../../src/jobs/previewScrapeWorker';
import { findCircularCovering, getCircular, getStoreInstance } from '../../src/db/client';
import {
  fetchAndPersistWeeklyDeals as ksFetchAndPersist,
  fetchCircularsList,
  NoCircularError,
} from '../../src/scraper/kingsoopers';
import {
  fetchAndPersistWeeklyDeals as sfwFetchAndPersist,
  fetchPublications,
} from '../../src/scraper/safeway';
import { UpstreamRefusedError } from '../../src/scraper/errors';
import { logger } from '../../src/logger';

const WORKER_ARN = 'arn:aws:lambda:us-east-1:111111111111:function:worker';

const KS_STORE = {
  PK: 'STOREINSTANCE#kingsoopers:abc',
  SK: 'METADATA',
  entityType: 'STORE_INSTANCE',
  instanceId: 'kingsoopers:abc',
  storeType: 'kingsoopers',
  name: 'King Soopers Test',
  identifiers: { type: 'kingsoopers', storeId: '12345', facilityId: '67890' },
  enabled: true,
  timezone: 'America/Denver',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
} as any;

const SFW_STORE = {
  PK: 'STOREINSTANCE#safeway:xyz',
  SK: 'METADATA',
  entityType: 'STORE_INSTANCE',
  instanceId: 'safeway:xyz',
  storeType: 'safeway',
  name: 'Safeway Test',
  identifiers: { type: 'safeway', storeId: '3836', postalCode: '80230' },
  enabled: true,
  timezone: 'America/Denver',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
} as any;

// Thanksgiving 2026: holiday ad Wed Nov 18 → Thu Nov 26 (W47), then Fri Nov 27 →
// Tue Dec 1 (W48), which Safeway hadn't published on Tue Nov 24.
const TUE_NOV_24 = new Date('2026-11-24T21:00:00Z'); // 14:00 MST
const WED_NOV_25 = new Date('2026-11-25T21:00:00Z');
const FRI_NOV_27 = new Date('2026-11-27T21:00:00Z');
const MON_NOV_30 = new Date('2026-11-30T21:00:00Z');

function flippPub(id: number, validFrom: string, validTo: string) {
  return { id, external_display_name: '', name: 'Weekly Ad - Safeway - Denver', flyer_type_id: 10457, valid_from: validFrom, valid_to: validTo, storefront_id: 1 };
}
const SFW_HOLIDAY = flippPub(100, '2026-11-18T00:00:00-05:00', '2026-11-26T23:59:59-05:00');
const SFW_POST = flippPub(200, '2026-11-27T00:00:00-05:00', '2026-12-01T23:59:59-05:00');

function mockFlipp(...publications: ReturnType<typeof flippPub>[]) {
  vi.mocked(fetchPublications).mockResolvedValue({ weeklyAdPublicationId: null, publications });
}

function mockStored(byWeek: Record<string, string>) {
  vi.mocked(getCircular).mockImplementation(async (_id, weekId) =>
    (byWeek[weekId] ? { weekId, circularId: byWeek[weekId] } : null) as any);
}

function persisted(weekId: string) {
  return {
    deals: [{ name: 'a' }, { name: 'b' }] as any,
    persisted: true,
    alreadyScraped: false,
    circularId: '200',
    circularDates: { startDate: '2026-11-27', endDate: '2026-12-01' },
    weekId,
  };
}

/** The single CreateSchedule input sent, flattened for assertions. */
function sentSchedule() {
  expect(mockSchedulerSend).toHaveBeenCalledTimes(1);
  const input = mockSchedulerSend.mock.calls[0][0].input;
  return { ...input, event: JSON.parse(input.Target.Input), fireAt: new Date(input.ScheduleExpression.slice(3, -1) + 'Z') };
}

const run = (instanceId: string, retry?: number) => runWorker({ instanceId, retry }, WORKER_ARN);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(TUE_NOV_24);
  vi.mocked(getStoreInstance).mockReset();
  vi.mocked(getCircular).mockReset().mockResolvedValue(null);
  vi.mocked(findCircularCovering).mockReset().mockResolvedValue(null);
  vi.mocked(ksFetchAndPersist).mockReset();
  vi.mocked(fetchCircularsList).mockReset();
  vi.mocked(sfwFetchAndPersist).mockReset();
  vi.mocked(fetchPublications).mockReset();
  mockSchedulerSend.mockReset().mockResolvedValue({});
  process.env.SCHEDULER_INVOKE_ROLE_ARN = 'arn:aws:iam::111111111111:role/SchedulerInvokeRole';
  process.env.SCHEDULE_GROUP_NAME = 'preview-scrape';
  process.env.SCHEDULE_WINDOW_START_HOUR = '12';
  process.env.SCHEDULE_WINDOW_END_HOUR = '23';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('runWorker — weekly preview run', () => {
  it('returns store_not_found and exits cleanly when the store does not exist', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue(null);
    const out = await run('kingsoopers:missing');
    expect(out).toEqual({ result: 'store_not_found' });
    expect(ksFetchAndPersist).not.toHaveBeenCalled();
  });

  it('calls Kroger fetchAndPersistWeeklyDeals with preview: true', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue(KS_STORE);
    vi.mocked(ksFetchAndPersist).mockResolvedValue({
      deals: [{ name: 'a' }] as any,
      persisted: true,
      alreadyScraped: false,
      circularId: 'circ-1',
      circularDates: { startDate: '2026-05-20', endDate: '2026-05-26' },
      weekId: '2026-W21',
    });

    const out = await run('kingsoopers:abc');

    expect(ksFetchAndPersist).toHaveBeenCalledWith(
      KS_STORE.identifiers,
      KS_STORE.instanceId,
      { preview: true },
    );
    expect(out).toMatchObject({ result: 'scraped', weekId: '2026-W21', alreadyScraped: false, dealCount: 1 });
    // A normal week adds no list request and no retry.
    expect(fetchCircularsList).not.toHaveBeenCalled();
    expect(mockSchedulerSend).not.toHaveBeenCalled();
  });

  it('returns no_preview_available on NoCircularError from Kroger', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue(KS_STORE);
    vi.mocked(ksFetchAndPersist).mockRejectedValue(new NoCircularError('No preview weekly ad circular found'));

    const out = await run('kingsoopers:abc');
    expect(out).toEqual({ result: 'no_preview_available', retryAt: expect.any(String) });
  });

  it('rethrows non-NoCircularError exceptions from Kroger', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue(KS_STORE);
    vi.mocked(ksFetchAndPersist).mockRejectedValue(new Error('upstream 500'));

    await expect(run('kingsoopers:abc')).rejects.toThrow('upstream 500');
  });

  it('calls Safeway fetchAndPersistWeeklyDeals with preview: true and store timezone', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue(SFW_STORE);
    vi.mocked(sfwFetchAndPersist).mockResolvedValue({
      deals: [{}, {}] as any,
      persisted: true,
      alreadyScraped: false,
      circularId: 'preview',
      circularDates: { startDate: '2026-05-20', endDate: '2026-05-26' },
      weekId: '2026-W21',
    });

    const out = await run('safeway:xyz');

    expect(sfwFetchAndPersist).toHaveBeenCalledWith(
      SFW_STORE.identifiers,
      SFW_STORE.instanceId,
      SFW_STORE.timezone,
      { preview: true },
    );
    expect(out).toMatchObject({ result: 'scraped', weekId: '2026-W21', alreadyScraped: false, dealCount: 2 });
  });

  it('returns no_preview_available on NoCircularError from Safeway', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue(SFW_STORE);
    vi.mocked(sfwFetchAndPersist).mockRejectedValue(new NoCircularError('No preview weekly ad circular found'));

    const out = await run('safeway:xyz');
    expect(out).toEqual({ result: 'no_preview_available', retryAt: expect.any(String) });
  });

  it('rethrows non-NoCircularError exceptions from Safeway', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue(SFW_STORE);
    vi.mocked(sfwFetchAndPersist).mockRejectedValue(new Error('flipp 503'));

    await expect(run('safeway:xyz')).rejects.toThrow('flipp 503');
  });

  it('returns not_implemented for sprouts stores', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue({
      ...SFW_STORE,
      storeType: 'sprouts',
      identifiers: { type: 'sprouts', storeId: '999' },
    });

    const out = await run('sprouts:999');
    expect(out).toEqual({ result: 'not_implemented' });
  });

  it('skips a store disabled since it was scheduled', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue({ ...SFW_STORE, enabled: false });

    expect(await run('safeway:xyz')).toEqual({ result: 'disabled' });
    expect(sfwFetchAndPersist).not.toHaveBeenCalled();
  });
});

describe('runWorker — scheduling a retry', () => {
  beforeEach(() => {
    vi.mocked(getStoreInstance).mockResolvedValue(SFW_STORE);
    vi.mocked(sfwFetchAndPersist).mockRejectedValue(new NoCircularError('No preview weekly ad circular found'));
  });

  it('schedules one retry for tomorrow, inside the planner window, invoking itself', async () => {
    const out = await run('safeway:xyz');

    const sent = sentSchedule();
    expect(sent).toMatchObject({
      Name: 'retry-safeway-xyz-2026-11-25',
      GroupName: 'preview-scrape',
      ActionAfterCompletion: 'DELETE',
      Target: { Arn: WORKER_ARN, RoleArn: 'arn:aws:iam::111111111111:role/SchedulerInvokeRole' },
      event: { instanceId: 'safeway:xyz', retry: 1 },
    });
    // Wed Nov 25 12:00–23:00 MST.
    expect(sent.fireAt.getTime()).toBeGreaterThanOrEqual(Date.parse('2026-11-25T19:00:00Z'));
    expect(sent.fireAt.getTime()).toBeLessThanOrEqual(Date.parse('2026-11-26T06:00:00Z'));
    expect(out).toMatchObject({ result: 'no_preview_available', retryAt: expect.stringMatching(/^2026-11-2[56]T/) });
  });

  it('names the retry by store-local day, so it stays one per day across UTC midnight', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99); // ~22:53 MST = next UTC day
    await run('safeway:xyz');

    expect(sentSchedule().fireAt.toISOString().slice(0, 10)).toBe('2026-11-26');
    expect(sentSchedule().Name).toBe('retry-safeway-xyz-2026-11-25');
  });

  it('treats an existing retry schedule as success', async () => {
    mockSchedulerSend.mockRejectedValue(Object.assign(new Error('exists'), { name: 'ConflictException' }));
    expect(await run('safeway:xyz')).toMatchObject({ result: 'no_preview_available' });
  });

  it('schedules nothing when stored ads already reach the next planner run', async () => {
    vi.mocked(findCircularCovering).mockResolvedValue({ circularId: 'two-week-ad' } as any);

    expect(await run('safeway:xyz')).toEqual({ result: 'no_preview_available', retryAt: null });
    expect(findCircularCovering).toHaveBeenCalledWith('safeway:xyz', '2026-12-01');
    expect(mockSchedulerSend).not.toHaveBeenCalled();
  });

  it('stops on Monday: the planner runs the next day', async () => {
    vi.setSystemTime(MON_NOV_30);
    mockFlipp(SFW_HOLIDAY);

    expect(await run('safeway:xyz', 6)).toEqual({ result: 'no_preview_available', retryAt: null });
    expect(mockSchedulerSend).not.toHaveBeenCalled();
  });

  it('runs at most six retries after a Tuesday miss', async () => {
    mockFlipp(); // never published
    vi.mocked(sfwFetchAndPersist).mockRejectedValue(new NoCircularError('none'));

    let retry = 0;
    let pending = true;
    while (pending && retry < 20) {
      mockSchedulerSend.mockClear();
      await run('safeway:xyz', retry);
      pending = mockSchedulerSend.mock.calls.length > 0;
      if (pending) {
        const { event, fireAt } = sentSchedule();
        expect(event.retry).toBe(retry + 1);
        retry = event.retry;
        vi.setSystemTime(fireAt);
      }
    }

    expect(retry).toBe(6);
    expect(fetchPublications).toHaveBeenCalledTimes(6);
  });

  it('fails loudly when the retry cannot be scheduled', async () => {
    mockSchedulerSend.mockRejectedValue(new Error('AccessDenied'));
    await expect(run('safeway:xyz')).rejects.toThrow('AccessDenied');
  });

  it('the handler passes its own ARN as the retry target', async () => {
    await handler({ instanceId: 'safeway:xyz' }, { invokedFunctionArn: 'arn:self' } as any, () => {});
    expect(sentSchedule().Target.Arn).toBe('arn:self');
  });
});

describe('runWorker — failures', () => {
  it('a refusal is logged as an error, thrown, and never retried', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue(KS_STORE);
    vi.mocked(ksFetchAndPersist).mockRejectedValue(new UpstreamRefusedError('refused', 403));
    const error = vi.spyOn(logger, 'error');

    await expect(run('kingsoopers:abc')).rejects.toThrow('refused');

    expect(mockSchedulerSend).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'kingsoopers:abc', status: 403 }),
      'upstream refused the request; not retrying',
    );
  });

  it('a refusal during a retry ends the chain', async () => {
    vi.setSystemTime(WED_NOV_25);
    vi.mocked(getStoreInstance).mockResolvedValue(KS_STORE);
    vi.mocked(fetchCircularsList).mockRejectedValue(new UpstreamRefusedError('slow down', 429));

    await expect(run('kingsoopers:abc', 1)).rejects.toThrow('slow down');
    expect(mockSchedulerSend).not.toHaveBeenCalled();
    expect(ksFetchAndPersist).not.toHaveBeenCalled();
  });

  it('any other error gets one retry tomorrow and still throws', async () => {
    vi.mocked(getStoreInstance).mockResolvedValue(KS_STORE);
    vi.mocked(ksFetchAndPersist).mockRejectedValue(new Error('Scraper worker error: 500'));

    await expect(run('kingsoopers:abc')).rejects.toThrow('Scraper worker error: 500');
    expect(sentSchedule().event).toEqual({ instanceId: 'kingsoopers:abc', retry: 1 });
  });
});

describe('runWorker — retry', () => {
  beforeEach(() => {
    vi.setSystemTime(WED_NOV_25);
    vi.mocked(getStoreInstance).mockResolvedValue(SFW_STORE);
    mockStored({ '2026-W47': '100' });
  });

  it('makes no upstream request when the ad was stored in the meantime', async () => {
    vi.mocked(findCircularCovering).mockResolvedValue({ circularId: '200' } as any);

    expect(await run('safeway:xyz', 1)).toEqual({ result: 'already_covered' });
    expect(fetchPublications).not.toHaveBeenCalled();
    expect(mockSchedulerSend).not.toHaveBeenCalled();
  });

  it('still unpublished: one list request, no scrape, next retry scheduled', async () => {
    mockFlipp(SFW_HOLIDAY);

    expect(await run('safeway:xyz', 1)).toMatchObject({ result: 'no_preview_available', retryAt: expect.any(String) });
    expect(fetchPublications).toHaveBeenCalledTimes(1);
    expect(sfwFetchAndPersist).not.toHaveBeenCalled();
    expect(sentSchedule().event).toEqual({ instanceId: 'safeway:xyz', retry: 2 });
  });

  it('published before its start day: scrapes the upcoming ad and stops', async () => {
    mockFlipp(SFW_HOLIDAY, SFW_POST);
    vi.mocked(sfwFetchAndPersist).mockResolvedValue(persisted('2026-W48'));

    expect(await run('safeway:xyz', 1)).toMatchObject({ result: 'scraped', weekId: '2026-W48', dealCount: 2 });
    expect(sfwFetchAndPersist).toHaveBeenCalledWith(SFW_STORE.identifiers, 'safeway:xyz', 'America/Denver', { preview: true });
    expect(mockSchedulerSend).not.toHaveBeenCalled();
  });

  it('published on its start day: scrapes it as the live ad', async () => {
    vi.setSystemTime(FRI_NOV_27);
    mockFlipp(SFW_HOLIDAY, SFW_POST);
    vi.mocked(sfwFetchAndPersist).mockResolvedValue(persisted('2026-W48'));

    expect(await run('safeway:xyz', 3)).toMatchObject({ result: 'scraped', weekId: '2026-W48' });
    expect(sfwFetchAndPersist).toHaveBeenCalledTimes(1);
    expect(sfwFetchAndPersist).toHaveBeenCalledWith(SFW_STORE.identifiers, 'safeway:xyz', 'America/Denver', { preview: false });
  });

  it('Kroger: passes the missing ad\'s own preview flag, even after it starts', async () => {
    vi.setSystemTime(FRI_NOV_27);
    vi.mocked(getStoreInstance).mockResolvedValue(KS_STORE);
    vi.mocked(fetchCircularsList).mockResolvedValue([
      { circularId: 'old', previewCircular: false, startDate: '2026-11-18T07:00:00Z', endDate: '2026-11-27T06:59:59Z', timezone: 'America/Denver' },
      { circularId: 'new', previewCircular: true, startDate: '2026-11-27T07:00:00Z', endDate: '2026-12-02T06:59:59Z', timezone: 'America/Denver' },
    ]);
    vi.mocked(ksFetchAndPersist).mockResolvedValue(persisted('2026-W48'));

    expect(await run('kingsoopers:abc', 3)).toMatchObject({ result: 'scraped' });
    expect(ksFetchAndPersist).toHaveBeenCalledWith(KS_STORE.identifiers, 'kingsoopers:abc', { preview: true });
  });

  it('partition holds a different circular: writes nothing and stops', async () => {
    mockFlipp(SFW_HOLIDAY, SFW_POST);
    mockStored({ '2026-W47': '100', '2026-W48': 'other' });

    expect(await run('safeway:xyz', 1)).toEqual({
      result: 'partition_conflict', weekId: '2026-W48', circularId: '200', storedCircularId: 'other',
    });
    expect(sfwFetchAndPersist).not.toHaveBeenCalled();
    expect(mockSchedulerSend).not.toHaveBeenCalled();
  });
});
