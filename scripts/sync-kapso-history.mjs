#!/usr/bin/env node
/**
 * Copia al esquema kapso (base de AgendApp) el historial de Kapso: mensajes entrantes
 * y salientes, y los anuncios de origen (ad_touches) que traen en `referral`.
 * Completa lo que el webhook no guardó: mensajes viejos, salientes previos al
 * 2026-10-14 o cualquier hueco por caídas. Idempotente: no pisa mensajes (wamid) ni
 * ad_touches que ya estén en la base.
 *
 *   npm run sync:kapso                      # todo el historial
 *   npm run sync:kapso -- --since=2026-10-01  # conversaciones activas desde esa fecha
 *   npm run sync:kapso -- --dry-run         # solo lee Kapso y cuenta; no se conecta a la base
 */
import postgres from "postgres";

const KAPSO_BASE = "https://api.kapso.ai/platform/v1";
const { KAPSO_API_KEY, KAPSO_PHONE_NUMBER_ID, KAWA_DATABASE_URL } = process.env;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const since = args
  .find((arg) => arg.startsWith("--since="))
  ?.slice("--since=".length);

// Un --dry-run mal escrito no puede terminar escribiendo.
const unknownArg = args.find(
  (arg) => arg !== "--dry-run" && !arg.startsWith("--since="),
);
if (unknownArg) {
  console.error(`Opción desconocida: ${unknownArg}`);
  process.exit(1);
}

for (const [name, value] of Object.entries({
  KAPSO_API_KEY,
  KAPSO_PHONE_NUMBER_ID,
  ...(dryRun ? {} : { KAWA_DATABASE_URL }),
})) {
  if (!value) {
    console.error(`Falta ${name}`);
    process.exit(1);
  }
}

/** Mismas opciones que src/lib/db.ts (pooler en modo transaction). null en simulación. */
const sql = dryRun
  ? null
  : postgres(KAWA_DATABASE_URL, {
      ssl: "require",
      prepare: false,
      max_pipeline: 1,
      max: 1,
      idle_timeout: 20,
      connect_timeout: 10,
      query_timeout: 60,
      fetch_types: false,
      connection: { application_name: "kawasa-sync" },
    });

const MESSAGE_COLUMNS = [
  "provider_message_id",
  "conversation_id",
  "contact_id",
  "direction",
  "type",
  "status",
  "text",
  "media",
  "context_message_id",
  "occurred_at",
  "raw",
];
/** Filas por insert, lejos del máximo de 65.535 parámetros de Postgres. */
const INSERT_CHUNK = 500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** GET a Kapso con pausa entre pedidos y reintento ante 429. */
async function kapsoGet(path) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    await sleep(1200);
    const res = await fetch(`${KAPSO_BASE}${path}`, {
      headers: { "X-API-Key": KAPSO_API_KEY },
    });
    if (res.status === 429) {
      await sleep(5000 * attempt);
      continue;
    }
    if (!res.ok) {
      throw new Error(`Kapso ${res.status} en ${path}`);
    }
    return res.json();
  }
  throw new Error(`Kapso 429 persistente en ${path}`);
}

async function* paginate(path) {
  for (let page = 1; ; page += 1) {
    const sep = path.includes("?") ? "&" : "?";
    const body = await kapsoGet(`${path}${sep}per_page=100&page=${page}`);
    yield* body.data ?? [];
    if (!body.meta?.has_next) {
      return;
    }
  }
}

function toIso(timestamp) {
  const n = Number(timestamp);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null;
}

function toMedia(message) {
  const kapso = message.kapso ?? {};
  const block = message[message.type] ?? {};
  if (!kapso.has_media && !block.id) {
    return null;
  }
  return {
    id: block.id ?? null,
    link: block.link ?? null,
    mime_type: kapso.media_data?.content_type ?? block.mime_type ?? null,
    filename: kapso.media_data?.filename ?? block.filename ?? null,
    caption: block.caption ?? null,
    voice: block.voice ?? null,
    url: kapso.media_url ?? kapso.media_data?.url ?? null,
  };
}

function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : undefined;
}

function pickString(source, ...keys) {
  return (
    keys
      .map((key) => source[key])
      .find((value) => typeof value === "string" && value.length > 0) ?? null
  );
}

function parseUtm(url) {
  try {
    return Object.fromEntries(
      [...new URL(url).searchParams].filter(
        ([key, value]) => key.startsWith("utm_") && value,
      ),
    );
  } catch {
    return {};
  }
}

/** Columnas de ad_touches. Misma lógica que src/services/attribution/extract-referral.ts. */
function toAdTouch(message) {
  const referral =
    asRecord(message.referral) ?? asRecord(asRecord(message.kapso)?.referral);
  if (!referral) {
    return null;
  }

  const touch = {
    ctwa_clid: pickString(referral, "ctwa_clid", "ctwaClid"),
    source_id: pickString(referral, "source_id", "sourceId"),
    source_type: pickString(referral, "source_type", "sourceType"),
    source_url: pickString(referral, "source_url", "sourceUrl"),
  };
  if (!Object.values(touch).some(Boolean)) {
    return null;
  }

  return {
    ...touch,
    headline: pickString(referral, "headline"),
    body: pickString(referral, "body"),
    media_type: pickString(referral, "media_type", "mediaType"),
    campaign_id: pickString(referral, "campaign_id", "campaignId"),
    adset_id: pickString(
      referral,
      "adset_id",
      "adSetId",
      "adsetId",
      "adgroup_id",
      "adgroupId",
    ),
    ad_id: pickString(referral, "ad_id", "adId"),
    utm: parseUtm(touch.source_url),
    raw: referral,
  };
}

async function upsertContact(phone, name) {
  const [contact] = await sql`
    insert into kapso.contacts as c (phone_number, wa_id, profile_name)
    values (${phone}, ${phone}, ${name || null})
    on conflict (phone_number) do update set
      wa_id = excluded.wa_id,
      profile_name = coalesce(excluded.profile_name, c.profile_name)
    returning id
  `;
  return contact.id;
}

async function upsertConversation(conversation, contactId) {
  await sql`
    insert into kapso.conversations (
      id, contact_id, phone_number_id, status,
      last_message_at, last_inbound_at, last_outbound_at
    ) values (
      ${conversation.id},
      ${contactId},
      ${conversation.phone_number_id ?? null},
      ${conversation.status ?? "active"},
      ${conversation.last_active_at ?? null},
      ${conversation.kapso?.last_inbound_at ?? null},
      ${conversation.kapso?.last_outbound_at ?? null}
    )
    on conflict (id) do update set
      contact_id = excluded.contact_id,
      phone_number_id = excluded.phone_number_id,
      status = excluded.status,
      last_message_at = excluded.last_message_at,
      last_inbound_at = excluded.last_inbound_at,
      last_outbound_at = excluded.last_outbound_at
  `;
}

/** Inserta los mensajes que falten y devuelve cuántos eran nuevos. */
async function insertMessages(messages, conversationId, contactId) {
  const rows = messages.map((message) => {
    const media = toMedia(message);
    return {
      provider_message_id: message.id,
      conversation_id: conversationId,
      contact_id: contactId,
      direction: directionOf(message),
      type: message.type ?? "unknown",
      status: message.kapso?.status ?? "received",
      text: message.kapso?.content ?? message.text?.body ?? null,
      media: media && sql.json(media),
      context_message_id: message.context?.id ?? null,
      occurred_at: toIso(message.timestamp),
      raw: sql.json(message),
    };
  });

  let inserted = 0;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const result = await sql`
      insert into kapso.messages ${sql(rows.slice(i, i + INSERT_CHUNK), MESSAGE_COLUMNS)}
      on conflict (provider_message_id) do nothing
      returning id
    `;
    inserted += result.length;
  }
  return inserted;
}

/**
 * Primer anuncio de cada conversación. Sin destino en el on conflict a propósito: además
 * de una fila por conversación, ctwa_clid es único entre todas.
 */
async function insertAdTouch({ touch, contactId, conversationId, messageId, touchedAt }) {
  const result = await sql`
    insert into kapso.ad_touches (
      contact_id, conversation_id, message_id, source, channel, ctwa_clid,
      source_id, source_type, source_url, headline, body, media_type,
      campaign_id, adset_id, ad_id, utm, raw, touched_at
    ) values (
      ${contactId},
      ${conversationId},
      (select id from kapso.messages where provider_message_id = ${messageId}),
      'meta',
      'ctwa',
      ${touch.ctwa_clid},
      ${touch.source_id},
      ${touch.source_type},
      ${touch.source_url},
      ${touch.headline},
      ${touch.body},
      ${touch.media_type},
      ${touch.campaign_id},
      ${touch.adset_id},
      ${touch.ad_id},
      ${sql.json(touch.utm)},
      ${sql.json(touch.raw)},
      ${touchedAt}
    )
    on conflict do nothing
    returning id
  `;
  return result.length;
}

function directionOf(message) {
  return message.kapso?.direction === "outbound" ? "outbound" : "inbound";
}

const phones = new Set();
const wamids = new Set();
const adTouches = [];
const totals = { conversations: 0, skipped: 0, newMessages: 0, newAdTouches: 0 };

async function syncConversation(conversation) {
  const messages = [];
  for await (const message of paginate(
    `/whatsapp/messages?conversation_id=${conversation.id}`,
  )) {
    messages.push(message);
  }
  if (messages.length === 0) {
    return;
  }

  const phone = conversation.phone_number ?? messages[0].kapso?.phone_number;
  if (!phone) {
    totals.skipped += 1;
    console.warn(`${conversation.id}: sin teléfono, se saltea`);
    return;
  }

  totals.conversations += 1;
  phones.add(phone);
  messages.forEach((message) => wamids.add(message.id));

  let contactId = null;
  if (!dryRun) {
    contactId = await upsertContact(
      phone,
      conversation.kapso?.contact_name ?? conversation.contact_name,
    );
    await upsertConversation(conversation, contactId);
    const inserted = await insertMessages(messages, conversation.id, contactId);
    totals.newMessages += inserted;
    if (inserted > 0) {
      console.log(`${conversation.id}: +${inserted}/${messages.length}`);
    }
  }

  for (const message of messages) {
    // Igual que el webhook: solo los mensajes entrantes traen un clic en un anuncio.
    const touch = directionOf(message) === "inbound" ? toAdTouch(message) : null;
    if (touch) {
      adTouches.push({
        touch,
        contactId,
        conversationId: conversation.id,
        messageId: message.id,
        touchedAt: toIso(message.timestamp) ?? new Date().toISOString(),
      });
    }
  }
}

/**
 * Van al final y del más viejo al más nuevo, como los habría recibido el webhook: Kapso
 * lista las conversaciones en otro orden y ganaría un clic posterior.
 */
async function syncAdTouches() {
  adTouches.sort((a, b) => a.touchedAt.localeCompare(b.touchedAt));

  const conversationIds = new Set();
  const clids = new Set();
  for (const item of adTouches) {
    if (!dryRun) {
      totals.newAdTouches += await insertAdTouch(item);
      continue;
    }
    const clid = item.touch.ctwa_clid;
    if (!conversationIds.has(item.conversationId) && !(clid && clids.has(clid))) {
      conversationIds.add(item.conversationId);
      if (clid) clids.add(clid);
      totals.newAdTouches += 1;
    }
  }
}

async function printTotals() {
  if (totals.skipped > 0) {
    console.log(`Conversaciones salteadas por no tener teléfono: ${totals.skipped}`);
  }

  if (dryRun) {
    console.log("Simulación: no se escribió nada ni se consultó la base. Traería de Kapso:");
    console.log(`  contactos:      ${phones.size}`);
    console.log(`  conversaciones: ${totals.conversations}`);
    console.log(`  mensajes:       ${wamids.size}`);
    console.log(`  ad_touches:     ${totals.newAdTouches} (de ${adTouches.length} mensajes con referral)`);
    return;
  }

  const [saved] = await sql`
    select
      (select count(*)::int from kapso.contacts) as contacts,
      (select count(*)::int from kapso.conversations) as conversations,
      (select count(*)::int from kapso.messages) as messages,
      (select count(*)::int from kapso.ad_touches) as ad_touches
  `;
  console.log("Listo.");
  console.log(`  contactos:      ${phones.size} en Kapso, ${saved.contacts} en la base`);
  console.log(`  conversaciones: ${totals.conversations} en Kapso, ${saved.conversations} en la base`);
  console.log(`  mensajes:       ${wamids.size} en Kapso, ${totals.newMessages} nuevos, ${saved.messages} en la base`);
  console.log(`  ad_touches:     ${adTouches.length} mensajes con referral, ${totals.newAdTouches} nuevos, ${saved.ad_touches} en la base`);
}

try {
  for await (const conversation of paginate(
    `/whatsapp/conversations?phone_number_id=${KAPSO_PHONE_NUMBER_ID}`,
  )) {
    if (since && (conversation.last_active_at ?? "") < since) {
      continue;
    }
    await syncConversation(conversation);
  }
  await syncAdTouches();
  await printTotals();
} finally {
  await sql?.end({ timeout: 5 });
}
