// shared.js — ค่าคงที่และตัวช่วยร่วมของทุกโมดูล (แยกออกจาก index.js เพื่อไม่ให้ไฟล์ใหญ่เกินไป)
//   • CORS: header เปิด cross-origin ให้ทุก response
//   • ALL_SOURCES / FREE_SOURCES / enabledSources(env): ระบบเปิด/ปิดแหล่งตาม env ENABLED_SOURCES
//   • json(): ตัวช่วยสร้าง Response JSON มาตรฐาน
// รายละเอียดระบบเปิด/ปิดแหล่งดูหัวข้อ ENABLED_SOURCES ใน DEPLOY-WORKERS.md

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

// ---------------------------------------------------------------- ระบบเปิด/ปิดแหล่ง (ENABLED_SOURCES)
// env.ENABLED_SOURCES = รายชื่อแหล่งที่เปิดใช้ คั่นด้วย "," เช่น "romsgames,nswpedia,romsfun,gbdev"
//   • ไม่ตั้งค่า/ค่าว่าง = เปิดทุกแหล่ง (โหมดส่วนตัว/พัฒนา — เห็นรวมแหล่งที่เป็นลิขสิทธิ์เชิงพาณิชย์)
//   • "gbdev" = โหมดแจกสาธารณะ — เหลือเฉพาะแหล่งโฮมบริวที่ผู้พัฒนาเผยแพร่ฟรี
//   • ตั้งค่าแต่ไม่มีชื่อที่รู้จักเลย → fail-safe เหลือแค่แหล่งฟรี (กันเผลอเปิดแหล่งลิขสิทธิ์ตอนแจก)
// แหล่งที่ปิดจะโดนปฏิเสธที่ router เลย (HTTP 403) — บังคับฝั่ง API ไม่ใช่แค่ซ่อนปุ่มในหน้าเว็บ
// และ /api/ping + /api/info รายงานเฉพาะแหล่งที่เปิด (field sources + defaultSource)
// เพื่อให้หน้าเว็บ (/) และหน้าเอกสาร (/docs) ซ่อนปุ่ม/หัวข้อของแหล่งที่ปิดให้เอง
const ALL_SOURCES = ["romsgames", "nswpedia", "romsfun", "gbdev"];
const FREE_SOURCES = ["gbdev"];   // แหล่งที่แจกต่อสาธารณะได้ (โฮมบริวเผยแพร่ฟรีโดยผู้พัฒนา)

function enabledSources(env) {
  const raw = ((env && env.ENABLED_SOURCES) || "").trim();
  if (!raw) return ALL_SOURCES;
  const want = raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const list = ALL_SOURCES.filter((s) => want.includes(s));
  return list.length ? list : FREE_SOURCES;
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

export { CORS, ALL_SOURCES, FREE_SOURCES, enabledSources, json };
