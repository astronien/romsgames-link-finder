# DEPLOY-WORKERS.md — วิธี deploy ROM Catalog บน Cloudflare Workers (ฟรี)

เวอร์ชันนี้คือ port ของ `api/*.py` (Vercel) มาเป็น **Cloudflare Workers (JavaScript ES modules)**
เหตุผลหลัก: serverless ของ Vercel **ตัดการสตรีมไฟล์ใหญ่กลางทาง** ตาม `maxDuration`
แต่ Workers สตรีมต่อเนื่องได้ เพราะเราส่ง `upstream.body` (ReadableStream) ต่อออกไปเฉย ๆ
ไม่ buffer ทั้งไฟล์ และแทบไม่กิน CPU เลย

**อัปเดต:** ตอนนี้ Worker เสิร์ฟ **ทั้งหน้าเว็บ frontend + API จาก URL เดียว**
เปิด `https://romsgames-api.<account>.workers.dev` แล้วเจอหน้าคลังเกมทันที (ไม่ต้องหาที่โฮสต์ frontend แยก)

## ไฟล์ที่เกี่ยวกับ Workers ใน repo

| ไฟล์ | หน้าที่ |
|---|---|
| `wrangler.toml` (ที่ root) | config สำหรับ **deploy แบบ C (เชื่อม Git)** — Cloudflare มองหา config ที่ root ก่อน ถ้าไม่มีจะเดาเองเป็น static site อย่างเดียว → API 404 + มี `[vars]` ENABLED_SOURCES ให้แก้ได้ |
| `site/index.html`, `site/docs.html` | หน้าเว็บที่ Worker เสิร์ฟ (สำเนาของไฟล์ชื่อเดียวกันที่ root) |
| `workers/wrangler.toml` | config สำหรับ deploy จากในโฟลเดอร์ `workers/` (แบบ A) — assets ชี้ไป `../site` + ENABLED_SOURCES + `[env.public]` สำหรับ deploy ตัวแจกสาธารณะ + binding KV `CONFIG_KV` ของหลังบ้าน |
| `workers/package.json` | script สำหรับ wrangler (dev / deploy) |
| `workers/src/core.js` | logic ของแหล่ง romsgames + ตัวช่วยร่วม (fetch/cache/error) — port จาก `api/core.py` |
| `workers/src/dlstore.js` | ลิงก์ดาวน์โหลดแบบไม่เปิดเผยต้นทาง: ฝัง URL ไฟล์จริงใน KV → คืน `/api/dl/<รหัส>` (อายุ 6 ชม.) |
| `workers/src/sources/nswpedia.js` | adapter แหล่งที่ 2: nswpedia.com (Switch) — listing/search/resolve ลิงก์ 1fichier |
| `workers/src/sources/romsfun.js` | adapter แหล่งที่ 3: romsfun.com (66 เครื่อง) — listing/search/resolve ลิงก์เซ็น CDN (ticket 2-step) |
| `workers/src/sources/gbdev.js` | adapter แหล่งที่ 4: Homebrew Hub (gbdev.io) — เนื้อหาโฮมบริวฟรีลิขสิทธิ์ GB/GBC/GBA/NES ไฟล์จาก GitHub raw |
| `workers/src/shared.js` | ค่าคงที่ร่วม: CORS + ระบบเปิด/ปิดแหล่ง (ALL_SOURCES/FREE_SOURCES/enabledSources) + json() |
| `workers/src/admin.js` | หลังบ้านทั้งระบบ: โหมดจาก KV (CONFIG_KV) + ADMIN_KEY + หน้าปุ่ม /admin + /api/admin/status + POST /api/admin/mode |
| `workers/src/routes.js` | handler ทุก endpoint ของทุกแหล่ง (games/search/lookup/resolve/download/dl) — router ใน index.js เลือกใช้ |
| `workers/src/index.js` | router dispatch + errorResponse + /api/info + gate เปิด/ปิดแหล่ง (paths เหมือนเวอร์ชัน Vercel ทุกอัน) |

ผลลัพธ์หลัง deploy — URL เดียวจบทุกอย่าง:

| path | ตอบอะไร |
|---|---|
| `/` | หน้าคลังเกม (site/index.html) |
| `/docs` | เอกสาร API (site/docs.html) |
| `/admin` | หน้าหลังบ้าน: ปุ่มสลับโหมด ส่วนตัว ↔ สาธารณะ (ต้องใช้ admin key — ดูหัวข้อ "หลังบ้าน" ด้านล่าง) |
| `/api/*` | Worker จัดการ — สตรีมไฟล์ใหญ่ได้ต่อเนื่อง ไม่มี maxDuration |

paths เหมือนเวอร์ชัน Vercel 100% — เปลี่ยนแค่ base URL ก็ย้ายมาได้ทันที

## Endpoint (เหมือน Vercel ทุกตัว)

| Endpoint | หน้าที่ |
|---|---|
| `GET /api/ping` | ตรวจสถานะ (รายงาน sources ที่เปิดใน deployment นี้) |
| `GET /api/info` · `/api` | รายการ endpoint ทั้งหมด (JSON) + sources/defaultSource |
| `GET /api/consoles` · `/api/catalog` | หมวดเครื่องเกมทั้งหมด |
| `GET /api/games?console={slug}&page={n}&q={คำ}` | รายการเกมแบ่งหน้า (กรองด้วย q ได้) |
| `GET /api/search?q={คำ}` | ค้นหาทั้งเว็บ |
| `GET /api/lookup?url={หน้า}` | อ่านหน้าเกม/หน้ารวมเป็น JSON |
| `GET /api/resolve?url={หน้าเกม}\|slug={slug}` | ลิงก์ดาวน์โหลดพร้อมใช้ (`link.download_url`) + ขนาดไฟล์ |
| `GET /api/link?url={หน้าเกม}` | alias ของ resolve |
| `GET /api/dl/{รหัส}` | ดาวน์โหลดจากลิงก์ที่ /api/resolve สร้างให้ (แนบ header ให้อัตโนมัติ, รองรับ Range, อายุ ~6 ชม.) |
| `GET /api/download?u={ลิงก์}&name={ชื่อ}` | พร็อกซีสตรีม (แนบ Referer + รองรับ Range) |
| `GET /api/file?u={ลิงก์}` | alias ของ download |
| `GET /admin` | หน้าหลังบ้าน (ปุ่มสลับโหมด — ต้องใช้ admin key) |
| `GET /api/admin/status?key={key}` | สถานะโหมดปัจจุบัน + แหล่งที่เปิด + ฐานของ deployment |
| `POST /api/admin/mode?key={key}&mode={private\|public\|auto}` | เปลี่ยนโหมดแหล่งข้อมูล (auto = กลับไปตาม ENABLED_SOURCES) |

ทุก endpoint เปิด CORS `*` และ cache ผล 15 นาทีเหมือนต้นฉบับ
router ยัง normalize path ให้ด้วย: `//api/ping` (จาก base URL ลงท้าย `/`) และ `/api/ping/` ตอบเหมือน `/api/ping`

## แหล่งข้อมูล 4 แหล่ง — พารามิเตอร์ `?source=`

ทุก endpoint หลักรองรับ `source` — ไม่ใส่ = ใช้แหล่งเริ่มต้นของ deployment (ดูหัวข้อ ENABLED_SOURCES ด้านล่าง — โหมดส่วนตัวเริ่มที่ romsgames):

| source | เว็บ | หมวด | โหลดไฟล์ยังไง |
|---|---|---|---|
| `romsgames` (ค่าเริ่มต้นโหมดส่วนตัว) | แหล่งภายใน (ไม่เปิดเผยโดเมน) | 105 เครื่อง | resolve คืน `link.download_url` พร้อมใช้ (ผ่าน `/api/dl/<รหัส>` — แนบ header ให้เอง + Range) |
| `nswpedia` | nswpedia.com (Switch NSP/XCI) | `all` + genre (action, rpg, …) | **ไม่ผ่านพร็อกซี** — resolve คืนลิงก์ตรงของ 1fichier ต่อไฟล์ |
| `romsfun` | romsfun.com (GBA/NES/SNES/PS1/…) | 66 เครื่อง (จากหน้า /roms/ ของเว็บ) | ลิงก์เซ็น CDN ~24 ชม. ต่อไฟล์ — เปิดโหลดตรงได้ หรือผ่าน `/api/download?source=romsfun` (สตรีม + Range) |
| `gbdev` | Homebrew Hub (hh.gbdev.io — โฮมบริวฟรีลิขสิทธิ์) | `all` + platform (gb, gbc, gba, nes) | ไฟล์บน raw.githubusercontent.com — โหลดตรงได้เลย หรือผ่าน `/api/download?source=gbdev` (สตรีม + Range, ไม่ต้องมี Referer) |

```bash
BASE="https://romsgames-api.<account>.workers.dev"
curl "$BASE/api/catalog?source=nswpedia"
curl "$BASE/api/games?source=nswpedia&console=rpg&page=2"
curl "$BASE/api/resolve?source=nswpedia&url=https://nswpedia.com/nintendo-switch-roms/action/rain-world"
# files[].url = https://1fichier.com/?… (ตัด ?af= affiliate แล้ว) — เปิดโหลดเองตามหน้า 1fichier

curl "$BASE/api/catalog?source=romsfun"
curl "$BASE/api/games?source=romsfun&console=game-boy-advance&page=2"
curl "$BASE/api/resolve?source=romsfun&url=https://romsfun.com/roms/game-boy-advance/zoids-saga.html"
# files[].url = https://statics.romsfun.com/….zip?e=…&s=… (เซ็น ~24 ชม.) — เปิดโหลดตรงได้เลย
# หรือโหลดผ่านพร็อกซีก็ได้: curl -L "$BASE/api/download?source=romsfun&u=<ลิงก์>&name=game.zip"

curl "$BASE/api/catalog?source=gbdev"                     # all=1657, gb=925, gbc=453, gba=254, nes=25 (เลขจริง ณ วันที่ probe)
curl "$BASE/api/games?source=gbdev&console=gb&page=2"
curl "$BASE/api/search?source=gbdev&q=puzzle"
curl "$BASE/api/resolve?source=gbdev&slug=adjustris"
# files[].url = https://raw.githubusercontent.com/gbdev/database/HEAD/entries/adjustris/adjustris.gb
# โหลดตรงได้เลย หรือผ่านพร็อกซี: curl -L "$BASE/api/download?source=gbdev&u=<ลิงก์>&name=adjustris.gb"
```

ทำไม nswpedia ไม่ผ่าน `/api/download`: ไฟล์ใหญ่ 1-20GB และโฮสต์บน 1fichier ซึ่งต้องผ่านหน้ารอ/เซสชันของมันเอง
พร็อกซีจึงไม่ช่วย — เรา resolve ให้ถึงลิงก์จริงแล้วจบ (โหมดฟรีของ 1fichier: มีเวลารอ/โหลดทีละไฟล์ตามกติกาผู้ให้บริการ)

romsfun ทำงานยังไง: หน้าเกมมีปุ่มชี้ `/download/<slug>-<id>` → ตาราง "Normal download links" ต่อไฟล์ →
ขอ ticket จาก admin-ajax (ใช้ Referer เป็นตัวระบุไฟล์, ไม่ใช้ cookie) → รอ ~3 วินาที (เว็บบังคับ) →
แลก ticket เป็น `download_url` ลิงก์เซ็นจาก CDN (statics.romsfun.com / sto.romsfast.com) อายุ ~24 ชม.
ไฟล์ที่ `direct:false` = ต้องเป็นสมาชิกของเว็บต้นทาง (ระบุเหตุผลในช่อง reason)

## เปิด/ปิดแหล่งที่มีลิขสิทธิ์ — โหมดส่วนตัว vs โหมดแจก (ENABLED_SOURCES)

deployment เดียวกันเลือกได้ว่าจะเปิดแหล่งไหน ด้วยตัวแปร `ENABLED_SOURCES`
(รายชื่อแหล่ง คั่นด้วย `,` เลือกจาก romsgames / nswpedia / romsfun / gbdev):

| โหมด | ค่า ENABLED_SOURCES | ใช้เมื่อ |
|---|---|---|
| ส่วนตัว / พัฒนา | `romsgames,nswpedia,romsfun,gbdev` (หรือไม่ตั้งค่าเลย = เปิดหมด) | ใช้เองในเครื่อง/Worker ส่วนตัว — เห็นทุกแหล่ง รวมแหล่งที่เป็นลิขสิทธิ์เชิงพาณิชย์ |
| แจกสาธารณะ | `gbdev` | ตัวที่เอาไปให้คนอื่นใช้ — เหลือเฉพาะแหล่งโฮมบริวที่ผู้พัฒนาเผยแพร่ฟรี |

สิ่งที่เกิดขึ้นเมื่อปิดแหล่ง (บังคับที่ Worker — ไม่ใช่แค่ซ่อนปุ่มในหน้าเว็บ):

- เรียก API ไปแหล่งที่ปิด (`?source=...`) → ตอบ **HTTP 403** ทันที พร้อมข้อความบอกแหล่งที่เปิดอยู่
- `/api/ping` และ `/api/info` รายงานเฉพาะแหล่งที่เปิดใน field `sources` + `defaultSource`
  (แหล่งเริ่มต้น = ตัวแรกของรายการที่เปิด — ตัวแจกจะเริ่มที่ gbdev อัตโนมัติ)
- หน้าเว็บ `/` อ่านค่านี้แล้ว **ซ่อนปุ่มแหล่งที่ปิดเอง** (เหลือแหล่งเดียวจะไม่มีปุ่มเลือกเลย)
- หน้าเอกสาร `/docs` ซ่อนหัวข้อ/แถวตารางของแหล่งที่ปิดเอง
- ถ้าตั้งค่า ENABLED_SOURCES ผิดจนไม่ตรงกับชื่อแหล่งใดเลย → fail-safe เหลือแค่ `gbdev`
  (กันเผลอเปิดแหล่งลิขสิทธิ์ตอนแจก)

วิธี deploy สองตัวจากโค้ดชุดเดียว (แบบ A — ตัวส่วนตัว + ตัวแจกอยู่ URL คนละตัว):

```bash
cd workers
npx wrangler deploy                  # ตัวส่วนตัว — romsgames-api เปิดทุกแหล่ง (จาก [vars])
npx wrangler deploy --env public     # ตัวแจก — romsgames-api-public เหลือแค่ gbdev (จาก [env.public.vars])
```

ถ้าใช้ deploy แบบ C (Git integration): แก้ `[vars]` ใน `wrangler.toml` ที่ root เป็น
`ENABLED_SOURCES = "gbdev"` แล้ว push — ตัวนั้นจะเหลือเฉพาะแหล่งฟรี

ทดสอบ:

```bash
BASE="https://romsgames-api.<account>.workers.dev"
curl "$BASE/api/ping"                        # sources ต้องตรงกับแหล่งที่เปิด
curl -i "$BASE/api/catalog?source=romsfun"   # ตัวแจก (gbdev เท่านั้น) ต้องตอบ HTTP 403
curl "$BASE/api/games?console=gb"            # ตัวแจก: ไม่ใส่ source = ใช้ gbdev ทันที
```

## หลังบ้าน: ปุ่มเปิด/ปิดโหมด ส่วนตัว ↔ สาธารณะ (/admin)

ถ้าไม่อยาก deploy ใหม่ทุกครั้งที่จะสลับโหมด — เปิดหน้า `https://romsgames-api.<account>.workers.dev/admin`
แล้วกดปุ่มได้เลย: **โหมดส่วนตัว (ทุกแหล่ง)** / **โหมดสาธารณะ (เฉพาะแหล่งฟรี)** / **ตาม config (ล้างค่าที่บันทึก)**

- โหมดที่กดถูกเก็บใน **KV namespace ชื่อ CONFIG_KV** แล้ว **override ค่า ENABLED_SOURCES** ของ deployment นั้น (กด "ตาม config" = ล้างค่าที่บันทึก กลับไปตาม wrangler.toml)
- ป้องกันด้วย **secret ADMIN_KEY** — ยังไม่ตั้งคีย์ = หลังบ้านปิดอัตโนมัติ (ตอบ 403 ทุก endpoint ของ admin)
- **กฎความปลอดภัย:** โหมดที่เลือกถูกตัดกับรายการฐานของ deployment เสมอ (intersect) — ตัวแจกที่ config ฐานเป็น `gbdev` จะถูกล็อกที่แหล่งฟรี กดปุ่มไหน / คีย์หลุดไปก็**เปิดแหล่งลิขสิทธิ์ไม่ได้เด็ดขาด**
- ค่าใหม่ใช้ทันทีที่ URL นั้น และกระจายเต็มที่ภายใน ~1 นาที (อ่านโหมดจาก KV พร้อม cache 60 วินาที — โควต้า KV ฟรีเปิดใช้สบาย)
- KV ทั้งสอง worker ใช้ namespace เดียวกัน = กดที่ไหนโหมดทั้งระบบก็ตรงกัน (และตัวแจกยังโดน cap อยู่ดี)

ตั้งค่าครั้งเดียว (แบบ A — ใช้ wrangler):

```bash
cd workers
npx wrangler kv namespace create CONFIG_KV
#   → ก๊อปค่า id ที่ขึ้นในผลลัพธ์ (แนว: id = "abcd1234...") ไปใส่ใน workers/wrangler.toml
#     ให้ครบ 2 จุด: [[kv_namespaces]] บนสุด และ [[env.public.kv_namespaces]]
#     (repo นี้ใส่ id ของ namespace ปัจจุบันไว้ในไฟล์แล้ว — จะเปลี่ยนก็ต่อเมื่อสร้าง namespace เอง)
#   (wrangler เวอร์ชันเก่า: npx wrangler kv:namespace create CONFIG_KV)

npx wrangler secret put ADMIN_KEY               # คีย์หลังบ้านของตัวส่วนตัว — พิมพ์คีย์ลับ (สตริงยาว ๆ) แล้ว Enter
npx wrangler secret put ADMIN_KEY --env public  # คีย์ของตัวแจก (จะใช้คีย์เดียวกันหรือต่างกันก็ได้)

npx wrangler deploy
npx wrangler deploy --env public
```

เสร็จแล้วเปิด `/admin` → วางคีย์ → กด **โหลดสถานะ** → กดปุ่มโหมดที่ต้องการ จบ (ปุ่ม "จำคีย์ในเครื่องนี้" เก็บคีย์ไว้ใน localStorage เพื่อไม่ต้องพิมพ์ซ้ำ — อย่าใช้บนเครื่องสาธารณะ)

สั่งผ่าน curl ก็ได้ (เหมือนกับกดปุ่ม):

```bash
BASE="https://romsgames-api.<account>.workers.dev"
KEY="คีย์ลับของคุณ"

curl "$BASE/api/admin/status?key=$KEY"                     # ดูโหมดปัจจุบัน + แหล่งที่เปิด
curl -X POST "$BASE/api/admin/mode?key=$KEY&mode=public"   # กดโหมดสาธารณะ → ping เหลือ gbdev ทันที
curl "$BASE/api/ping"
curl -X POST "$BASE/api/admin/mode?key=$KEY&mode=private"  # กดกลับโหมดส่วนตัว → ครบ 4 แหล่ง
curl "$BASE/api/ping"
curl -X POST "$BASE/api/admin/mode?key=$KEY&mode=auto"     # ล้างค่าที่บันทึก กลับไปตาม ENABLED_SOURCES
curl -i "$BASE/api/admin/status?key=ผิด"                   # ต้องตอบ 403
```

ข้อผิดพลาดที่เจอบ่อย: ตอบ 403 พร้อมข้อความ "ยังไม่ได้ตั้ง ADMIN_KEY" = ยังไม่ได้รัน `wrangler secret put` · ตอบ 503 "ยังไม่ได้ผูก KV" = ยังไม่ได้สร้าง/ใส่ id ของ CONFIG_KV · deploy แล้ว error ที่บรรทัด `[[kv_namespaces]]` = id ของ CONFIG_KV ใน wrangler.toml ยังไม่ตรงกับ namespace ที่มีใน account นี้

ใช้ deploy แบบ B/C: หลังบ้านต้องผูก binding เองใน Dashboard —
**KV**: Workers → ตัว Worker → **Settings** → **Bindings** (หรือ Variables) → **Add** → **KV namespace** → Variable name: `CONFIG_KV` · **Secret**: ที่เดียวกัน Add → **Secret** → name: `ADMIN_KEY` ใส่คีย์ลับ (ตั้งแล้ว redeploy อีกครั้งให้ binding มีผล)

## วิธี deploy — เลือก 1 ใน 3 แบบ

### แบบ A: Wrangler CLI (แนะนำ)

```bash
git clone https://github.com/astronien/romsgames-link-finder
cd romsgames-link-finder/workers
npm install
npx wrangler login        # เปิดเบราว์เซอร์ให้ล็อกอิน Cloudflare
npx wrangler deploy
```

ได้ URL ทันที: `https://romsgames-api.<account>.workers.dev` — หน้าเว็บ + API ใช้ได้เลย
(ต้องการตัวแจกสาธารณะด้วย → รันเพิ่มอีกคำสั่ง: `npx wrangler deploy --env public`
ดูรายละเอียดในหัวข้อ "เปิด/ปิดแหล่งที่มีลิขสิทธิ์" ด้านบน)
(ต้องการหลังบ้านปุ่มสลับโหมดด้วย → ตั้งค่าตามหัวข้อ "หลังบ้าน" ด้านบน: สร้าง KV + ใส่ id + ตั้ง ADMIN_KEY แล้ว deploy ใหม่อีกรอบ)

### แบบ B: แปะโค้ดใน Dashboard (ได้ API อย่างเดียว ไม่มีหน้าเว็บ)

1. เข้า dash.cloudflare.com → **Workers & Pages** → **Create application** → **Create Worker**
2. ตั้งชื่อ (เช่น `romsgames-api`) → **Deploy** (deploy hello world ชั่วคราวได้เลย)
3. กด **Edit code** → ลบโค้ดเดิมทิ้ง
4. ในหน้า editor กดปุ่ม `+` (ด้านซ้ายบนของโค้ด) เพื่อ **เพิ่มไฟล์ module** ชื่อ `core.js`
   แล้ววางเนื้อหาของ `workers/src/core.js` ลงไป
5. กลับไปที่ไฟล์ `index.js` (ไฟล์หลัก) วางเนื้อหาของ `workers/src/index.js`
6. กด **Save and deploy** — ได้ URL `*.workers.dev` ทันที

> แบบนี้ไม่มี static assets จึงเปิด `/` จะเจอ JSON สรุป endpoint (ตัวเดียวกับ `/api/info`) แทนหน้าเว็บ
> เหมาะกับกรณี frontend โฮสต์ไว้ที่อื่นแล้วเรียก API ข้ามโดเมน (เปิด CORS ไว้ให้แล้ว)
> จะเปิด/ปิดแหล่งก็ได้: Settings → Variables → เพิ่ม `ENABLED_SOURCES` (เช่น `gbdev`)
> จะใช้หลังบ้าน /admin ก็ได้: ผูก KV `CONFIG_KV` + secret `ADMIN_KEY` ใน Settings → Bindings (ดูหัวข้อ "หลังบ้าน")

### แบบ C: เชื่อม Git repo (deploy อัตโนมัติเวลา push)

1. **Workers & Pages** → **Create application** → **Import an existing Git repository**
2. เลือก repo `astronien/romsgames-link-finder` และให้สิทธิ์ Cloudflare เข้าถึง
3. ตั้งค่า build:
   - **Project name**: `romsgames-api` (ให้ตรงกับ `name` ใน wrangler.toml — ถ้าจะใช้ชื่ออื่น ให้แก้ `name` ใน wrangler.toml ทั้ง 2 ไฟล์ให้ตรงกับโปรเจกต์ด้วย)
   - **Root directory**: **เว้นว่างไว้** (config ที่ใช้คือ `wrangler.toml` ที่ root ซึ่งชี้ `main` ไปที่ `workers/src/index.js` และเสิร์ฟ `site/` ให้แล้ว)
   - **Build command**: ปล่อยว่าง
   - **Deploy command**: `npx wrangler deploy`
4. **Save and Deploy** — ต่อไปทุกครั้งที่ push จะ deploy เอง
   (โหมดแจกสาธารณะ: แก้ `ENABLED_SOURCES` ใน wrangler.toml ที่ root เป็น `gbdev` แล้ว push)

> หมายเหตุ: เอกสารรุ่นก่อนบอกให้ตั้ง Root directory = `workers` — ตอนนี้เว้นว่างได้สบาย ๆ
> (จะใส่ `workers` ก็ยังทำงานเหมือนกัน เพราะ `workers/wrangler.toml` เสิร์ฟ `../site` ให้ด้วย)

## แก้ปัญหา: เปิดเว็บแล้วขึ้น "โหลดหมวดไม่สำเร็จ: HTTP 404"

อาการนี้ = หน้าเว็บเปิดได้ แต่ `/api/catalog` ตอบ 404 กลับมา แปลว่า deployment ที่กำลังเปิดอยู่
เป็น **static site อย่างเดียว (ไม่มี API)** — สาเหตุที่พบบ่อยและวิธีแก้:

| สาเหตุ | วิธีแก้ |
|---|---|
| Cloudflare หา wrangler config ไม่เจอ จึงเดาเป็น static site (repo รุ่นก่อนไม่มี `wrangler.toml` ที่ root) | repo ตอนนี้มี config ครบแล้ว → เข้าแท็บ **Deployments** กด **Retry build** (หรือ push อะไรก็ได้เพื่อ trigger build) |
| สร้างเป็น **Pages** แทนที่จะเป็น **Workers** | ลบโปรเจกต์นั้น สร้างใหม่ตามแบบ C (Pages จะไม่รัน `/api/*` ของเรา) |
| เปิด frontend จากที่อื่นแล้ว base URL ผิด / มี `//` ซ้อน | router ยุบ `//` ให้แล้ว แต่ถ้าโดเมนผิดก็ช่วยไม่ได้ — เช็ค URL ด้วย curl ด้านล่าง |

เช็คด้วย curl (เปลี่ยน `<account>` เป็น subdomain ของคุณ):

```bash
curl -i "https://romsgames-api.<account>.workers.dev/api/ping"
# 200 {"ok":true,...}   = Worker ตัวจริงถูก deploy แล้ว
# 404                   = ยังเป็น static site → กด Retry build ตามตารางด้านบน

curl -i "https://romsgames-api.<account>.workers.dev/api/consoles"
# 200 JSON หมวดเครื่อง  = ใช้ได้เต็มรูปแบบ เปิดหน้าเว็บที่ root ได้เลย
# 502                   = คนละปัญหา! Worker ถูกต้องแต่ติดต่อเว็บต้นทางไม่ได้ (ดูหัวข้อความเสี่ยงด้านล่าง)
```

เช็คใน dashboard: ตัว Worker → **Deployments** → build log ของ deployment ล่าสุด
ต้องเห็นบรรทัดแนว `Read 2 files from the assets directory .../site` และ `Uploaded romsgames-api`
ถ้า log ขึ้น `Could not find wrangler.toml` แปลว่า Root directory ไม่ตรง → ไปแก้ที่ Settings → Build

## ทดสอบหลัง deploy

```bash
BASE="https://romsgames-api.<account>.workers.dev"
curl "$BASE/api/ping"
curl "$BASE/api/consoles"
curl "$BASE/api/games?console=gameboy-advance&page=1"
curl "$BASE/api/resolve?slug=gameboy-advance-rom-pokemon-firered-version"
# → link.download_url ชี้กลับมาที่ /api/dl/<รหัส> ของ Worker นี้เอง — กดโหลดได้เลย ระบบแนบ header ให้

# แหล่งที่ 2: nswpedia.com (Nintendo Switch) — ลิงก์ตรงของ 1fichier
curl "$BASE/api/catalog?source=nswpedia"
curl "$BASE/api/games?source=nswpedia&console=rpg&page=2"
curl "$BASE/api/resolve?source=nswpedia&url=https://nswpedia.com/nintendo-switch-roms/action/rain-world"

# แหล่งที่ 3: romsfun.com (66 เครื่อง) — ลิงก์เซ็น CDN (~24 ชม.)
curl "$BASE/api/catalog?source=romsfun"
curl "$BASE/api/games?source=romsfun&console=game-boy-advance&page=2"
curl "$BASE/api/resolve?source=romsfun&url=https://romsfun.com/roms/game-boy-advance/zoids-saga.html"
# โหลดผ่านพร็อกซีได้ (สตรีม + Range):
curl -L -H "Range: bytes=0-999999" "$BASE/api/download?source=romsfun&u=<ลิงก์เซ็น>" -o part1.bin

# แหล่งที่ 4: gbdev (Homebrew Hub — เนื้อหาโฮมบริวฟรีลิขสิทธิ์)
curl "$BASE/api/catalog?source=gbdev"
curl "$BASE/api/games?source=gbdev&console=gbc&page=1"
curl "$BASE/api/resolve?source=gbdev&slug=adjustris"
# โหลดตรงได้เลย หรือผ่านพร็อกซี:
curl -L -H "Range: bytes=0-999999" "$BASE/api/download?source=gbdev&u=<ลิงก์ raw.githubusercontent>" -o part1.bin

# โหลดผ่านพร็อกซี (romsfun/gbdev หรือโหมดสำรอง u= ของ romsgames) — รองรับโหลดต่อด้วย Range
curl -L "$BASE/api/download?u=<ลิงก์ไฟล์>&name=game.zip" -o game.zip
curl -L -H "Range: bytes=0-999999" "$BASE/api/download?u=<ลิงก์ไฟล์>" -o part1.bin

# หลังบ้าน (ถ้าตั้ง ADMIN_KEY + KV แล้ว): สลับโหมดแล้วดูผลที่ /api/ping
KEY="คีย์ลับของคุณ"
curl "$BASE/api/admin/status?key=$KEY"                     # โหมดปัจจุบัน + แหล่งที่เปิด
curl -X POST "$BASE/api/admin/mode?key=$KEY&mode=public"   # กดโหมดสาธารณะ → ping เหลือ gbdev
curl "$BASE/api/ping"
curl -X POST "$BASE/api/admin/mode?key=$KEY&mode=private"  # กลับโหมดส่วนตัว → ครบ 4 แหล่ง
curl "$BASE/api/ping"
curl -i "$BASE/api/admin/status?key=ผิด"                   # คีย์ผิดต้องตอบ 403
# (ถ้ายังไม่ตั้ง ADMIN_KEY ตัว endpoint เหล่านี้จะตอบ 403 พร้อมข้อความบอกวิธีตั้ง — เป็นพฤติกรรมปกติ)
```

แล้วเปิด `$BASE/` ในเบราว์เซอร์ — หน้าคลังเกมต้องโหลดหมวดได้ทันที (หน้าเว็บกับ API อยู่ origin เดียวกัน ไม่ติด CORS)

## ต่างจาก Vercel (ที่ไม่ตัดสตรีมแล้ว)

| หัวข้อ | Vercel serverless | Cloudflare Workers (ฟรี) |
|---|---|---|
| เวลาต่อคำขอ | maxDuration 60 วิ → ไฟล์ใหญ่ถูกตัด | สตรีมต่อเนื่องเท่าที่ client ยังต่ออยู่ |
| CPU ต่อคำขอ | ตามแผน | 10ms (สตรีม pass-through แทบไม่ใช้) |
| โควตา | ตามแผน | 100,000 requests/วัน |
| ต้นทุน | Hobby ฟรี | ฟรี |

## ข้อจำกัด / ความเสี่ยงที่ยังต้องรู้

1. **IP ศูนย์ข้อมูลอาจโดนเว็บต้นทาง block** — Cloudflare เป็น IP datacenter เหมือน Vercel
   ถ้าต้นทาง block ตาม subnet ทุก endpoint จะเจอ 502 พร้อมข้อความ "ติดต่อเว็บต้นทางไม่สำเร็จ"
   ทางแก้: ใช้ `roms_app.py` (โหมด standalone ในเครื่อง) เป็น fallback เสมอ
2. **romsfun.com อยู่หลัง Cloudflare bot management** — การยิงจาก runtime ที่มี TLS fingerprint ต่างจากเบราว์เซอร์
   อาจโดน "Just a moment..." challenge (HTTP 403) — adapter จะคืนข้อความบอกชัดว่าโดน challenge
   ทดสอบก่อนใช้จริง: `curl -s "https://romsfun.com/roms/" -A "Mozilla/5.0"` ต้องได้ 200
   ถ้า Worker โดน 403 ให้ลองเปลี่ยนจุด deploy / ใช้โหมด standalone `roms_app.py` แทน
3. **ลิงก์ไฟล์จริงมีอายุไม่กี่ชั่วโมง** (romsfun: ~24 ชม.) — หมดอายุ `/api/download` จะตอบ 502
   "ลิงก์อาจหมดอายุ ให้ /api/resolve ใหม่" ให้เรียก resolve ซ้ำเสมอก่อนโหลด
3. CPU 10ms/คำขอ (ฟรี) — เพราะเราเป่าข้อมูลผ่านแบบ stream ไม่แตะไบต์ทั้งหมด
   จึงปกติไม่มีปัญหา แต่อย่าไปเพิ่ม logic parse ไฟล์ระหว่างสตรีม

## เชื่อมกับ frontend / app เดิม

- **`index.html`**: เปิดที่ URL ของ Worker ได้เลย — หน้าเว็บใช้ path สัมพัทธ์ `/api/...`
  ยิง API ที่ origin เดียวกัน จึงไม่ต้องแก้โค้ดและไม่ติด CORS (Worker เวอร์ชันนี้เสิร์ฟหน้าเว็บให้ด้วย)
- **`roms-link-finder.html`** (เวอร์ชันพกพา file://): ตั้ง API base เป็น URL ของ Worker ได้เลย เพราะเปิด CORS `*` ทุก endpoint
- **`roms_app.py` / curl โลคัล**: ใช้แบบเดิมได้ตลอด (โหลดตรงจากเครื่องพร้อม Referer) — เก็บไว้เป็น fallback เมื่อ Worker โดน block

**วิธีแก้หน้าเว็บในอนาคต:** ต้นฉบับคือ `index.html` / `docs.html` ที่ root — แก้เสร็จให้ก๊อปทับ
`site/index.html` / `site/docs.html` ด้วยทุกครั้ง เพราะ Worker เสิร์ฟจากโฟลเดอร์ `site/`
(หน้า `roms-catalog.html`, `roms-api-guide.html`, `roms-link-finder.html` ไม่ได้อยู่บน Worker — ใช้ผ่าน Vercel หรือเปิดจากไฟล์ตรง ๆ)

## Custom domain (เลือกได้)

ถ้ามีโดเมนอยู่ใน Cloudflare อยู่แล้ว: Workers & Pages → ตัว Worker → **Settings** →
**Domains & Routes** → **Add** → Custom domain — เว็บ + API จะอยู่ใต้โดเมนของคุณเอง
