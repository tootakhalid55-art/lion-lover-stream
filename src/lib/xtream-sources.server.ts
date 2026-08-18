/**
 * Registry of Xtream providers.
 *
 * Before this existed the app talked to exactly one upstream, configured
 * through XTREAM_SERVER_URL / XTREAM_DEFAULT_USERNAME / XTREAM_DEFAULT_PASSWORD.
 * That provider is still here as the "default" source, so an install that
 * never opens the registry keeps behaving exactly as it did. Additional
 * providers live in public.xtream_sources and are merged in by priority.
 *
 * Server-only: rows carry provider passwords and are read with the service
 * role. Never import from client code.
 */
import { DEFAULT_SOURCE_ID, isValidSourceId } from "./media-id";
import type { XtreamCreds } from "./xtream.server";

export interface XtreamSource {
  id: string;
  name: string;
  creds: XtreamCreds;
  enabled: boolean;
  /** Lower sorts first; ties break on id for a stable catalogue order. */
  priority: number;
  /** True for the env-backed source, which has no registry row to edit. */
  isDefault: boolean;
}

interface SourceRow {
  id: string;
  slug: string;
  name: string;
  server_url: string;
  username: string;
  password: string;
  enabled: boolean;
  priority: number;
}

/**
 * The registry is read on nearly every catalogue request. Cache it briefly so
 * a home feed fan-out costs one database round trip rather than one per
 * source, while edits still land within a few seconds.
 */
const REGISTRY_TTL_MS = 15_000;
let cache: { at: number; sources: XtreamSource[] } | null = null;

/** Drop the cached registry so the next read reflects a just-saved edit. */
export function invalidateSourceCache() {
  cache = null;
}

function normalizeServerUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/** The env-configured provider, or null when it was never set up. */
export function getEnvSource(): XtreamSource | null {
  const serverUrl = process.env.XTREAM_SERVER_URL;
  const username = process.env.XTREAM_DEFAULT_USERNAME;
  const password = process.env.XTREAM_DEFAULT_PASSWORD;
  if (!serverUrl || !username || !password) return null;

  return {
    id: DEFAULT_SOURCE_ID,
    name: process.env.XTREAM_DEFAULT_NAME || "المصدر الافتراضي",
    creds: { serverUrl: normalizeServerUrl(serverUrl), username, password },
    enabled: true,
    priority: 0,
    isDefault: true,
  };
}

function rowToSource(row: SourceRow): XtreamSource | null {
  if (!isValidSourceId(row.slug) || row.slug === DEFAULT_SOURCE_ID) return null;
  const serverUrl = normalizeServerUrl(row.server_url ?? "");
  if (!serverUrl || !row.username || !row.password) return null;

  return {
    id: row.slug,
    name: row.name || row.slug,
    creds: { serverUrl, username: row.username, password: row.password },
    enabled: Boolean(row.enabled),
    priority: Number.isFinite(row.priority) ? row.priority : 100,
    isDefault: false,
  };
}

async function loadRegistryRows(): Promise<XtreamSource[]> {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return [];

  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("xtream_sources")
      .select("id, slug, name, server_url, username, password, enabled, priority")
      .order("priority", { ascending: true });

    if (error) {
      console.warn(`[xtream:sources] registry read failed: ${error.message}`);
      return [];
    }
    return ((data ?? []) as SourceRow[])
      .map(rowToSource)
      .filter((s): s is XtreamSource => s !== null);
  } catch (err) {
    // A missing table or an unreachable database must not take the catalogue
    // down — the env source alone is a working configuration.
    console.warn(
      `[xtream:sources] registry unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

/** Every configured source, enabled or not, in catalogue order. */
export async function listSources(): Promise<XtreamSource[]> {
  const now = Date.now();
  if (cache && now - cache.at < REGISTRY_TTL_MS) return cache.sources;

  const envSource = getEnvSource();
  const rows = await loadRegistryRows();
  const sources = [...(envSource ? [envSource] : []), ...rows].sort(
    (a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
  );

  cache = { at: now, sources };
  return sources;
}

/** Sources the catalogue should actually read from. */
export async function listEnabledSources(): Promise<XtreamSource[]> {
  return (await listSources()).filter((s) => s.enabled);
}

/** Look up one source by slug. Returns null when unknown or disabled. */
export async function getSource(id: string): Promise<XtreamSource | null> {
  if (!isValidSourceId(id)) return null;
  return (await listEnabledSources()).find((s) => s.id === id) ?? null;
}

/**
 * Resolve the source an id refers to, falling back to the first enabled
 * source when the named one has been removed or switched off. Returning
 * something playable beats a hard failure on a stale bookmark.
 */
export async function getSourceOrFallback(id: string): Promise<XtreamSource | null> {
  const exact = await getSource(id);
  if (exact) return exact;
  return (await listEnabledSources())[0] ?? null;
}

/**
 * Resolve a source for work that runs without a viewer session — Cloudflare
 * ingest and other admin-initiated jobs, where the operator names the source
 * rather than inheriting one from a cookie.
 */
export async function resolveAdminSource(
  id?: string,
): Promise<{ sourceId: string; creds: XtreamCreds }> {
  const source = id
    ? await getSourceOrFallback(id)
    : ((await listEnabledSources())[0] ?? getEnvSource());
  if (!source) {
    throw new Error(
      "لا يوجد أي مصدر بث مُهيّأ. أضف مصدراً من لوحة التحكم أو اضبط متغيرات XTREAM_*.",
    );
  }
  return { sourceId: source.id, creds: source.creds };
}
