import { NextResponse } from "next/server";
import { z } from "zod";
import { getEnv } from "@/config/env";
import { getDb, rowsOrEmpty } from "@/lib/db";
import { recordConversion } from "@/services/attribution/record-conversion";
import { advanceConversationStage } from "@/services/crm/pipeline";
import { hasBearerSecret } from "@/utils/bearer-secret";
import { argentinePhoneCandidates } from "@/utils/phone";
import {
  AppError,
  handleApiError,
  UnauthorizedError,
  ValidationError,
} from "@/utils/errors";

export const runtime = "nodejs";

/**
 * AgendApp avisa los escalones que pasan en la web. Identifica a la persona por el
 * código del link personal (`ref`) o por el WhatsApp que puso en /suscribirse (`phone`),
 * cuando llegó por el link genérico /empezar. Si vienen los dos y el código no se
 * reconoce, se prueba con el teléfono:
 * - InitiateCheckout: abrió /suscribirse desde /empezar?wa=<código>, o mandó el formulario
 * - Purchase: pagó la primera cuota
 * Por teléfono solo cuenta si el contacto escribió desde un anuncio (si no, 404).
 * Auth: Authorization: Bearer KAWA_ATTRIBUTION_SECRET.
 */
const bodySchema = z
  .object({
    ref: z.string().regex(/^[a-f0-9]{8}$/).optional(),
    phone: z.string().min(8).max(20).optional(),
    event: z.enum(["InitiateCheckout", "Purchase"]),
    value: z.number().positive().optional(),
    currency: z.string().length(3).optional(),
  })
  .refine((body) => body.ref || body.phone, { message: "Falta ref o phone" });

type ContactMatch = { contactId: string; matchedBy: "wa_ref" | "phone" };

async function findContact(
  ref: string | undefined,
  phone: string | undefined,
): Promise<ContactMatch | null> {
  if (ref) {
    const [contact] = await getDb()<{ id: string }[]>`
      select id from kapso.contacts where wa_ref = ${ref}
    `;
    if (contact) {
      return { contactId: contact.id, matchedBy: "wa_ref" };
    }
  }

  const contactId = phone ? await findAdContactIdByPhone(phone) : null;
  return contactId ? { contactId, matchedBy: "phone" } : null;
}

/** Un teléfono cualquiera no alcanza: tiene que haber escrito desde un anuncio. */
async function findAdContactIdByPhone(phone: string): Promise<string | null> {
  const db = getDb();
  const candidates = argentinePhoneCandidates(phone);
  if (candidates.length === 0) {
    return null;
  }

  const [touch] = await db<{ contact_id: string }[]>`
    select t.contact_id
    from kapso.ad_touches t
    join kapso.contacts c on c.id = t.contact_id
    where c.phone_number in ${db(candidates)}
      and t.ctwa_clid is not null
    order by t.touched_at desc
    limit 1
  `;
  return touch?.contact_id ?? null;
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const env = getEnv();
    if (
      !hasBearerSecret(request.headers.get("authorization"), [
        env.KAWA_ATTRIBUTION_SECRET,
      ])
    ) {
      throw new UnauthorizedError("Clave de atribución inválida");
    }

    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) {
      throw new ValidationError("Payload inválido", parsed.error.issues);
    }
    const { ref, phone, event, value, currency } = parsed.data;

    const match = await findContact(ref, phone);
    if (!match) {
      throw new AppError(
        ref ? "Código de link desconocido" : "Teléfono sin contacto de anuncio",
        { statusCode: 404, code: "NOT_FOUND" },
      );
    }

    const { contactId, matchedBy } = match;

    const [conversation] = await rowsOrEmpty(
      getDb()<{ id: string }[]>`
        select id
        from kapso.conversations
        where contact_id = ${contactId}
        order by last_message_at desc nulls last
        limit 1
      `,
      "conversación del contacto (attribution/events)",
    );

    const conversion = await recordConversion({
      eventName: event,
      contactId,
      conversationId: conversation?.id,
      eventId: `${contactId}:${event}`,
      value,
      currency,
      customData: { source: "agendapp", matched_by: matchedBy },
    });

    if (event === "Purchase" && conversation?.id) {
      await advanceConversationStage({
        conversationId: conversation.id,
        stage: "ganado",
      });
    }

    return NextResponse.json({
      ok: true,
      data: { created: conversion.created, status: conversion.status },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
