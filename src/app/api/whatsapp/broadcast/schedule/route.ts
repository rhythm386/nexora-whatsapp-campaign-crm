import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { parseScheduledDateTime } from '@/lib/whatsapp/broadcast-schedule';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import {
  MARKETING_CONSENT_ERROR,
  fetchApprovedMarketingPhones,
  isMarketingTemplate,
  isPhoneApprovedForMarketing,
} from '@/lib/whatsapp/marketing-consent';
import { isValidE164, sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils';
import { chunk } from '@/lib/supabase/paged-query';

interface ScheduleRecipientInput {
  contact_id: string;
  phone: string;
  params?: string[];
}

/**
 * POST /api/whatsapp/broadcast/schedule
 *
 * Persists a scheduled campaign + its `broadcast_recipients` (status 'pending')
 * for server-side execution at `scheduled_at`. If `draft_id` is provided,
 * updates that existing draft in-place instead of creating a duplicate.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const body = await request.json();

    const {
      draft_id,
      name,
      template_name,
      template_language,
      template_variables,
      audience_filter,
      header_media_url,
      scheduled_local,
      scheduled_timezone,
      recipients,
    } = body as {
      draft_id?: string | null;
      name?: string;
      template_name?: string;
      template_language?: string;
      template_variables?: unknown;
      audience_filter?: unknown;
      header_media_url?: string | null;
      scheduled_local?: string;
      scheduled_timezone?: string;
      recipients?: ScheduleRecipientInput[];
    };

    if (!name?.trim()) {
      return NextResponse.json(
        { error: 'Campaign name is required' },
        { status: 400 },
      );
    }
    if (!template_name?.trim()) {
      return NextResponse.json(
        { error: 'Template name is required' },
        { status: 400 },
      );
    }
    if (!scheduled_local || !scheduled_timezone) {
      return NextResponse.json(
        { error: 'Scheduled date/time and time zone are required' },
        { status: 400 },
      );
    }

    const parsedSchedule = parseScheduledDateTime(
      scheduled_local,
      scheduled_timezone,
    );
    if (!parsedSchedule.ok) {
      return NextResponse.json(
        { error: parsedSchedule.error },
        { status: 400 },
      );
    }

    if (!Array.isArray(recipients) || recipients.length === 0) {
      return NextResponse.json(
        { error: 'At least one recipient is required' },
        { status: 400 },
      );
    }

    const resolvedTemplate = await resolveTemplateRow(
      supabase,
      accountId,
      template_name,
      template_language,
    );
    if (resolvedTemplate.malformed) {
      return NextResponse.json(
        { error: 'Template row is malformed locally' },
        { status: 500 },
      );
    }

    const validRecipients = recipients.filter((r) => {
      const sanitized = sanitizePhoneForMeta(r.phone ?? '');
      return Boolean(r.contact_id) && isValidE164(sanitized);
    });

    if (validRecipients.length === 0) {
      return NextResponse.json(
        { error: 'No recipients had a valid E.164 phone number' },
        { status: 400 },
      );
    }

    let approvedRecipients = validRecipients;
    let blockedByConsent = 0;

    if (isMarketingTemplate(resolvedTemplate.row)) {
      const approvedPhones = await fetchApprovedMarketingPhones(
        supabase,
        accountId,
        validRecipients.map((r) => sanitizePhoneForMeta(r.phone)),
      );
      approvedRecipients = validRecipients.filter((r) =>
        isPhoneApprovedForMarketing(
          sanitizePhoneForMeta(r.phone),
          approvedPhones,
        ),
      );
      blockedByConsent = validRecipients.length - approvedRecipients.length;

      if (approvedRecipients.length === 0) {
        return NextResponse.json(
          { error: MARKETING_CONSENT_ERROR },
          { status: 403 },
        );
      }
    }

    let broadcastId: string;

    if (draft_id) {
      const { data: updated, error: updateErr } = await supabase
        .from('broadcasts')
        .update({
          name: name.trim(),
          template_name: template_name.trim(),
          template_language: resolvedTemplate.language,
          template_variables: template_variables ?? null,
          audience_filter: audience_filter ?? null,
          header_media_url: header_media_url?.trim() || null,
          scheduled_at: parsedSchedule.utcIso,
          scheduled_timezone: parsedSchedule.timeZone,
          status: 'scheduled',
          total_recipients: approvedRecipients.length,
          cancelled_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', draft_id)
        .eq('account_id', accountId)
        .eq('status', 'draft')
        .select('id')
        .maybeSingle();

      if (updateErr || !updated) {
        return NextResponse.json(
          { error: 'Draft not found or cannot be scheduled' },
          { status: 404 },
        );
      }
      broadcastId = updated.id;

      await supabase
        .from('broadcast_recipients')
        .delete()
        .eq('broadcast_id', broadcastId);
    } else {
      const { data: inserted, error: insertErr } = await supabase
        .from('broadcasts')
        .insert({
          user_id: userId,
          account_id: accountId,
          name: name.trim(),
          template_name: template_name.trim(),
          template_language: resolvedTemplate.language,
          template_variables: template_variables ?? null,
          audience_filter: audience_filter ?? null,
          header_media_url: header_media_url?.trim() || null,
          scheduled_at: parsedSchedule.utcIso,
          scheduled_timezone: parsedSchedule.timeZone,
          status: 'scheduled',
          total_recipients: approvedRecipients.length,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        })
        .select('id')
        .single();

      if (insertErr || !inserted) {
        return NextResponse.json(
          { error: insertErr?.message || 'Failed to schedule broadcast' },
          { status: 500 },
        );
      }
      broadcastId = inserted.id;
    }

    for (const batch of chunk(approvedRecipients, 200)) {
      const rows = batch.map((r) => ({
        broadcast_id: broadcastId,
        contact_id: r.contact_id,
        status: 'pending',
        template_params: Array.isArray(r.params) ? r.params : [],
      }));
      const { error: recErr } = await supabase
        .from('broadcast_recipients')
        .insert(rows);
      if (recErr) {
        return NextResponse.json(
          { error: 'Failed to persist scheduled recipients' },
          { status: 500 },
        );
      }
    }

    return NextResponse.json(
      {
        success: true,
        broadcast_id: broadcastId,
        scheduled_at: parsedSchedule.utcIso,
        scheduled_timezone: parsedSchedule.timeZone,
        scheduled_recipients: approvedRecipients.length,
        blocked_by_consent: blockedByConsent,
      },
      { status: 201 },
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
