import {
  SchedulerClient,
  CreateScheduleCommand,
  FlexibleTimeWindowMode,
  ActionAfterCompletion,
} from '@aws-sdk/client-scheduler';
import { todayInStoreTz } from '../types/database';

/** Payload of a one-time schedule that invokes the preview-scrape worker. */
export interface WorkerEvent {
  instanceId: string;
  /** 0 or absent: the planner's weekly run. n: the nth daily retry after it. */
  retry?: number;
}

// Lazy-initialized so dryRun callers in local dev don't need AWS creds resolved.
let _schedulerClient: SchedulerClient | null = null;
function getSchedulerClient(): SchedulerClient {
  if (!_schedulerClient) _schedulerClient = new SchedulerClient({});
  return _schedulerClient;
}

/** Local-time hours between which worker runs are scheduled. Read per call so tests can override. */
export function scheduleWindow(): { startHour: number; endHour: number } {
  return {
    startHour: Number(process.env.SCHEDULE_WINDOW_START_HOUR ?? '12'),
    endHour: Number(process.env.SCHEDULE_WINDOW_END_HOUR ?? '23'),
  };
}

/**
 * Create a self-deleting one-time schedule that invokes the worker. Returns
 * false if a schedule with this name already exists (idempotent re-run).
 */
export async function createWorkerSchedule(opts: {
  name: string;
  fireAtUtc: Date;
  event: WorkerEvent;
  workerArn: string;
  invokeRoleArn: string;
}): Promise<boolean> {
  try {
    await getSchedulerClient().send(new CreateScheduleCommand({
      Name: opts.name,
      GroupName: process.env.SCHEDULE_GROUP_NAME ?? 'preview-scrape',
      FlexibleTimeWindow: { Mode: FlexibleTimeWindowMode.OFF },
      // "at(YYYY-MM-DDTHH:MM:SS)" without milliseconds, in UTC.
      ScheduleExpression: `at(${opts.fireAtUtc.toISOString().split('.')[0]})`,
      Target: {
        Arn: opts.workerArn,
        RoleArn: opts.invokeRoleArn,
        Input: JSON.stringify(opts.event),
      },
      ActionAfterCompletion: ActionAfterCompletion.DELETE,
    }));
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === 'ConflictException') return false;
    throw err;
  }
}

/**
 * Build a schedule name that's deterministic per (kind, store, day) so
 * scheduling the same thing twice collides cleanly via ConflictException.
 * EventBridge schedule names must match [0-9A-Za-z_.-]+, so we strip the colon
 * in the store instance id ("kingsoopers:abc" → "kingsoopers-abc").
 */
export function workerScheduleName(kind: 'preview' | 'retry', instanceId: string, day: string): string {
  const safeId = instanceId.replace(/[^a-zA-Z0-9_.-]/g, '-');
  return `${kind}-${safeId}-${day}`;
}

const TUESDAY = 2;

/** "YYYY-MM-DD" plus n calendar days. */
export function addDays(date: string, n: number): string {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * The next planner run strictly after `date`. Must match the planner's weekly
 * cron in infrastructure/lib/app-stack.ts (Tuesday).
 */
export function nextPlannerDate(date: string): string {
  const dayOfWeek = new Date(date + 'T12:00:00Z').getUTCDay();
  return addDays(date, (TUESDAY - dayOfWeek + 7) % 7 || 7);
}

/**
 * Pick a uniformly random UTC instant in [startHour, endHour] on `localDate`
 * (default: today in the given IANA timezone), clamped to be at least
 * `now + 60s`. Returns null if the window has already passed.
 */
export function pickRandomFireTime(
  timezone: string,
  startHour: number,
  endHour: number,
  now: Date = new Date(),
  localDate: string = todayInStoreTz(timezone, now),
): Date | null {
  const startUtc = localHourToUtc(localDate, startHour, timezone);
  const endUtc = localHourToUtc(localDate, endHour, timezone);

  const earliest = new Date(Math.max(now.getTime() + 60_000, startUtc.getTime()));
  if (earliest.getTime() >= endUtc.getTime()) return null;

  const spanMs = endUtc.getTime() - earliest.getTime();
  return new Date(earliest.getTime() + Math.floor(Math.random() * spanMs));
}

/**
 * Convert "YYYY-MM-DDTHH:00:00 in <timezone>" to the equivalent UTC Date.
 *
 * Strategy: take the wall-clock as if it were UTC (candidate), then ask what
 * wall-clock that UTC instant *actually* shows in the target timezone; the
 * difference is the tz offset at that instant, which we add back.
 *
 * DST transitions inside our 9–23 window don't happen in the US (DST shifts at
 * 02:00), so a single-pass correction is exact for this use case.
 */
function localHourToUtc(yyyymmdd: string, hour: number, timezone: string): Date {
  const hh = String(hour).padStart(2, '0');
  const candidate = new Date(`${yyyymmdd}T${hh}:00:00Z`);

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(candidate);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  // "2-digit" hour can produce "24" for midnight on some ICU versions; normalize.
  const h = get('hour') === '24' ? '00' : get('hour');
  const wallInTz = new Date(`${get('year')}-${get('month')}-${get('day')}T${h}:${get('minute')}:${get('second')}Z`);

  const offsetMs = candidate.getTime() - wallInTz.getTime();
  return new Date(candidate.getTime() + offsetMs);
}
