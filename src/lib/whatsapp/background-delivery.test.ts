import { beforeEach, describe, expect, it, vi } from 'vitest';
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

const { MetaApiError } = await import('@/lib/whatsapp/meta-api');
const {
  AMBIGUOUS_DELIVERY_PREFIX,
  deliverBroadcast,
} = await import('@/lib/whatsapp/broadcast-core');
const { claimScheduledBroadcast } = await import(
  '@/lib/whatsapp/broadcast-schedule'
);

describe('Phase 3B — background delivery, batching, safe retries & monitoring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('processes large campaigns in controlled batches with heartbeats and completion timestamp', async () => {
    const heartbeats: string[] = [];
    let completedAt: string | null = null;
    let finalStatus: string | null = null;
    const sleepCalls: number[] = [];

    sendTemplateMessageMock.mockResolvedValue({ messageId: 'wamid.batch.1' });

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
                if (patch.last_heartbeat_at) {
                  heartbeats.push(String(patch.last_heartbeat_at));
                }
                if (patch.completed_at) {
                  completedAt = String(patch.completed_at);
                }
                if (patch.status) {
                  finalStatus = String(patch.status);
                }
                return { error: null };
              },
            }),
          };
        }
        if (table === 'broadcast_recipients') {
          return {
            update: () => ({ eq: async () => ({ error: null }) }),
            select: (_cols: string, _opts?: unknown) => ({
              eq: () => ({
                eq: async () => ({ count: 0, error: null }),
              }),
            }),
          };
        }
        return {};
      },
    } as unknown as SupabaseClient;

    const planned = Array.from({ length: 55 }, (_, i) => ({
      recipientRowId: `r-${i}`,
      phone: `+155501${String(i).padStart(2, '0')}`,
      params: [],
    }));

    await deliverBroadcast(
      db,
      {
        broadcastId: 'bc-large',
        accountId: 'acc-1',
        templateName: 'otp',
        templateLanguage: 'en_US',
        phoneNumberId: '123',
        accessToken: 'tok',
        templateRow: null,
        planned,
        rejected: 0,
      },
      {
        batchSize: 20,
        batchDelayMs: 50,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      },
    );

    expect(sendTemplateMessageMock).toHaveBeenCalledTimes(55);
    // 3 batches (20, 20, 15) => 3 heartbeats + 1 finalization heartbeat
    expect(heartbeats.length).toBeGreaterThanOrEqual(3);
    // 2 pauses between 3 batches
    expect(sleepCalls).toEqual([50, 50]);
    expect(finalStatus).toBe('sent');
    expect(completedAt).not.toBeNull();
  });

  it('retries definite 429 rate-limit errors with exponential backoff, never 500s', async () => {
    const sleepCalls: number[] = [];
    const recipientUpdates: Array<{ id: string; patch: Record<string, unknown> }> = [];

    sendTemplateMessageMock
      .mockRejectedValueOnce(new MetaApiError('Rate limited', { httpStatus: 429 }))
      .mockRejectedValueOnce(new MetaApiError('Rate limited', { httpStatus: 429 }))
      .mockResolvedValueOnce({ messageId: 'wamid.retry.ok' })
      .mockRejectedValueOnce(new MetaApiError('Upstream 500', { httpStatus: 500 }));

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
            update: () => ({ eq: async () => ({ error: null }) }),
          };
        }
        if (table === 'broadcast_recipients') {
          return {
            update: (patch: Record<string, unknown>) => ({
              eq: async (_c: string, id: string) => {
                recipientUpdates.push({ id, patch });
                return { error: null };
              },
            }),
            select: (_cols: string, _opts?: unknown) => ({
              eq: () => ({
                eq: async () => ({ count: 0, error: null }),
              }),
            }),
          };
        }
        return {};
      },
    } as unknown as SupabaseClient;

    await deliverBroadcast(
      db,
      {
        broadcastId: 'bc-retry',
        accountId: 'acc-1',
        templateName: 'otp',
        templateLanguage: 'en_US',
        phoneNumberId: '123',
        accessToken: 'tok',
        templateRow: null,
        planned: [
          { recipientRowId: 'r-429', phone: '+15550101', params: [] },
          { recipientRowId: 'r-500', phone: '+15550102', params: [] },
        ],
        rejected: 0,
      },
      {
        batchSize: 10,
        batchDelayMs: 0,
        maxRateLimitAttempts: 3,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      },
    );

    expect(sleepCalls).toEqual([1000, 2000]);
    expect(recipientUpdates).toContainEqual({
      id: 'r-429',
      patch: expect.objectContaining({
        status: 'sent',
        whatsapp_message_id: 'wamid.retry.ok',
      }),
    });
    expect(recipientUpdates).toContainEqual({
      id: 'r-500',
      patch: expect.objectContaining({
        status: 'failed',
        error_message: expect.stringMatching(
          new RegExp(`^${AMBIGUOUS_DELIVERY_PREFIX}`),
        ),
      }),
    });
  });

  it('halts remaining batches on mid-campaign cancellation and enforces mid-campaign opt-out', async () => {
    let broadcastStatus = 'sending';
    let contact1Status = 'opted_in';
    const recipientUpdates: Array<{ id: string; patch: Record<string, unknown> }> = [];

    sendTemplateMessageMock.mockImplementation(async () => {
      // Simulate contact 2 opting out during batch 1
      contact1Status = 'opted_out';
      return { messageId: 'wamid.ok' };
    });

    const db = {
      from: (table: string) => {
        if (table === 'broadcasts') {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { status: broadcastStatus },
                  error: null,
                }),
              }),
            }),
            update: () => ({ eq: async () => ({ error: null }) }),
          };
        }
        if (table === 'contacts') {
          return {
            select: () => ({
              eq: () => ({
                in: async (_c: string, norms: string[]) => ({
                  data: norms.map((n) => ({
                    id: `c-${n}`,
                    phone_normalized: n,
                    consent_status: n === '15550101' ? 'opted_in' : contact1Status,
                    consent_at: '2026-12-01T10:00:00.000Z',
                    consent_source: 'web_form',
                  })),
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'broadcast_recipients') {
          return {
            update: (patch: Record<string, unknown>) => ({
              eq: async (_c: string, id: string) => {
                recipientUpdates.push({ id, patch });
                return { error: null };
              },
            }),
            select: (_cols: string, _opts?: unknown) => ({
              eq: () => ({
                eq: async () => ({ count: 0, error: null }),
              }),
            }),
          };
        }
        return {};
      },
    } as unknown as SupabaseClient;

    await deliverBroadcast(
      db,
      {
        broadcastId: 'bc-optout-mid',
        accountId: 'acc-1',
        templateName: 'promo',
        templateLanguage: 'en_US',
        phoneNumberId: '123',
        accessToken: 'tok',
        templateRow: {
          id: 'tpl-1',
          user_id: 'u-1',
          name: 'promo',
          category: 'Marketing',
          language: 'en_US',
          body_text: 'Hi',
          status: 'APPROVED',
          created_at: '',
        },
        planned: [
          { recipientRowId: 'r-1', phone: '+15550101', params: [] },
          { recipientRowId: 'r-2', phone: '+15550102', params: [] },
        ],
        rejected: 0,
      },
      { batchSize: 1, batchDelayMs: 0 },
    );

    expect(sendTemplateMessageMock).toHaveBeenCalledTimes(1);
    expect(recipientUpdates).toContainEqual({
      id: 'r-2',
      patch: expect.objectContaining({
        status: 'failed',
        error_message: expect.stringContaining('opt-in consent'),
      }),
    });

    // Also verify cancellation aborts before sending batch 1
    vi.clearAllMocks();
    broadcastStatus = 'cancelled';
    await deliverBroadcast(
      db,
      {
        broadcastId: 'bc-cancelled',
        accountId: 'acc-1',
        templateName: 'otp',
        templateLanguage: 'en_US',
        phoneNumberId: '123',
        accessToken: 'tok',
        templateRow: null,
        planned: [{ recipientRowId: 'r-3', phone: '+15550103', params: [] }],
        rejected: 0,
      },
      { batchSize: 1, batchDelayMs: 0 },
    );
    expect(sendTemplateMessageMock).not.toHaveBeenCalled();
  });

  it('claims continuable unlocked sending campaigns for batch continuation', async () => {
    const row = {
      id: 'bc-cont',
      account_id: 'acc-1',
      status: 'sending',
      scheduled_at: '2026-12-13T14:00:00.000Z',
      delivery_locked_at: null as string | null,
    };

    const db = {
      from: () => ({
        update: (patch: Record<string, unknown>) => {
          const filters: Record<string, unknown> = {};
          const chain = {
            eq: (c: string, v: unknown) => {
              filters[c] = v;
              return chain;
            },
            lte: () => chain,
            not: () => chain,
            lt: () => {
              filters.hasLt = true;
              return chain;
            },
            or: () => chain,
            is: (c: string, v: unknown) => {
              filters[`is:${c}`] = v;
              return chain;
            },
            select: () => ({
              maybeSingle: async () => {
                if (
                  filters.status === 'sending' &&
                  filters['is:delivery_locked_at'] === null &&
                  row.delivery_locked_at === null
                ) {
                  row.delivery_locked_at = String(patch.delivery_locked_at);
                  return {
                    data: { id: row.id, account_id: row.account_id },
                    error: null,
                  };
                }
                return { data: null, error: null };
              },
            }),
          };
          return chain;
        },
      }),
    } as unknown as SupabaseClient;

    const claimed = await claimScheduledBroadcast(
      db,
      'bc-cont',
      new Date('2026-12-13T14:05:00.000Z'),
    );
    expect(claimed).toEqual({ id: 'bc-cont', account_id: 'acc-1' });
    // Second concurrent worker cannot claim while locked
    const second = await claimScheduledBroadcast(
      db,
      'bc-cont',
      new Date('2026-12-13T14:05:00.000Z'),
    );
    expect(second).toBeNull();
  });
});
