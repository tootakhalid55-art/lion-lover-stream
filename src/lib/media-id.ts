/**
 * Composite media identifiers.
 *
 * A catalogue item is addressed by the provider it came from plus the numeric
 * stream id that provider assigned it. Two providers routinely hand out the
 * same numeric id for different titles, so the source slug travels with every
 * id that leaves the server.
 *
 *   movie:1234           → the env-configured provider ("default")
 *   movie:hd-plus:1234   → the "hd-plus" provider in the registry
 *
 * The two-part form is what shipped before the registry existed. It stays
 * valid and resolves to the default source, so stored favourites, continue-
 * watching rows, and shared links keep working.
 */

export type MediaKind = "movie" | "series" | "live";

/** Slug of the implicit source backed by the XTREAM_* environment variables. */
export const DEFAULT_SOURCE_ID = "default";

const KINDS: ReadonlySet<string> = new Set<MediaKind>(["movie", "series", "live"]);

/** Lowercase slug: alphanumerics and inner dashes, 1–40 chars. */
const SOURCE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Xtream stream ids are positive integers; cap the length to bound parsing. */
const STREAM_ID_RE = /^\d{1,12}$/;

export interface MediaId {
  kind: MediaKind;
  sourceId: string;
  streamId: string;
}

export function isValidSourceId(value: unknown): value is string {
  return typeof value === "string" && SOURCE_ID_RE.test(value);
}

export function isValidStreamId(value: unknown): value is string {
  return typeof value === "string" && STREAM_ID_RE.test(value);
}

/**
 * Build the client-facing id for a catalogue item. The default source keeps
 * the short two-part form so ids stay stable across the registry rollout.
 */
export function formatMediaId(
  kind: MediaKind,
  sourceId: string,
  streamId: string | number,
): string {
  const id = String(streamId);
  return sourceId === DEFAULT_SOURCE_ID ? `${kind}:${id}` : `${kind}:${sourceId}:${id}`;
}

/** Parse an id from the client. Returns null for anything malformed. */
export function parseMediaId(value: unknown): MediaId | null {
  if (typeof value !== "string") return null;

  const parts = value.split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;

  const kind = parts[0];
  if (!KINDS.has(kind)) return null;

  const sourceId = parts.length === 3 ? parts[1] : DEFAULT_SOURCE_ID;
  const streamId = parts[parts.length - 1];
  if (!isValidSourceId(sourceId) || !isValidStreamId(streamId)) return null;

  return { kind: kind as MediaKind, sourceId, streamId };
}

/**
 * Parse an id and assert its kind — detail handlers only ever accept one.
 */
export function parseMediaIdOfKind(value: unknown, kind: MediaKind): MediaId | null {
  const parsed = parseMediaId(value);
  return parsed && parsed.kind === kind ? parsed : null;
}
