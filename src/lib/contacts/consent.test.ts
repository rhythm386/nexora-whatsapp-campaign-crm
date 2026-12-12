import { describe, expect, it } from 'vitest';
import {
  buildConsentPatch,
  consentStatusLabel,
  getContactConsentStatus,
  isMarketingApprovedRecipient,
} from './consent';

describe('contact consent classification', () => {
  it('never infers opt-in from referral_source', () => {
    const contact = {
      id: 'c1',
      phone: '+15550100',
      referral_source: { source_type: 'ad', headline: 'Promo' },
    } as Parameters<typeof getContactConsentStatus>[0];

    expect(getContactConsentStatus(contact)).toBe('unknown');
    expect(isMarketingApprovedRecipient(contact)).toBe(false);
    expect(consentStatusLabel(getContactConsentStatus(contact))).toBe(
      'Consent unknown',
    );
  });

  it('returns opted_in only when explicit status, timestamp, and source are present', () => {
    const valid = {
      consent_status: 'opted_in',
      consent_at: '2026-12-01T10:00:00.000Z',
      consent_source: 'website_form',
    };
    expect(getContactConsentStatus(valid)).toBe('opted_in');
    expect(isMarketingApprovedRecipient(valid)).toBe(true);
    expect(consentStatusLabel('opted_in')).toBe('Opted-in');
  });

  it('treats opted_in with missing consent evidence as unknown', () => {
    expect(
      getContactConsentStatus({ consent_status: 'opted_in' }),
    ).toBe('unknown');
    expect(
      getContactConsentStatus({
        consent_status: 'opted_in',
        consent_at: '2026-12-01T10:00:00.000Z',
        consent_source: '   ',
      }),
    ).toBe('unknown');
    expect(
      isMarketingApprovedRecipient({
        consent_status: 'opted_in',
        consent_source: 'website_form',
      }),
    ).toBe(false);
  });

  it('treats opted_out and unknown as not marketing-approved', () => {
    expect(isMarketingApprovedRecipient({ consent_status: 'opted_out' })).toBe(
      false,
    );
    expect(isMarketingApprovedRecipient({})).toBe(false);
    expect(consentStatusLabel('opted_out')).toBe('Opted-out');
    expect(consentStatusLabel('unknown')).toBe('Consent unknown');
  });

  it('buildConsentPatch enforces source for opted_in and stamps timestamps', () => {
    const now = new Date('2026-12-12T12:00:00.000Z');
    expect(() =>
      buildConsentPatch({ status: 'opted_in', source: '  ', now }),
    ).toThrow(/Consent source is required/);

    expect(
      buildConsentPatch({
        status: 'opted_in',
        source: 'checkout_form',
        evidence: 'order-991',
        now,
      }),
    ).toEqual({
      consent_status: 'opted_in',
      consent_at: '2026-12-12T12:00:00.000Z',
      consent_source: 'checkout_form',
      consent_evidence: 'order-991',
      opted_out_at: null,
    });

    expect(
      buildConsentPatch({
        status: 'opted_out',
        source: 'STOP_keyword',
        now,
      }),
    ).toEqual({
      consent_status: 'opted_out',
      consent_at: null,
      consent_source: 'STOP_keyword',
      consent_evidence: null,
      opted_out_at: '2026-12-12T12:00:00.000Z',
    });
  });
});
