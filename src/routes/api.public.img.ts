/**
 * Image proxy — serves remote poster/logo images (often plain http) over the
 * app's own https origin so browsers don't block them as mixed content.
 * Read-only, no credentials, image content-types only.
 */
import { createFileRoute } from "@tanstack/react-router";

const MAX_BYTES = 5 * 1024 * 1024;

export const Route = createFileRoute("/api/public/img")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const raw = new URL(request.url).searchParams.get("u");
        if (!raw) return new Response("u is required", { status: 400 });

        let target: URL;
        try {
          target = new URL(raw);
        } catch {
          return new Response("Invalid url", { status: 400 });
        }
        if (target.protocol !== "http:" && target.protocol !== "https:") {
          return new Response("Unsupported protocol", { status: 400 });
        }

        try {
          const upstream = await fetch(target, {
            headers: { "user-agent": "NovaTV/1.0", accept: "image/*,*/*;q=0.8" },
            redirect: "follow",
            signal: AbortSignal.timeout(15_000),
          });
          if (!upstream.ok || !upstream.body) {
            return new Response("Upstream error", { status: 502 });
          }
          const type = upstream.headers.get("content-type") ?? "image/jpeg";
          if (!type.startsWith("image/")) {
            return new Response("Not an image", { status: 415 });
          }
          const length = Number(upstream.headers.get("content-length") ?? 0);
          if (length > MAX_BYTES) return new Response("Too large", { status: 413 });

          return new Response(upstream.body, {
            status: 200,
            headers: {
              "content-type": type,
              "cache-control": "public, max-age=86400, s-maxage=604800, immutable",
              "access-control-allow-origin": "*",
            },
          });
        } catch {
          return new Response("Upstream error", { status: 502 });
        }
      },
    },
  },
});
