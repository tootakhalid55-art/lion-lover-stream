/**
 * Stream proxy — forwards media bytes from the Xtream server using
 * server-side credentials. The credentials never touch the client.
 * Under /api/public/* so it works without auth on published builds.
 */
import { createFileRoute } from "@tanstack/react-router";
import { rewriteHlsManifest } from "@/lib/hls-proxy";
import { DEFAULT_SOURCE_ID, isValidSourceId } from "@/lib/media-id";
import { fetchXtreamMedia, safeDirectSourceUrl } from "@/lib/xtream-media.server";

const STREAM_PROXY_VERSION = "direct-source-v1";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

const streamLocks = new Map<string, Promise<void>>();

async function acquireStreamSlot(key: string): Promise<() => void> {
  const previous = streamLocks.get(key) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const next = previous.catch(() => undefined).then(() => current);
  streamLocks.set(key, next);
  await previous.catch(() => undefined);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseCurrent();
    queueMicrotask(() => {
      if (streamLocks.get(key) === next) streamLocks.delete(key);
    });
  };
}

function releaseWhenStreamEnds(body: ReadableStream<Uint8Array> | null, release: () => void) {
  if (!body) {
    release();
    return null;
  }

  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
}

function maskUsername(u: string): string {
  if (!u) return "";
  if (u.length <= 4) return "*".repeat(u.length);
  return `${u.slice(0, 1)}${"*".repeat(u.length - 3)}${u.slice(-2)}`;
}

function streamOriginFallbacks(serverUrl: string): string[] {
  const origins = [serverUrl.replace(/\/+$/, "")];
  try {
    const url = new URL(serverUrl);
    if (url.protocol === "http:") {
      const httpsOrigin = `https://${url.hostname}`;
      if (!origins.includes(httpsOrigin)) origins.push(httpsOrigin);
    }
  } catch {
    /* ignore malformed optional fallback */
  }
  return origins;
}

function buildStreamCandidates(
  creds: { serverUrl: string; username: string; password: string },
  kind: "movie" | "series" | "live",
  id: string,
  ext: string,
): string[] {
  const path = kind === "live" ? "live" : kind;
  return streamOriginFallbacks(creds.serverUrl).map(
    (origin) =>
      `${origin}/${path}/${encodeURIComponent(creds.username)}/${encodeURIComponent(creds.password)}/${id}.${ext}`,
  );
}

function normalizeUpstreamPath(value: string | null): string | null {
  if (!value || value.length > 1024) return null;
  const parts = value.split("/");
  if (!parts.length || parts.some((part) => !part || part === "." || part === "..")) return null;

  try {
    return parts
      .map((part) => {
        const decoded = decodeURIComponent(part);
        if (!decoded || decoded === "." || decoded === ".." || /[\/\\\0-\x1f]/.test(decoded)) {
          throw new Error("Invalid upstream path");
        }
        return encodeURIComponent(decoded);
      })
      .join("/");
  } catch {
    return null;
  }
}

function buildUpstreamPathCandidates(
  creds: { serverUrl: string; username: string; password: string },
  kind: "movie" | "series" | "live",
  upstreamPath: string,
): string[] {
  const path = kind === "live" ? "live" : kind;
  return streamOriginFallbacks(creds.serverUrl).map(
    (origin) =>
      `${origin}/${path}/${encodeURIComponent(creds.username)}/${encodeURIComponent(creds.password)}/${upstreamPath}`,
  );
}

function sanitizeExt(value: string | null | undefined, fallback: string): string {
  const ext = String(value || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
  return ext || fallback;
}

function isValidHlsManifest(text: string): boolean {
  return text.trimStart().startsWith("#EXTM3U");
}

function parseContentRangeTotal(value: string | null): number | null {
  const total = value?.match(/\/(\d+)\s*$/)?.[1];
  const n = total ? Number(total) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function detectContentLength(candidates: string[]): Promise<number | null> {
  for (const candidate of candidates) {
    try {
      const res = await fetchXtreamMedia(
        candidate,
        {
          method: "GET",
          headers: {
            range: "bytes=0-0",
            "user-agent": "VLC/3.0.20 LibVLC/3.0.20",
            accept: "*/*",
          },
        },
        new URL(candidate).origin,
      );
      const total = parseContentRangeTotal(res.headers.get("content-range"));
      await res.body?.cancel().catch(() => undefined);
      if (total) return total;
      const len = Number(res.headers.get("content-length") || "");
      if (Number.isFinite(len) && len > 1) return len;
    } catch {
      /* try next origin */
    }
  }
  return null;
}

async function syntheticVodManifest(
  kind: "movie" | "series",
  id: string,
  sourceExt: string,
  candidates: string[],
  sourceId: string,
): Promise<string> {
  // Every generated segment points back at this proxy, so it must name the
  // provider the bytes come from.
  const src = sourceId === DEFAULT_SOURCE_ID ? "" : `&src=${encodeURIComponent(sourceId)}`;
  const segment = `/api/public/stream/${kind}/${encodeURIComponent(id)}.ts?sourceExt=${encodeURIComponent(sourceExt)}${src}`;
  const totalBytes = await detectContentLength(candidates);
  if (!totalBytes) {
    return [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-PLAYLIST-TYPE:VOD",
      "#EXT-X-INDEPENDENT-SEGMENTS",
      "#EXT-X-TARGETDURATION:12",
      "#EXT-X-MEDIA-SEQUENCE:0",
      "#EXTINF:12.000,",
      segment,
      "#EXT-X-ENDLIST",
      "",
    ].join("\n");
  }

  // MPEG-TS packets are 188 bytes. Keep HLS byte-range segments aligned to
  // packet boundaries so Safari/iOS can open every segment reliably.
  const chunkBytes = 188 * 12_000;
  const estimatedDuration = Math.max(1, Math.ceil(totalBytes / 375_000));
  const segmentCount = Math.ceil(totalBytes / chunkBytes);
  const secondsPerSegment = Math.max(2, estimatedDuration / segmentCount);
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:4",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-TARGETDURATION:${Math.ceil(secondsPerSegment)}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
  ];
  for (let offset = 0; offset < totalBytes; offset += chunkBytes) {
    const size = Math.min(chunkBytes, totalBytes - offset);
    lines.push(`#EXTINF:${secondsPerSegment.toFixed(3)},`);
    lines.push(`#EXT-X-BYTERANGE:${size}@${offset}`);
    lines.push(segment);
  }
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

async function proxy(request: Request, kind: "movie" | "series" | "live", fileName: string) {
  const { xtream, authenticate } = await import("@/lib/xtream.server");
  const { resolveCreds } = await import("@/lib/xtream-session.server");
  const { rateLimit, clientKey } = await import("@/lib/rate-limit.server");
  const { record, safeUrl } = await import("@/lib/xtream-log.server");

  // Rate-limit per client IP: 60 requests / minute, burst 20.
  const rl = rateLimit(`stream:${clientKey(request)}`, { capacity: 20, refillPerSec: 1 });
  if (!rl.allowed) {
    return new Response("Too Many Requests", {
      status: 429,
      headers: { "retry-after": String(Math.ceil(rl.retryAfterMs / 1000)) },
    });
  }

  const requestUrl = new URL(request.url);
  const dot = fileName.lastIndexOf(".");
  const id = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = sanitizeExt(dot > 0 ? fileName.slice(dot + 1) : undefined, "mp4");
  if (!/^\d+$/.test(id)) return new Response("Bad id", { status: 400 });

  const sourceExt = sanitizeExt(requestUrl.searchParams.get("sourceExt"), kind === "live" ? "ts" : "mp4");
  const rawUpstreamPath = requestUrl.searchParams.get("upstreamPath");
  const upstreamPath = normalizeUpstreamPath(rawUpstreamPath);
  if (rawUpstreamPath && !upstreamPath) return new Response("Bad upstream path", { status: 400 });

  // `src` names the provider this media belongs to. Absent means the default
  // source, which is what every pre-registry URL looks like.
  const requestedSource = requestUrl.searchParams.get("src");
  if (requestedSource && !isValidSourceId(requestedSource)) {
    return new Response("Bad source", { status: 400 });
  }

  const { creds, isOverride, scope, sourceId } = await resolveCreds(requestedSource ?? undefined);
  const accountLabel = isOverride ? "user-override" : `src:${sourceId}`;
  const directSources: string[] = [];
  try {
    const { cached, TTL } = await import("@/lib/xtream-cache.server");
    if (kind === "movie") {
      const info = await cached(`${scope}:vod-info:${id}`, TTL.lists, () => xtream.getVodInfo(creds, Number(id)));
      const direct = safeDirectSourceUrl((info?.movie_data as Record<string, unknown> | undefined)?.direct_source);
      if (direct) directSources.push(direct);
    } else if (kind === "live") {
      const list = await cached(`${scope}:live`, TTL.lists, () => xtream.getLiveStreams(creds));
      const direct = safeDirectSourceUrl(list.find((item) => item.stream_id === Number(id))?.direct_source);
      if (direct) directSources.push(direct);
    }
  } catch (error) {
    console.warn(
      `[stream:direct] lookup failed ${kind}/${id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const withDirectSources = (candidates: string[]) =>
    upstreamPath ? candidates : [...new Set([...directSources, ...candidates])];

  if (ext === "m3u8") {
    // Prefer the provider's real HLS playlist for live, movies, and episodes.
    // Some panels do not expose VOD HLS, so those fall back to a local wrapper.
    const manifestCandidates = upstreamPath
      ? buildUpstreamPathCandidates(creds, kind, upstreamPath)
      : [
          ...directSources.filter((candidate) => /\.m3u8(?:$|\?)/i.test(candidate)),
          ...buildStreamCandidates(creds, kind, id, "m3u8"),
        ];
    for (const candidate of manifestCandidates) {
      try {
        const res = await fetchXtreamMedia(
          candidate,
          {
            method: "GET",
            headers: { "user-agent": "VLC/3.0.20 LibVLC/3.0.20", accept: "application/vnd.apple.mpegurl,*/*" },
          },
          creds.serverUrl,
        );
        const body = await res.text().catch(() => "");
        if ((res.ok || res.status === 206) && isValidHlsManifest(body)) {
          console.log(`[stream:hls] upstream manifest ok ${kind}/${id}.m3u8 via ${safeUrl(candidate)}`);
          return new Response(rewriteHlsManifest(body, {
            kind,
            streamId: id,
            sourceExt,
            manifestUrl: candidate,
            username: creds.username,
            password: creds.password,
            sourceId,
          }), {
            status: 200,
            headers: {
              "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
              "cache-control": "no-store",
              "access-control-allow-origin": "*",
              "x-stream-proxy-version": STREAM_PROXY_VERSION,
            },
          });
        }
        console.warn(`[stream:hls] upstream manifest invalid ${kind}/${id}.m3u8 status=${res.status} bytes=${body.length}`);
      } catch (e) {
        console.warn(`[stream:hls] upstream manifest failed ${kind}/${id}.m3u8 err=${e instanceof Error ? e.message : String(e)}`);
      }
    }

    if (kind === "movie" || kind === "series") {
      console.log(`[stream:hls] provider HLS unavailable; generated local VOD manifest ${kind}/${id}.m3u8 sourceExt=${sourceExt}`);
      const manifest = await syntheticVodManifest(
        kind,
        id,
        sourceExt,
        withDirectSources(buildStreamCandidates(creds, kind, id, sourceExt)),
        sourceId,
      );
      return new Response(manifest, {
        status: 200,
        headers: {
          "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
          "cache-control": "no-store",
          "access-control-allow-origin": "*",
          "x-stream-proxy-version": STREAM_PROXY_VERSION,
        },
      });
    }
  }

  const upstreamExt = ext === "ts" || (ext === "mp4" && sourceExt !== "mp4") ? sourceExt : ext;
  const upstreamCandidates = upstreamPath
    ? buildUpstreamPathCandidates(creds, kind, upstreamPath)
    : withDirectSources(buildStreamCandidates(creds, kind, id, upstreamExt));
  const safe = safeUrl(upstreamCandidates[0]);
  const maskedUser = maskUsername(creds.username);
  if (requestUrl.searchParams.get("debug") === "1") {
    console.log(
      `[stream:auth] server=${creds.serverUrl} user=${maskedUser} account=${accountLabel} media=${kind}:${id}.${ext} upstreamExt=${upstreamExt}`,
    );
    try {
      const authInfo = await authenticate(creds);
      console.log(`[stream:auth] ok status=${authInfo.user_info.status} exp=${authInfo.user_info.exp_date ?? "-"}`);
    } catch (e) {
      console.warn(`[stream:auth] FAIL user=${maskedUser} account=${accountLabel} err=${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      const numId = Number(id);
      let inBouquet: boolean | "unknown" = "unknown";
      if (kind === "movie") {
        const list = await xtream.getVodStreams(creds).catch(() => []);
        inBouquet = list.some((v) => v.stream_id === numId);
      } else if (kind === "live") {
        const list = await xtream.getLiveStreams(creds).catch(() => []);
        inBouquet = list.some((v) => v.stream_id === numId);
      }
      console.log(`[stream:bouquet] media=${kind}:${id} inBouquet=${inBouquet} url=${safe}`);
    } catch {
      /* ignore diagnostics failures */
    }
  }

  const forwardHeaders = new Headers();
  const range = request.headers.get("range");
  if (range) forwardHeaders.set("range", range);
  forwardHeaders.set("user-agent", "VLC/3.0.20 LibVLC/3.0.20");
  forwardHeaders.set("accept", "*/*");
  forwardHeaders.set("icy-metadata", "1");

  const releaseStreamSlot = await acquireStreamSlot(`${accountLabel}:${kind}:${id}`);

  // Retry transient failures on non-Range initial requests only. Range
  // requests support natural resume — the player retries the offset.
  const maxAttempts = range ? 1 : 3;
  let upstreamRes: Response | null = null;
  let lastErr: unknown;
  let lastErrorBody = "";
  let usedUpstream = upstreamCandidates[0];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const start = Date.now();
    try {
      for (const candidate of upstreamCandidates) {
        usedUpstream = candidate;
        upstreamRes = await fetchXtreamMedia(
          candidate,
          {
            // Some Xtream servers return non-standard codes for HEAD. Always GET.
            method: "GET",
            headers: forwardHeaders,
          },
          creds.serverUrl,
        );

        if (upstreamRes.status !== 401 && upstreamRes.status !== 403) break;

        lastErrorBody = (await upstreamRes.clone().text().catch(() => "")).slice(0, 300);
        const hasFallback = upstreamCandidates.indexOf(candidate) < upstreamCandidates.length - 1;
        console.warn(
          `[stream] auth rejected by ${safeUrl(candidate)} status=${upstreamRes.status}${lastErrorBody ? ` body=${lastErrorBody}` : ""}${hasFallback ? " — trying HTTPS fallback" : ""}`,
        );
        if (!hasFallback) break;
      }
      if (!upstreamRes) throw new Error("No upstream response");
      const response = upstreamRes;
      const dur = Date.now() - start;
      const transient = response.status >= 500 || response.status === 429;
      console.log(`[stream] ${kind}/${id}.${ext} → ${safeUrl(usedUpstream)} :: ${response.status} (${dur}ms, attempt ${attempt})`);
      record({
        ts: Date.now(),
        action: `stream:${kind}`,
        ok: response.ok || response.status === 206,
        status: response.status,
        durationMs: dur,
        attempt,
        error: response.ok || response.status === 206 ? undefined : `HTTP ${response.status} ${safeUrl(usedUpstream)}`,
      });
      if (!transient || attempt === maxAttempts) break;
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[stream] ${kind}/${id}.${ext} → ${safeUrl(usedUpstream)} :: fetch failed (attempt ${attempt}): ${msg}`);
      record({
        ts: Date.now(),
        action: `stream:${kind}`,
        ok: false,
        durationMs: Date.now() - start,
        attempt,
        error: msg,
      });
      if (attempt === maxAttempts) break;
    }
    await new Promise((r) => setTimeout(r, 300 * attempt));
  }

  if (!upstreamRes) {
    releaseStreamSlot();
    return new Response(`Upstream unreachable: ${lastErr instanceof Error ? lastErr.message : "network error"}`, {
      status: 502,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "x-stream-proxy-version": STREAM_PROXY_VERSION,
      },
    });
  }

  // Surface upstream error codes clearly so the player can display them.
  const status = upstreamRes.status;
  if (status !== 200 && status !== 206) {
    const body = lastErrorBody || (await upstreamRes.text().catch(() => ""));
    const finalHostType = upstreamRes.headers.get("x-xtream-final-host-type") || "unknown";
    const redirectCount = upstreamRes.headers.get("x-xtream-redirect-count") || "unknown";
    releaseStreamSlot();
    const trimmed = body.slice(0, 300).replace(/<[^>]+>/g, "").trim();
    const label =
      status === 401 || status === 403
        ? "Unauthorized: Xtream account rejected"
        : status === 404
          ? "Media not found on upstream"
          : status === 422
            ? "Invalid media id / not in bouquet"
            : `Upstream HTTP ${status}`;
    console.warn(`[stream] non-2xx: ${label}${trimmed ? ` — ${trimmed}` : ""}`);
    return new Response(`${label}${trimmed ? ` — ${trimmed}` : ""}`, {
      status,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "x-stream-proxy-version": STREAM_PROXY_VERSION,
        "x-stream-direct-source": directSources.length ? "present" : "absent",
        "x-stream-final-host-type": finalHostType,
        "x-stream-redirect-count": redirectCount,
      },
    });
  }

  const respHeaders = new Headers();
  upstreamRes.headers.forEach((v, k) => {
    if (!HOP_BY_HOP.has(k.toLowerCase())) respHeaders.set(k, v);
  });
  respHeaders.set("cache-control", "no-store");
  // Normalize: some Xtream servers return `accept-ranges: 0-<size>` which
  // is non-standard and confuses players. Force the canonical value.
  respHeaders.set("accept-ranges", "bytes");
  // Ensure a sensible content-type for common formats when upstream is vague.
  const ct = respHeaders.get("content-type") || "";
  if (!ct || ct === "application/octet-stream") {
    if (ext === "m3u8") respHeaders.set("content-type", "application/vnd.apple.mpegurl");
    else if (ext === "ts") respHeaders.set("content-type", "video/mp2t");
    else if (ext === "mp4") respHeaders.set("content-type", "video/mp4");
    else if (ext === "mkv") respHeaders.set("content-type", "video/x-matroska");
  }
  if (ext === "ts") respHeaders.set("content-type", "video/mp2t");
  respHeaders.set("access-control-allow-origin", "*");
  respHeaders.set("x-stream-proxy-version", STREAM_PROXY_VERSION);
  respHeaders.set("x-stream-direct-source", directSources.length ? "present" : "absent");
  respHeaders.set(
    "x-stream-final-host-type",
    upstreamRes.headers.get("x-xtream-final-host-type") || "unknown",
  );
  respHeaders.set(
    "x-stream-redirect-count",
    upstreamRes.headers.get("x-xtream-redirect-count") || "unknown",
  );
  respHeaders.delete("x-xtream-final-host-type");
  respHeaders.delete("x-xtream-redirect-count");

  return new Response(releaseWhenStreamEnds(upstreamRes.body, releaseStreamSlot), {
    status,
    statusText: upstreamRes.statusText,
    headers: respHeaders,
  });
}


export const Route = createFileRoute("/api/public/stream/$kind/$file")({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const kind = params.kind;
        if (kind !== "movie" && kind !== "series" && kind !== "live") {
          return new Response("Not found", { status: 404 });
        }
        return proxy(request, kind, params.file);
      },
      HEAD: async ({ request, params }) => {
        const kind = params.kind;
        if (kind !== "movie" && kind !== "series" && kind !== "live") {
          return new Response(null, { status: 404 });
        }
        const dot = params.file.lastIndexOf(".");
        const ext = sanitizeExt(dot > 0 ? params.file.slice(dot + 1) : undefined, "mp4");
        const headers = new Headers({
          "accept-ranges": "bytes",
          "cache-control": "no-store",
          "access-control-allow-origin": "*",
        });
        if (ext === "m3u8") headers.set("content-type", "application/vnd.apple.mpegurl");
        else if (ext === "ts") headers.set("content-type", "video/mp2t");
        else if (ext === "mp4") headers.set("content-type", "video/mp4");
        else if (ext === "mkv") headers.set("content-type", "video/x-matroska");
        return new Response(null, { status: 200, headers });
      },
    },
  },
});
