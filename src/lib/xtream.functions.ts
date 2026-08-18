/**
 * Server functions exposing the Xtream backend to the client.
 * All credentials stay server-side. Handler bodies are stripped from the
 * client bundle by the TanStack Start Vite plugin.
 */
import { createServerFn } from "@tanstack/react-start";
import type { Hero, HomeFeed, Notification, Poster } from "@/services/api/types";
import { buildServerStreamPath, normalizeSourceExtension } from "@/lib/stream-playback";
import { formatMediaId, parseMediaId, parseMediaIdOfKind } from "@/lib/media-id";
import type { ResolvedSource } from "@/lib/xtream-session.server";

async function logServerFunctionError(
  functionName: string,
  lineNumber: number,
  error: unknown,
  httpStatus?: number,
) {
  const { logServerDiagnostic } = await import("./runtime-diagnostics.server");
  logServerDiagnostic({
    filename: "src/lib/xtream.functions.ts",
    functionName,
    lineNumber,
    error,
    httpStatus,
  });
}

// ─── Mapping helpers ─────────────────────────────────────────────────────

const GRADIENTS = [
  "from-fuchsia-900 via-neutral-900 to-black",
  "from-amber-800 via-red-950 to-black",
  "from-cyan-900 via-slate-900 to-black",
  "from-emerald-900 via-neutral-900 to-black",
  "from-indigo-900 via-slate-900 to-black",
  "from-rose-900 via-neutral-900 to-black",
] as const;

function pickGradient(seed: number | string): string {
  const n = typeof seed === "number" ? seed : Array.from(String(seed)).reduce((a, c) => a + c.charCodeAt(0), 0);
  return GRADIENTS[Math.abs(n) % GRADIENTS.length];
}

function toNumber(v: unknown, d = 0): number {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : d;
}

/**
 * Channel/poster artwork is frequently served over plain http, which browsers
 * block on an https page. Route those through our same-origin image proxy.
 */
function safeImage(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("http://")) return `/api/public/img?u=${encodeURIComponent(trimmed)}`;
  if (trimmed.startsWith("https://")) return trimmed;
  return undefined;
}


function vodToPoster(v: import("./xtream.server").XtreamVod, sourceId: string): Poster {
  const rating = toNumber(v.rating);
  return {
    id: formatMediaId("movie", sourceId, v.stream_id),
    title: v.name,
    year: v.year || (v.added ? new Date(Number(v.added) * 1000).getFullYear().toString() : ""),
    gradient: pickGradient(v.stream_id),
    imageUrl: safeImage(v.stream_icon),
    rating: rating > 10 ? rating / 10 : rating || undefined,
    tag: v.container_extension?.toUpperCase(),
  };
}

function seriesToPoster(s: import("./xtream.server").XtreamSeries, sourceId: string): Poster {
  const rating = toNumber(s.rating);
  return {
    id: formatMediaId("series", sourceId, s.series_id),
    title: s.name,
    year: s.releaseDate?.slice(0, 4) || "",
    gradient: pickGradient(s.series_id),
    imageUrl: safeImage(s.cover || (s.backdrop_path && s.backdrop_path[0])),
    rating: rating > 10 ? rating / 10 : rating || undefined,
    description: s.plot,
  };
}

function liveToPoster(l: import("./xtream.server").XtreamLive, sourceId: string): Poster {
  return {
    id: formatMediaId("live", sourceId, l.stream_id),
    title: l.name,
    year: "LIVE",
    gradient: pickGradient(l.stream_id),
    imageUrl: safeImage(l.stream_icon),
    tag: "LIVE",
  };
}

// ─── Multi-source fan-out ────────────────────────────────────────────────

/**
 * Run a per-source loader across every source the viewer can see and
 * concatenate the results.
 *
 * Failures are isolated deliberately: with several providers configured, one
 * expired account or unreachable panel would otherwise blank the whole home
 * screen. A dead source contributes nothing and logs; the rest still render.
 */
async function fanOut<T>(
  label: string,
  loader: (source: ResolvedSource) => Promise<T[]>,
): Promise<{ source: ResolvedSource; items: T[] }[]> {
  const { resolveAllSources } = await import("./xtream-session.server");
  const sources = await resolveAllSources();

  const settled = await Promise.allSettled(sources.map((source) => loader(source)));

  const out: { source: ResolvedSource; items: T[] }[] = [];
  settled.forEach((result, i) => {
    const source = sources[i];
    if (result.status === "fulfilled") {
      out.push({ source, items: result.value });
    } else {
      const reason = result.reason;
      console.warn(
        `[xtream:${label}] source "${source.sourceId}" failed: ${reason instanceof Error ? reason.message : String(reason)}`,
      );
    }
  });

  // Every source failing is a real outage, not a partial one — surface it
  // rather than rendering a convincingly empty catalogue.
  if (!out.length && sources.length) {
    throw new Error("تعذّر الوصول إلى أي مصدر بث. تحقّق من إعدادات المصادر.");
  }
  return out;
}

/** Fan out and flatten, tagging each item with the source it came from. */
async function collect<T, R>(
  label: string,
  loader: (source: ResolvedSource) => Promise<T[]>,
  map: (item: T, sourceId: string) => R,
): Promise<R[]> {
  const groups = await fanOut(label, loader);
  return groups.flatMap(({ source, items }) => items.map((item) => map(item, source.sourceId)));
}

/** Flatten while keeping each item's source id attached. */
function tagged<T>(groups: { source: ResolvedSource; items: T[] }[]): { item: T; sourceId: string }[] {
  return groups.flatMap(({ source, items }) => items.map((item) => ({ item, sourceId: source.sourceId })));
}

/**
 * Take items round-robin across sources. Straight concatenation would fill a
 * 24-slot row entirely from whichever provider sorts first, hiding the others.
 */
function interleave<T>(groups: T[][], limit: number): T[] {
  const out: T[] = [];
  for (let depth = 0; out.length < limit; depth++) {
    let advanced = false;
    for (const group of groups) {
      if (depth >= group.length) continue;
      out.push(group[depth]);
      advanced = true;
      if (out.length === limit) return out;
    }
    if (!advanced) break;
  }
  return out;
}

// ─── Server functions ────────────────────────────────────────────────────

export const getHomeFeed = createServerFn({ method: "GET" }).handler(async (): Promise<HomeFeed> => {
  const { xtream } = await import("./xtream.server");
  const { cached, TTL } = await import("./xtream-cache.server");
  try {
    const [movieGroups, seriesGroups, liveGroups] = await Promise.all([
      fanOut("home:vod", (s) => cached(`${s.scope}:vod`, TTL.lists, () => xtream.getVodStreams(s.creds))),
      fanOut("home:series", (s) => cached(`${s.scope}:series`, TTL.lists, () => xtream.getSeriesList(s.creds))),
      fanOut("home:live", (s) => cached(`${s.scope}:live`, TTL.lists, () => xtream.getLiveStreams(s.creds))),
    ]);

    // "Recently added" is a global judgement, so movies and series rank on the
    // provider timestamps across all sources rather than per source.
    const recentMovies = tagged(movieGroups)
      .sort((a, b) => toNumber(b.item.added) - toNumber(a.item.added))
      .slice(0, 24)
      .map(({ item, sourceId }) => vodToPoster(item, sourceId));
    const recentSeries = tagged(seriesGroups)
      .sort((a, b) => toNumber(b.item.last_modified) - toNumber(a.item.last_modified))
      .slice(0, 24)
      .map(({ item, sourceId }) => seriesToPoster(item, sourceId));
    // Live channels carry no comparable timestamp, so give each source a turn.
    const topLive = interleave(
      liveGroups.map(({ source, items }) => items.map((l) => liveToPoster(l, source.sourceId))),
      24,
    );

    const heroPool = [...recentMovies.slice(0, 3), ...recentSeries.slice(0, 3)];
    const heroes: Hero[] = heroPool.slice(0, 5).map((p, i): Hero => ({
      id: `hero-${p.id}`,
      title: p.title,
      subtitle: p.description || "استمتع بأفضل المحتوى على Nova TV.",
      badge: i === 0 ? "مميز اليوم" : "جديد",
      gradient: p.gradient,
      imageUrl: p.imageUrl,
      imdb: p.rating || 0,
      genres: [],
      year: p.year,
      ageRating: "+13",
    }));

    return {
      heroes,
      continueWatching: [],
      rows: [
        { id: "row-new-movies", title: "أفلام جديدة", items: recentMovies },
        { id: "row-new-series", title: "مسلسلات جديدة", items: recentSeries },
        { id: "row-live", title: "قنوات مباشرة", items: topLive },
      ],
    };
  } catch (err) {
    await logServerFunctionError("getHomeFeed", 115, err);
    throw err;
  }
});

export const getMovies = createServerFn({ method: "GET" }).handler(async (): Promise<Poster[]> => {
  const { xtream } = await import("./xtream.server");
  const { cached, TTL } = await import("./xtream-cache.server");
  try {
    const posters = await collect(
      "movies",
      (s) => cached(`${s.scope}:vod`, TTL.lists, () => xtream.getVodStreams(s.creds)),
      vodToPoster,
    );
    return posters.slice(0, 200);
  } catch (err) {
    await logServerFunctionError("getMovies", 130, err);
    throw err;
  }
});

export const getSeries = createServerFn({ method: "GET" }).handler(async (): Promise<Poster[]> => {
  const { xtream } = await import("./xtream.server");
  const { cached, TTL } = await import("./xtream-cache.server");
  try {
    const posters = await collect(
      "series",
      (s) => cached(`${s.scope}:series`, TTL.lists, () => xtream.getSeriesList(s.creds)),
      seriesToPoster,
    );
    return posters.slice(0, 200);
  } catch (err) {
    await logServerFunctionError("getSeries", 144, err);
    throw err;
  }
});

export const getLive = createServerFn({ method: "GET" }).handler(async (): Promise<Poster[]> => {
  const { xtream } = await import("./xtream.server");
  const { cached, TTL } = await import("./xtream-cache.server");
  try {
    const groups = await fanOut("live", (s) =>
      cached(`${s.scope}:live`, TTL.lists, () => xtream.getLiveStreams(s.creds)),
    );
    return interleave(
      groups.map(({ source, items }) => items.map((l) => liveToPoster(l, source.sourceId))),
      200,
    );
  } catch (err) {
    await logServerFunctionError("getLive", 158, err);
    throw err;
  }
});

/** Lightweight health probe for the client (cached 30s). */
export const getHealth = createServerFn({ method: "GET" }).handler(async (): Promise<{
  ok: boolean;
  latencyMs: number;
  message?: string;
}> => {
  try {
    const { healthCheck } = await import("./xtream.server");
    const { cached, TTL } = await import("./xtream-cache.server");
    const { listEnabledSources } = await import("./xtream-sources.server");

    const sources = await listEnabledSources();
    if (!sources.length) {
      return { ok: false, latencyMs: 0, message: "لا يوجد أي مصدر بث مُهيّأ." };
    }

    const results = await Promise.all(
      sources.map((s) =>
        cached(`health:${s.id}`, TTL.health, () => healthCheck(s.creds.serverUrl)),
      ),
    );

    // The catalogue still renders while any one provider answers, so overall
    // health is "at least one up" — with a note when the rest are down.
    const up = results.filter((r) => r.ok);
    const latencyMs = Math.min(...results.map((r) => r.latencyMs));
    if (!up.length) {
      return { ok: false, latencyMs, message: "الخادم غير متاح حالياً. جارٍ إعادة المحاولة…" };
    }
    return {
      ok: true,
      latencyMs,
      message:
        up.length < results.length
          ? `${results.length - up.length} من ${results.length} مصادر غير متاحة حالياً.`
          : undefined,
    };
  } catch (err) {
    await logServerFunctionError("getHealth", 164, err);
    return { ok: false, latencyMs: 0, message: err instanceof Error ? err.message : "تعذّر الاتصال بالخادم" };
  }
});


export const searchAll = createServerFn({ method: "POST" })
  .validator((d: { query: string; scope: "movies" | "series" | "all" }) => d)
  .handler(async ({ data }): Promise<Poster[]> => {
    const q = data.query.trim().toLowerCase();
    if (!q) return [];
    const { xtream } = await import("./xtream.server");
    const { cached, TTL } = await import("./xtream-cache.server");
    const matches = (name: string) => name.toLowerCase().includes(q);
    try {
      const results: Poster[] = [];
      // Each cap applies across all sources combined, so a provider with a
      // huge library cannot crowd the others out of the result list.
      if (data.scope !== "series") {
        const movies = await collect(
          "search:vod",
          async (s) =>
            (await cached(`${s.scope}:vod`, TTL.lists, () => xtream.getVodStreams(s.creds))).filter((m) =>
              matches(m.name),
            ),
          vodToPoster,
        );
        results.push(...movies.slice(0, 20));
      }
      if (data.scope !== "movies") {
        const series = await collect(
          "search:series",
          async (s) =>
            (await cached(`${s.scope}:series`, TTL.lists, () => xtream.getSeriesList(s.creds))).filter((x) =>
              matches(x.name),
            ),
          seriesToPoster,
        );
        results.push(...series.slice(0, 20));
      }
      if (data.scope === "all") {
        const live = await collect(
          "search:live",
          async (s) =>
            (await cached(`${s.scope}:live`, TTL.lists, () => xtream.getLiveStreams(s.creds))).filter((l) =>
              matches(l.name),
            ),
          liveToPoster,
        );
        results.push(...live.slice(0, 10));
      }
      return results.slice(0, 30);
    } catch (err) {
      await logServerFunctionError("searchAll", 211, err);
      throw err;
    }
  });


/** Resolve a stream URL for playback. Returns a URL to our own proxy so
 * credentials never leave the server. */
export const resolveStream = createServerFn({ method: "POST" })
  .validator((d: { id: string; ext?: string }) => d)
  .handler(async ({ data }): Promise<{
    manifestUrl: string;
    protocol: "hls" | "dash";
    origin: "cloudflare" | "xtream";
    audioLanguages: string[];
    subtitleLanguages: string[];
  }> => {
    try {
      const parsed = parseMediaId(data.id);
      if (!parsed) throw new Error("Invalid stream id");
      const { kind, sourceId, streamId: rawId } = parsed;

      // Prefer a Cloudflare Stream delivery when this title has a ready asset.
      try {
        const { isCloudflareConfigured } = await import("./cloudflare-stream.server");
        if (isCloudflareConfigured()) {
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const { data: asset } = await supabaseAdmin
            .from("cf_stream_assets")
            .select("playback_hls, status, enabled")
            .eq("kind", kind)
            .eq("source_id", sourceId)
            .eq("xtream_id", rawId)
            .maybeSingle();
          const a = asset as { playback_hls: string | null; status: string; enabled: boolean } | null;
          if (a?.enabled && a.playback_hls && (a.status === "ready" || a.status === "live")) {
            return {
              manifestUrl: a.playback_hls,
              protocol: "hls",
              origin: "cloudflare",
              audioLanguages: ["ar", "en"],
              subtitleLanguages: ["ar", "en"],
            };
          }
        }
      } catch (cfErr) {
        console.error("[cf-stream] lookup failed", cfErr instanceof Error ? cfErr.message : cfErr);
      }

      // Fallback: the application's own server proxy — provider HLS for live
      // channels, native MP4 for compatible VOD, and MPEG-TS otherwise.
      const sourceExt = normalizeSourceExtension(data.ext);
      const proxyPath = buildServerStreamPath(kind, rawId, sourceExt, sourceId);
      return {
        manifestUrl: proxyPath,
        protocol: "hls",
        origin: "xtream",
        audioLanguages: ["ar", "en"],
        subtitleLanguages: ["ar", "en"],
      };
    } catch (err) {
      await logServerFunctionError("resolveStream", 227, err);
      throw err;
    }
  });


// ─── Auth (per-user override) ────────────────────────────────────────────

export const getAccountInfo = createServerFn({ method: "GET" }).handler(async (): Promise<{
  isOverride: boolean;
  username: string | null;
  status: string | null;
  expiresAt: string | null;
}> => {
  const { authenticate } = await import("./xtream.server");
  const { resolveCreds } = await import("./xtream-session.server");
  try {
    const { creds, isOverride } = await resolveCreds();
    const info = await authenticate(creds);
    return {
      isOverride,
      username: info.user_info.username,
      status: info.user_info.status,
      expiresAt: info.user_info.exp_date
        ? new Date(Number(info.user_info.exp_date) * 1000).toISOString()
        : null,
    };
  } catch (err) {
    await logServerFunctionError("getAccountInfo", 265, err);
    throw err;
  }
});

export const signInWithOwnAccount = createServerFn({ method: "POST" })
  .validator((d: { username: string; password: string; serverUrl?: string }) => d)
  .handler(async ({ data }): Promise<{ ok: boolean; error?: string }> => {
    const { authenticate } = await import("./xtream.server");
    const { setOverride } = await import("./xtream-session.server");
    const serverUrl = (data.serverUrl || process.env.XTREAM_SERVER_URL || "").replace(/\/+$/, "");
    if (!serverUrl) return { ok: false, error: "الخادم غير مُهيَّأ" };
    if (!data.username || !data.password) return { ok: false, error: "أدخل اسم المستخدم وكلمة المرور" };
    try {
      await authenticate({ serverUrl, username: data.username, password: data.password });
      await setOverride(data.username, data.password, serverUrl);
      return { ok: true };
    } catch (err) {
      await logServerFunctionError("signInWithOwnAccount", 282, err, 401);
      return { ok: false, error: "بيانات الدخول غير صحيحة" };
    }
  });

export const useDefaultAccount = createServerFn({ method: "POST" }).handler(async () => {
  try {
    const { clearOverride } = await import("./xtream-session.server");
    await clearOverride();
    return { ok: true };
  } catch (err) {
    await logServerFunctionError("useDefaultAccount", 287, err);
    return { ok: false };
  }
});

// ─── Notifications / Continue Watching stubs (no upstream equivalent) ───

export const getNotifications = createServerFn({ method: "GET" }).handler(
  async (): Promise<Notification[]> => {
    try {
      return [];
    } catch (err) {
      await logServerFunctionError("getNotifications", 295, err);
      return [];
    }
  },
);

// ─── Detail views ────────────────────────────────────────────────────────

export interface MovieDetail {
  id: string;
  title: string;
  year: string;
  gradient: string;
  imageUrl?: string;
  backdropUrl?: string;
  rating?: number;
  plot?: string;
  cast?: string;
  director?: string;
  genre?: string;
  duration?: string;
  ext: string;
}

export const getMovieDetail = createServerFn({ method: "POST" })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }): Promise<MovieDetail | null> => {
    const parsed = parseMediaIdOfKind(data.id, "movie");
    if (!parsed) return null;
    const { xtream } = await import("./xtream.server");
    const { resolveCreds } = await import("./xtream-session.server");
    const { cached, TTL } = await import("./xtream-cache.server");
    try {
      const { creds, scope } = await resolveCreds(parsed.sourceId);
      const streamId = Number(parsed.streamId);
      const [info, list] = await Promise.all([
        cached(`${scope}:vod-info:${streamId}`, TTL.lists, () => xtream.getVodInfo(creds, streamId)),
        cached(`${scope}:vod`, TTL.lists, () => xtream.getVodStreams(creds)),
      ]);
      const listItem = list.find((v) => v.stream_id === streamId);
      const md = (info?.movie_data ?? {}) as Record<string, unknown>;
      const meta = (info?.info ?? {}) as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined);
      const arr = (v: unknown) => (Array.isArray(v) ? v : []);
      const rating = toNumber(meta.rating ?? listItem?.rating);
      const backdrops = arr(meta.backdrop_path);
      return {
        id: data.id,
        title: str(md.name) || listItem?.name || "بدون عنوان",
        year: str(meta.releasedate)?.slice(0, 4) || listItem?.year || "",
        gradient: pickGradient(streamId),
        imageUrl: str(meta.movie_image) || str(meta.cover_big) || listItem?.stream_icon,
        backdropUrl: typeof backdrops[0] === "string" ? backdrops[0] : undefined,
        rating: rating > 10 ? rating / 10 : rating || undefined,
        plot: str(meta.plot) || str(meta.description),
        cast: str(meta.cast) || str(meta.actors),
        director: str(meta.director),
        genre: str(meta.genre),
        duration: str(meta.duration),
        ext: str(md.container_extension) || listItem?.container_extension || "mp4",
      };
    } catch (err) {
      await logServerFunctionError("getMovieDetail", 355, err);
      throw err;
    }
  });

export interface Episode {
  id: string;
  title: string;
  season: number;
  episode: number;
  plot?: string;
  imageUrl?: string;
  duration?: string;
  ext: string;
}

export interface SeriesDetail {
  id: string;
  title: string;
  year: string;
  gradient: string;
  imageUrl?: string;
  backdropUrl?: string;
  rating?: number;
  plot?: string;
  cast?: string;
  director?: string;
  genre?: string;
  seasons: { season: number; episodes: Episode[] }[];
}

export const getSeriesDetail = createServerFn({ method: "POST" })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }): Promise<SeriesDetail | null> => {
    const parsed = parseMediaIdOfKind(data.id, "series");
    if (!parsed) return null;
    const { xtream } = await import("./xtream.server");
    const { resolveCreds } = await import("./xtream-session.server");
    const { cached, TTL } = await import("./xtream-cache.server");
    try {
      const { creds, scope } = await resolveCreds(parsed.sourceId);
      const seriesId = Number(parsed.streamId);
      const [info, list] = await Promise.all([
        cached(`${scope}:series-info:${seriesId}`, TTL.lists, () => xtream.getSeriesInfo(creds, seriesId)),
        cached(`${scope}:series`, TTL.lists, () => xtream.getSeriesList(creds)),
      ]);
      const listItem = list.find((s) => s.series_id === seriesId);
      const meta = (info?.info ?? {}) as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined);
      const rating = toNumber(meta.rating ?? listItem?.rating);
      const backdrops = Array.isArray(meta.backdrop_path) ? meta.backdrop_path : [];
      const seasons: SeriesDetail["seasons"] = [];
      const epMap = info?.episodes ?? {};
      for (const [seasonKey, eps] of Object.entries(epMap)) {
        const season = Number(seasonKey);
        if (!Array.isArray(eps)) continue;
        const episodes: Episode[] = eps.map((e) => {
          const ep = e as Record<string, unknown>;
          const info = (ep.info ?? {}) as Record<string, unknown>;
          const epId = String(ep.id ?? "");
          return {
            // Episodes are played through the same source as their series.
            id: formatMediaId("series", parsed.sourceId, epId),
            title: str(ep.title) || `الحلقة ${str(ep.episode_num) ?? ""}`,
            season,
            episode: Number(ep.episode_num ?? 0),
            plot: str(info.plot),
            imageUrl: str(info.movie_image) || str(ep.info && (ep.info as Record<string, unknown>).movie_image),
            duration: str(info.duration),
            ext: str(ep.container_extension) || "mp4",
          };
        });
        seasons.push({ season, episodes });
      }
      seasons.sort((a, b) => a.season - b.season);
      return {
        id: data.id,
        title: str(meta.name) || listItem?.name || "بدون عنوان",
        year: (str(meta.releaseDate) || listItem?.releaseDate || "").slice(0, 4),
        gradient: pickGradient(seriesId),
        imageUrl: str(meta.cover) || listItem?.cover,
        backdropUrl: typeof backdrops[0] === "string" ? backdrops[0] : undefined,
        rating: rating > 10 ? rating / 10 : rating || undefined,
        plot: str(meta.plot) || listItem?.plot,
        cast: str(meta.cast),
        director: str(meta.director),
        genre: str(meta.genre),
        seasons,
      };
    } catch (err) {
      await logServerFunctionError("getSeriesDetail", 445, err);
      throw err;
    }
  });

export const getLiveChannel = createServerFn({ method: "POST" })
  .validator((d: { id: string }) => d)
  .handler(async ({ data }): Promise<Poster | null> => {
    const parsed = parseMediaIdOfKind(data.id, "live");
    if (!parsed) return null;
    const { xtream } = await import("./xtream.server");
    const { resolveCreds } = await import("./xtream-session.server");
    const { cached, TTL } = await import("./xtream-cache.server");
    try {
      const { creds, scope, sourceId } = await resolveCreds(parsed.sourceId);
      const list = await cached(`${scope}:live`, TTL.lists, () => xtream.getLiveStreams(creds));
      const item = list.find((l) => l.stream_id === Number(parsed.streamId));
      return item ? liveToPoster(item, sourceId) : null;
    } catch (err) {
      await logServerFunctionError("getLiveChannel", 465, err);
      throw err;
    }
  });
