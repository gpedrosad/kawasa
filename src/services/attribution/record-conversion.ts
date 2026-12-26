import { createHash, randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";
import { getDb, rowsOrEmpty, toJsonb } from "@/lib/db";
import { sendConversion } from "@/services/attribution/meta-capi";
import type {
  RecordConversionInput,
  StoredConversion,
} from "@/types/attribution";
import type { ConversionRow } from "@/types/database";

const CONVERSION_COLUMNS = [
  "id",
  "event_name",
  "event_id",
  "status",
  "conversation_id",
  "ad_touch_id",
  "custom_data",
] as const;

type SavedConversion = Pick<ConversionRow, (typeof CONVERSION_COLUMNS)[number]>;

function defaultEventId(input: RecordConversionInput): string {
  const day = (input.eventTime ? new Date(input.eventTime) : new Date())
    .toISOString()
    .slice(0, 10);
  const basis = [
    input.conversationId ?? input.contactId ?? "anon",
    input.eventName,
    day,
  ].join("|");

  return createHash("sha256").update(basis).digest("hex").slice(0, 32);
}

/**
 * Ad touch de la conversación o, si no hay, el último del contacto: Kapso abre
 * una conversación nueva tras 60 min sin mensajes y el anuncio queda en la primera.
 */
async function findAdTouchId(
  input: RecordConversionInput,
): Promise<string | null> {
  const db = getDb();

  if (input.conversationId) {
    const [touch] = await rowsOrEmpty(
      db<{ id: string }[]>`
        select id from kapso.ad_touches where conversation_id = ${input.conversationId}
      `,
      "ad touch de la conversación",
    );
    if (touch) {
      return touch.id;
    }
  }

  if (input.contactId) {
    const [touch] = await rowsOrEmpty(
      db<{ id: string }[]>`
        select id
        from kapso.ad_touches
        where contact_id = ${input.contactId}
        order by touched_at desc
        limit 1
      `,
      "ad touch del contacto",
    );
    return touch?.id ?? null;
  }

  return null;
}

/**
 * Registra una conversión en KaWa y la manda a Meta CAPI.
 * Idempotente por event_id: si ya existe, no la pisa ni la reenvía.
 */
export async function recordConversion(
  input: RecordConversionInput,
): Promise<StoredConversion> {
  const eventId = input.eventId ?? defaultEventId(input);
  const eventTime = input.eventTime
    ? new Date(input.eventTime).toISOString()
    : new Date().toISOString();
  const adTouchId = await findAdTouchId(input);
  const db = getDb();

  const [inserted] = await db<SavedConversion[]>`
    insert into kapso.conversions (
      contact_id, conversation_id, ad_touch_id, event_name, event_id, event_time,
      value, currency, action_source, status, custom_data, user_data
    ) values (
      ${input.contactId ?? null},
      ${input.conversationId ?? null},
      ${adTouchId},
      ${input.eventName},
      ${eventId},
      ${eventTime},
      ${input.value ?? null},
      ${input.currency ?? "USD"},
      ${input.actionSource ?? "business_messaging"},
      'pending',
      ${toJsonb(input.customData ?? {})},
      ${toJsonb(input.userData ?? { external_id: input.contactId ?? randomUUID() })}
    )
    on conflict (event_id) do nothing
    returning ${db(CONVERSION_COLUMNS)}
  `;

  const created = Boolean(inserted);
  let data = inserted;

  if (!data) {
    [data] = await db<SavedConversion[]>`
      select ${db(CONVERSION_COLUMNS)}
      from kapso.conversions
      where event_id = ${eventId}
    `;
    if (!data) {
      throw new Error(`No se encontró la conversión ${eventId}`);
    }
  }

  let status = data.status as StoredConversion["status"];
  if (created) {
    try {
      status = await sendConversion(data.id);
    } catch (sendError) {
      // Queda pending: el cron diario la reintenta.
      logger.error("Falló el envío a Meta CAPI", {
        conversionId: data.id,
        error: sendError instanceof Error ? sendError.message : String(sendError),
      });
    }
  }

  logger.info("Conversión registrada", {
    conversionId: data.id,
    eventName: data.event_name,
    eventId: data.event_id,
    created,
    status,
    conversationId: data.conversation_id,
    adTouchId: data.ad_touch_id,
  });

  return {
    id: data.id,
    created,
    eventName: data.event_name,
    eventId: data.event_id,
    status,
    conversationId: data.conversation_id,
    adTouchId: data.ad_touch_id,
    customData: data.custom_data,
  };
}
