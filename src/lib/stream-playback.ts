import { DEFAULT_SOURCE_ID } from "./media-id";

export type ServerPlaybackContainer = "m3u8" | "ts" | "mp4";

const NATIVE_VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "mov"]);

export function normalizeSourceExtension(sourceExt?: string): string {
  return (
    String(sourceExt || "mp4")
      .replace(/[^a-z0-9]/gi, "")
      .toLowerCase() || "mp4"
  );
}

export function serverPlaybackContainerForSource(
  kind: string,
  sourceExt?: string,
): ServerPlaybackContainer {
  // The provider's HLS segment tokens are rejected upstream ("invalid data"),
  // so live channels play from the raw MPEG-TS endpoint instead.
  if (kind === "live") return "ts";
  return NATIVE_VIDEO_EXTENSIONS.has(normalizeSourceExtension(sourceExt)) ? "mp4" : "ts";
}

/**
 * The proxy needs to know which provider to pull from. The default source is
 * left implicit so its URLs stay byte-identical to the single-source ones.
 */
function sourceParam(sourceId?: string): string {
  return !sourceId || sourceId === DEFAULT_SOURCE_ID ? "" : `&src=${encodeURIComponent(sourceId)}`;
}

export function buildServerStreamPath(
  kind: string,
  rawId: string,
  sourceExt?: string,
  sourceId?: string,
): string {
  const id = encodeURIComponent(rawId);
  const src = sourceParam(sourceId);
  if (kind === "live") return `/api/public/stream/live/${id}.ts?sourceExt=ts${src}`;


  // Preserve the provider's advertised file extension. This was the original
  // working playback path before VOD was forced through synthetic HLS/TS.
  const mediaKind = kind === "series" ? "series" : "movie";
  const normalizedExt = normalizeSourceExtension(sourceExt);
  return `/api/public/stream/${mediaKind}/${id}.${normalizedExt}?sourceExt=${encodeURIComponent(normalizedExt)}${src}`;
}
