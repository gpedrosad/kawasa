import { getDb, toJsonb } from "@/lib/db";
import { logger } from "@/lib/logger";
import { persistAdTouch } from "@/services/attribution/persist-ad-touch";
import type { Json } from "@/types/database";
import type { Conversation, IncomingMessage, Media } from "@/types/whatsapp";

export function toMediaJson(media: Media | undefined): Json | null {
  if (!media) {
    return null;
  }

  return {
    id: media.id ?? null,
    link: media.link ?? null,
    mime_type: media.mimeType ?? null,
    filename: media.filename ?? null,
    caption: media.caption ?? null,
    voice: media.voice ?? null,
    url: media.url ?? null,
  };
}

export function resolveOccurredAt(timestamp: string | undefined): string | null {
  if (!timestamp) {
    return null;
  }

  const asNumber = Number(timestamp);
  if (Number.isFinite(asNumber) && asNumber > 0) {
    const ms = asNumber < 1e12 ? asNumber * 1000 : asNumber;
    return new Date(ms).toISOString();
  }

  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Persiste contacto + conversación + mensaje entrante en KaWa (3 tablas).
 * Idempotente por provider_message_id (wamid).
 */
export async function persistIncomingMessage(input: {
  message: IncomingMessage;
  conversation?: Conversation;
  profileName?: string;
}): Promise<{ contactId: string; conversationId: string; messageId: string } | null> {
  const { message, conversation } = input;
  const phone = message.from?.trim();
  const conversationId = message.conversationId ?? conversation?.id;

  if (!phone || !conversationId) {
    logger.warn("persistIncoming: falta phone o conversationId", {
      messageId: message.id,
      phone,
      conversationId,
    });
    return null;
  }

  const db = getDb();
  const occurredAt = resolveOccurredAt(message.timestamp);
  const lastMessageAt = occurredAt ?? new Date().toISOString();
  const profileName =
    input.profileName ?? conversation?.contactName ?? message.contactName;

  // Sin nombre no pisamos el que ya tenga el contacto.
  const [contact] = await db<[{ id: string }]>`
    insert into kapso.contacts as c (phone_number, wa_id, profile_name)
    values (${phone}, ${phone}, ${profileName || null})
    on conflict (phone_number) do update set
      wa_id = excluded.wa_id,
      profile_name = coalesce(excluded.profile_name, c.profile_name)
    returning id
  `;

  await db`
    insert into kapso.conversations (
      id, contact_id, phone_number_id, status, last_message_at, last_inbound_at
    ) values (
      ${conversationId},
      ${contact.id},
      ${message.phoneNumberId ?? conversation?.phoneNumberId ?? null},
      ${conversation?.status ?? "active"},
      ${lastMessageAt},
      ${lastMessageAt}
    )
    on conflict (id) do update set
      contact_id = excluded.contact_id,
      phone_number_id = excluded.phone_number_id,
      status = excluded.status,
      last_message_at = excluded.last_message_at,
      last_inbound_at = excluded.last_inbound_at
  `;

  const [savedMessage] = await db<[{ id: string }]>`
    insert into kapso.messages (
      provider_message_id, conversation_id, contact_id, direction, type, status,
      text, media, occurred_at, raw
    ) values (
      ${message.id},
      ${conversationId},
      ${contact.id},
      'inbound',
      ${message.type},
      ${message.status ?? "received"},
      ${message.text ?? null},
      ${toJsonb(toMediaJson(message.media))},
      ${occurredAt},
      ${toJsonb(message.raw)}
    )
    on conflict (provider_message_id) do update set
      conversation_id = excluded.conversation_id,
      contact_id = excluded.contact_id,
      direction = excluded.direction,
      type = excluded.type,
      status = excluded.status,
      text = excluded.text,
      media = excluded.media,
      occurred_at = excluded.occurred_at,
      raw = excluded.raw
    returning id
  `;

  if (message.referral) {
    try {
      await persistAdTouch({
        referral: message.referral,
        contactId: contact.id,
        conversationId,
        messageId: savedMessage.id,
        touchedAt: occurredAt,
      });
    } catch (error) {
      logger.warn("No se pudo persistir ad touch CTWA", {
        conversationId,
        messageId: message.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  logger.info("Mensaje entrante persistido en KaWa", {
    contactId: contact.id,
    conversationId,
    messageId: savedMessage.id,
    providerMessageId: message.id,
    hasReferral: Boolean(message.referral),
  });

  return {
    contactId: contact.id,
    conversationId,
    messageId: savedMessage.id,
  };
}
