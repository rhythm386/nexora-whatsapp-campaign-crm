import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

// Mock dependencies before importing route/core modules
const sendTemplateMessageMock = vi.fn();
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: (...args: unknown[]) => sendTemplateMessageMock(...args),
  sendTextMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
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
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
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

const { POST: broadcastPost } = await import(
  '@/app/api/whatsapp/broadcast/route'
);
const { deliverBroadcast } = await import('@/lib/whatsapp/broadcast-core');
const { planBroadcastResume } = await import('@/lib/whatsapp/broadcast-resume');
const { sendMessageToConversation, SendMessageError } = await import(
  '@/lib/whatsapp/send-message'
);

type ContactRow = {
  id: string;
  phone: string;
  phone_normalized: string;
  consent_status: string;
  consent_at: string | null;
  consent_source: string | null;
};

function makeFakeDb(opts: {
  contacts: ContactRow[];
  broadcast?: { id: string; template_name: string; template_language: string };
  recipients?: Array<{
    id: string;
    template_params: string[];
    status: string;
    contact: ContactRow;
  }>;
  conversation?: { id: string; contact: ContactRow };
}) {
  const updatedRecipients: Array<{ id: string; update: Record<string, unknown> }> = [];

  const db = {
    from(table: string) {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  id: 'cfg-1',
                  phone_number_id: '123456',
                  access_token: 'tok-test',
                },
                error: null,
              }),
            }),
          }),
        };
      }

      if (table === 'contacts') {
        return {
          select: () => ({
            eq: () => ({
              in: async (_col: string, norms: string[]) => ({
                data: opts.contacts.filter((c) =>
                  norms.includes(c.phone_normalized),
                ),
                error: null,
              }),
            }),
          }),
        };
      }

      if (table === 'broadcasts') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: opts.broadcast ?? null,
                  error: null,
                }),
              }),
            }),
          }),
          update: () => ({
            eq: async () => ({ error: null }),
          }),
        };
      }

      if (table === 'broadcast_recipients') {
        return {
          select: (_cols: string, _opts?: unknown) => ({
            eq: () => ({
              in: () => ({
                order: () => ({
                  order: () => ({
                    range: async () => ({
                      data: opts.recipients ?? [],
                      count: (opts.recipients ?? []).length,
                      error: null,
                    }),
                  }),
                }),
              }),
              eq: async () => ({ count: 0, error: null }),
            }),
            count: undefined,
          }),
          update: (patch: Record<string, unknown>) => ({
            eq: async (_col: string, id: string) => {
              updatedRecipients.push({ id, update: patch });
              return { error: null };
            },
            in: async (_col: string, ids: string[]) => {
              for (const id of ids) {
                updatedRecipients.push({ id, update: patch });
              }
              return { error: null };
            },
          }),
        };
      }

      if (table === 'conversations') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                single: async () => ({
                  data: opts.conversation ?? null,
                  error: opts.conversation ? null : { message: 'Not found' },
                }),
              }),
            }),
          }),
        };
      }

      return {};
    },
  };

  return { db: db as unknown as SupabaseClient, updatedRecipients };
}

const OPTED_IN_CONTACT: ContactRow = {
  id: 'c-in',
  phone: '+15550101',
  phone_normalized: '15550101',
  consent_status: 'opted_in',
  consent_at: '2026-12-01T10:00:00.000Z',
  consent_source: 'website_form',
};

const UNKNOWN_CONTACT: ContactRow = {
  id: 'c-unk',
  phone: '+15550102',
  phone_normalized: '15550102',
  consent_status: 'unknown',
  consent_at: null,
  consent_source: null,
};

const OPTED_OUT_CONTACT: ContactRow = {
  id: 'c-out',
  phone: '+15550103',
  phone_normalized: '15550103',
  consent_status: 'opted_out',
  consent_at: null,
  consent_source: null,
};

const MISSING_EVIDENCE_CONTACT: ContactRow = {
  id: 'c-noev',
  phone: '+15550104',
  phone_normalized: '15550104',
  consent_status: 'opted_in',
  consent_at: null,
  consent_source: null,
};

describe('server-side marketing consent enforcement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendTemplateMessageMock.mockResolvedValue({ messageId: 'wamid.test.1' });
  });

  it('POST /api/whatsapp/broadcast blocks unknown, opted-out, and missing-evidence recipients on Marketing templates', async () => {
    const { db } = makeFakeDb({
      contacts: [
        OPTED_IN_CONTACT,
        UNKNOWN_CONTACT,
        OPTED_OUT_CONTACT,
        MISSING_EVIDENCE_CONTACT,
      ],
    });
    requireRoleMock.mockResolvedValue({
      supabase: db,
      accountId: 'acc-1',
      userId: 'user-1',
    });
    resolveTemplateRowMock.mockResolvedValue({
      malformed: false,
      language: 'en_US',
      row: { id: 'tpl-1', name: 'promo', category: 'Marketing', body_text: 'Hi' },
    });

    const req = new Request('http://localhost/api/whatsapp/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        template_name: 'promo',
        template_language: 'en_US',
        recipients: [
          { phone: '+15550101', params: [] },
          { phone: '+15550102', params: [] },
          { phone: '+15550103', params: [] },
          { phone: '+15550104', params: [] },
        ],
      }),
    });

    const res = await broadcastPost(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.sent).toBe(1);
    expect(body.failed).toBe(3);
    expect(sendTemplateMessageMock).toHaveBeenCalledTimes(1);
    expect(sendTemplateMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: '15550101' }),
    );
  });

  it('POST /api/whatsapp/broadcast allows Utility templates regardless of marketing consent', async () => {
    const { db } = makeFakeDb({ contacts: [UNKNOWN_CONTACT] });
    requireRoleMock.mockResolvedValue({
      supabase: db,
      accountId: 'acc-1',
      userId: 'user-2',
    });
    resolveTemplateRowMock.mockResolvedValue({
      malformed: false,
      language: 'en_US',
      row: { id: 'tpl-2', name: 'otp', category: 'Utility', body_text: 'Code' },
    });

    const req = new Request('http://localhost/api/whatsapp/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        template_name: 'otp',
        template_language: 'en_US',
        recipients: [{ phone: '+15550102', params: [] }],
      }),
    });

    const res = await broadcastPost(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.sent).toBe(1);
    expect(sendTemplateMessageMock).toHaveBeenCalledTimes(1);
  });

  it('deliverBroadcast blocks recipients who opted out before delivery', async () => {
    const { db, updatedRecipients } = makeFakeDb({
      contacts: [OPTED_IN_CONTACT, OPTED_OUT_CONTACT],
    });

    await deliverBroadcast(db, {
      broadcastId: 'bc-1',
      accountId: 'acc-1',
      templateName: 'promo',
      templateLanguage: 'en_US',
      phoneNumberId: '123456',
      accessToken: 'tok-test',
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
        { recipientRowId: 'r-2', phone: '+15550103', params: [] },
      ],
      rejected: 0,
    });

    expect(sendTemplateMessageMock).toHaveBeenCalledTimes(1);
    expect(updatedRecipients).toContainEqual({
      id: 'r-2',
      update: expect.objectContaining({
        status: 'failed',
        error_message: expect.stringContaining('opt-in consent'),
      }),
    });
  });

  it('planBroadcastResume blocks retry/resume for unconsented Marketing recipients', async () => {
    const { db, updatedRecipients } = makeFakeDb({
      contacts: [OPTED_IN_CONTACT, OPTED_OUT_CONTACT],
      broadcast: {
        id: 'bc-2',
        template_name: 'promo',
        template_language: 'en_US',
      },
      recipients: [
        {
          id: 'r-in',
          template_params: [],
          status: 'failed',
          contact: OPTED_IN_CONTACT,
        },
        {
          id: 'r-out',
          template_params: [],
          status: 'failed',
          contact: OPTED_OUT_CONTACT,
        },
      ],
    });

    resolveTemplateRowMock.mockResolvedValue({
      malformed: false,
      language: 'en_US',
      row: { id: 'tpl-1', name: 'promo', category: 'Marketing', body_text: 'Hi' },
    });

    const result = await planBroadcastResume(db, 'acc-1', 'bc-2', 'failed');

    expect(result.plan.planned).toHaveLength(1);
    expect(result.plan.planned[0].recipientRowId).toBe('r-in');
    expect(result.unsendable).toBe(1);
    expect(updatedRecipients).toContainEqual({
      id: 'r-out',
      update: expect.objectContaining({
        status: 'failed',
        error_message: expect.stringContaining('opt-in consent'),
      }),
    });
  });

  it('sendMessageToConversation blocks Marketing templates for contacts without explicit opt-in', async () => {
    const { db } = makeFakeDb({
      contacts: [UNKNOWN_CONTACT],
      conversation: { id: 'conv-1', contact: UNKNOWN_CONTACT },
    });

    resolveTemplateRowMock.mockResolvedValue({
      malformed: false,
      language: 'en_US',
      row: { id: 'tpl-1', name: 'promo', category: 'Marketing', body_text: 'Hi' },
    });

    await expect(
      sendMessageToConversation(db, 'acc-1', {
        conversationId: 'conv-1',
        messageType: 'template',
        templateName: 'promo',
        templateLanguage: 'en_US',
      }),
    ).rejects.toMatchObject({
      name: SendMessageError.name,
      code: 'consent_required',
      status: 403,
    });

    expect(sendTemplateMessageMock).not.toHaveBeenCalled();
  });
});
