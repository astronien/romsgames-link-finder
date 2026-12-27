# Deploy ขึ้น Vercel — romsgames-link-finder

ราก repo นี้คือแพ็กเกจที่ปรับสำหรับ **Vercel serverless** แล้ว ทดสอบครบทุก endpoint
ด้วย mock server ก่อน deploy (28/28 ผ่าน) รวมพร็อกซีดาวน์โหลดแบบ Range/resume

## โครงสร้าง

```
./  (repo root)
├── index.html      หน้า Catalog (เลือกหมวด → เกม → กดโหลด)
├── docs.html       หน้าเอกสาร API (/docs)
├── vercel.json     routes + CORS headers + maxDuration 60s
└── api/            Python serverless functions (stdlib ล้วน ไม่ต้อง pip install)
    ├── ping.py         GET /api/ping
    ├── info.py         GET /api/info
    ├── consoles.py     GET /api/consoles
    ├── catalog.py      GET /api/catalog  (alias ของ consoles)
    ├── games.py        GET /api/games?console=&page=&q=
    ├── search.py       GET /api/search?q=
    ├── lookup.py       GET /api/lookup?url=
    ├── link.py         GET /api/link?url=    (ลิงก์ดาวน์โหลด)
    ├── resolve.py      GET /api/resolve?url=|slug=
    ├── download.py     GET /api/download?u=&name=  (พร็อกซีแนบ Referer, รองรับ Range)
    ├── file.py         GET /api/file (alias ของ download)
    └── core.py         โมดูลกลาง (มี handler ป้องกัน build error — เรียกตรงจะได้ 404)
```

ไฟล์อื่น ๆ ในราก repo (`roms_app.py`, `roms_api.py`, `roms-catalog.html`,
`roms-api-guide.html`, `roms-link-finder.html`) เป็นแอป/เว็บเวอร์ชัน local และพกพา
ไม่เกี่ยวกับการ deploy บน Vercel — Vercel จะใช้เฉพาะ `api/` + static files ตาม vercel.json

## วิธี deploy

### ทาง A — เชื่อมต่อ GitHub repo (แนะนำ ง่ายสุด)

1. เข้า https://vercel.com/new
2. กด **Import Git Repository** เลือก repo นี้ (`astronien/romsgames-link-finder`)
3. Framework Preset เลือก **Other** (มี `vercel.json` ครบ ไม่ต้องตั้งค่าเพิ่ม)
4. กด **Deploy** — เสร็จ ได้ URL เช่น `https://romsgames-link-finder.vercel.app`
5. ครั้งต่อไป push ขึ้น GitHub ปุ๊บ Vercel จะ build ให้เองอัตโนมัติ

### ทาง B — login ผ่านเบราว์เซอร์

```bash
npx vercel login          # เลือกวิธีล็อกอิน (GitHub / Email ฯลฯ)
npx vercel --prod         # deploy จริง ได้ URL ทันที (รันจากราก repo)
```

> ครั้งแรกจะถามค่า default ทุกอย่างตอบ Enter ผ่านได้ (มี vercel.json ครบแล้ว)

### ทาง C — ใช้ token (ทำ CI หรือให้ผู้อื่น deploy ให้)

1. สร้าง token ที่ https://vercel.com/account/settings/tokens
2. รัน:

```bash
vercel --prod --token=VERCEL_TOKEN
```

## หลัง deploy ทดสอบทันที

```bash
BASE=https://<ชื่อโปรเจกต์>.vercel.app
curl "$BASE/api/ping"
curl "$BASE/api/consoles" | head -c 300
curl "$BASE/api/games?console=gameboy-advance&page=1" | head -c 300
curl "$BASE/api/resolve?slug=gameboy-advance-rom-pokemon-firered-version"
```

เปิดหน้าเว็บ: `BASE` (Catalog) และ `BASE/docs` (เอกสาร API)

## ข้อจำกัดที่ควรรู้บน Vercel

- **IP ของ Vercel เป็น datacenter IP** — ถ้าเว็บต้นทางบล็อกกลุ่ม IP แบบนี้
  endpoint จะตอบ 502 "ติดต่อเว็บต้นทางไม่สำเร็จ" ถ้าเจอให้ใช้แอปโหมด local
  (`roms_app.py`) จากเครือข่ายบ้านแทน หรือ deploy บนเครื่อง/เซิร์ฟเวอร์ที่ใช้ IP บ้าน
- **Function timeout 60 วินาที** (ตั้งไว้ใน vercel.json แล้ว) — พอสำหรับ resolve
  ลิงก์/เปิดหน้าเว็บ แต่การสตรีมไฟล์ใหญ่ผ่าน `/api/download` อาจถูกตัดกลางคัน
  ไฟล์ใหญ่แนะนำโหลดตรงจากเครื่องผู้ใช้พร้อม Referer:
  `curl -L -H "Referer: https://www.romsgames.net/" -o game.zip "ลิงก์"`
- ลิงก์ดาวน์โหลดมีอายุหลายชั่วโมง หมดอายุเรียก `/api/resolve` ใหม่ได้เสมอ
