import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

/**
 * POST /api/whatsapp/broadcast/[id]/cancel
 *
 * Atomically cancels a scheduled campaign before it starts sending.
 * Only transitions `status = 'scheduled'` -> `'cancelled'` when no
 * delivery lock is held.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const { id } = await params;
    const nowIso = new Date().toISOString();

    const { data, error } = await supabase
      .from('broadcasts')
      .update({
        status: 'cancelled',
        cancelled_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', id)
      .eq('account_id', accountId)
      .eq('status', 'scheduled')
      .is('delivery_locked_at', null)
      .select('id, status, cancelled_at')
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json(
        { error: 'Campaign is not scheduled or is already executing' },
        { status: 409 },
      );
    }

    return NextResponse.json({ success: true, broadcast: data });
  } catch (error) {
    return toErrorResponse(error);
  }
}
