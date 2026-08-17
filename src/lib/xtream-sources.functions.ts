/**
 * Xtream source registry — admin server functions.
 * Provider passwords are never returned to the browser.
 */
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { assertCapability } from "@/lib/rbac.server";
import { DEFAULT_SOURCE_ID, isValidSourceId } from "@/lib/media-id";

async function admin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

export interface SourceView {
  id: string;
  slug: string;
  name: string;
  server_url: string;
  username: string;
  enabled: boolean;
  priority: number;
  last_status: string;
  last_checked_at: string | null;
  last_error: string | null;
  created_at: string;
  /** The env-backed source has no row, so it cannot be edited or deleted. */
  isDefault: boolean;
}

const SELECT =
  "id, slug, name, server_url, username, enabled, priority, last_status, last_checked_at, last_error, created_at";

function normalizeUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/** Probe a provider's credentials. Never throws — the result is a status. */
async function probe(
  serverUrl: string,
  username: string,
  password: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { authenticate } = await import("./xtream.server");
    await authenticate({ serverUrl, username, password });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export const listXtreamSources = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<SourceView[]> => {
    await assertCapability(context, "canManageSystem");
    const { getEnvSource } = await import("./xtream-sources.server");
    const db = await admin();

    const { data, error } = await db
      .from("xtream_sources")
      .select(SELECT)
      .order("priority", { ascending: true });
    if (error) throw new Error(error.message);

    const rows = ((data ?? []) as Omit<SourceView, "isDefault">[]).map((r) => ({
      ...r,
      isDefault: false,
    }));

    // Show the env-configured provider alongside registry rows so the admin
    // sees the complete picture, even though it is edited through deployment
    // configuration rather than this table.
    const env = getEnvSource();
    if (!env) return rows;

    return [
      {
        id: DEFAULT_SOURCE_ID,
        slug: DEFAULT_SOURCE_ID,
        name: env.name,
        server_url: env.creds.serverUrl,
        username: env.creds.username,
        enabled: true,
        priority: 0,
        last_status: "unknown",
        last_checked_at: null,
        last_error: null,
        created_at: "",
        isDefault: true,
      },
      ...rows,
    ];
  });

export const addXtreamSource = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (d: {
      slug: string;
      name: string;
      serverUrl: string;
      username: string;
      password: string;
      priority?: number;
      enabled?: boolean;
    }) => d,
  )
  .handler(async ({ data, context }) => {
    await assertCapability(context, "canManageSystem");

    const slug = data.slug.trim().toLowerCase();
    const name = data.name.trim();
    const serverUrl = normalizeUrl(data.serverUrl);
    const username = data.username.trim();
    const password = data.password.trim();

    if (!isValidSourceId(slug) || slug === DEFAULT_SOURCE_ID) {
      throw new Error(
        'المعرّف يجب أن يكون حروفاً إنجليزية صغيرة وأرقاماً وشرطات، وألا يكون "default"',
      );
    }
    if (!name) throw new Error("أدخل اسم المصدر");
    if (!/^https?:\/\//i.test(serverUrl)) throw new Error("رابط الخادم يجب أن يبدأ بـ http(s)://");
    if (!username || !password) throw new Error("أدخل اسم المستخدم وكلمة المرور");

    const { writeAudit } = await import("./audit.server");
    const { invalidateSourceCache } = await import("./xtream-sources.server");
    const db = await admin();

    const result = await probe(serverUrl, username, password);

    const { data: saved, error } = await db
      .from("xtream_sources")
      .insert({
        slug,
        name,
        server_url: serverUrl,
        username,
        password,
        priority: data.priority ?? 100,
        enabled: data.enabled ?? true,
        last_status: result.ok ? "up" : "down",
        last_error: result.error ?? null,
        last_checked_at: new Date().toISOString(),
        created_by: context.userId,
      } as never)
      .select("id")
      .single();

    if (error) {
      if (error.code === "23505") throw new Error("هذا المعرّف مستخدم بالفعل");
      throw new Error(error.message);
    }

    invalidateSourceCache();
    await writeAudit({
      actorId: context.userId,
      action: "xtream_source.add",
      meta: { slug, serverUrl, reachable: result.ok },
    });

    return {
      ok: true,
      id: (saved as { id: string }).id,
      reachable: result.ok,
      error: result.error,
    };
  });

export const updateXtreamSource = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator(
    (d: {
      id: string;
      name?: string;
      serverUrl?: string;
      username?: string;
      /** Omit to keep the stored password unchanged. */
      password?: string;
      priority?: number;
      enabled?: boolean;
    }) => d,
  )
  .handler(async ({ data, context }) => {
    await assertCapability(context, "canManageSystem");
    const { writeAudit } = await import("./audit.server");
    const { invalidateSourceCache } = await import("./xtream-sources.server");
    const db = await admin();

    // The slug is deliberately absent: it is embedded in every stored media
    // id, so renaming it would orphan favourites and continue-watching rows.
    const patch: Record<string, unknown> = {};
    if (data.name !== undefined) {
      const name = data.name.trim();
      if (!name) throw new Error("أدخل اسم المصدر");
      patch.name = name;
    }
    if (data.serverUrl !== undefined) {
      const serverUrl = normalizeUrl(data.serverUrl);
      if (!/^https?:\/\//i.test(serverUrl))
        throw new Error("رابط الخادم يجب أن يبدأ بـ http(s)://");
      patch.server_url = serverUrl;
    }
    if (data.username !== undefined) {
      const username = data.username.trim();
      if (!username) throw new Error("أدخل اسم المستخدم");
      patch.username = username;
    }
    if (data.password !== undefined && data.password.trim()) patch.password = data.password.trim();
    if (data.priority !== undefined) patch.priority = data.priority;
    if (data.enabled !== undefined) patch.enabled = data.enabled;

    if (!Object.keys(patch).length) return { ok: true };

    const { error } = await db
      .from("xtream_sources")
      .update(patch as never)
      .eq("id", data.id);
    if (error) throw new Error(error.message);

    invalidateSourceCache();
    await writeAudit({
      actorId: context.userId,
      action: "xtream_source.update",
      meta: { id: data.id, fields: Object.keys(patch) },
    });
    return { ok: true };
  });

export const testXtreamSource = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: { id: string }) => d)
  .handler(async ({ data, context }): Promise<{ ok: boolean; error?: string }> => {
    await assertCapability(context, "canManageSystem");
    const { invalidateSourceCache } = await import("./xtream-sources.server");
    const db = await admin();

    const { data: row, error } = await db
      .from("xtream_sources")
      .select("server_url, username, password")
      .eq("id", data.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!row) throw new Error("المصدر غير موجود");

    const r = row as { server_url: string; username: string; password: string };
    const result = await probe(r.server_url, r.username, r.password);

    await db
      .from("xtream_sources")
      .update({
        last_status: result.ok ? "up" : "down",
        last_error: result.error ?? null,
        last_checked_at: new Date().toISOString(),
      } as never)
      .eq("id", data.id);

    invalidateSourceCache();
    return result;
  });

export const deleteXtreamSource = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((d: { id: string }) => d)
  .handler(async ({ data, context }) => {
    await assertCapability(context, "canManageSystem");
    const { writeAudit } = await import("./audit.server");
    const { invalidateSourceCache } = await import("./xtream-sources.server");
    const db = await admin();

    const { data: row } = await db
      .from("xtream_sources")
      .select("slug")
      .eq("id", data.id)
      .maybeSingle();

    const { error } = await db.from("xtream_sources").delete().eq("id", data.id);
    if (error) throw new Error(error.message);

    invalidateSourceCache();
    await writeAudit({
      actorId: context.userId,
      action: "xtream_source.delete",
      meta: { id: data.id, slug: (row as { slug: string } | null)?.slug ?? null },
    });
    return { ok: true };
  });
