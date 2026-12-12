import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

const sendTemplateMessageMock = vi.fn();
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/whatsapp/meta-api')>();
  return {
    ...actual,
    sendTemplateMessage: (...args: unknown[]) => sendTemplateMessageMock(...args),
  };
});

vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: null } }),
    },
  }),
}));

const { middleware } = await import('@/middleware');
const { GET: cronGet } = await import(
  '@/app/api/whatsapp/broadcast/cron/route'
);
const { deliverBroadcast } = await import('@/lib/whatsapp/broadcast-core');

describe('Phase 4 — Vercel Cron authentication & middleware exemption', () => {
  const prevCron = process.env.CRON_SECRET;
  const prevAuto = process.env.AUTOMATION_CRON_SECRET;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
    delete process.env.CRON_SECRET;
    delete process.env.AUTOMATION_CRON_SECRET;
  });

  afterEach(() => {
    if (prevCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCron;
    if (prevAuto === undefined) delete process.env.AUTOMATION_CRON_SECRET;
    else process.env.AUTOMATION_CRON_SECRET = prevAuto;
  });

  it('returns 503 when neither CRON_SECRET nor AUTOMATION_CRON_SECRET is set', async () => {
    const res = await cronGet(
      new Request('http://localhost/api/whatsapp/broadcast/cron'),
    );
    expect(res.status).toBe(503);
  });

  it('rejects missing or invalid Bearer / x-cron-secret with 401', async () => {
    process.env.CRON_SECRET = 'vercel-cron-secret';
    const noHeader = await cronGet(
      new Request('http://localhost/api/whatsapp/broadcast/cron'),
    );
    expect(noHeader.status).toBe(401);

    const wrongBearer = await cronGet(
      new Request('http://localhost/api/whatsapp/broadcast/cron', {
        headers: { Authorization: 'Bearer wrong-secret' },
      }),
    );
    expect(wrongBearer.status).toBe(401);
  });

  it('middleware allows /api/whatsapp/broadcast/cron through while still gating /api/whatsapp/broadcast', async () => {
    const cronRes = await middleware(
      new NextRequest('https://app.test/api/whatsapp/broadcast/cron'),
    );
    expect(cronRes.status).toBe(200);

    const broadcastRes = await middleware(
      new NextRequest('https://app.test/api/whatsapp/broadcast'),
    );
    expect(broadcastRes.status).toBe(401);
  });
});

describe('Phase 4 — time-budgeted delivery interruption', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendTemplateMessageMock.mockResolvedValue({ messageId: 'wamid.budget.1' });
  });

  it('stops cleanly when deadlineMs is reached without finalizing the campaign', async () => {
    let finalized = false;

    const db = {
      from: (table: string) => {
        if (table === 'broadcasts') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { status: 'sending' },
                  error: null,
                }),
              }),
            }),
            update: (patch: Record<string, unknown>) => ({
              eq: async () => {
                if (patch.status === 'sent' || patch.status === 'failed') {
                  finalized = true;
                }
                return { error: null };
              },
            }),
          };
        }
        if (table === 'broadcast_recipients') {
          return {
            update: () => ({ eq: async () => ({ error: null }) }),
            select: () => ({
              eq: () => ({
                eq: async () => ({ count: 2, error: null }),
              }),
            }),
          };
        }
        return {};
      },
    } as unknown as SupabaseClient;

    // Deadline already expired before batch 1
    await deliverBroadcast(
      db,
      {
        broadcastId: 'bc-budget',
        accountId: 'acc-1',
        templateName: 'otp',
        templateLanguage: 'en_US',
        phoneNumberId: '123',
        accessToken: 'tok',
        templateRow: null,
        planned: [
          { recipientRowId: 'r-1', phone: '+15550101', params: [] },
          { recipientRowId: 'r-2', phone: '+15550102', params: [] },
        ],
        rejected: 0,
      },
      { deadlineMs: Date.now() - 1 },
    );

    expect(sendTemplateMessageMock).not.toHaveBeenCalled();
    expect(finalized).toBe(false);
  });
});
