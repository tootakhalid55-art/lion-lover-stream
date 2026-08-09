# Nova TV — البث والاستضافة من سيرفرك الخاص

الهدف: تشغيل التطبيق بالكامل على سيرفرك (`186.240.150.241`) **و** تمرير كل
حركة الفيديو عبره، بحيث لا يتصل متصفح المستخدم بمزوّد Xtream إطلاقًا.

```text
المتصفح ──443/80──► nginx (سيرفرك) ──► Nova TV (node :3000)
                                   └──► nova-relay (:8787) ──► مزوّد Xtream
```

## 1) التثبيت لمرة واحدة

على السيرفر (Ubuntu 22.04+، كـ root):

```bash
git clone <repo> /opt/nova-src && cd /opt/nova-src
sudo NOVA_HOST=186.240.150.241 bash scripts/vps-install.sh
```

السكربت يثبّت Node 22+ + nginx + ffmpeg، ينشئ خدمتَي systemd
(`nova-tv`, `nova-relay`)، ويهيّئ nginx مع كاش قصير لمقاطع HLS.
اطبع رمز الـ relay الظاهر في نهاية التنفيذ واحتفظ به.

## 2) الإعدادات

عبّئ `/srv/nova-tv/.env.production` (نسخة من `.env.example`):
`SUPABASE_*`, `SESSION_SECRET`, `XTREAM_SERVER_URL`,
`XTREAM_DEFAULT_USERNAME`, `XTREAM_DEFAULT_PASSWORD`.
ثم: `systemctl restart nova-tv`.

## 3) النشر

إذا كان الكود موجودًا على نفس الـVPS في `/opt/nova-src` (الطريقة الموصى بها لأول نشر):

```bash
cd /opt/nova-src
bun install --frozen-lockfile
bun run deploy:vps
```

هذا الأمر يبني حزمة Node، ويتأكد من وجود `.output/server/index.mjs`، ثم يثبتها
ويشغّل الخدمة. لا تستخدم SSH/rsync إلى نفس السيرفر، ولذلك لن يطلب كلمة مرور root.

للنشر من جهاز آخر أو من CI فقط:

```bash
bun run build:vps
PROD_HOST=root@186.240.150.241 bash scripts/deploy.sh production
```

`.github/workflows/ci.yml` ينفّذ هذا تلقائيًا عند كل `push` على `main`.

## 4) تفعيل التمرير عبر سيرفرك

من لوحة الإدارة → **تجاوز الحجب** (`/admin/vpn`) أضف:

| الحقل   | القيمة                  |
| ------- | ----------------------- |
| الاسم   | Main VPS                |
| الرابط  | `http://127.0.0.1:8787` |
| الرمز   | الرمز المطبوع من السكربت |
| الأولوية| `1`                     |

اضغط **فحص** — إذا ظهر IP سيرفرك فكل البث صار يخرج من سيرفرك.
عند تعطّل السيرفر يعود التطبيق تلقائيًا للاتصال المباشر دون انقطاع.

## 5) TLS (اختياري، يتطلب دومين)

```bash
sudo NOVA_HOST=tv.example.com NOVA_TLS=1 bash scripts/vps-install.sh
```

شهادة Let's Encrypt لا تُصدر لعنوان IP، لذا استخدم دومينًا موجّهًا إلى
`186.240.150.241` قبل تفعيل TLS.

## 6) التحقق

```bash
curl -fsS http://186.240.150.241/healthz
bash scripts/smoke.sh http://186.240.150.241
journalctl -u nova-tv -u nova-relay -f
```

## استكشاف الأخطاء: كل الفحوصات ترجع 502

502 يعني أن nginx يعمل لكن التطبيق على المنفذ 3000 غير مُشغّل. تحقق بالترتيب:

```bash
systemctl status nova-tv --no-pager
journalctl -u nova-tv -n 80 --no-pager
ls -l /srv/nova-tv/.output/server/index.mjs   # يجب أن يكون موجودًا
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/api/v1/health/live
```

الأسباب الشائعة:

1. **لم يُرفع البناء بعد** — نفّذ `bun run build:vps` ثم `bash scripts/deploy.sh production`.
   البناء الافتراضي (`bun run build`) يستهدف Cloudflare ولا يُنتج `.output/server/index.mjs`.
2. **`.env.production` ناقص** — الخدمة تتوقف فورًا؛ املأ `SUPABASE_*` و`SESSION_SECRET` و`XTREAM_*`.
3. **الخدمة متوقفة** — `systemctl restart nova-tv`.

### خطأ `.output: No such file or directory`

هذا يعني أن البناء لم ينجح أو أن أمر النشر البعيد استُخدم من داخل السيرفر نفسه.
نفّذ من `/opt/nova-src`:

```bash
systemctl stop nova-tv                 # يوقف حلقة إعادة التشغيل القديمة
git pull
bun install --frozen-lockfile
bun run deploy:vps
bash scripts/smoke.sh http://186.240.150.241
```

إذا فشل `build:vps` فسيتوقف السكربت ويعرض خطأ البناء الحقيقي دون حذف الإصدار
المثبت أو محاولة تشغيل ملف غير موجود.

### `readiness` يعيد 503 و`login page` يعيد 307

هاتان الحالتان تظهران بعد نجاح التشغيل (التطبيق يعمل فعلًا):

- **307 على `/login`** — سلوك طبيعي: المسار يضيف `?redirect=/` تلقائيًا.
  فحص Smoke صار يتبع التحويلات (`curl -L`) فلن يفشل بعد الآن.
- **503 على `/api/v1/health/ready`** — أحد الأنظمة الحرجة (قاعدة البيانات أو
  الفوترة) غير متاح، وغالبًا لأن `SUPABASE_URL` أو `SUPABASE_SERVICE_ROLE_KEY`
  غير مضبوطين في `/srv/nova-tv/.env.production`.

للتشخيص:

```bash
curl -s http://186.240.150.241/api/v1/health/ready | head -c 1000
grep -E '^(SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY)=' /srv/nova-tv/.env.production
systemctl restart nova-tv
```

سكربت Smoke يطبع الآن تفاصيل الجاهزية تلقائيًا عند الفشل ليُظهر النظام المتعطل.

### `Node.js detected but native WebSocket not found`

إصدار عميل قاعدة البيانات المستخدم يتطلب WebSocket الأصلي المتوفر في Node.js 22+.
حدّث Node ثم أعد بناء التطبيق لأن إعادة تشغيل الخدمة وحدها لا تكفي:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
node --version                         # يجب أن تكون v22 أو أحدث
cd /opt/nova-src
bun install --frozen-lockfile
bun run deploy:vps
bash scripts/smoke.sh http://186.240.150.241
```
