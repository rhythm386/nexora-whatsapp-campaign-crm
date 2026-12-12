export type ConsentStatus = 'opted_in' | 'opted_out' | 'unknown';

export interface ConsentContactLike {
  consent_status?: string | null;
  consent_at?: string | null;
  consent_source?: string | null;
  consent_evidence?: string | null;
  opted_out_at?: string | null;
}

/**
 * Determine a contact's WhatsApp marketing consent status from explicit
 * consent evidence only.
 *
 * IMPORTANT: Never infer opt-in from `referral_source`, contact creation,
 * or phone-number availability. A contact is `'opted_in'` ONLY when
 * `consent_status === 'opted_in'` AND both `consent_at` and a non-empty
 * `consent_source` are recorded.
 */
export function getContactConsentStatus(
  contact: ConsentContactLike | null | undefined,
): ConsentStatus {
  if (!contact) return 'unknown';
  if (contact.consent_status === 'opted_out') return 'opted_out';
  if (
    contact.consent_status === 'opted_in' &&
    Boolean(contact.consent_at) &&
    Boolean(contact.consent_source?.trim())
  ) {
    return 'opted_in';
  }
  return 'unknown';
}

/**
 * Only contacts with explicit `'opted_in'` consent and valid evidence are
 * approved for marketing broadcasts. Contacts with `'unknown'` or
 * `'opted_out'` consent must not be treated as marketing-approved recipients.
 */
export function isMarketingApprovedRecipient(
  contact: ConsentContactLike | null | undefined,
): boolean {
  return getContactConsentStatus(contact) === 'opted_in';
}

export function consentStatusLabel(status: ConsentStatus): string {
  switch (status) {
    case 'opted_in':
      return 'Opted-in';
    case 'opted_out':
      return 'Opted-out';
    case 'unknown':
    default:
      return 'Consent unknown';
  }
}

export interface ConsentPatchInput {
  status: ConsentStatus;
  source?: string | null;
  evidence?: string | null;
  existingConsentAt?: string | null;
  now?: Date;
}

export interface ConsentPatchResult {
  consent_status: ConsentStatus;
  consent_at: string | null;
  consent_source: string | null;
  consent_evidence: string | null;
  opted_out_at: string | null;
}

/**
 * Build a validated DB update/insert payload for contact consent fields.
 * Throws an Error if `'opted_in'` is requested without a non-empty source.
 */
export function buildConsentPatch(input: ConsentPatchInput): ConsentPatchResult {
  const nowIso = (input.now ?? new Date()).toISOString();
  const trimmedSource = input.source?.trim() || null;
  const trimmedEvidence = input.evidence?.trim() || null;

  if (input.status === 'opted_in') {
    if (!trimmedSource) {
      throw new Error(
        'Consent source is required when marking a contact as opted-in',
      );
    }
    return {
      consent_status: 'opted_in',
      consent_at: input.existingConsentAt || nowIso,
      consent_source: trimmedSource,
      consent_evidence: trimmedEvidence,
      opted_out_at: null,
    };
  }

  if (input.status === 'opted_out') {
    return {
      consent_status: 'opted_out',
      consent_at: input.existingConsentAt ?? null,
      consent_source: trimmedSource,
      consent_evidence: trimmedEvidence,
      opted_out_at: nowIso,
    };
  }

  return {
    consent_status: 'unknown',
    consent_at: null,
    consent_source: null,
    consent_evidence: null,
    opted_out_at: null,
  };
}
