# ROM Catalog & Downloader — คลังเกม ROM ในหน้าเว็บของคุณ

## ไฟล์ใน repo นี้

| ไฟล์ | คืออะไร | เหมาะกับ |
|---|---|---|
| `roms_app.py` | แอปหลัก — เซิร์ฟเวอร์เล็ก + หน้าเว็บ Catalog ครบทุกฟีเจอร์ (แนะนำ) | ใช้ประจำที่เครื่องตัวเอง |
| `roms_api.py` | **API หลังบ้าน (REST API)** — ให้ app ที่จะสร้างเรียกใช้ ไม่มีหน้า UI | ขึ้นเซิร์ฟเวอร์ / ทำ app เว็บ-มือถือ |
| `roms-api-guide.html` | **เว็บคู่มือใช้ API** — เปิดอ่านได้เลย มีปุ่มลองเรียกจริงทุก endpoint + โค้ดตัวอย่าง 4 ภาษา | นักพัฒนาที่จะทำ app |
| `roms-catalog.html` | **หน้า Catalog ตัวอย่าง** — หน้าเว็บ static ที่เรียก API จริง ครบทุกฟีเจอร์ | ต้นแบบโค้ด / ทดลอง API |
| `roms-link-finder.html` | เวอร์ชันพกพา — เปิดจากไฟล์เดียว ไม่ต้องรันอะไร | ดึง ๆ จากเครื่องอื่น / แฟลชไดรฟ์ |
| `index.html` + `docs.html` + `api/` + `vercel.json` | **แพ็กเกจ Vercel serverless** (ราก repo นี้) — API 12 endpoint + หน้าเว็บ + เอกสาร พร้อม deploy (ดู `DEPLOY.md`) | เอาขึ้น Vercel / ให้ app เรียกผ่าน URL สาธารณะ |

## เริ่มใช้งาน (แอปหลัก) — 3 ขั้น

```bash
python roms_app.py        # Windows
python3 roms_app.py       # Mac / Linux
```

1. เบราว์เซอร์จะเปิด `http://127.0.0.1:8765` เอง (ห้ามปิดหน้าต่าง Terminal — นั่นคือตัวแอป)
2. แท็บ **📚 คลังเกม (Catalog)**: เลือกหมวดเครื่อง (105 เครื่อง เรียงตามความนิยม)
   → กริดเกมพร้อมภาพปก 36 เกม/หน้า เลื่อนหน้าได้ → กด **⬇ บนการ์ด** เพื่อโหลดเกมนั้นทันที
   หรือ **ติ๊กเลือกหลายเกม** (ข้ามหน้าได้) แล้วกดแถบล่าง **"ดึงลิงค์ + โหลดเลย"** (ครั้งละไม่เกิน 30 เกม)
3. ช่องค้นหาด้านบนค้นหาชื่อเกมได้ทั้งเว็บ ไม่ต้องเลือกหมวดก่อน

แท็บ **🔗 วาง URL** ยังใช้วางลิงค์หน้าเกม/หน้ารวมจากเว็บโดยตรงได้เหมือนเดิม

## ทำไมต้องรันผ่าน localhost

ลิงก์ไฟล์ของเว็บต้นทางบังคับ header Referer แอปจึงต่อท่อดาวน์โหลดผ่าน `/api/file`
ของเครื่องคุณเอง (แนบ Referer ให้อัตโนมัติ) กดปุ่มในแอปแล้วไฟล์โหลดติดทันที
อย่าเปิดแอปเป็นไฟล์ `file://`

## เวอร์ชันพกพา (roms-link-finder.html)

ดับเบิลคลิกเปิดในเบราว์เซอร์ได้เลย ขึ้นป้ายโหมดด้านบน:
- 🟢 **โหมดเต็ม** — เจอ `roms_app.py` ที่รันอยู่ → ใช้คลังเกม + ดาวน์โหลดได้ครบ
- 🟡 **โหมดพกพา** — ไม่มีตัวกลาง → เรียกดูคลัง/ค้นหาผ่าน CORS proxy สาธารณะ
  คลิกการ์ดเพื่อเปิดหน้าเดิม แล้ววาง URL ในแท็บ "วาง URL" (proxy สาธารณะมักถูกจำกัด — โหมดเต็มเสถียรกว่า)

## API หลังบ้าน (roms_api.py) — สำหรับ app ที่จะทำ

REST API แยกไฟล์ ไม่มีหน้าเว็บ UI ทุก response เป็น JSON + CORS headers
(app เว็บเรียกข้ามโดเมนได้) เริ่มใช้:

```bash
python3 roms_api.py                                   # http://127.0.0.1:8900
python3 roms_api.py --host 0.0.0.0 --key mysecret     # เปิดให้ภายนอก + บังคับ key
```

### Endpoints (v1)

| Method | Path | คำอธิบาย |
|---|---|---|
| GET | `/v1/ping` | health check |
| GET | `/v1/catalog` | หมวดเครื่องทั้งหมด (slug, name, count, icon) |
| GET | `/v1/consoles/{slug}/games?page=1` | เกมในหมวด 36 เกม/หน้า + เลื่อนหน้า (`prev`/`next`/`pages`) |
| GET | `/v1/search?q=zelda` | ค้นหาเกมทั้งเว็บ |
| GET | `/v1/game?url=...` | ข้อมูลหน้าเกม (title/console/thumb/mediaId) |
| GET | `/v1/link?url=...` | ลิงก์ดาวน์โหลดจริง + ขนาดไฟล์ + ที่มา |
| GET | `/v1/download?u=...&name=...` | สตรีมไฟล์จริงผ่าน API (แนบ Referer, รองรับ Range/resume) |
| GET | `/v1/docs` | เอกสารฉบับเต็ม (HTML) |
| GET | `/v1/openapi.json` | สเปก OpenAPI 3 — import ลง Postman / สร้าง client ได้ |

### Flow ที่แนะนำใน app

1. `/v1/catalog` → สร้างหน้าหมวด (cache ไว้ใน app ได้)
2. `/v1/consoles/{slug}/games?page=N` → กริดเกม เลื่อนหน้าด้วยค่า `next`/`prev` ที่ API ส่งมา
3. `/v1/search?q=` → ช่องค้นหา
4. ผู้ใช้กดโหลด → `/v1/link?url=` ได้ `link.url` → โหลดไฟล์จาก
   `/v1/download?u={link.url}&name={link.name}` **(ห้ามโหลดจากลิงก์ตรง — เซิร์ฟเวอร์ไฟล์บังคับ Referer)**
5. ลิงก์มีอายุจำกัด โหลดไม่ได้ให้เรียก `/v1/link` ใหม่ | ใส่ `?refresh=1` เพื่อบังคับดึงข้อมูลใหม่

Error ทุกตัวรูปแบบเดียว: `{"error": "...", "code": "bad_request|not_found|unauthorized|upstream_error|server_error"}`
พร้อม HTTP status ถูกต้อง (cache ผลลัพธ์ 15 นาที, throttle 0.3s ต่อคำขอเพื่อความสุภาพต่อเว็บต้นทาง)

### หน้าเว็บประกอบ API

- **[roms-api-guide.html](roms-api-guide.html)** — เปิดในเบราว์เซอร์เพื่ออ่านคู่มือฉบับเต็ม:
  เริ่มใช้ 3 ขั้น, กติกาพื้นฐาน, รายละเอียดทุก endpoint พร้อมตัวอย่าง response จริง,
  ปุ่ม **"ลองเรียกเลย"** ที่ยิงไป API จริงจากหน้าเว็บได้ทันที, flow การใช้ใน app,
  ตาราง error, โค้ดตัวอย่าง curl / JavaScript / Python / Dart-Flutter และวิธีตั้ง API key
- **[roms-catalog.html](roms-catalog.html)** — หน้า Catalog ตัวอย่างที่เรียก API v1 จริง
  (เลือกหมวด → กริดเกมพร้อมภาพปก → เลื่อนหน้า → ค้นหา → ขอลิงก์ → ดาวน์โหลด)
  เหมาะเป็นต้นแบบโค้ดสำหรับ app จริง — ต้องรัน `roms_api.py` อยู่เบื้องหลังจึงใช้ได้
  (ตั้ง Base URL ได้จากปุ่ม ⚙ มุมขวาบน)

## Command line

```bash
python roms_app.py --cli "URL หน้าเกม"                 # พิมพ์ลิงก์ออกจอ
python roms_app.py --cli "URL1" "URL2" --out links.txt # เซฟลิงก์ลงไฟล์
python roms_app.py --cli "URL" --json                  # ผลแบบ JSON เต็ม
python roms_app.py --port 9000 --no-browser            # ตัวเลือกเสริม
```

## ใช้ลิงก์กับโปรแกรมอื่น

```bash
curl -L -o game.zip "http://127.0.0.1:8900/v1/download?u=<ลิงก์จาก /v1/link>&name=game.zip"
```
(โหลดผ่าน API ของแอปแล้วระบบแนบ header ที่โฮสต์ไฟล์บังคับให้เอง — ถ้าต้องโหลดตรงด้วย
download manager เช่น IDM/FDM ให้ตั้ง Referer เป็นหน้าเว็บต้นทางของไฟล์ในหน้าตั้งค่าโปรแกรม)

## Deploy ขึ้น Vercel

ราก repo นี้พร้อมขึ้น Vercel แล้ว — API serverless 12 endpoint + หน้าเว็บ + เอกสาร
ทดสอบครบ 28/28 endpoint แล้ว วิธีสั้นสุด: เข้า https://vercel.com/new
กด **Import** repo นี้ (ไม่ต้องตั้งค่าอะไร มี `vercel.json` ครบแล้ว) แล้วกด **Deploy**
หรือใช้ CLI:

```bash
vercel login        # ล็อกอินบัญชี Vercel ของคุณ
vercel --prod       # ได้ URL จริงทันที เช่น https://romsgames-link-finder.vercel.app
```

รายละเอียดทุกทาง (token, การทดสอบหลัง deploy, ข้อจำกัด IP datacenter/timeout)
อยู่ใน **[DEPLOY.md](DEPLOY.md)**

## หมายเหตุ

- ลิงก์ไฟล์มีอายุจำกัด โหลดไม่ได้ให้กดดึงลิงก์ใหม่ในแอป
- ใช้เฉพาะไฟล์ที่กฎหมายพื้นที่คุณอนุญาต (สำรองแผ่นที่มีอยู่จริง / โฮมเบรว์ / สาธารณสมบัติ)
- ทำงานด้วย Python มาตรฐานล้วน ไม่ต้อง `pip install` อะไรเพิ่ม
