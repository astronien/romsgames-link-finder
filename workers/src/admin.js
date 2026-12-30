// admin.js — หลังบ้าน: ปุ่มเปิด/ปิดโหมด ส่วนตัว ↔ สาธารณะ ที่หน้า /admin (แยกออกจาก index.js)
//   • โหมดเก็บใน KV (binding CONFIG_KV, key "mode") แล้ว override ENABLED_SOURCES ของ deployment นั้น
//   • endpoint: GET /admin (หน้าปุ่ม) · GET /api/admin/status (ดูสถานะ) · POST /api/admin/mode (กดโหมด)
//   • ป้องกันด้วย secret ADMIN_KEY — ไม่ตั้งคีย์ = หลังบ้านปิดอัตโนมัติ
//   • โหมดที่เลือกถูกตัดกับรายการฐานของ deployment เสมอ — ตัวแจก (config ฐาน gbdev) เปิดแหล่งลิขสิทธิ์ไม่ได้เด็ดขาด
import { CORS, json, ALL_SOURCES, FREE_SOURCES, enabledSources } from "./shared.js";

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

export { getRuntimeMode, setModeCache, effectiveSources, baseModeLabel, adminPageResponse, handleAdmin };
