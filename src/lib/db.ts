import postgres from "postgres";
import { getEnv } from "@/config/env";
import { logger } from "@/lib/logger";

/** `2026-12-26 12:00:00.123+00` → `2026-12-26T12:00:00.123+00:00` (sin perder microsegundos). */
function parseTimestamptz(value: string): string {
  return value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
}

function createClient(connectionString: string) {
  return postgres(connectionString, {
    ssl: "require",
    // El pooler en modo transaction no conserva prepared statements entre queries.
    prepare: false,
    // Supavisor anterior a 2.10 se cuelga si recibe varias queries en vuelo por conexión.
    max_pipeline: 1,
    max: 2,
    idle_timeout: 20,
    connect_timeout: 10,
    // Si el pooler deja de contestar, la query falla en vez de colgar la función.
    query_timeout: 15,
    // Solo usamos tipos nativos: evita una consulta extra a pg_type por conexión.
    fetch_types: false,
    connection: { application_name: "kawasa" },
    types: {
      // Las filas llevan fechas como string ISO y numeric como number (ver types/database.ts).
      timestamptz: { from: [1184], parse: parseTimestamptz },
      numeric: { from: [1700], parse: (value: string) => Number(value) },
    },
  });
}

export type Db = ReturnType<typeof createClient>;

/** En globalThis para que el hot reload de desarrollo no abra un pool por recarga. */
const globalForDb = globalThis as typeof globalThis & { kawaDb?: Db };

/**
 * Cliente Postgres de KaWa (solo servidor), uno por instancia. Entra con el rol
 * `kawa_service`, que solo ve el esquema `kapso` de la base de AgendApp: nombrar
 * siempre las tablas como kapso.<tabla>.
 */
export function getDb(): Db {
  globalForDb.kawaDb ??= createClient(getEnv().KAWA_DATABASE_URL);
  return globalForDb.kawaDb;
}

/** Parámetro jsonb. null y undefined van como NULL de SQL, no como `null` de JSON. */
export function toJsonb(value: unknown) {
  return value === null || value === undefined
    ? null
    : getDb().json(value as postgres.JSONValue);
}

/**
 * Para lecturas y escrituras accesorias, que no tienen que frenar lo que sigue: si la
 * query falla, lo loguea y devuelve una lista vacía.
 */
export async function rowsOrEmpty<T>(
  query: PromiseLike<readonly T[]>,
  context: string,
): Promise<readonly T[]> {
  try {
    return await query;
  } catch (error) {
    logger.warn("Falló una query accesoria", {
      context,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
