import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Contact } from '@/types';

const sendTemplateMessageMock = vi.fn();
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/whatsapp/meta-api')>();
  return {
    ...actual,
    sendTemplateMessage: (...args: unknown[]) => sendTemplateMessageMock(...args),
  };
});

const requireRoleMock = vi.fn();
vi.mock('@/lib/auth/account', () => ({
  requireRole: (...args: unknown[]) => requireRoleMock(...args),
  toErrorResponse: (err: unknown) =>
    Response.json(
      { error: err instanceof Error ? err.message : 'Error' },
      { status: 500 },
    ),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
}));

const resolveTemplateRowMock = vi.fn();
vi.mock('@/lib/whatsapp/template-body', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/whatsapp/template-body')>();
  return {
    ...actual,
    resolveTemplateRow: (...args: unknown[]) => resolveTemplateRowMock(...args),
  };
});

const { DELIVERY_LOCK_STALE_MS } = await import(
  '@/lib/whatsapp/broadcast-delivery-lease'
);
const { claimScheduledBroadcast } = await import(
  '@/lib/whatsapp/broadcast-schedule'
);
const {
  AMBIGUOUS_DELIVERY_PREFIX,
  deliverBroadcast,
} = await import('@/lib/whatsapp/broadcast-core');
const { planBroadcastResume } = await import('@/lib/whatsapp/broadcast-resume');
const { resolveScheduledRecipientParams } = await import(
  '@/lib/whatsapp/schedule-variables'
);
const { POST: cancelPost } = await import(
  '@/app/api/whatsapp/broadcast/[id]/cancel/route'
);

describe('Phase 3A.1 — stale-lock crash recovery', () => {
  it('does not steal a fresh sending lock, but recovers an expired stale lock', async () => {
    const now = new Date('2026-12-13T15:00:00.000Z');
    const freshLock = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
    const staleLock = new Date(
      now.getTime() - DELIVERY_LOCK_STALE_MS - 60_000,
    ).toISOString();

    const row = {
      id: 'bc-stale',
      account_id: 'acc-1',
      status: 'sending',
      scheduled_at: '2026-12-13T14:00:00.000Z',
      delivery_locked_at: freshLock,
      delivery_lease_until: null as string | null,
    };

    const db = {
      from: () => ({
        update: (patch: Record<string, unknown>) => {
          const filters: Record<string, unknown> = {};
          const chain = {
            eq: (col: string, val: unknown) => {
              filters[col] = val;
              return chain;
            },
            lte: () => chain,
            is: () => chain,
            not: () => chain,
            lt: (col: string, val: string) => {
              filters[`lt:${col}`] = val;
              return chain;
            },
            or: () => chain,
            select: () => ({
              maybeSingle: async () => {
                const statusMatch = filters.status === row.status;
                const staleThreshold = filters['lt:delivery_locked_at'] as
                  | string
                  | undefined;
                if (
                  statusMatch &&
                  row.status === 'sending' &&
                  staleThreshold &&
                  row.delivery_locked_at < staleThreshold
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

    // Fresh lock is NOT stolen
    expect(await claimScheduledBroadcast(db, 'bc-stale', now)).toBeNull();

    // Expired lock IS recovered without resetting status to 'scheduled'
    row.delivery_locked_at = staleLock;
    const recovered = await claimScheduledBroadcast(db, 'bc-stale', now);
    expect(recovered).toEqual({ id: 'bc-stale', account_id: 'acc-1' });
    expect(row.status).toBe('sending');
  });
});

describe('Phase 3A.1 — ambiguous Meta API delivery outcomes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stamps AMBIGUOUS_DELIVERY on network timeout and excludes from retry/resume', async () => {
    const updatedRecipients: Array<{ id: string; update: Record<string, unknown> }> = [];
    const timeoutErr = new Error('network timeout at Meta');
    timeoutErr.name = 'AbortError';
    sendTemplateMessageMock.mockRejectedValue(timeoutErr);

    const db = {
      from: (table: string) => {
        if (table === 'broadcast_recipients') {
          return {
            update: (patch: Record<string, unknown>) => ({
              eq: async (_c: string, id: string) => {
                updatedRecipients.push({ id, update: patch });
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
        if (table === 'broadcasts') {
          return {
            update: () => ({ eq: async () => ({ error: null }) }),
          };
        }
        return {};
      },
    } as unknown as SupabaseClient;

    await deliverBroadcast(db, {
      broadcastId: 'bc-amb',
      accountId: 'acc-1',
      templateName: 'otp',
      templateLanguage: 'en_US',
      phoneNumberId: '123',
      accessToken: 'tok',
      templateRow: null,
      planned: [{ recipientRowId: 'r-amb', phone: '+15550111', params: [] }],
      rejected: 0,
    });

    expect(sendTemplateMessageMock).toHaveBeenCalledTimes(1);
    expect(updatedRecipients).toContainEqual({
      id: 'r-amb',
      update: expect.objectContaining({
        status: 'failed',
        error_message: expect.stringMatching(/^AMBIGUOUS_DELIVERY:/),
      }),
    });

    // Now verify planBroadcastResume excludes AMBIGUOUS_DELIVERY rows on retry
    const resumeDb = {
      from: (table: string) => {
        if (table === 'broadcasts') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: 'bc-amb',
                      template_name: 'otp',
                      template_language: 'en_US',
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'broadcast_recipients') {
          return {
            select: () => ({
              eq: () => ({
                in: () => ({
                  order: () => ({
                    order: () => ({
                      range: async () => ({
                        data: [
                          {
                            id: 'r-amb',
                            template_params: [],
                            error_message: `${AMBIGUOUS_DELIVERY_PREFIX} network timeout`,
                            contact: { phone: '+15550111' },
                          },
                        ],
                        count: 1,
                        error: null,
                      }),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        return {};
      },
    } as unknown as SupabaseClient;

    resolveTemplateRowMock.mockResolvedValue({
      malformed: false,
      language: 'en_US',
      row: null,
    });

    await expect(
      planBroadcastResume(resumeDb, 'acc-1', 'bc-amb', 'failed'),
    ).rejects.toMatchObject({ code: 'nothing_to_resume' });
  });
});

describe('Phase 3A.1 — custom-field resolution & validation', () => {
  const contact: Contact = {
    id: 'c-1',
    user_id: 'u-1',
    account_id: 'acc-1',
    phone: '+15550123',
    name: 'Alice',
    created_at: '',
    updated_at: '',
  };

  it('resolves custom contact fields accurately', () => {
    const customValues = new Map([
      ['c-1', new Map([['cf-tier', 'Enterprise']])],
    ]);

    const res = resolveScheduledRecipientParams({
      template: { body_text: 'Hi {{1}}, your plan is {{2}}.' },
      variables: {
        '1': { type: 'field', value: 'name' },
        '2': { type: 'custom_field', value: 'cf-tier' },
      },
      contacts: [contact],
      customValuesByContact: customValues,
    });

    expect(res).toEqual({
      ok: true,
      recipients: [
        {
          contact_id: 'c-1',
          phone: '+15550123',
          params: ['Alice', 'Enterprise'],
        },
      ],
    });
  });

  it('rejects missing required custom-field values instead of substituting empty strings', () => {
    const customValues = new Map<string, Map<string, string>>();

    const res = resolveScheduledRecipientParams({
      template: { body_text: 'Hi {{1}}, your plan is {{2}}.' },
      variables: {
        '1': { type: 'field', value: 'name' },
        '2': { type: 'custom_field', value: 'cf-tier' },
      },
      contacts: [contact],
      customValuesByContact: customValues,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('{{2}}');
      expect(res.error).toContain('Alice');
    }
  });
});

describe('Phase 3A.1 — cancellation race protection', () => {
  it('returns 409 when campaign is already locked or executing', async () => {
    const db = {
      from: () => ({
        update: () => ({
          eq: () => ({
            eq: () => ({
              eq: () => ({
                is: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    };

    requireRoleMock.mockResolvedValue({ supabase: db, accountId: 'acc-1' });
    const res = await cancelPost(new Request('http://localhost'), {
      params: Promise.resolve({ id: 'bc-running' }),
    });
    expect(res.status).toBe(409);
  });
});
