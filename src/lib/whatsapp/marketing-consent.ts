import type { SupabaseClient } from '@supabase/supabase-js';

import {
  isMarketingApprovedRecipient,
  type ConsentContactLike,
} from '@/lib/contacts/consent';
import { chunk } from '@/lib/supabase/paged-query';
import { normalizePhone, phoneVariants } from '@/lib/whatsapp/phone-utils';
import type { MessageTemplate } from '@/types';

export const MARKETING_CONSENT_ERROR =
  'Recipient does not have explicit WhatsApp marketing opt-in consent';

export function isMarketingTemplate(
  template: Pick<MessageTemplate, 'category'> | null | undefined,
): boolean {
  return template?.category === 'Marketing';
}

interface ConsentRow extends ConsentContactLike {
  id: string;
  phone_normalized?: string | null;
}

/**
 * Given a list of E.164/sanitized phone numbers, return the Set of
 * normalized phones that belong to contacts with explicit `'opted_in'`
 * marketing consent in `accountId`.
 */
export async function fetchApprovedMarketingPhones(
  db: SupabaseClient,
  accountId: string,
  phones: readonly string[],
): Promise<Set<string>> {
  const candidates = new Set<string>();
  for (const phone of phones) {
    for (const variant of phoneVariants(phone)) {
      const norm = normalizePhone(variant);
      if (norm) candidates.add(norm);
    }
  }

  const approved = new Set<string>();
  if (candidates.size === 0) return approved;

  for (const batch of chunk([...candidates])) {
    const { data, error } = await db
      .from('contacts')
      .select('id, phone_normalized, consent_status, consent_at, consent_source')
      .eq('account_id', accountId)
      .in('phone_normalized', batch);

    if (error || !data) continue;
    for (const row of data as ConsentRow[]) {
      if (row.phone_normalized && isMarketingApprovedRecipient(row)) {
        approved.add(row.phone_normalized);
      }
    }
  }

  return approved;
}

/**
 * Check whether a sanitized phone (or any of its trunk variants) is in
 * the approved Set returned by {@link fetchApprovedMarketingPhones}.
 */
export function isPhoneApprovedForMarketing(
  phone: string,
  approvedNormalizedPhones: ReadonlySet<string>,
): boolean {
  for (const variant of phoneVariants(phone)) {
    const norm = normalizePhone(variant);
    if (norm && approvedNormalizedPhones.has(norm)) return true;
  }
  return false;
}
