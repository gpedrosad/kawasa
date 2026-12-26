import { logger } from "@/lib/logger";
import { getDb, toJsonb } from "@/lib/db";
import type { AdReferral } from "@/types/attribution";

/**
 * Guarda first-touch de ad (CTWA). Idempotente por conversation_id.
 */
export async function persistAdTouch(input: {
  referral: AdReferral;
  contactId: string;
  conversationId: string;
  messageId?: string;
  touchedAt?: string | null;
}): Promise<string | null> {
  const { referral } = input;
  const db = getDb();

  await db`
    insert into kapso.ad_touches (
      contact_id, conversation_id, message_id, source, channel, ctwa_clid,
      source_id, source_type, source_url, headline, body, media_type,
      campaign_id, adset_id, ad_id, utm, raw, touched_at
    ) values (
      ${input.contactId},
      ${input.conversationId},
      ${input.messageId ?? null},
      'meta',
      'ctwa',
      ${referral.ctwaClid ?? null},
      ${referral.sourceId ?? null},
      ${referral.sourceType ?? null},
      ${referral.sourceUrl ?? null},
      ${referral.headline ?? null},
      ${referral.body ?? null},
      ${referral.mediaType ?? null},
      ${referral.campaignId ?? null},
      ${referral.adsetId ?? null},
      ${referral.adId ?? null},
      ${toJsonb(referral.utm ?? {})},
      ${toJsonb(referral.raw)},
      ${input.touchedAt ?? new Date().toISOString()}
    )
    on conflict (conversation_id) do nothing
  `;

  const [touch] = await db<{ id: string }[]>`
    select id from kapso.ad_touches where conversation_id = ${input.conversationId}
  `;

  if (touch) {
    logger.info("Ad touch CTWA listo", {
      adTouchId: touch.id,
      conversationId: input.conversationId,
      ctwaClid: referral.ctwaClid,
      campaignId: referral.campaignId,
    });
  }

  return touch?.id ?? null;
}
