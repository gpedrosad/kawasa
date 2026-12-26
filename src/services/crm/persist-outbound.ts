import { getDb, toJsonb } from "@/lib/db";
import { logger } from "@/lib/logger";
import {
  resolveOccurredAt,
  toMediaJson,
} from "@/services/crm/persist-incoming";
import type { Conversation, IncomingMessage } from "@/types/whatsapp";

const STATUS_RANK: Record<string, number> = {
  pending: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 4,
};

function rank(status: string | undefined): number {
  return status ? (STATUS_RANK[status] ?? -1) : -1;
}

/**
 * Persiste un mensaje saliente (flujo, API o escrito desde la app) en KaWa.
 * Llega por los eventos message.sent / delivered / read / failed: el primero
 * crea la fila y los siguientes solo suben el estado (nunca lo bajan).
 */
export async function persistOutboundMessage(input: {
  message: IncomingMessage;
  conversation?: Conversation;
  eventStatus?: string;
}): Promise<void> {
  const { message, conversation } = input;
  const status =
    rank(input.eventStatus) >= rank(message.status)
      ? input.eventStatus
      : message.status;

  const db = getDb();

  const [existing] = await db<{ id: string; status: string }[]>`
    select id, status from kapso.messages where provider_message_id = ${message.id}
  `;

  if (existing) {
    if (status && rank(status) > rank(existing.status)) {
      await db`
        update kapso.messages set status = ${status} where id = ${existing.id}
      `;
    }
    return;
  }

  const phone = (
    conversation?.phoneNumber ??
    message.contactPhone ??
    message.to
  )?.trim();
  const conversationId = message.conversationId ?? conversation?.id;

  if (!phone || !conversationId) {
    logger.warn("persistOutbound: falta phone o conversationId", {
      messageId: message.id,
      phone,
      conversationId,
    });
    return;
  }

  const occurredAt =
    resolveOccurredAt(message.timestamp) ?? new Date().toISOString();

  // No pisar el nombre del contacto: solo se crea si no existe.
  let [contact] = await db<{ id: string }[]>`
    select id from kapso.contacts where phone_number = ${phone}
  `;
  if (!contact) {
    [contact] = await db<[{ id: string }]>`
      insert into kapso.contacts (phone_number, wa_id, profile_name)
      values (
        ${phone},
        ${phone},
        ${conversation?.contactName ?? message.contactName ?? null}
      )
      on conflict (phone_number) do update set
        wa_id = excluded.wa_id,
        profile_name = excluded.profile_name
      returning id
    `;
  }
  const contactId = contact.id;

  await db`
    insert into kapso.conversations (
      id, contact_id, phone_number_id, last_message_at, last_outbound_at
    ) values (
      ${conversationId},
      ${contactId},
      ${message.phoneNumberId ?? conversation?.phoneNumberId ?? null},
      ${occurredAt},
      ${occurredAt}
    )
    on conflict (id) do update set
      contact_id = excluded.contact_id,
      phone_number_id = excluded.phone_number_id,
      last_message_at = excluded.last_message_at,
      last_outbound_at = excluded.last_outbound_at
  `;

  await db`
    insert into kapso.messages (
      provider_message_id, conversation_id, contact_id, direction, type, status,
      text, media, occurred_at, raw
    ) values (
      ${message.id},
      ${conversationId},
      ${contactId},
      'outbound',
      ${message.type},
      ${status ?? "sent"},
      ${message.text ?? null},
      ${toJsonb(toMediaJson(message.media))},
      ${occurredAt},
      ${toJsonb(message.raw)}
    )
    on conflict (provider_message_id) do nothing
  `;

  logger.info("Mensaje saliente persistido en KaWa", {
    contactId,
    conversationId,
    providerMessageId: message.id,
    origin: message.origin,
  });
}
