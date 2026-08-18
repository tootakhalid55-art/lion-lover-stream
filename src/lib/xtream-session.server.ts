/**
 * Encrypted-cookie session helpers for Xtream account overrides.
 *
 * Session shape:
 *   { override?: { username, password, serverUrl? } }
 *
 * When `override` is present, the viewer is watching on their own provider
 * account and every upstream call uses those credentials. Otherwise calls go
 * through the source registry (see xtream-sources.server.ts).
 */
import { useSession } from "@tanstack/react-start/server";
import { DEFAULT_SOURCE_ID } from "./media-id";
import { type XtreamCreds } from "./xtream.server";
import { getEnvSource, getSourceOrFallback, listEnabledSources } from "./xtream-sources.server";

interface XtreamSessionData {
  override?: { username: string; password: string; serverUrl?: string };
}

export interface ResolvedSource {
  creds: XtreamCreds;
  isOverride: boolean;
  sourceId: string;
  sourceName: string;
  /**
   * Cache namespace for this credential set. Responses differ per account and
   * per provider, so both belong in the key — otherwise one viewer's bouquet
   * leaks into another's catalogue.
   */
  scope: string;
}

function config() {
  const password = process.env.SESSION_SECRET;
  if (!password) throw new Error("SESSION_SECRET is not set");
  return {
    password,
    name: "liontv-session",
    maxAge: 60 * 60 * 24 * 30, // 30 days
    cookie: {
      httpOnly: true,
      secure: true,
      sameSite: "lax" as const,
      path: "/",
    },
  };
}

export async function getSession() {
  return useSession<XtreamSessionData>(config());
}

function overrideScope(creds: XtreamCreds): string {
  return `u:${creds.username}@${creds.serverUrl}`;
}

/**
 * Resolve the credentials to use for one request.
 *
 * A personal account override wins over the registry — the viewer signed in
 * with their own provider, so that is the only catalogue they should see.
 * Otherwise `sourceId` selects a registry source, defaulting to the first
 * enabled one.
 */
export async function resolveCreds(sourceId?: string): Promise<ResolvedSource> {
  const session = await getSession();
  const override = session.data.override;

  if (override) {
    const serverUrl =
      override.serverUrl?.replace(/\/+$/, "") ||
      process.env.XTREAM_SERVER_URL?.replace(/\/+$/, "") ||
      "";
    const creds: XtreamCreds = {
      serverUrl,
      username: override.username,
      password: override.password,
    };
    return {
      creds,
      isOverride: true,
      sourceId: DEFAULT_SOURCE_ID,
      sourceName: "حسابك الخاص",
      scope: overrideScope(creds),
    };
  }

  const source = sourceId
    ? await getSourceOrFallback(sourceId)
    : ((await listEnabledSources())[0] ?? getEnvSource());

  if (!source) {
    throw new Error(
      "لا يوجد أي مصدر بث مُهيّأ. أضف مصدراً من لوحة التحكم أو اضبط متغيرات XTREAM_*.",
    );
  }

  return {
    creds: source.creds,
    isOverride: false,
    sourceId: source.id,
    sourceName: source.name,
    scope: `s:${source.id}`,
  };
}

/**
 * The set of sources one request should read from.
 *
 * With a personal override active this is just that account; otherwise it is
 * every enabled source, so the catalogue spans all configured providers.
 */
export async function resolveAllSources(): Promise<ResolvedSource[]> {
  const session = await getSession();
  const override = session.data.override;

  if (override) {
    return [await resolveCreds()];
  }

  const sources = await listEnabledSources();
  return sources.map((source) => ({
    creds: source.creds,
    isOverride: false,
    sourceId: source.id,
    sourceName: source.name,
    scope: `s:${source.id}`,
  }));
}

export async function setOverride(username: string, password: string, serverUrl?: string) {
  const session = await getSession();
  await session.update({ override: { username, password, serverUrl } });
}

export async function clearOverride() {
  const session = await getSession();
  await session.update({ override: undefined });
}
