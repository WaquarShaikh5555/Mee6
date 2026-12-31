import { getSupabaseClient, isSupabaseConfigured } from '@/auth/supabaseClient';

/** A Pro gift the owner sent this person and that they have not seen yet. */
export type ProGift = {
  id: string;
  senderName: string;
  days: number;
  createdAt: string;
};

/**
 * Gifts waiting to be shown. Empty when offline, unconfigured, or signed out —
 * a gift that cannot be fetched now is simply shown on a later open.
 */
export async function fetchPendingGifts(): Promise<ProGift[]> {
  if (!isSupabaseConfigured()) return [];

  try {
    const { data, error } = await getSupabaseClient().rpc('my_pending_gifts');
    if (error || !Array.isArray(data)) return [];

    return (data as Array<Record<string, unknown>>)
      .filter((row) => typeof row.id === 'string')
      .map((row) => ({
        id: String(row.id),
        senderName:
          typeof row.sender_name === 'string' && row.sender_name.trim()
            ? row.sender_name.trim()
            : 'the owner',
        days: Number.isFinite(Number(row.days)) ? Math.max(1, Number(row.days)) : 30,
        createdAt: typeof row.created_at === 'string' ? row.created_at : '',
      }));
  } catch {
    return [];
  }
}

/** Marks a gift as seen, so it is never shown again. Failure is retried on the next open. */
export async function acknowledgeGift(id: string): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;

  try {
    const { error } = await getSupabaseClient().rpc('acknowledge_pro_gift', { p_id: id });
    return !error;
  } catch {
    return false;
  }
}

/** The sentence shown to the recipient. */
export function giftMessage(gift: ProGift): string {
  return `You have been gifted ${gift.days} days of Pro subscription by ${gift.senderName}.`;
}
