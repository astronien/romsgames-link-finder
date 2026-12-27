# DEPLOY-WORKERS.md — วิธี deploy ROM Catalog API บน Cloudflare Workers (ฟรี)

เวอร์ชันนี้คือ port ของ `api/*.py` (Vercel) มาเป็น **Cloudflare Workers (JavaScript ES modules)**
เหตุผลหลัก: serverless ของ Vercel **ตัดการสตรีมไฟล์ใหญ่กลางทาง** ตาม `maxDuration`
แต่ Workers สตรีมต่อเนื่องได้ เพราะเราส่ง `upstream.body` (ReadableStream) ต่อออกไปเฉย ๆ
ไม่ buffer ทั้งไฟล์ และแทบไม่กิน CPU เลย

## ไฟล์ในโฟลเดอร์ `workers/`

| ไฟล์ | หน้าที่ |
|---|---|
| `wrangler.toml` | config ของ Worker (ชื่อ + entrypoint) — ไม่ต้องสร้าง KV/R2 ใด ๆ |
| `package.json` | script สำหรับ wrangler (dev / deploy) |
| `src/core.js` | logic กลาง: fetch + regex parse + resolve ลิงก์ (port จาก `api/core.py`) |
| `src/index.js` | router ทุก endpoint (paths เหมือนเวอร์ชัน Vercel ทุกอัน) |

จุดสำคัญ: **paths เหมือนเวอร์ชัน Vercel 100%** (`/api/...`) — frontend/app เดิมเปลี่ยนแค่ base URL

## Endpoint (เหมือน Vercel ทุกตัว)

| Endpoint | หน้าที่ |
|---|---|
| `GET /api/ping` | ตรวจสถานะ |
| `GET /api/info` · `/` · `/docs` | รายการ endpoint ทั้งหมด |
| `GET /api/consoles` · `/api/catalog` | หมวดเครื่องเกมทั้งหมด |
| `GET /api/games?console={slug}&page={n}&q={คำ}` | รายการเกมแบ่งหน้า (กรองด้วย q ได้) |
| `GET /api/search?q={คำ}` | ค้นหาทั้งเว็บ |
| `GET /api/lookup?url={หน้า}` | อ่านหน้าเกม/หน้ารวมเป็น JSON |
| `GET /api/resolve?url={หน้าเกม}\|slug={slug}` | ลิงก์ดาวน์โหลดจริง + ขนาดไฟล์ |
| `GET /api/link?url={หน้าเกม}` | alias ของ resolve |
| `GET /api/download?u={ลิงก์}&name={ชื่อ}` | พร็อกซีสตรีม (แนบ Referer + รองรับ Range) |
| `GET /api/file?u={ลิงก์}` | alias ของ download |

ทุก endpoint เปิด CORS `*` และ cache ผล 15 นาทีเหมือนต้นฉบับ

## วิธี deploy — เลือก 1 ใน 3 แบบ

### แบบ A: Wrangler CLI (แนะนำ)

```bash
cd workers
npm install
npx wrangler login        # เปิดเบราว์เซอร์ให้ล็อกอิน Cloudflare
npx wrangler deploy
```

เสร็จแล้วได้ URL ทันที: `https://romsgames-api.<account>.workers.dev`

### แบบ B: แปะโค้ดใน Dashboard (ไม่ต้องติดตั้งอะไร)

1. เข้า dash.cloudflare.com → **Workers & Pages** → **Create application** → **Create Worker**
2. ตั้งชื่อ (เช่น `romsgames-api`) → **Deploy** (deploy hello world ชั่วคราวได้เลย)
3. กด **Edit code** → ลบโค้ดเดิมทิ้ง
4. ในหน้า editor กดปุ่ม `+` (ด้านซ้ายบนของโค้ด) เพื่อ **เพิ่มไฟล์ module** ชื่อ `core.js`
   แล้ววางเนื้อหาของ `src/core.js` ลงไป
5. กลับไปที่ไฟล์ `index.js` (ไฟล์หลัก) วางเนื้อหาของ `src/index.js`
6. กด **Save and deploy** — ได้ URL `*.workers.dev` ทันที

### แบบ C: เชื่อม Git repo (deploy อัตโนมัติเวลา push)

1. **Workers & Pages** → **Create application** → แท็บ **Import an existing Git repository**
2. เลือก repo `astronien/romsgames-link-finder` และให้สิทธิ์ Cloudflare เข้าถึง
3. ตั้งค่า build:
   - **Root directory**: `workers`
   - **Deploy command**: `npx wrangler deploy` (Cloudflare มักตรวจจับ wrangler.toml ให้เอง)
4. **Save and Deploy** — ต่อไปทุกครั้งที่ push ไฟล์ใน `workers/` จะ deploy เอง

## ทดสอบหลัง deploy

```bash
BASE="https://romsgames-api.<account>.workers.dev"
curl "$BASE/api/ping"
curl "$BASE/api/consoles"
curl "$BASE/api/games?console=gameboy-advance&page=1"
curl "$BASE/api/resolve?url=https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/"

# โหลดไฟล์จริงผ่าน Worker (แนบ Referer ให้เอง) — รองรับโหลดต่อด้วย Range
curl -L "$BASE/api/download?u=<ลิงก์ไฟล์>&name=game.zip" -o game.zip
curl -L -H "Range: bytes=0-999999" "$BASE/api/download?u=<ลิงก์ไฟล์>" -o part1.bin
```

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
2. **ลิงก์ไฟล์จริงมีอายุไม่กี่ชั่วโมง** — หมดอายุ `/api/download` จะตอบ 502
   "ลิงก์อาจหมดอายุ ให้ /api/resolve ใหม่" ให้เรียก resolve ซ้ำเสมอก่อนโหลด
3. CPU 10ms/คำขอ (ฟรี) — เพราะเราเป่าข้อมูลผ่านแบบ stream ไม่แตะไบต์ทั้งหมด
   จึงปกติไม่มีปัญหา แต่อย่าไปเพิ่ม logic parse ไฟล์ระหว่างสตรีม

## เชื่อมกับ frontend / app เดิม

- **`index.html`** (catalog บนเว็บ): แก้ base URL ของ API จาก `/api` เป็น `https://romsgames-api.<account>.workers.dev/api` (หรือ deploy ไว้บน Cloudflare Pages แล้วเรียกผ่าน custom domain เดียวกันก็ได้)
- **`roms-link-finder.html`** (เวอร์ชันพกพา file://): ตั้ง API base เป็น URL ของ Worker ได้เลย เพราะ Worker เปิด CORS `*` ทุก endpoint
- **`roms_app.py` / curl โลคัล**: ใช้แบบเดิมได้ตลอด (โหลดตรงจากเครื่องพร้อม Referer) — เก็บไว้เป็น fallback เมื่อ Worker โดน block

## Custom domain (เลือกได้)

ถ้ามีโดเมนอยู่ใน Cloudflare อยู่แล้ว: Workers & Pages → ตัว Worker → **Settings** →
**Domains & Routes** → **Add** → Custom domain — API จะอยู่ใต้โดเมนของคุณเอง
