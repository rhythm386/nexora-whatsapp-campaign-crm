// ============================================================
// Public-API broadcast core.
//
// Splits a broadcast into two phases so the HTTP route can persist +
// acknowledge fast and fan out afterwards (in `after()`):
//
//   createBroadcast()  — validate, resolve contacts, insert the
//                        `broadcasts` row + `broadcast_recipients`
//                        rows (status 'pending'), return a plan.
//   deliverBroadcast() — send each recipient's template via Meta
//                        (phone-variant retry), stamp each recipient
//                        row + the aggregate counts, finalize status.
//
// Recipient rows carry `whatsapp_message_id`, so the inbound webhook's
// status handler (which matches on that column) updates delivered/read
// for API broadcasts exactly as it does for dashboard ones.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { sendTemplateMessage, MetaApiError } from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  parseInternationalPhone,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import type { MessageTemplate } from '@/types';
import { findOrCreateContact } from '@/lib/api/v1/contacts';
import {
  MARKETING_CONSENT_ERROR,
  fetchApprovedMarketingPhones,
  isMarketingTemplate,
  isPhoneApprovedForMarketing,
} from '@/lib/whatsapp/marketing-consent';

/** Thrown by createBroadcast on a caller-visible failure; route maps it. */
export class BroadcastError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'BroadcastError';
    this.code = code;
    this.status = status;
  }
}

export interface BroadcastRecipientInput {
  /** E.164 phone. */
  to: string;
  /** Positional body params for the template ({{1}}, {{2}}…). */
  params?: string[];
}

export interface CreateBroadcastParams {
  name?: string | null;
  templateName: string;
  templateLanguage?: string | null;
  recipients: BroadcastRecipientInput[];
}

interface PlannedRecipient {
  recipientRowId: string;
  phone: string;
  params: string[];
}

export interface BroadcastPlan {
  broadcastId: string;
  accountId: string;
  templateName: string;
  templateLanguage: string;
  phoneNumberId: string;
  accessToken: string;
  templateRow: MessageTemplate | null;
  planned: PlannedRecipient[];
  /** Phones rejected up front (invalid E.164) — counted as failed. */
  rejected: number;
}

export interface CreatedBroadcastPlan extends BroadcastPlan {
  duplicates: number;
}

export const AMBIGUOUS_DELIVERY_PREFIX = 'AMBIGUOUS_DELIVERY:';
export const DELIVERY_BATCH_SIZE = 20;
export const DELIVERY_BATCH_DELAY_MS = 250;
export const MAX_RATE_LIMIT_ATTEMPTS = 3;
export const RATE_LIMIT_BASE_BACKOFF_MS = 1000;
export const RATE_LIMIT_MAX_BACKOFF_MS = 8000;

/**
 * Returns true ONLY for definite rate-limit rejections (HTTP 429) where
 * Meta rejected the request before delivering, making a bounded retry safe.
 */
export function isSafeRateLimitError(err: unknown): boolean {
  if (err instanceof MetaApiError) {
    return err.httpStatus === 429;
  }
  return false;
}

export interface DeliverBroadcastOptions {
  batchSize?: number;
  batchDelayMs?: number;
  maxRateLimitAttempts?: number;
  deadlineMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
}

const defaultSleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

const MAX_RECIPIENTS = 1000;

/**
 * Returns true when an error indicates the request may have reached Meta
 * but the outcome is unknown (timeout, connection reset, 5xx), so
 * automatic/manual retry must NOT blindly resend and risk duplicates.
 */
export function isAmbiguousDeliveryError(err: unknown): boolean {
  if (err instanceof MetaApiError) {
    return err.httpStatus >= 500;
  }
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  return /timeout|timed out|etimedout|econnreset|epipe|und_err_|fetch failed|network/i.test(
    err.message,
  );
}

/**
 * Validate + persist a broadcast, resolving each recipient to a
 * contact. Returns a plan for {@link deliverBroadcast}. Throws
 * {@link BroadcastError} on bad input / missing config / a malformed
 * template / a DB failure — nothing is sent in this phase.
 */
export async function createBroadcast(
  db: SupabaseClient,
  accountId: string,
  auditUserId: string,
  params: CreateBroadcastParams
): Promise<CreatedBroadcastPlan> {
  const { name, templateName, recipients } = params;

  if (!templateName) {
    throw new BroadcastError('bad_request', "'template_name' is required", 400);
  }
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new BroadcastError(
      'bad_request',
      "'recipients' must be a non-empty array of { to, params? }",
      400
    );
  }
  if (recipients.length > MAX_RECIPIENTS) {
    throw new BroadcastError(
      'bad_request',
      `A broadcast is capped at ${MAX_RECIPIENTS} recipients per request; split larger sends`,
      400
    );
  }

  // Config (fail fast + provides the audit trail owner already resolved
  // by the caller). Meta send needs phone_number_id + decrypted token.
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();
  if (configError || !config) {
    throw new BroadcastError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }
  const accessToken = decrypt(config.access_token);

  // Template row (once) for header/button components; guard a
  // malformed local row rather than N identical opaque failures.
  const resolvedTemplate = await resolveTemplateRow(
    db,
    accountId,
    templateName,
    params.templateLanguage
  );
  if (resolvedTemplate.malformed) {
    throw new BroadcastError(
      'template_malformed',
      'Template row is malformed locally — run "Sync from Meta" in Settings to repair it before broadcasting.',
      500
    );
  }
  const templateRow = resolvedTemplate.row;

  // Resolve each recipient to a contact. Invalid phones are dropped
  // (counted as rejected) rather than aborting the whole broadcast.
  // `to` is raw integrator input, so the leading `+` is required — a
  // national-format number would otherwise be delivered to whichever
  // country its leading digits spell (issue #586).
  const resolved: { contactId: string; phone: string; params: string[] }[] = [];
  let rejected = 0;
  for (const r of recipients) {
    const to = typeof r.to === 'string' ? r.to : '';
    const sanitized = parseInternationalPhone(to);
    if (!sanitized) {
      rejected++;
      continue;
    }
    const { id } = await findOrCreateContact(db, accountId, auditUserId, {
      phone: to,
    });
    resolved.push({
      contactId: id,
      phone: sanitized,
      params: Array.isArray(r.params)
        ? r.params.filter((p): p is string => typeof p === 'string')
        : [],
    });
  }

  // Collapse recipients that resolved to the SAME contact (the caller
  // listed a phone twice, or two numbers fuzzy-matched to one contact).
  // Keep the first occurrence so the contact is messaged once and its
  // params aren't silently overwritten by a later duplicate — and so
  // the row↔params pairing below (keyed by contact_id) is unambiguous.
  const seenContact = new Set<string>();
  const dedupedAll = resolved.filter((r) => {
    if (seenContact.has(r.contactId)) return false;
    seenContact.add(r.contactId);
    return true;
  });

  if (dedupedAll.length === 0) {
    throw new BroadcastError(
      'bad_request',
      'No recipients had a valid international phone number (leading + and country code, e.g. +14155550123)',
      400
    );
  }

  let deduped = dedupedAll;
  if (isMarketingTemplate(templateRow)) {
    const approvedPhones = await fetchApprovedMarketingPhones(
      db,
      accountId,
      dedupedAll.map((r) => r.phone)
    );
    const marketingApproved = dedupedAll.filter((r) =>
      isPhoneApprovedForMarketing(r.phone, approvedPhones)
    );
    rejected += dedupedAll.length - marketingApproved.length;
    if (marketingApproved.length === 0) {
      throw new BroadcastError(
        'consent_required',
        MARKETING_CONSENT_ERROR,
        403
      );
    }
    deduped = marketingApproved;
  }

  // Persist the broadcast + its recipients. The count columns
  // (sent/delivered/read/replied/failed) are owned by the DB aggregate
  // trigger (migrations 003/005) and derived purely from
  // broadcast_recipients rows — we deliberately do NOT seed them here
  // (a manual value would be clobbered by the trigger on the first
  // recipient change). `rejected` phones have no recipient row, so they
  // are reported to the caller in the POST response, not in these
  // persisted counts.
  // Insert the parent broadcast and its recipient rows in ONE transaction
  // (migration 037's create_broadcast_with_recipients). Previously these
  // were two separate inserts: if the recipient insert failed, the parent
  // was already persisted with status 'sending' and no recipients, leaving
  // an orphaned campaign that looked like it was sending but had no
  // delivery plan (issue #370). The function body is atomic, so a recipient
  // failure now rolls the parent back and nothing orphaned survives.
  const { data: createdRows, error: createErr } = await db.rpc(
    'create_broadcast_with_recipients',
    {
      p_account_id: accountId,
      p_user_id: auditUserId,
      p_name: name || `API broadcast (${templateName})`,
      p_template_name: templateName,
      p_template_language: resolvedTemplate.language,
      p_total_recipients: deduped.length,
      p_contact_ids: deduped.map((r) => r.contactId),
      // Frozen per-recipient params (migration 038) — without them a
      // resume of this broadcast has no way to reconstruct {{1}}.
      p_template_params: deduped.map((r) => r.params),
    }
  );
  if (createErr || !createdRows || createdRows.length === 0) {
    console.error('[broadcast-core] create broadcast error:', createErr);
    throw new BroadcastError('internal', 'Failed to create broadcast', 500);
  }

  const broadcastId = createdRows[0].broadcast_id as string;

  // Pair each inserted recipient row back to its phone/params by
  // contact_id — unambiguous now that duplicates are collapsed.
  const byContact = new Map(deduped.map((r) => [r.contactId, r]));
  const planned: PlannedRecipient[] = createdRows.map(
    (row: { recipient_id: string; contact_id: string }) => {
      const r = byContact.get(row.contact_id)!;
      return { recipientRowId: row.recipient_id, phone: r.phone, params: r.params };
    }
  );

  return {
    broadcastId,
    accountId,
    templateName,
    templateLanguage: resolvedTemplate.language,
    phoneNumberId: config.phone_number_id,
    accessToken,
    templateRow,
    planned,
    rejected,
    duplicates: resolved.length - deduped.length,
  };
}

/**
 * Fan out a {@link BroadcastPlan}: send each recipient's template
 * (phone-variant retry) and stamp its `broadcast_recipients` row.
 * Best-effort per recipient — one failure never aborts the rest.
 * Designed to run inside `after()`.
 *
 * The per-status count columns on `broadcasts` are owned by the DB
 * aggregate trigger (migrations 003/005): each recipient-row update
 * below advances them automatically, and later Meta delivery/read
 * webhooks keep advancing them. We therefore never write those columns
 * here — only the terminal `status` — otherwise a manual value would
 * race and clobber the trigger-maintained counts.
 */
export async function deliverBroadcast(
  db: SupabaseClient,
  plan: BroadcastPlan,
  options: DeliverBroadcastOptions = {}
): Promise<void> {
  const batchSize = Math.max(1, options.batchSize ?? DELIVERY_BATCH_SIZE);
  const batchDelayMs = Math.max(0, options.batchDelayMs ?? DELIVERY_BATCH_DELAY_MS);
  const maxRateLimitAttempts = Math.max(
    1,
    options.maxRateLimitAttempts ?? MAX_RATE_LIMIT_ATTEMPTS
  );
  const sleep = options.sleep ?? defaultSleep;
  const requiresMarketingConsent = isMarketingTemplate(plan.templateRow);

  for (let start = 0; start < plan.planned.length; start += batchSize) {
    // Stop cleanly before hitting the serverless function timeout so the
    // caller can release delivery_locked_at and leave remaining rows pending
    // for the next cron invocation.
    if (options.deadlineMs && Date.now() >= options.deadlineMs) {
      return;
    }

    // Check if campaign was cancelled mid-execution (tolerant of minimal test mocks).
    try {
      const { data: bcRow } = await db
        .from('broadcasts')
        .select('status')
        .eq('id', plan.broadcastId)
        .maybeSingle();
      if (bcRow && (bcRow as { status?: string }).status === 'cancelled') {
        return;
      }
    } catch {
      // Minimal mock DBs may not implement select().eq().maybeSingle(); continue.
    }

    const batch = plan.planned.slice(start, start + batchSize);

    // Re-check marketing consent per batch so mid-campaign opt-outs take effect immediately.
    const approvedMarketingPhones = requiresMarketingConsent
      ? await fetchApprovedMarketingPhones(
          db,
          plan.accountId,
          batch.map((r) => r.phone)
        )
      : null;

    for (const recipient of batch) {
      if (
        requiresMarketingConsent &&
        approvedMarketingPhones &&
        !isPhoneApprovedForMarketing(recipient.phone, approvedMarketingPhones)
      ) {
        await db
          .from('broadcast_recipients')
          .update({
            status: 'failed',
            error_message: MARKETING_CONSENT_ERROR,
          })
          .eq('id', recipient.recipientRowId);
        continue;
      }

      const variants = phoneVariants(recipient.phone);
      let sentMessageId: string | null = null;
      let lastError: string | null = null;

      for (const variant of variants) {
        let rateAttempt = 0;
        while (rateAttempt < maxRateLimitAttempts) {
          rateAttempt++;
          try {
            const result = await sendTemplateMessage({
              phoneNumberId: plan.phoneNumberId,
              accessToken: plan.accessToken,
              to: variant,
              accountId: plan.accountId,
              templateName: plan.templateName,
              language: plan.templateLanguage,
              template: plan.templateRow ?? undefined,
              params: recipient.params,
            });
            sentMessageId = result.messageId;
            lastError = null;
            break;
          } catch (error) {
            const message =
              error instanceof Error ? error.message : 'Unknown error';
            if (isAmbiguousDeliveryError(error)) {
              lastError = `${AMBIGUOUS_DELIVERY_PREFIX} ${message}`;
              break;
            }
            if (
              isSafeRateLimitError(error) &&
              rateAttempt < maxRateLimitAttempts
            ) {
              const delay = Math.min(
                RATE_LIMIT_BASE_BACKOFF_MS * 2 ** (rateAttempt - 1),
                RATE_LIMIT_MAX_BACKOFF_MS
              );
              await sleep(delay);
              continue;
            }
            lastError = message;
            break;
          }
        }

        if (sentMessageId) break;
        if (
          lastError?.startsWith(AMBIGUOUS_DELIVERY_PREFIX) ||
          !lastError ||
          !isRecipientNotAllowedError(lastError)
        ) {
          break;
        }
      }

      if (sentMessageId) {
        await db
          .from('broadcast_recipients')
          .update({
            status: 'sent',
            sent_at: new Date().toISOString(),
            whatsapp_message_id: sentMessageId,
            error_message: null,
          })
          .eq('id', recipient.recipientRowId);
      } else {
        await db
          .from('broadcast_recipients')
          .update({
            status: 'failed',
            error_message: lastError || 'Unknown error',
          })
          .eq('id', recipient.recipientRowId);
      }
    }

    // Best-effort heartbeat update after each batch.
    try {
      await db
        .from('broadcasts')
        .update({ last_heartbeat_at: new Date().toISOString() })
        .eq('id', plan.broadcastId);
    } catch {
      // Ignore heartbeat errors on minimal mocks.
    }

    if (batchDelayMs > 0 && start + batchSize < plan.planned.length) {
      await sleep(batchDelayMs);
    }
  }

  await finalizeBroadcastStatus(db, plan.broadcastId);
}

/**
 * Flip a broadcast out of `sending` once no recipient is left pending.
 *
 * Derived from the recipient rows rather than from a counter local to
 * one delivery pass: a resume (issue #472) delivers only the leftovers,
 * so "nothing sent *this* pass" must not mark a campaign failed when
 * 800 of its 1 000 recipients went out earlier. `failed` means every
 * single recipient failed; anything else that reached Meta is `sent`,
 * with the per-recipient failures visible in `failed_count`.
 *
 * Per-status counts stay trigger-owned (migrations 003/005) — only the
 * terminal `status` is written here.
 */
export async function finalizeBroadcastStatus(
  db: SupabaseClient,
  broadcastId: string
): Promise<void> {
  const countWhere = async (status: string): Promise<number> => {
    const { count } = await db
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcastId)
      .eq('status', status);
    return count ?? 0;
  };

  // Still work outstanding (a capped resume pass) — leave it 'sending'
  // so the UI keeps offering Resume.
  if ((await countWhere('pending')) > 0) return;

  const failed = await countWhere('failed');
  const { count: total } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId);

  const nowIso = new Date().toISOString();
  await db
    .from('broadcasts')
    .update({
      status: failed > 0 && failed === (total ?? 0) ? 'failed' : 'sent',
      completed_at: nowIso,
      last_heartbeat_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', broadcastId);
}
