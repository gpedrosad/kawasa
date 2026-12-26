import {
  buildPersonalLink,
  getPipelineStage,
  isPipelineStageId,
  isStageAhead,
  SUBSCRIPTION_VALUE,
  type PipelineStageId,
} from "@/config/pipeline";
import { getDb, rowsOrEmpty } from "@/lib/db";
import { logger } from "@/lib/logger";
import { recordConversion } from "@/services/attribution/record-conversion";
import type { ContactRow, ConversationRow } from "@/types/database";

export interface CrmConversationCard {
  id: string;
  stage: PipelineStageId;
  status: string;
  phoneNumber: string | null;
  contactName: string | null;
  contactId: string;
  lastMessageAt: string | null;
  lastMessageText: string | null;
  hasAdTouch: boolean;
  /** Link /empezar?wa= de este contacto, para mandarle por WhatsApp. */
  personalLink: string | null;
}

/** Conversación con los datos de su contacto (null si el join no encuentra ninguno). */
type ConversationListRow = Pick<
  ConversationRow,
  "id" | "stage" | "status" | "contact_id" | "last_message_at"
> & {
  [K in "phone_number" | "profile_name" | "wa_ref"]: ContactRow[K] | null;
};

export async function listCrmConversations(): Promise<CrmConversationCard[]> {
  const db = getDb();

  const rows = await db<ConversationListRow[]>`
    select
      v.id, v.stage, v.status, v.contact_id, v.last_message_at,
      c.phone_number, c.profile_name, c.wa_ref
    from kapso.conversations v
    left join kapso.contacts c on c.id = v.contact_id
    order by v.last_message_at desc nulls last
    limit 200
  `;

  const adTouches = rows.length
    ? await rowsOrEmpty(
        db<{ conversation_id: string }[]>`
          select conversation_id
          from kapso.ad_touches
          where conversation_id in ${db(rows.map((row) => row.id))}
        `,
        "ad touches del CRM",
      )
    : [];
  const touchSet = new Set(adTouches.map((touch) => touch.conversation_id));

  return rows.map((row) => {
    const stage = isPipelineStageId(row.stage) ? row.stage : "nuevo";

    return {
      id: row.id,
      stage,
      status: row.status,
      contactId: row.contact_id,
      phoneNumber: row.phone_number,
      contactName: row.profile_name,
      lastMessageAt: row.last_message_at,
      lastMessageText: null,
      hasAdTouch: touchSet.has(row.id),
      personalLink: row.wa_ref ? buildPersonalLink(row.wa_ref) : null,
    };
  });
}

export async function moveConversationStage(input: {
  conversationId: string;
  stage: PipelineStageId;
}): Promise<{
  conversation: CrmConversationCard;
  conversionRecorded: boolean;
  conversionEvent: string | null;
  conversionStatus: string | null;
}> {
  const stageConfig = getPipelineStage(input.stage);
  const db = getDb();

  const [row] = await db<ConversationListRow[]>`
    with updated as (
      update kapso.conversations
      set stage = ${input.stage}
      where id = ${input.conversationId}
      returning id, stage, status, contact_id, last_message_at
    )
    select updated.*, c.phone_number, c.profile_name, c.wa_ref
    from updated
    left join kapso.contacts c on c.id = updated.contact_id
  `;

  if (!row) {
    throw new Error(`No existe la conversación ${input.conversationId}`);
  }

  let conversionRecorded = false;
  let conversionStatus: string | null = null;
  if (stageConfig.conversionEvent) {
    const isPurchase = stageConfig.conversionEvent === "Purchase";
    const conversion = await recordConversion({
      eventName: stageConfig.conversionEvent,
      conversationId: row.id,
      contactId: row.contact_id,
      // Por contacto: el mismo evento automático y el del kanban no se duplican.
      eventId: `${row.contact_id}:${stageConfig.conversionEvent}`,
      value: isPurchase ? SUBSCRIPTION_VALUE.value : undefined,
      currency: isPurchase ? SUBSCRIPTION_VALUE.currency : undefined,
      customData: {
        pipeline_stage: input.stage,
        source: "crm_kanban",
      },
    });
    conversionRecorded = true;
    conversionStatus = conversion.status;
  }

  logger.info("Conversación movida en funnel", {
    conversationId: input.conversationId,
    stage: input.stage,
    conversionRecorded,
    conversionEvent: stageConfig.conversionEvent,
  });

  return {
    conversation: {
      id: row.id,
      stage: input.stage,
      status: row.status,
      contactId: row.contact_id,
      phoneNumber: row.phone_number,
      contactName: row.profile_name,
      lastMessageAt: row.last_message_at,
      lastMessageText: null,
      hasAdTouch: false,
      personalLink: row.wa_ref ? buildPersonalLink(row.wa_ref) : null,
    },
    conversionRecorded,
    conversionEvent: stageConfig.conversionEvent,
    conversionStatus,
  };
}

/**
 * Avanza la conversación a `stage` si está antes en el embudo (eventos automáticos).
 * No registra conversiones: quien llama ya la registró.
 */
export async function advanceConversationStage(input: {
  conversationId: string;
  stage: PipelineStageId;
}): Promise<boolean> {
  const db = getDb();
  const [row] = await db<{ stage: string }[]>`
    select stage from kapso.conversations where id = ${input.conversationId}
  `;

  const current = row && isPipelineStageId(row.stage) ? row.stage : "nuevo";
  if (!row || !isStageAhead(current, input.stage)) {
    return false;
  }

  await db`
    update kapso.conversations
    set stage = ${input.stage}
    where id = ${input.conversationId}
  `;

  logger.info("Conversación avanzada sola en el funnel", {
    conversationId: input.conversationId,
    from: current,
    to: input.stage,
  });
  return true;
}
