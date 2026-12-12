import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { DELIVERY_LOCK_STALE_MS } from '@/lib/whatsapp/broadcast-delivery-lease';
import { executeScheduledBroadcast } from '@/lib/whatsapp/broadcast-schedule';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const CRON_BATCH_LIMIT = 5;
const DEFAULT_CRON_BUDGET_MS = 240_000;

function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

function authorizeCronRequest(request: Request): 'ok' | 'unconfigured' | 'unauthorized' {
  const vercelSecret = process.env.CRON_SECRET?.trim() || '';
  const automationSecret = process.env.AUTOMATION_CRON_SECRET?.trim() || '';

  if (!vercelSecret && !automationSecret) {
    return 'unconfigured';
  }

  const authHeader = request.headers.get('authorization') ?? '';
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice('Bearer '.length).trim()
    : '';
  const customHeader = request.headers.get('x-cron-secret')?.trim() ?? '';

  if (vercelSecret && bearerToken && safeEqual(bearerToken, vercelSecret)) {
    return 'ok';
  }
  if (
    automationSecret &&
    customHeader &&
    safeEqual(customHeader, automationSecret)
  ) {
    return 'ok';
  }
  if (automationSecret && bearerToken && safeEqual(bearerToken, automationSecret)) {
    return 'ok';
  }

  return 'unauthorized';
}

function resolveCronBudgetMs(): number {
  const raw = Number(process.env.CRON_EXECUTION_BUDGET_MS);
  if (Number.isFinite(raw) && raw >= 5_000 && raw <= 290_000) {
    return Math.floor(raw);
  }
  return DEFAULT_CRON_BUDGET_MS;
}

/**
 * GET /api/whatsapp/broadcast/cron
 *
 * Vercel Cron endpoint for due WhatsApp campaigns, multi-batch
 * continuation, and stale-lock crash recovery.
 *
 * Auth:
 *   - Vercel Cron: `Authorization: Bearer <CRON_SECRET>`
 *   - Legacy/Manual: `x-cron-secret: <AUTOMATION_CRON_SECRET>`
 */
export async function GET(request: Request) {
  const auth = authorizeCronRequest(request);
  if (auth === 'unconfigured') {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 });
  }
  if (auth === 'unauthorized') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const admin = supabaseAdmin();
  const now = new Date();
  const nowIso = now.toISOString();
  const staleCutoffIso = new Date(
    now.getTime() - DELIVERY_LOCK_STALE_MS,
  ).toISOString();
  const deadlineMs = now.getTime() + resolveCronBudgetMs();

  const [dueRes, contRes, staleRes] = await Promise.all([
    admin
      .from('broadcasts')
      .select('id')
      .eq('status', 'scheduled')
      .lte('scheduled_at', nowIso)
      .is('delivery_locked_at', null)
      .order('scheduled_at', { ascending: true })
      .limit(CRON_BATCH_LIMIT),
    admin
      .from('broadcasts')
      .select('id')
      .eq('status', 'sending')
      .not('scheduled_at', 'is', null)
      .is('delivery_locked_at', null)
      .order('updated_at', { ascending: true })
      .limit(CRON_BATCH_LIMIT),
    admin
      .from('broadcasts')
      .select('id')
      .eq('status', 'sending')
      .not('scheduled_at', 'is', null)
      .lt('delivery_locked_at', staleCutoffIso)
      .order('delivery_locked_at', { ascending: true })
      .limit(CRON_BATCH_LIMIT),
  ]);

  if (dueRes.error) {
    console.error('[broadcast-cron] due query failed:', dueRes.error.message);
    return NextResponse.json({ error: dueRes.error.message }, { status: 500 });
  }
  if (contRes.error) {
    console.error('[broadcast-cron] continuable query failed:', contRes.error.message);
    return NextResponse.json({ error: contRes.error.message }, { status: 500 });
  }
  if (staleRes.error) {
    console.error(
      '[broadcast-cron] stale-lock query failed:',
      staleRes.error.message,
    );
    return NextResponse.json({ error: staleRes.error.message }, { status: 500 });
  }

  const candidateIds = Array.from(
    new Set([
      ...(dueRes.data ?? []).map((r) => r.id as string),
      ...(contRes.data ?? []).map((r) => r.id as string),
      ...(staleRes.data ?? []).map((r) => r.id as string),
    ]),
  ).slice(0, CRON_BATCH_LIMIT);

  const results = [];
  for (const id of candidateIds) {
    if (Date.now() >= deadlineMs) {
      break;
    }
    const outcome = await executeScheduledBroadcast(admin, id, now, deadlineMs);
    if (outcome.status === 'failed') {
      console.error(
        `[broadcast-cron] campaign ${id} execution failed:`,
        outcome.error,
      );
    }
    results.push(outcome);
  }

  return NextResponse.json({
    ok: true,
    checked_at: nowIso,
    processed: results.length,
    stopped_on_budget: Date.now() >= deadlineMs,
    results,
  });
}
