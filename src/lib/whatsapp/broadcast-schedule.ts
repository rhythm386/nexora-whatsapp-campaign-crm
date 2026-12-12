import type { SupabaseClient } from '@supabase/supabase-js';

import {
  deliverBroadcast,
  finalizeBroadcastStatus,
} from '@/lib/whatsapp/broadcast-core';
import { DELIVERY_LOCK_STALE_MS } from '@/lib/whatsapp/broadcast-delivery-lease';
import {
  markBroadcastSending,
  planBroadcastResume,
  releaseBroadcastDelivery,
} from '@/lib/whatsapp/broadcast-resume';

/**
 * Validate an IANA time zone name (e.g. 'America/New_York', 'Asia/Tokyo', 'UTC').
 */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/**
 * Convert a wall-clock local date/time string (`YYYY-MM-DDTHH:mm` or
 * `YYYY-MM-DDTHH:mm:ss`) in `timeZone` to a UTC Date, then validate
 * that it is strictly in the future relative to `now`.
 */
export function parseScheduledDateTime(
  localDateTime: string,
  timeZone: string,
  now: Date = new Date(),
): { ok: true; utcIso: string; timeZone: string } | { ok: false; error: string } {
  if (!isValidTimeZone(timeZone)) {
    return { ok: false, error: `Invalid time zone: ${timeZone}` };
  }

  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    localDateTime.trim(),
  );
  if (!match) {
    return {
      ok: false,
      error: 'Scheduled date/time must be in YYYY-MM-DDTHH:mm format',
    };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? '0');

  // Initial UTC guess for the wall-clock components
  const guessMs = Date.UTC(year, month - 1, day, hour, minute, second);
  if (Number.isNaN(guessMs)) {
    return { ok: false, error: 'Invalid scheduled date/time' };
  }

  // Compute the offset of `timeZone` at `guessMs` using Intl.DateTimeFormat
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const partsToMs = (d: Date): number => {
    const parts = fmt.formatToParts(d);
    const get = (t: string) =>
      Number(parts.find((p) => p.type === t)?.value ?? '0');
    const h = get('hour') === 24 ? 0 : get('hour');
    return Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      h,
      get('minute'),
      get('second'),
    );
  };

  // Two-pass adjustment handles DST transitions accurately
  const offset1 = partsToMs(new Date(guessMs)) - guessMs;
  const pass1 = guessMs - offset1;
  const offset2 = partsToMs(new Date(pass1)) - pass1;
  const target = new Date(guessMs - offset2);

  if (target.getTime() <= now.getTime()) {
    return {
      ok: false,
      error: 'Scheduled time must be in the future',
    };
  }

  return { ok: true, utcIso: target.toISOString(), timeZone };
}

export interface ClaimedScheduledBroadcast {
  id: string;
  account_id: string;
}

/**
 * Atomically claim a due scheduled broadcast for execution, OR recover a
 * scheduled campaign whose prior worker crashed while holding a lock
 * older than `DELIVERY_LOCK_STALE_MS`.
 *
 * IMPORTANT:
 * - Never resets `status` back to `'scheduled'`.
 * - Recovery only delivers `'pending'` recipients via `planBroadcastResume`,
 *   preventing duplicate sends to already-sent/failed/ambiguous recipients.
 */
export async function claimScheduledBroadcast(
  db: SupabaseClient,
  broadcastId: string,
  now: Date = new Date(),
): Promise<ClaimedScheduledBroadcast | null> {
  const nowIso = now.toISOString();
  const staleCutoffIso = new Date(
    now.getTime() - DELIVERY_LOCK_STALE_MS,
  ).toISOString();

  // 1. Normal due scheduled claim: scheduled -> sending
  const { data: fresh, error: freshErr } = await db
    .from('broadcasts')
    .update({
      status: 'sending',
      started_at: nowIso,
      last_heartbeat_at: nowIso,
      delivery_locked_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', broadcastId)
    .eq('status', 'scheduled')
    .lte('scheduled_at', nowIso)
    .is('delivery_locked_at', null)
    .select('id, account_id')
    .maybeSingle();

  if (!freshErr && fresh) {
    return fresh as ClaimedScheduledBroadcast;
  }

  // 2. Continuable unlocked sending claim (>1,000-recipient batch continuation)
  const { data: cont, error: contErr } = await db
    .from('broadcasts')
    .update({
      delivery_locked_at: nowIso,
      last_heartbeat_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', broadcastId)
    .eq('status', 'sending')
    .not('scheduled_at', 'is', null)
    .is('delivery_locked_at', null)
    .select('id, account_id')
    .maybeSingle();

  if (!contErr && cont) {
    return cont as ClaimedScheduledBroadcast;
  }

  // 3. Stale-lock recovery: sending with expired delivery_locked_at
  const { data: stale, error: staleErr } = await db
    .from('broadcasts')
    .update({
      delivery_locked_at: nowIso,
      last_heartbeat_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', broadcastId)
    .eq('status', 'sending')
    .not('scheduled_at', 'is', null)
    .lt('delivery_locked_at', staleCutoffIso)
    .or(`delivery_lease_until.is.null,delivery_lease_until.lt.${nowIso}`)
    .select('id, account_id')
    .maybeSingle();

  if (staleErr || !stale) return null;
  return stale as ClaimedScheduledBroadcast;
}

export interface ScheduledExecutionOutcome {
  broadcastId: string;
  status: 'executed' | 'skipped' | 'failed';
  error?: string;
}

/**
 * Execute a single due scheduled broadcast server-side:
 *   1. Atomically claim (`scheduled` -> `sending` + `delivery_locked_at`).
 *   2. Plan pending recipients via `planBroadcastResume` (which re-checks
 *      explicit Marketing consent at execution time).
 *   3. Deliver via `deliverBroadcast` (which also re-checks consent).
 *   4. Release lock and finalize status.
 */
export async function executeScheduledBroadcast(
  db: SupabaseClient,
  broadcastId: string,
  now: Date = new Date(),
  deadlineMs?: number,
): Promise<ScheduledExecutionOutcome> {
  const claimed = await claimScheduledBroadcast(db, broadcastId, now);
  if (!claimed) {
    return { broadcastId, status: 'skipped' };
  }

  try {
    const { plan } = await planBroadcastResume(
      db,
      claimed.account_id,
      claimed.id,
      'pending',
    );
    await markBroadcastSending(db, claimed.id);
    await deliverBroadcast(db, plan, deadlineMs ? { deadlineMs } : undefined);
    return { broadcastId: claimed.id, status: 'executed' };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error(
      `[broadcast-schedule] execution failed for ${claimed.id}:`,
      message,
    );
    await finalizeBroadcastStatus(db, claimed.id).catch(() => {});
    return { broadcastId: claimed.id, status: 'failed', error: message };
  } finally {
    await releaseBroadcastDelivery(db, claimed.id).catch(() => {});
  }
}
