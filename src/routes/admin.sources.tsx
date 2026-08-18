import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Power, Server, Trash2, Zap } from "lucide-react";
import { AdminHeader, EmptyState, Pill, fmt } from "@/components/admin/ui";
import { useCapabilities } from "@/hooks/use-capabilities";
import { RouteError } from "@/components/RouteError";
import {
  addXtreamSource,
  deleteXtreamSource,
  listXtreamSources,
  testXtreamSource,
  updateXtreamSource,
} from "@/lib/xtream-sources.functions";

export const Route = createFileRoute("/admin/sources")({
  head: () => ({
    meta: [
      { title: "مصادر البث | Nova TV" },
      { name: "description", content: "إدارة مزوّدي Xtream الذين يُبنى منهم كتالوج Nova TV." },
      { property: "og:title", content: "مصادر البث | Nova TV" },
      {
        property: "og:description",
        content: "أضف أكثر من مزوّد، وافحص حالته، ورتّب أولويته في الكتالوج.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { name: "robots", content: "noindex,nofollow" },
    ],
  }),
  component: SourcesPage,
  errorComponent: ({ error, reset }) => (
    <RouteError
      error={error}
      reset={reset}
      filename="src/routes/admin.sources.tsx"
      functionName="SourcesPage"
      lineNumber={31}
    />
  ),
});

const TONE: Record<string, "green" | "red" | "slate"> = {
  up: "green",
  down: "red",
  unknown: "slate",
};

function SourcesPage() {
  const caps = useCapabilities();
  const qc = useQueryClient();

  const listFn = useServerFn(listXtreamSources);
  const addFn = useServerFn(addXtreamSource);
  const testFn = useServerFn(testXtreamSource);
  const updateFn = useServerFn(updateXtreamSource);
  const deleteFn = useServerFn(deleteXtreamSource);

  const sources = useQuery({
    queryKey: ["xtream-sources"],
    queryFn: () => listFn(),
    refetchInterval: 60_000,
  });

  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [priority, setPriority] = useState("100");
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["xtream-sources"] });
  };

  const add = useMutation({
    mutationFn: async () => {
      setErr(null);
      setNote(null);
      return addFn({
        data: { slug, name, serverUrl, username, password, priority: Number(priority) || 100 },
      });
    },
    onSuccess: (r) => {
      setSlug("");
      setName("");
      setServerUrl("");
      setUsername("");
      setPassword("");
      setNote(
        r.reachable
          ? "تمت الإضافة — المزوّد يستجيب"
          : `أُضيف لكن الفحص فشل: ${r.error ?? "غير متاح"}`,
      );
      invalidate();
    },
    onError: (e: unknown) => setErr(e instanceof Error ? e.message : String(e)),
  });

  const test = useMutation({
    mutationFn: (id: string) => testFn({ data: { id } }),
    onSuccess: (r) => {
      setNote(r.ok ? "المزوّد يعمل" : `فشل الفحص: ${r.error ?? "غير متاح"}`);
      invalidate();
    },
    onError: (e: unknown) => setErr(e instanceof Error ? e.message : String(e)),
  });

  const toggle = useMutation({
    mutationFn: (v: { id: string; enabled: boolean }) => updateFn({ data: v }),
    onSuccess: invalidate,
    onError: (e: unknown) => setErr(e instanceof Error ? e.message : String(e)),
  });

  const remove = useMutation({
    mutationFn: (id: string) => deleteFn({ data: { id } }),
    onSuccess: invalidate,
    onError: (e: unknown) => setErr(e instanceof Error ? e.message : String(e)),
  });

  if (!caps.canManageSystem) {
    return (
      <div className="glass rounded-2xl p-8 text-center text-foreground/60">صلاحيات غير كافية.</div>
    );
  }

  const list = sources.data ?? [];
  const enabledCount = list.filter((s) => s.enabled).length;
  const upCount = list.filter((s) => s.enabled && s.last_status === "up").length;

  return (
    <div className="space-y-4">
      <AdminHeader
        title="مصادر البث"
        subtitle="يُبنى الكتالوج من كل المصادر المُفعّلة معاً. تعطُّل أحدها لا يُسقط البقية."
      />

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="glass rounded-2xl p-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-foreground/60">
            إجمالي المصادر
          </p>
          <p className="mt-2 text-2xl font-black">{list.length}</p>
        </div>
        <div className="glass rounded-2xl p-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-foreground/60">
            مُفعّلة
          </p>
          <p className="mt-2 text-2xl font-black">{enabledCount}</p>
        </div>
        <div className="glass rounded-2xl p-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-foreground/60">
            تستجيب
          </p>
          <p className="mt-2 text-2xl font-black">{upCount}</p>
        </div>
        <div className="glass rounded-2xl p-4">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-foreground/60">
            حالة الكتالوج
          </p>
          <p className="mt-2 text-xl font-black">{enabledCount ? "يعمل" : "متوقف"}</p>
          <Pill tone={enabledCount ? "green" : "red"}>
            {enabledCount ? "هناك مصدر واحد على الأقل" : "لا يوجد مصدر مُفعّل"}
          </Pill>
        </div>
      </div>

      <div className="glass rounded-2xl p-4">
        <h3 className="font-black mb-3 flex items-center gap-2">
          <Plus className="h-4 w-4" /> إضافة مزوّد Xtream
        </h3>
        <div className="grid gap-2 sm:grid-cols-3">
          <input
            value={slug}
            onChange={(e) => setSlug(e.target.value.toLowerCase())}
            placeholder="المعرّف (hd-plus)"
            className="rounded-xl bg-white/5 px-3 py-2 text-sm ring-1 ring-white/10"
            dir="ltr"
          />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="الاسم (المزوّد الثاني)"
            className="rounded-xl bg-white/5 px-3 py-2 text-sm ring-1 ring-white/10 sm:col-span-2"
          />
          <input
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="http://provider.example:8080"
            className="rounded-xl bg-white/5 px-3 py-2 text-sm ring-1 ring-white/10 sm:col-span-3"
            dir="ltr"
          />
          <input
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="اسم المستخدم"
            className="rounded-xl bg-white/5 px-3 py-2 text-sm ring-1 ring-white/10"
            dir="ltr"
          />
          <input
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="كلمة المرور"
            type="password"
            className="rounded-xl bg-white/5 px-3 py-2 text-sm ring-1 ring-white/10"
            dir="ltr"
          />
          <input
            value={priority}
            onChange={(e) => setPriority(e.target.value)}
            placeholder="الأولوية (أقل = أعلى)"
            className="rounded-xl bg-white/5 px-3 py-2 text-sm ring-1 ring-white/10"
          />
          <button
            onClick={() => add.mutate()}
            disabled={add.isPending}
            className="rounded-xl bg-primary px-4 py-2 text-sm font-bold text-white disabled:opacity-50 sm:col-span-3"
          >
            {add.isPending ? "جارٍ الفحص…" : "إضافة وفحص"}
          </button>
        </div>
        {err && <p className="mt-2 text-xs text-red-300">{err}</p>}
        {note && <p className="mt-2 text-xs text-emerald-300">{note}</p>}
        <p className="mt-3 text-xs leading-6 text-foreground/50">
          المعرّف يدخل ضمن روابط المحتوى (
          <code className="mx-1" dir="ltr">
            movie:hd-plus:1234
          </code>
          )، لذا لا يمكن تغييره بعد الإضافة — تغييره يُبطل المفضّلة و«تابع المشاهدة» المحفوظة.
        </p>
      </div>

      <div className="glass rounded-2xl p-4">
        <h3 className="font-black mb-3 flex items-center gap-2">
          <Server className="h-4 w-4" /> المصادر
        </h3>
        {sources.isLoading ? (
          <p className="text-sm text-foreground/50">جارٍ التحميل…</p>
        ) : !list.length ? (
          <EmptyState>لا يوجد أي مصدر — أضف مزوّداً أو اضبط متغيرات XTREAM_* في البيئة.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-[11px] uppercase tracking-wider text-foreground/50">
                <tr>
                  <th className="py-2 text-start">المصدر</th>
                  <th className="py-2 text-start">المستخدم</th>
                  <th className="py-2 text-start">الأولوية</th>
                  <th className="py-2 text-start">الحالة</th>
                  <th className="py-2 text-start">آخر فحص</th>
                  <th className="py-2 text-start">إجراءات</th>
                </tr>
              </thead>
              <tbody>
                {list.map((s) => (
                  <tr key={s.id} className="border-t border-white/5">
                    <td className="py-2">
                      <div className="flex items-center gap-2">
                        <span className="font-bold">{s.name}</span>
                        <code className="text-[11px] text-foreground/45" dir="ltr">
                          {s.slug}
                        </code>
                        {s.isDefault && <Pill tone="blue">من البيئة</Pill>}
                      </div>
                      <div className="text-xs text-foreground/45" dir="ltr">
                        {s.server_url}
                      </div>
                      {s.last_error && <div className="text-xs text-red-300">{s.last_error}</div>}
                    </td>
                    <td className="py-2 text-xs" dir="ltr">
                      {s.username}
                    </td>
                    <td className="py-2">{s.priority}</td>
                    <td className="py-2">
                      <Pill tone={s.enabled ? (TONE[s.last_status] ?? "slate") : "slate"}>
                        {!s.enabled
                          ? "معطّل"
                          : s.last_status === "up"
                            ? "يعمل"
                            : s.last_status === "down"
                              ? "متوقف"
                              : "غير معروف"}
                      </Pill>
                    </td>
                    <td className="py-2 text-xs text-foreground/50">
                      {s.isDefault ? "—" : fmt(s.last_checked_at)}
                    </td>
                    <td className="py-2">
                      {s.isDefault ? (
                        <span className="text-xs text-foreground/40">يُدار من متغيرات البيئة</span>
                      ) : (
                        <div className="flex gap-1.5">
                          <button
                            onClick={() => test.mutate(s.id)}
                            disabled={test.isPending}
                            className="rounded-lg bg-white/5 p-1.5 hover:bg-white/10"
                            title="فحص"
                          >
                            <Zap className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => toggle.mutate({ id: s.id, enabled: !s.enabled })}
                            className="rounded-lg bg-white/5 p-1.5 hover:bg-white/10"
                            title={s.enabled ? "تعطيل" : "تفعيل"}
                          >
                            <Power
                              className={`h-3.5 w-3.5 ${s.enabled ? "text-emerald-300" : "text-foreground/40"}`}
                            />
                          </button>
                          <button
                            onClick={() => remove.mutate(s.id)}
                            className="rounded-lg bg-white/5 p-1.5 hover:bg-red-500/20"
                            title="حذف"
                          >
                            <Trash2 className="h-3.5 w-3.5 text-red-300" />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
