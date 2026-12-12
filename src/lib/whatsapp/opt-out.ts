import type { SupabaseClient } from '@supabase/supabase-js';

const OPT_OUT_KEYWORDS = new Set([
  'stop',
  'stop all',
  'unsubscribe',
  'cancel',
  'end',
  'quit',
  'opt out',
  'optout',
]);

/**
 * Normalize an inbound message body for exact opt-out keyword matching.
 * Strips surrounding whitespace, collapses internal spaces/hyphens, and
 * removes trailing punctuation so "STOP!" or "opt-out." matches while
 * ordinary sentences like "please don't stop my order" do not.
 */
export function isOptOutKeyword(text: string | null | undefined): boolean {
  if (!text) return false;
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/[.!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return OPT_OUT_KEYWORDS.has(normalized);
}

export interface InboundOptOutInput {
  accountId: string;
  contactId: string;
  messageText: string | null | undefined;
  occurredAt?: Date;
}

/**
 * If `messageText` is an explicit opt-out keyword, mark the contact as
 * `opted_out` with `opted_out_at` in `contacts`. Idempotent: if the
 * contact is already `opted_out`, preserves the original `opted_out_at`.
 * Never automatically opts a contact back in.
 */
export async function processInboundOptOut(
  db: SupabaseClient,
  input: InboundOptOutInput,
): Promise<boolean> {
  if (!isOptOutKeyword(input.messageText)) return false;

  const optedOutAt = (input.occurredAt ?? new Date()).toISOString();
  const evidence = input.messageText?.trim().slice(0, 120) || 'STOP';

  const { error } = await db
    .from('contacts')
    .update({
      consent_status: 'opted_out',
      opted_out_at: optedOutAt,
      consent_source: 'whatsapp_inbound_keyword',
      consent_evidence: evidence,
    })
    .eq('id', input.contactId)
    .eq('account_id', input.accountId)
    .neq('consent_status', 'opted_out');

  if (error) {
    console.error('[webhook] failed to record inbound opt-out:', error.message);
    return false;
  }

  return true;
}
