import { getEnv } from "@/config/env";
import { logger } from "@/lib/logger";
import { getDb, rowsOrEmpty, toJsonb } from "@/lib/db";
import type { ConversionStatus } from "@/types/attribution";
import type { AdTouchRow, ConversionRow, Json } from "@/types/database";

const GRAPH_URL = "https://graph.facebook.com/v21.0";
const MAX_ATTEMPTS = 5;

/** Filas viejas del kanban usaban nombres que Meta no acepta en business_messaging. */
const LEGACY_EVENT_NAMES: Record<string, string> = {
  Lead: "QualifiedLead",
  Subscribe: "Purchase",
};

export function toMetaEventName(eventName: string): string {
  return LEGACY_EVENT_NAMES[eventName] ?? eventName;
}

export interface CapiEventInput {
  eventName: string;
  eventTime: string;
  ctwaClid: string;
  wabaId: string;
  value?: number | null;
  currency?: string | null;
}

/**
 * Evento de Conversions API for Business Messaging (WhatsApp, atribuido por ctwa_clid).
 * Meta no deduplica estos eventos: la unicidad la da conversions.event_id.
 */
export function buildCapiEvent(input: CapiEventInput): Record<string, unknown> {
  const event: Record<string, unknown> = {
    event_name: toMetaEventName(input.eventName),
    event_time: Math.floor(new Date(input.eventTime).getTime() / 1000),
    action_source: "business_messaging",
    messaging_channel: "whatsapp",
    user_data: {
      whatsapp_business_account_id: input.wabaId,
      ctwa_clid: input.ctwaClid,
    },
  };

  if (input.value != null && input.currency) {
    event.custom_data = { currency: input.currency, value: Number(input.value) };
  }

  return event;
}

/**
 * Manda una conversión a Meta y deja el resultado en la fila.
 * Sin token o dataset no hace nada (queda pending). Sin ctwa_clid queda skipped:
 * la persona no vino de un anuncio y no hay a qué atribuirla.
 */
export async function sendConversion(
  conversionId: string,
): Promise<ConversionStatus> {
  const env = getEnv();
  const db = getDb();

  const [conversion] = await db<
    Pick<
      ConversionRow,
      | "event_name"
      | "event_time"
      | "value"
      | "currency"
      | "status"
      | "attempts"
      | "ad_touch_id"
    >[]
  >`
    select event_name, event_time, value, currency, status, attempts, ad_touch_id
    from kapso.conversions
    where id = ${conversionId}
  `;

  if (!conversion) {
    throw new Error(`No existe la conversión ${conversionId}`);
  }

  const current = conversion.status as ConversionStatus;
  if (current === "sent" || current === "skipped") {
    return current;
  }

  if (!env.META_CAPI_ACCESS_TOKEN || !env.META_DATASET_ID) {
    logger.info("CAPI sin configurar: la conversión queda pending", {
      conversionId,
    });
    return "pending";
  }

  const [touch] = conversion.ad_touch_id
    ? await rowsOrEmpty(
        db<Pick<AdTouchRow, "ctwa_clid">[]>`
          select ctwa_clid from kapso.ad_touches where id = ${conversion.ad_touch_id}
        `,
        "ad touch de la conversión",
      )
    : [];

  if (!touch?.ctwa_clid) {
    await rowsOrEmpty(
      db`
        update kapso.conversions
        set status = 'skipped',
            error_message = 'Sin ctwa_clid: no vino de un anuncio'
        where id = ${conversionId}
      `,
      "marcar conversión skipped",
    );
    return "skipped";
  }

  const body: Record<string, unknown> = {
    data: [
      buildCapiEvent({
        eventName: conversion.event_name,
        eventTime: conversion.event_time,
        ctwaClid: touch.ctwa_clid,
        wabaId: env.META_WABA_ID,
        value: conversion.value,
        currency: conversion.currency,
      }),
    ],
  };
  if (env.META_TEST_EVENT_CODE) {
    body.test_event_code = env.META_TEST_EVENT_CODE;
  }

  let status: ConversionStatus = "failed";
  let metaResponse: Json = null;
  let errorMessage: string | null = null;

  try {
    const response = await fetch(
      `${GRAPH_URL}/${env.META_DATASET_ID}/events?access_token=${encodeURIComponent(env.META_CAPI_ACCESS_TOKEN)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      },
    );
    const json = (await response.json()) as {
      events_received?: number;
      error?: { message?: string };
    };
    metaResponse = json as Json;

    if (response.ok && (json.events_received ?? 0) > 0) {
      status = "sent";
    } else {
      errorMessage = json.error?.message ?? `HTTP ${response.status}`;
    }
  } catch (fetchError) {
    errorMessage =
      fetchError instanceof Error ? fetchError.message : String(fetchError);
  }

  await db`
    update kapso.conversions
    set status = ${status},
        meta_response = ${toJsonb(metaResponse)},
        error_message = ${errorMessage},
        attempts = ${conversion.attempts + 1},
        sent_at = ${status === "sent" ? new Date().toISOString() : null}
    where id = ${conversionId}
  `;

  logger.info("Conversión enviada a Meta CAPI", {
    conversionId,
    eventName: toMetaEventName(conversion.event_name),
    status,
    error: errorMessage,
  });

  return status;
}

/** Reintenta las pending y failed (cron diario o a mano). */
export async function sendPendingConversions(limit = 50): Promise<{
  processed: number;
  byStatus: Record<string, number>;
}> {
  const rows = await getDb()<{ id: string }[]>`
    select id
    from kapso.conversions
    where status in ('pending', 'failed')
      and attempts < ${MAX_ATTEMPTS}
    order by created_at asc
    limit ${limit}
  `;

  const byStatus: Record<string, number> = {};
  for (const row of rows) {
    try {
      const status = await sendConversion(row.id);
      byStatus[status] = (byStatus[status] ?? 0) + 1;
    } catch (sendError) {
      byStatus.error = (byStatus.error ?? 0) + 1;
      logger.error("Falló el reintento de conversión", {
        conversionId: row.id,
        error: sendError instanceof Error ? sendError.message : String(sendError),
      });
    }
  }

  return { processed: rows.length, byStatus };
}
