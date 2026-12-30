// index.js — Cloudflare Worker หลัก: ROM Catalog API (port จาก api/*.py ของเวอร์ชัน Vercel)
// จุดขาย: paths เหมือนเวอร์ชัน Vercel ทุก endpoint (/api/*) เปลี่ยนแค่ base URL ก็ใช้ได้ทันที
// และ /api/download + /api/file สตรีมไฟล์ใหญ่ได้ต่อเนื่อง ไม่มี maxDuration ตัดกลางทาง
// เพราะเราส่ง upstream.body (ReadableStream) ต่อออกไปเฉย ๆ — ไม่ buffer ทั้งไฟล์
//
// ระบบเปิด/ปิดแหล่งข้อมูล: env ENABLED_SOURCES = รายชื่อแหล่งที่เปิด คั่นด้วย ","
//   ไม่ตั้ง = เปิดทุกแหล่ง (โหมดส่วนตัว/พัฒนา) · "gbdev" = โหมดแจกสาธารณะ (เหลือแหล่งฟรี)
// หลังบ้าน (admin): หน้า /admin มีปุ่มสลับโหมด ส่วนตัว ↔ สาธารณะ ได้ทันทีโดยไม่ต้อง deploy ใหม่
//   เก็บโหมดใน KV (binding CONFIG_KV) · ป้องกันด้วย secret ADMIN_KEY · ไม่ตั้งคีย์ = หลังบ้านปิดอัตโนมัติ
//   โหมดที่เลือกถูกตัดกับรายการฐานของ deployment เสมอ — ตัวแจก (config ฐาน gbdev) เปิดแหล่งลิขสิทธิ์ไม่ได้เด็ดขาด
//
// ตัวอย่างหลัง deploy:
//   curl https://romsgames-api.<account>.workers.dev/api/ping
//   curl ".../api/games?console=gameboy-advance&page=1"
//   curl ".../api/resolve?url=https://www.romsgames.net/<slug>/"
//   curl -L ".../api/download?u=<ลิงก์ไฟล์>&name=game.zip" -o game.zip
//         -H "Range: bytes=0-999999"

import {
  BASE, fetchConsoles, fetchPage, fetchSearch, getDownloadLink,
  openFileStream, isRomsUrl, UpstreamHTTPError, InvalidFileLinkError,
} from "./core.js";
import * as nsw from "./sources/nswpedia.js";
import * as rf from "./sources/romsfun.js";
import * as hh from "./sources/gbdev.js";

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

// ---------------------------------------------------------------- หลังบ้าน: โหมด ส่วนตัว ↔ สาธารณะ (KV + ADMIN_KEY)
// โหมดเก็บใน KV (binding CONFIG_KV, key "mode") แล้ว override ENABLED_SOURCES ของ deployment นั้น:
//   "private" = เปิดทุกแหล่ง · "public" = เหลือแหล่งฟรี · ลบ key (mode=auto) = กลับไปตาม ENABLED_SOURCES
// กฎความปลอดภัยสำคัญ: โหมดที่เลือกจะถูก "ตัดกับรายการฐาน" (intersect) ก่อนใช้เสมอ —
//   deployment ที่ config ฐานเป็นตัวแจก (เช่น [env.public.vars] ENABLED_SOURCES="gbdev")
//   จึงเปิดแหล่งลิขสิทธิ์ไม่ได้ แม้คีย์หลุดหรือโหมดใน KV ถูกตั้งเป็น private ก็ตาม
// ป้องกันด้วย secret ADMIN_KEY (npx wrangler secret put ADMIN_KEY) — ไม่ตั้งคีย์ = หลังบ้านปิด (403 ทุก endpoint)
// อ่านค่าจาก KV พร้อม cache ใน isolate 60 วินาที เพื่อไม่ต้องยิง KV ทุก request (โควต้า KV ฟรี: อ่าน 100k/วัน)
const MODE_LISTS = { private: ALL_SOURCES, public: FREE_SOURCES };
const MODE_TTL_MS = 60_000;
let modeCache = { value: null, at: 0, ok: false };

async function getRuntimeMode(env) {
  if (!env || !env.CONFIG_KV) return null;
  const now = Date.now();
  if (modeCache.ok && now - modeCache.at < MODE_TTL_MS) return modeCache.value;
  let value = null;
  try {
    const raw = await env.CONFIG_KV.get("mode");
    value = raw === "private" || raw === "public" ? raw : null;
  } catch {
    value = null;   // KV พัง/อ่านไม่ได้ = ใช้ค่า config ฐานแทน (fail-safe)
  }
  modeCache = { value, at: now, ok: true };
  return value;
}

function setModeCache(value) {
  modeCache = { value, at: Date.now(), ok: true };
}

// รายการแหล่งที่ใช้จริง = โหมดที่เลือก ∩ รายการฐานของ deployment (ถ้าไม่มีโหมด = ใช้ฐานตรง ๆ)
function effectiveSources(base, mode) {
  if (!mode || !MODE_LISTS[mode]) return base;
  const list = MODE_LISTS[mode].filter((s) => base.includes(s));
  return list.length ? list : base;
}

function baseModeLabel(base) {
  if (base.length === ALL_SOURCES.length) return "private";
  if (base.length === FREE_SOURCES.length && base[0] === FREE_SOURCES[0]) return "public";
  return "custom";
}

// เทียบ key แบบ constant-time กัน timing attack เบื้องต้น (คีย์เป็นสตริงสั้น ๆ พอไหว แต่ทำให้ถูกหลัก)
function safeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < Math.max(ab.length, bb.length); i++) {
    diff |= (ab[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

function adminPageResponse() {
  return new Response(ADMIN_PAGE_HTML, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...CORS },
  });
}

async function handleAdmin(request, env, pathname) {
  const adminEnabled = !!(env && env.ADMIN_KEY);
  const kvConfigured = !!(env && env.CONFIG_KV);
  const url = new URL(request.url);
  const key = (url.searchParams.get("key") || request.headers.get("x-admin-key") || "").trim();
  if (!adminEnabled) {
    return json({
      error: "ยังไม่ได้ตั้ง ADMIN_KEY บน deployment นี้ — หลังบ้านปิดอยู่ ตั้งด้วย: npx wrangler secret put ADMIN_KEY",
    }, 403);
  }
  if (!safeEqual(key, env.ADMIN_KEY)) {
    return json({ error: "key ไม่ถูกต้อง — ใส่คีย์ที่ตั้งไว้ตอน wrangler secret put ADMIN_KEY" }, 403);
  }
  if (!kvConfigured) {
    return json({
      error: "ยังไม่ได้ผูก KV namespace CONFIG_KV — สร้างด้วย npx wrangler kv namespace create CONFIG_KV แล้วใส่ id ใน wrangler.toml (ดู DEPLOY-WORKERS.md)",
    }, 503);
  }

  if (pathname === "/api/admin/status") {
    const mode = await getRuntimeMode(env);
    const base = enabledSources(env);
    const eff = effectiveSources(base, mode);
    return json({
      ok: true,
      mode,                                             // null = ยังไม่เคยกดปุ่ม (ใช้ตาม config)
      modeSource: mode ? "kv" : "config",
      baseMode: baseModeLabel(base),                    // ฐานของ deployment นี้ — โหมดที่เลือกไม่มีสิทธิ์เกินฐาน
      sources: eff,
      defaultSource: eff[0],
      baseSources: base,
    });
  }

  // POST /api/admin/mode — เปลี่ยนโหมด (บังคับ POST เพื่อกันเผลอยิงผ่านลิงก์/พรีเฟตช์)
  if (request.method !== "POST") {
    return json({
      error: "endpoint นี้รับเฉพาะ POST — เช่น curl -X POST '.../api/admin/mode?key=...&mode=public'",
    }, 405);
  }
  const mode = (url.searchParams.get("mode") || "").trim().toLowerCase();
  if (!["private", "public", "auto"].includes(mode)) {
    return json({ error: "mode ต้องเป็น private, public หรือ auto (auto = ล้างค่าที่บันทึก กลับไปตาม ENABLED_SOURCES)" }, 400);
  }
  try {
    if (mode === "auto") {
      await env.CONFIG_KV.delete("mode");
    } else {
      await env.CONFIG_KV.put("mode", mode);
    }
  } catch (e) {
    return json({ error: "เขียน KV ไม่สำเร็จ: " + String((e && e.message) || e) }, 502);
  }
  setModeCache(mode === "auto" ? null : mode);   // ให้ isolate นี้เห็นค่าใหม่ทันที (isolate อื่นสูงสุด ~1 นาที)
  const base = enabledSources(env);
  const eff = effectiveSources(base, mode === "auto" ? null : mode);
  return json({
    ok: true,
    mode: mode === "auto" ? null : mode,
    modeSource: mode === "auto" ? "config" : "kv",
    baseMode: baseModeLabel(base),
    sources: eff,
    defaultSource: eff[0],
    note: "ค่าใหม่ใช้ได้ทันทีที่ URL นี้ — deployment เดียวกันอาจกระจายช้าสุด ~1 นาที",
  });
}

// หน้าหลังบ้าน (/admin) — HTML ฝังใน Worker เลย (ไม่อยู่ใน site/ เพื่อไม่โดน assets จับไปก่อน)
// ปุ่ม 3 ปุ่ม: โหมดส่วนตัว (ทุกแหล่ง) · โหมดสาธารณะ (เฉพาะฟรี) · ตาม config (ล้างค่าที่บันทึก)
const ADMIN_PAGE_HTML = `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>หลังบ้าน — เปิด/ปิดโหมดแหล่งข้อมูล</title>
<style>
  body { font-family: system-ui, "Noto Sans Thai", "Segoe UI", sans-serif; margin: 0; background: #f2f5f8; color: #1c2733; }
  .wrap { max-width: 680px; margin: 40px auto; padding: 0 16px; }
  h1 { font-size: 21px; margin: 0 0 4px; }
  .sub { color: #51606f; font-size: 14px; margin: 0 0 20px; }
  .card { background: #fff; border: 1px solid #d9e1e8; border-radius: 12px; padding: 20px; margin-bottom: 16px; }
  label { font-size: 14px; color: #51606f; display: block; margin-bottom: 6px; }
  input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #c3cfd9; border-radius: 8px; font-size: 15px; }
  button { font: inherit; padding: 10px 16px; border-radius: 8px; border: 1px solid #c3cfd9; background: #fff; cursor: pointer; }
  button:hover { border-color: #0b6bcb; }
  button.primary { background: #0b6bcb; border-color: #0b6bcb; color: #fff; }
  button.primary:hover { background: #0a5cb0; }
  button.danger { border-color: #b3261e; color: #b3261e; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
  .status { font-size: 15px; line-height: 1.7; }
  code { background: #eef2f6; padding: 1px 6px; border-radius: 4px; font-size: 13px; }
  .msg { margin-top: 12px; font-size: 14px; min-height: 18px; }
  .ok { color: #0a7d32; }
  .err { color: #b3261e; }
  .muted { color: #51606f; font-size: 13px; line-height: 1.7; }
</style>
</head>
<body>
<div class="wrap">
  <h1>หลังบ้าน — เปิด/ปิดโหมดแหล่งข้อมูล</h1>
  <p class="sub">สลับ deployment นี้ระหว่างโหมดส่วนตัว (ทุกแหล่ง) กับโหมดสาธารณะ (เฉพาะแหล่งฟรี) โดยไม่ต้อง deploy ใหม่</p>
  <div class="card">
    <label for="key">Admin key (คีย์ที่ตั้งด้วย wrangler secret put ADMIN_KEY)</label>
    <input id="key" type="password" autocomplete="off" placeholder="วางคีย์ลับแล้วกดโหลดสถานะ">
    <div class="row">
      <button class="primary" id="load">โหลดสถานะ</button>
      <button id="save">จำคีย์ในเครื่องนี้</button>
    </div>
  </div>
  <div class="card">
    <div class="status" id="status">ยังไม่โหลดสถานะ</div>
    <div class="row">
      <button class="primary" id="btn-private">โหมดส่วนตัว (ทุกแหล่ง)</button>
      <button id="btn-public">โหมดสาธารณะ (เฉพาะแหล่งฟรี)</button>
      <button class="danger" id="btn-auto">ตาม config (ล้างค่าที่บันทึก)</button>
    </div>
    <div class="msg" id="msg"></div>
  </div>
  <p class="muted">
    โหมดที่กดจะเก็บใน KV และ override ค่า ENABLED_SOURCES ของ deployment นี้จนกว่าจะกด "ตาม config" ·
    โหมดที่เลือกไม่มีสิทธิ์เกินฐานของ deployment (ตัวแจกล็อกไว้ที่แหล่งฟรี กดยังไงก็ไม่เปิดแหล่งลิขสิทธิ์) ·
    ค่าใหม่ใช้ทันทีที่ URL นี้ และกระจายเต็มที่ภายในประมาณ 1 นาที
  </p>
</div>
<script>
(function () {
  var KEY_STORAGE = "romApiAdminKey";
  var keyEl = document.getElementById("key");
  var statusEl = document.getElementById("status");
  var msgEl = document.getElementById("msg");
  keyEl.value = localStorage.getItem(KEY_STORAGE) || "";

  function getKey() { return keyEl.value.trim(); }
  function setMsg(text, cls) { msgEl.textContent = text; msgEl.className = "msg " + (cls || ""); }

  function modeText(mode) {
    return mode === "private" ? "ส่วนตัว (ทุกแหล่ง)"
      : mode === "public" ? "สาธารณะ (เฉพาะแหล่งฟรี)"
      : "ตาม config ที่ตั้งไว้ใน wrangler.toml";
  }

  function render(st) {
    statusEl.innerHTML =
      "โหมดปัจจุบัน: <b>" + modeText(st.mode) + "</b><br>" +
      "แหล่งที่เปิด: <b>" + st.sources.join(", ") + "</b> (เริ่มต้น: <code>" + st.defaultSource + "</code>)<br>" +
      "ฐานของ deployment นี้: <code>" + st.baseMode + "</code> — โหมดที่เลือกไม่มีสิทธิ์เกินฐานนี้";
  }

  async function call(path, init) {
    setMsg("กำลังติดต่อ...");
    try {
      var r = await fetch(path, init || {});
      var j = await r.json();
      if (!r.ok) { setMsg(j.error || ("HTTP " + r.status), "err"); return null; }
      setMsg("สำเร็จ", "ok");
      return j;
    } catch (e) {
      setMsg("เชื่อมต่อไม่สำเร็จ: " + e.message, "err");
      return null;
    }
  }

  async function loadStatus() {
    if (!getKey()) { setMsg("ใส่ admin key ก่อน", "err"); return; }
    var st = await call("/api/admin/status?key=" + encodeURIComponent(getKey()));
    if (st) { render(st); setMsg("", ""); }
  }

  async function setMode(mode) {
    if (!getKey()) { setMsg("ใส่ admin key ก่อน", "err"); return; }
    var st = await call("/api/admin/mode?key=" + encodeURIComponent(getKey()) + "&mode=" + mode, { method: "POST" });
    if (st) render(st);
  }

  document.getElementById("load").onclick = loadStatus;
  document.getElementById("save").onclick = function () {
    localStorage.setItem(KEY_STORAGE, getKey());
    setMsg("จำคีย์ในเครื่องนี้แล้ว (เก็บใน localStorage ของเบราว์เซอร์)", "ok");
  };
  document.getElementById("btn-private").onclick = function () { setMode("private"); };
  document.getElementById("btn-public").onclick = function () { setMode("public"); };
  document.getElementById("btn-auto").onclick = function () { setMode("auto"); };
  if (keyEl.value) loadStatus();
})();
</script>
</body>
</html>`;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS, ...extra },
  });
}

function errorResponse(e, kind = "page") {
  // จับคู่ข้อความ/สถานะกับ endpoint .py ต้นฉบับให้มากที่สุด
  if (e instanceof InvalidFileLinkError) return json({ error: e.message }, 403);
  if (e instanceof UpstreamHTTPError) {
    if (kind === "file") {
      return json({ error: `เว็บไฟล์ปฏิเสธ: ${e.status} — ลิงก์อาจหมดอายุ ให้ /api/resolve ใหม่` }, 502);
    }
    if (kind === "search") {
      return json({ error: `ติดต่อเว็บต้นทางไม่สำเร็จ: HTTP ${e.status}` }, 502);
    }
    return json({ error: `เว็บต้นทางตอบ ${e.status}: HTTP ${e.status}` }, 502);
  }
  if (e instanceof TypeError) {
    const msg = kind === "file"
      ? `ติดต่อเว็บไฟล์ไม่สำเร็จ: ${e.message}`
      : `ติดต่อเว็บต้นทางไม่สำเร็จ: ${e.message}`;
    return json({ error: msg }, 502);
  }
  return json({ error: String(e.message || e) }, 500);
}

function infoResponse(enabled, adminEnabled) {
  const endpoints = {
    "GET /api/ping": "ตรวจสถานะ API (รายงาน sources ที่เปิดใน deployment นี้)",
    "GET /api/consoles": "รายชื่อหมวดเครื่องเกมทั้งหมด",
    "GET /api/games?console={slug}&page={n}&q={คำ}": "รายการเกมของหมวด (แบ่งหน้า, กรองด้วย q ได้)",
    "GET /api/search?q={คำ}": "ค้นหาเกมทั้งเว็บ",
    "GET /api/lookup?url={หน้า}": "อ่านหน้าเกม/หน้ารวม สรุปเป็น JSON (ยังไม่ดึงลิงก์)",
    "GET /api/resolve?url={หน้าเกม}|slug={slug}": "ดึงลิงก์ดาวน์โหลดจริงของเกม",
    "GET /api/download?u={ลิงก์ไฟล์}&name={ชื่อ}": "พร็อกซีดาวน์โหลด (แนบ Referer ให้, รองรับ Range)",
    "GET /api/catalog": "alias ของ /api/consoles",
    "GET /api/link?url={หน้าเกม}": "alias ของ /api/resolve (url เท่านั้น)",
    "GET /api/file?u={ลิงก์ไฟล์}": "alias ของ /api/download",
  };
  if (adminEnabled) {
    endpoints["GET /admin"] = "หน้าหลังบ้าน: ปุ่มเปิด/ปิดโหมด ส่วนตัว ↔ สาธารณะ (ต้องใช้ admin key)";
    endpoints["GET /api/admin/status?key={key}"] = "สถานะหลังบ้าน: โหมดปัจจุบัน + แหล่งที่เปิด + ฐานของ deployment";
    endpoints["POST /api/admin/mode?key={key}&mode={private|public|auto}"] = "เปลี่ยนโหมดแหล่งข้อมูล (auto = กลับไปตาม ENABLED_SOURCES)";
  }
  if (enabled.includes("nswpedia")) {
    endpoints["GET /api/…?source=nswpedia"] =
      "ใช้ nswpedia.com (Switch) เป็นแหล่ง — catalog/games/search/lookup/resolve รองรับหมด";
  }
  if (enabled.includes("romsfun")) {
    endpoints["GET /api/…?source=romsfun"] =
      "ใช้ romsfun.com (66 เครื่อง) เป็นแหล่ง — resolve คืนลิงก์ CDN ตรง + files= จำกัดจำนวนไฟล์ (1-15)";
  }
  if (enabled.includes("gbdev")) {
    endpoints["GET /api/…?source=gbdev"] =
      "ใช้ Homebrew Hub (โฮมบริว GB/GBC/GBA/NES เผยแพร่ฟรี) — console= all|gb|gbc|gba|nes, q= ค้นฝั่งเซิร์ฟเวอร์, ไฟล์โหลดตรงหรือผ่าน /api/download ก็ได้";
  }
  const notes = [
    "ลิงก์ไฟล์มีอายุจำกัดหลายชั่วโมง หมดอายุให้ resolve ใหม่",
    "เปิด CORS ทุก endpoint: Access-Control-Allow-Origin: *",
    "บน Workers สตรีมไฟล์ใหญ่ได้ต่อเนื่อง — ไม่มี timeout ตัดกลางทางแบบ serverless",
    `deployment นี้เปิดแหล่ง: ${enabled.join(", ")} — แหล่งเริ่มต้นคือ '${enabled[0]}' (ไม่ใส่ ?source= จะใช้ตัวนี้)`,
  ];
  if (enabled.includes("romsgames")) {
    notes.push("source=romsgames (ค่าเริ่มต้น): ไฟล์ต้องโหลดผ่าน /api/download (เว็บต้นทางบังคับ header Referer)");
  }
  if (enabled.includes("nswpedia")) {
    notes.push("source=nswpedia: ไฟล์โฮสต์บน 1fichier — resolve คืนลิงก์ตรงต่อไฟล์ (ไม่ผ่าน /api/download) เปิดโหลดเองตามกติกา 1fichier");
  }
  if (enabled.includes("romsfun")) {
    notes.push("source=romsfun: resolve คืนลิงก์เซ็น CDN (~24 ชม.) ต่อไฟล์ — โหลดตรงได้หรือผ่าน /api/download (สตรีม+Range) ก็ได้");
  }
  if (enabled.includes("gbdev")) {
    notes.push("source=gbdev: เนื้อหาเป็นโฮมบริวที่ผู้พัฒนาเผยแพร่ฟรีเอง (ไม่มี ROM เชิงพาณิชย์) ไฟล์บน raw.githubusercontent.com — ไม่บังคับ Referer");
  }
  if (adminEnabled) {
    notes.push("หลังบ้าน: เปิดหน้า /admin ใส่ admin key แล้วกดปุ่มสลับโหมด ส่วนตัว ↔ สาธารณะ — โหมดที่เลือก override ENABLED_SOURCES จนกว่าจะเลือก auto และไม่มีสิทธิ์เกินฐานของ deployment");
  }
  return json({
    app: "rom-catalog",
    version: "1.1.0",
    runtime: "cloudflare-workers",
    source: "https://www.romsgames.net",
    docs: "/docs",
    sources: enabled,
    defaultSource: enabled[0],
    endpoints,
    notes,
  });
}