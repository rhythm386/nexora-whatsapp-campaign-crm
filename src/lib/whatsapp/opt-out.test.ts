import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isOptOutKeyword, processInboundOptOut } from './opt-out';
import { isMarketingApprovedRecipient } from '@/lib/contacts/consent';

describe('isOptOutKeyword', () => {
  it('matches explicit opt-out keywords case-insensitively', () => {
    expect(isOptOutKeyword('STOP')).toBe(true);
    expect(isOptOutKeyword('  stop! ')).toBe(true);
    expect(isOptOutKeyword('Unsubscribe.')).toBe(true);
    expect(isOptOutKeyword('opt-out')).toBe(true);
    expect(isOptOutKeyword('Opt Out')).toBe(true);
    expect(isOptOutKeyword('QUIT')).toBe(true);
    expect(isOptOutKeyword('Cancel')).toBe(true);
    expect(isOptOutKeyword('END')).toBe(true);
  });

  it('does not match ordinary sentences containing stop', () => {
    expect(isOptOutKeyword("Please don't stop my order")).toBe(false);
    expect(isOptOutKeyword('Where is the bus stop?')).toBe(false);
    expect(isOptOutKeyword('')).toBe(false);
    expect(isOptOutKeyword(null)).toBe(false);
  });
});

describe('processInboundOptOut', () => {
  it('updates contact to opted_out with timestamp and blocks subsequent marketing sends', async () => {
    const contactState = {
      id: 'c-1',
      account_id: 'acc-1',
      consent_status: 'opted_in',
      consent_at: '2026-12-01T10:00:00.000Z',
      consent_source: 'web_form',
      opted_out_at: null as string | null,
    };

    const db = {
      from: vi.fn(() => ({
        update: vi.fn((patch: Record<string, unknown>) => ({
          eq: vi.fn(() => ({
            eq: vi.fn(() => ({
              neq: vi.fn(async () => {
                if (contactState.consent_status !== 'opted_out') {
                  contactState.consent_status = String(patch.consent_status);
                  contactState.opted_out_at = String(patch.opted_out_at);
                }
                return { error: null };
              }),
            })),
          })),
        })),
      })),
    } as unknown as SupabaseClient;

    const occurredAt = new Date('2026-12-12T15:00:00.000Z');
    const changed = await processInboundOptOut(db, {
      accountId: 'acc-1',
      contactId: 'c-1',
      messageText: 'STOP',
      occurredAt,
    });

    expect(changed).toBe(true);
    expect(contactState.consent_status).toBe('opted_out');
    expect(contactState.opted_out_at).toBe('2026-12-12T15:00:00.000Z');
    expect(isMarketingApprovedRecipient(contactState)).toBe(false);
  });

  it('does not opt a contact back in on non-opt-out messages', async () => {
    const contactState = {
      consent_status: 'opted_out',
      opted_out_at: '2026-12-12T15:00:00.000Z',
    };
    const db = { from: vi.fn() } as unknown as SupabaseClient;

    const changed = await processInboundOptOut(db, {
      accountId: 'acc-1',
      contactId: 'c-1',
      messageText: 'START',
    });

    expect(changed).toBe(false);
    expect(db.from).not.toHaveBeenCalled();
    expect(isMarketingApprovedRecipient(contactState)).toBe(false);
  });
});
