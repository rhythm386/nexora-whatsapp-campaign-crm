import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

/**
 * PUT /api/whatsapp/broadcast/[id]/draft
 *
 * Updates an existing draft campaign in-place without creating duplicates.
 */
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;
    const body = await request.json();

    const {
      name,
      template_name,
      template_language,
      template_variables,
      audience_filter,
      header_media_url,
    } = body as {
      name?: string;
      template_name?: string;
      template_language?: string;
      template_variables?: unknown;
      audience_filter?: unknown;
      header_media_url?: string | null;
    };

    if (!name?.trim() || !template_name?.trim()) {
      return NextResponse.json(
        { error: 'Campaign name and template are required' },
        { status: 400 },
      );
    }

    const { data, error } = await supabase
      .from('broadcasts')
      .update({
        name: name.trim(),
        template_name: template_name.trim(),
        template_language: template_language || 'en_US',
        template_variables: template_variables ?? null,
        audience_filter: audience_filter ?? null,
        header_media_url: header_media_url?.trim() || null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('account_id', accountId)
      .eq('status', 'draft')
      .select('id')
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'Draft not found or already sent' },
        { status: 404 },
      );
    }

    return NextResponse.json({ success: true, broadcast_id: data.id });
  } catch (error) {
    return toErrorResponse(error);
  }
}
