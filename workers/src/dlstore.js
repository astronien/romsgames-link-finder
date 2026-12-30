// dlstore.js — ลิงก์ดาวน์โหลดแบบไม่เปิดเผย URL ต้นทาง (opaque download link)
//
// ปัญหาเดิม: /api/resolve คืนลิงก์ไฟล์ดิบของโฮสต์ไฟล์ออกไป ทำให้
//   1) ผู้ใช้เอาลิงก์ไปยิงตรงแล้วโดนต้นทางปฏิเสธ เพราะโฮสต์ไฟล์บังคับ header เช่น Referer
//      (ตอบกลับ "Invalid request (bad hand off)") — ต้องมานั่งตั้ง header เอง
//   2) โดเมนไฟล์ต้นทางโผล่ใน response ของ API (เรื่องลิขสิทธิ์เมื่อเอาไปให้คนอื่นเชื่อมต่อ)
//
// วิธีนี้: ตอน resolve เซิร์ฟเวอร์จะฝัง URL ไฟล์จริงไว้ใน KV (binding CONFIG_KV)
// ภายใต้รหัสสุ่ม 32 หลัก แล้วคืนลิงก์ /api/dl/<รหัส> กลับไปแทน — เวลาผู้ใช้เปิดลิงก์นั้น
// ระบบอ่านรหัสจาก KV กลับมา ยิงไปที่ไฟล์จริงพร้อมแนบ header ที่ต้นทางบังคับให้เอง
// แล้วสตรีมไฟล์กลับ (รวมถึงรองรับ Range ผ่าน handleFile) ผู้ใช้จึง:
//   1) ไม่ต้องตั้ง header อะไรเลย และ 2) ไม่มีทางเห็นโดเมนต้นทางจาก response ใด ๆ
//
// ถ้า deployment ไม่มี KV binding หรือเขียน KV ไม่สำเร็จ → ตกกลับไปลิงก์แบบ u=
// (ยังผ่าน /api/download ยังแนบ Referer ให้เหมือนเดิม เพียงแต่ URL ต้นทางฝังอยู่ในพารามิเตอร์)
//
// หมายเหตุความปลอดภัย: รหัสเป็นค่าสุ่ม 128 บิต (เดาไม่ได้) หมดอายุเองใน 6 ชม. (KV expirationTtl)
// ตอนสตรีมยังผ่านการตรวจโฮสต์ของ openFileStream อีกชั้น — จึงใช้เป็นพร็อกซีเปิด (open proxy) ไม่ได้
// และการเปิด/ปิดแหล่ง (ENABLED_SOURCES + โหมดหลังบ้าน) ยังตรวจที่ /api/dl เหมือน endpoint อื่น

const DL_TTL = 21600;            // วินาที — 6 ชม. (ลิงก์ต้นทางเองก็มีอายุระดับไม่กี่ชั่วโมง)
const DL_KEY_PREFIX = "dl:";
const ID_RE = /^[a-f0-9]{32}$/;

function newId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// สร้างลิงก์ดาวน์โหลดพร้อมใช้สำหรับไฟล์หนึ่ง — คืน { url, opaque }
//   opaque: true  → /api/dl/<รหัส> (ไม่เปิดเผย URL ต้นทาง)
//   opaque: false → /api/download?u=… (โหมดสำรองเมื่อใช้ KV ไม่ได้)
export async function makeDownloadLink(env, request, fileUrl, name, src) {
  const origin = new URL(request.url).origin;
  try {
    if (env && env.CONFIG_KV && typeof env.CONFIG_KV.put === "function") {
      const id = newId();
      await env.CONFIG_KV.put(
        DL_KEY_PREFIX + id,
        JSON.stringify({ u: fileUrl, name: name || "", src }),
        { expirationTtl: DL_TTL },
      );
      return { url: `${origin}/api/dl/${id}`, opaque: true };
    }
  } catch { /* KV ขัดข้อง/เกินโควตา → ใช้โหมดสำรองด้านล่าง */ }
  return {
    url: `${origin}/api/download?u=${encodeURIComponent(fileUrl)}`
      + `&name=${encodeURIComponent(name || "rom.zip")}`,
    opaque: false,
  };
}

// อ่านรหัสจาก KV — คืน { u, name, src } หรือ null ถ้ารหัสไม่ถูกต้อง/หมดอายุ
export async function getDownloadRef(env, id) {
  if (!env || !env.CONFIG_KV || !ID_RE.test(id || "")) return null;
  try {
    const raw = await env.CONFIG_KV.get(DL_KEY_PREFIX + id);
    if (!raw) return null;
    const rec = JSON.parse(raw);
    return rec && rec.u ? rec : null;
  } catch { return null; }
}

// กรณีผู้ใช้เก่าห่อลิงก์ซ้ำ: /api/download?u=<URL เต็มของ /api/dl/<รหัส> บนเซิร์ฟเวอร์นี้เอง>
// → คืน Response redirect ไปลิงก์นั้นตรง ๆ (ให้พฤติกรรมเดิมยังใช้ได้) · ไม่ใช่กรณีนี้คืน null
export function selfDownloadRedirect(request, fileUrl) {
  try {
    const u = new URL(fileUrl);
    const here = new URL(request.url);
    if (u.origin === here.origin && ID_RE.test(u.pathname.slice("/api/dl/".length))) {
      return Response.redirect(u.origin + u.pathname.replace(/\/{2,}/g, "/"), 302);
    }
  } catch { /* u ไม่ใช่ URL → ปล่อยให้ flow ปกติจัดการ */ }
  return null;
}
