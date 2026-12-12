import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const sendTemplateMessageMock = vi.fn();
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: (...args: unknown[]) => sendTemplateMessageMock(...args),
}));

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

const {
  parseScheduledDateTime,
  claimScheduledBroadcast,
  executeScheduledBroadcast,
} = await import('@/lib/whatsapp/broadcast-schedule');
const { POST: cancelPost } = await import(
  '@/app/api/whatsapp/broadcast/[id]/cancel/route'
);
const { PUT: draftPut } = await import(
  '@/app/api/whatsapp/broadcast/[id]/draft/route'
);
const { GET: cronGet } = await import(
  '@/app/api/whatsapp/broadcast/cron/route'
);

describe('parseScheduledDateTime', () => {
  const now = new Date('2026-12-12T12:00:00.000Z');

  it('converts wall-clock times across timezones accurately', () => {
    // 2026-12-13 09:00 in America/New_York (EST = UTC-5) => 14:00Z
    const ny = parseScheduledDateTime('2026-12-13T09:00', 'America/New_York', now);
    expect(ny).toEqual({
      ok: true,
      utcIso: '2026-12-13T14:00:00.000Z',
      timeZone: 'America/New_York',
    });

    // 2026-12-13 09:00 in Asia/Tokyo (JST = UTC+9) => 00:00Z
    const tokyo = parseScheduledDateTime('2026-12-13T09:00', 'Asia/Tokyo', now);
    expect(tokyo).toEqual({
      ok: true,
      utcIso: '2026-12-13T00:00:00.000Z',
      timeZone: 'Asia/Tokyo',
    });
  });

  it('rejects past dates and invalid timezones', () => {
    const past = parseScheduledDateTime('2026-12-12T11:59', 'UTC', now);
    expect(past.ok).toBe(false);

    const badTz = parseScheduledDateTime('2026-12-13T09:00', 'Mars/Olympus', now);
    expect(badTz.ok).toBe(false);
  });
});

describe('scheduled execution, duplicate prevention, consent & recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendTemplateMessageMock.mockResolvedValue({ messageId: 'wamid.sched.1' });
  });

  it('prevents two workers from executing the same scheduled broadcast', async () => {
    let lockedAt: string | null = null;
    let status = 'scheduled';

    const db = {
      from: (table: string) => {
        if (table === 'broadcasts') {
          return {
            update: (patch: Record<string, unknown>) => ({
              eq: () => ({
                eq: (_col: string, expectedStatus: string) => ({
                  lte: () => ({
                    is: () => ({
                      select: () => ({
                        maybeSingle: async () => {
                          if (
                            expectedStatus === 'scheduled' &&
                            status === 'scheduled' &&
                            lockedAt === null
                          ) {
                            status = String(patch.status);
                            lockedAt = String(patch.delivery_locked_at);
                            return {
                              data: { id: 'bc-1', account_id: 'acc-1' },
                              error: null,
                            };
                          }
                          return { data: null, error: null };
                        },
                      }),
                    }),
                  }),
                  not: () => ({
                    is: () => ({
                      select: () => ({
                        maybeSingle: async () => ({ data: null, error: null }),
                      }),
                    }),
                    lt: () => ({
                      or: () => ({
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
        }
        return {};
      },
    } as unknown as SupabaseClient;

    const now = new Date('2026-12-13T14:05:00.000Z');
    const first = await claimScheduledBroadcast(db, 'bc-1', now);
    const second = await claimScheduledBroadcast(db, 'bc-1', now);

    expect(first).toEqual({ id: 'bc-1', account_id: 'acc-1' });
    expect(second).toBeNull();
  });

  it('re-checks consent at execution time and releases lock on failure', async () => {
    const state = {
      status: 'scheduled',
      delivery_locked_at: null as string | null,
      recipientUpdates: [] as Array<{ id: string; status: string; error_message?: string }>,
    };

    const optedOutContact = {
      id: 'c-out',
      phone: '+15550109',
      phone_normalized: '15550109',
      consent_status: 'opted_out',
      consent_at: null,
      consent_source: null,
    };

    resolveTemplateRowMock.mockResolvedValue({
      malformed: false,
      language: 'en_US',
      row: { id: 'tpl-1', name: 'promo', category: 'Marketing', body_text: 'Hi' },
    });

    const db = {
      from: (table: string) => {
        if (table === 'broadcasts') {
          return {
            update: (patch: Record<string, unknown>) => ({
              eq: (_c: string, _v: string) => {
                if ('delivery_locked_at' in patch && patch.delivery_locked_at === null) {
                  state.delivery_locked_at = null;
                  return Promise.resolve({ error: null });
                }
                if ('status' in patch && Object.keys(patch).length <= 2) {
                  state.status = String(patch.status);
                  return Promise.resolve({ error: null });
                }
                return {
                  eq: () => ({
                    lte: () => ({
                      is: () => ({
                        select: () => ({
                          maybeSingle: async () => {
                            if (state.status === 'scheduled' && !state.delivery_locked_at) {
                              state.status = String(patch.status);
                              state.delivery_locked_at = String(patch.delivery_locked_at);
                              return { data: { id: 'bc-2', account_id: 'acc-1' }, error: null };
                            }
                            return { data: null, error: null };
                          },
                        }),
                      }),
                    }),
                  }),
                };
              },
            }),
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: 'bc-2',
                      template_name: 'promo',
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
                            id: 'r-1',
                            template_params: [],
                            contact: optedOutContact,
                          },
                        ],
                        count: 1,
                        error: null,
                      }),
                    }),
                  }),
                }),
                eq: async () => ({ count: 0, error: null }),
              }),
            }),
            update: (patch: Record<string, unknown>) => ({
              in: async (_c: string, ids: string[]) => {
                for (const id of ids) {
                  state.recipientUpdates.push({
                    id,
                    status: String(patch.status),
                    error_message: String(patch.error_message ?? ''),
                  });
                }
                return { error: null };
              },
            }),
          };
        }
        return {};
      },
    } as unknown as SupabaseClient;

    // Force failure during nothing_to_resume after consent blocks the opted-out contact
    const outcome = await executeScheduledBroadcast(
      db,
      'bc-2',
      new Date('2026-12-13T14:05:00.000Z'),
    );

    expect(sendTemplateMessageMock).not.toHaveBeenCalled();
    expect(state.recipientUpdates).toContainEqual(
      expect.objectContaining({
        id: 'r-1',
        status: 'failed',
        error_message: expect.stringContaining('opt-in consent'),
      }),
    );
    expect(state.delivery_locked_at).toBeNull();
    expect(outcome.status).toBe('failed');
  });
});

describe('cancel, draft update, and cron auth endpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('POST /api/whatsapp/broadcast/[id]/cancel enforces account isolation and status', async () => {
    const db = {
      from: () => ({
        update: () => ({
          eq: (_c: string, id: string) => ({
            eq: (_c2: string, acc: string) => ({
              eq: () => ({
                is: () => ({
                  select: () => ({
                    maybeSingle: async () =>
                      id === 'bc-1' && acc === 'acc-1'
                        ? { data: { id: 'bc-1', status: 'cancelled' }, error: null }
                        : { data: null, error: null },
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    };

    requireRoleMock.mockResolvedValue({ supabase: db, accountId: 'acc-1' });
    const okRes = await cancelPost(new Request('http://localhost'), {
      params: Promise.resolve({ id: 'bc-1' }),
    });
    expect(okRes.status).toBe(200);

    requireRoleMock.mockResolvedValue({ supabase: db, accountId: 'acc-other' });
    const otherRes = await cancelPost(new Request('http://localhost'), {
      params: Promise.resolve({ id: 'bc-1' }),
    });
    expect(otherRes.status).toBe(409);
  });

  it('PUT /api/whatsapp/broadcast/[id]/draft updates existing draft in-place', async () => {
    const updates: Record<string, unknown>[] = [];
    const db = {
      from: () => ({
        update: (patch: Record<string, unknown>) => {
          updates.push(patch);
          return {
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: { id: 'draft-1' }, error: null }),
                  }),
                }),
              }),
            }),
          };
        },
      }),
    };

    requireRoleMock.mockResolvedValue({ supabase: db, accountId: 'acc-1' });
    const res = await draftPut(
      new Request('http://localhost', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Updated Draft',
          template_name: 'promo',
          template_language: 'en_US',
        }),
      }),
      { params: Promise.resolve({ id: 'draft-1' }) },
    );

    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
    expect(updates[0].name).toBe('Updated Draft');
  });

  it('GET /api/whatsapp/broadcast/cron requires valid AUTOMATION_CRON_SECRET', async () => {
    const prev = process.env.AUTOMATION_CRON_SECRET;
    process.env.AUTOMATION_CRON_SECRET = 'super-secret-cron';
    try {
      const unauth = await cronGet(
        new Request('http://localhost/api/whatsapp/broadcast/cron', {
          headers: { 'x-cron-secret': 'wrong' },
        }),
      );
      expect(unauth.status).toBe(401);
    } finally {
      if (prev === undefined) delete process.env.AUTOMATION_CRON_SECRET;
      else process.env.AUTOMATION_CRON_SECRET = prev;
    }
  });
});
