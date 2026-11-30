import type { Handler } from 'aws-lambda';
import { logger } from '../logger';
import { getAllStores } from '../db/client';
import { createWorkerSchedule, pickRandomFireTime, scheduleWindow, workerScheduleName } from './workerSchedule';

export { pickRandomFireTime };

export interface PlannerOptions {
  dryRun?: boolean;
}

export interface ScheduledEntry {
  instanceId: string;
  fireAtUtc: string;
  scheduleName: string;
  created: boolean;          // false when dryRun, or when ConflictException (already existed)
}

export interface SkippedEntry {
  instanceId: string;
  reason: 'disabled' | 'sprouts' | 'window_passed' | 'create_failed';
  message?: string;
}

export interface PlannerReport {
  dryRun: boolean;
  scheduled: ScheduledEntry[];
  skipped: SkippedEntry[];
}

/**
 * Fan out per-store one-time EventBridge schedules across a random window in
 * each store's local timezone. Idempotent on re-run via deterministic schedule
 * names (ConflictException = skip silently). In dryRun mode, computes the plan
 * but creates nothing — used by the admin route for local-dev verification.
 */
export async function runPlanner(opts: PlannerOptions = {}): Promise<PlannerReport> {
  const dryRun = opts.dryRun ?? false;

  // Read env vars per-call so tests can override; cheap.
  const WORKER_ARN = process.env.WORKER_FUNCTION_ARN;
  const INVOKE_ROLE = process.env.SCHEDULER_INVOKE_ROLE_ARN;
  const { startHour, endHour } = scheduleWindow();

  if (!dryRun) {
    if (!WORKER_ARN) throw new Error('WORKER_FUNCTION_ARN env var is required');
    if (!INVOKE_ROLE) throw new Error('SCHEDULER_INVOKE_ROLE_ARN env var is required');
  }

  const allStores = await getAllStores();
  const scheduled: ScheduledEntry[] = [];
  const skipped: SkippedEntry[] = [];

  for (const store of allStores) {
    if (!store.enabled) {
      skipped.push({ instanceId: store.instanceId, reason: 'disabled' });
      continue;
    }
    if (store.identifiers.type === 'sprouts') {
      skipped.push({ instanceId: store.instanceId, reason: 'sprouts' });
      continue;
    }

    const fireAtUtc = pickRandomFireTime(store.timezone, startHour, endHour);
    if (!fireAtUtc) {
      skipped.push({ instanceId: store.instanceId, reason: 'window_passed' });
      logger.info({ instanceId: store.instanceId }, 'planner: window already passed today; skipping');
      continue;
    }

    const scheduleName = workerScheduleName('preview', store.instanceId, fireAtUtc.toISOString().slice(0, 10));

    if (dryRun) {
      scheduled.push({ instanceId: store.instanceId, fireAtUtc: fireAtUtc.toISOString(), scheduleName, created: false });
      logger.info({ instanceId: store.instanceId, fireAt: fireAtUtc.toISOString(), scheduleName, dryRun: true }, 'planner: would schedule');
      continue;
    }

    try {
      const created = await createWorkerSchedule({
        name: scheduleName,
        fireAtUtc,
        event: { instanceId: store.instanceId },
        workerArn: WORKER_ARN!,
        invokeRoleArn: INVOKE_ROLE!,
      });
      scheduled.push({ instanceId: store.instanceId, fireAtUtc: fireAtUtc.toISOString(), scheduleName, created });
      if (created) {
        logger.info({ instanceId: store.instanceId, fireAt: fireAtUtc.toISOString(), scheduleName }, 'planner: scheduled');
      } else {
        // Idempotent re-run on the same day — already created.
        logger.info({ scheduleName }, 'planner: schedule already exists; skipping create');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      skipped.push({ instanceId: store.instanceId, reason: 'create_failed', message });
      logger.error({ instanceId: store.instanceId, err: message }, 'planner: failed to create schedule');
    }
  }

  return { dryRun, scheduled, skipped };
}

export const handler: Handler<unknown, PlannerReport> = async () => {
  return runPlanner({ dryRun: false });
};
