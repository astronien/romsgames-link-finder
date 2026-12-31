// warmstatus.js — หน้า/endpoint รายงานสถานะแคช Cron (อ่านอย่างเดียว ไม่เขียน KV เลย)
//
// ที่มาของข้อมูล: KV list คืน "expiration" ของทุก key — ตัวอุ่น (warm.js) เขียนแคชด้วย TTL
// 12 ชม. เสมอ (KV_TTL ใน core.js) เวลาที่เขียนครั้งล่าสุดจึงคำนวณย้อนได้ = expiration − 12 ชม.
// ทำให้รู้ว่า "แคชไปถึงไหนแล้ว สดแค่ไหน ใช้โควตาเขียนเท่าไร" โดยไม่ต้องเขียน key สถานะเพิ่ม
// (ถ้าให้ cron เขียน key สถานะทุกรอบ จะกินโควตาเขียน 1,000/วัน ที่ต้องเก็บไว้ให้งานอุ่นแคชจริง)
//
// endpoint:
//   GET /status          → หน้า HTML ภาษาไทย (เบราว์เซอร์รีเฟรชตัวเองทุก 2 นาที)
//   GET /api/warm-status → ข้อมูลชุดเดียวกันเป็น JSON (เอาไปตรวจอัตโนมัติ/วาดกราฟต่อได้)
// การดู 1 ครั้งใช้ KV ~4-6 ครั้ง (list 1-2 + อ่าน catalog 3) — เทียบกับโควตาอ่าน 100,000/วัน
// ถือว่าไม่มีผล และผลถูก cache ไว้ใน isolate 60 วินาที กันกดรีเฟรชรัวแล้ว list ซ้ำเร็วเกินจำเป็น

import { setKvStore, kvGetJson, kvKeyConsoles, KV_TTL } from "./core.js";
import { CORS, enabledSources } from "./shared.js";
import * as nsw from "./sources/nswpedia.js";
import * as rf from "./sources/romsfun.js";
import * as hh from "./sources/gbdev.js";

const KV_FREE_WRITES_PER_DAY = 1000;   // โควตาเขียนฟรีต่อ "บัญชี" (นับรวมทุก worker + dlstore + หลังบ้าน)
const STATUS_CACHE_MS = 60_000;        // แคชผลใน isolate — กัน list รัวเมื่อกดรีเฟรชถี่ ๆ
const SRC_LABEL = { rg: "romsgames", rf: "romsfun", nsw: "nswpedia", hh: "gbdev" };
const SRC_SHORT = { romsgames: "rg", romsfun: "rf", nswpedia: "nsw", gbdev: "hh" };
// slug ของ gbdev (ใน WARM_CONSOLES) → ค่า platform ที่ใช้ใน key เช่น hh:games:/search?page=1&platform=GBA
const HH_PLATFORM = { gb: "GB", gbc: "GBC", gba: "GBA", nes: "NES" };

let _cached = { at: 0, data: null };

// ---------------------------------------------------------------- ตัวช่วยเวลา/ทำความสะอาดข้อความ
function ageMinutes(expSeconds, nowMs) {
  if (!expSeconds) return null;
  const writtenAt = expSeconds * 1000 - KV_TTL * 1000;   // เวลาเขียนครั้งล่าสุด (โดยประมาณ)
  return Math.max(0, (nowMs - writtenAt) / 60_000);
}

function fmtAge(min) {
  if (min === null || min === undefined) return "—";
  if (min < 1) return "เมื่อครู่นี้";
  if (min < 60) return Math.round(min) + " นาที";
  if (min < 60 * 24) return Math.round(min / 60) + " ชม.";
  return Math.round(min / (60 * 24)) + " วัน";
}

function esc(s) {
  return String(s === undefined || s === null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ---------------------------------------------------------------- แยก key ของแคช → ชนิด + หมวด
// (รูปแบบ key ต้องตรงกับที่ core.js / sources/*.js เรียบไว้ — ดูคอมเมนต์ kvKey* ของแต่ละไฟล์)
export function parseWarmKey(name) {
  const i = name.indexOf(":");
  const src = i >= 0 ? name.slice(0, i) : name;
  const rest = i >= 0 ? name.slice(i + 1) : "";
  const out = { src, kind: "other", console: "", page: null, query: "" };
  if (rest.startsWith("catalog")) { out.kind = "catalog"; return out; }
  if (rest.startsWith("search:")) { out.kind = "search"; out.query = rest.slice(7); return out; }
  if (rest.startsWith("games:")) {
    out.kind = "listing";
    const path = rest.slice(6);
    if (src === "rf") {
      const m = /^\/roms\/([a-z0-9-]+)\/(?:page\/(\d+)\/?)?$/.exec(path);
      if (m) { out.console = m[1]; out.page = m[2] ? parseInt(m[2], 10) : 1; }
    } else if (src === "nsw") {
      const m = /^\/nintendo-switch-roms(?:\/([a-z0-9-]+))?(?:\/page\/(\d+))?$/.exec(path);
      if (m) { out.console = m[1] || "all"; out.page = m[2] ? parseInt(m[2], 10) : 1; }
    } else if (src === "hh") {
      const pm = /[?&]platform=([A-Za-z0-9]+)/.exec(path);
      const pgm = /[?&]page=(\d+)/.exec(path);
      const qm = /[?&]q=([^&]+)/.exec(path);
      out.console = pm ? pm[1].toLowerCase() : "all";
      out.page = pgm ? parseInt(pgm[1], 10) : 1;
      if (qm) { out.kind = "listing-q"; out.query = decodeURIComponent(qm[1]); }
    }
    return out;
  }
  if (rest.startsWith("page:")) {
    out.kind = "page";
    const path = rest.slice(5);
    const qm = path.indexOf("?");
    const pathname = qm >= 0 ? path.slice(0, qm) : path;
    const qs = new URLSearchParams(qm >= 0 ? path.slice(qm + 1) : "");
    if (src === "rg") {
      const m = /^\/roms\/([a-z0-9-]+)\/?$/.exec(pathname);
      if (m) { out.console = m[1]; out.page = parseInt(qs.get("page"), 10) || null; }
    }
  }
  return out;
}

// เรียบ key "หน้า 1 ของหมวด" ให้ตรงกับที่ warm.js (warmListing) เขียน — ตรงเป๊ะจึงนับความครอบคลุมถูก
function listingKey(srcShort, slug) {
  if (srcShort === "nsw") {
    return slug === "all"
      ? "nsw:games:/nintendo-switch-roms"
      : "nsw:games:/nintendo-switch-roms/" + slug;
  }
  if (srcShort === "rf") return "rf:games:/roms/" + slug + "/";
  if (srcShort === "hh") {
    const plat = HH_PLATFORM[slug] || "";
    return "hh:games:/search?page=1" + (plat ? "&platform=" + plat : "");
  }
  return "rg:page:/roms/" + slug + "/?page=1&sort=popularity";   // rg (URL เดียวกับ routes.js handleGames)
}

// แยก WARM_CONSOLES ("แหล่ง:slug,แหล่ง:slug") — เหมือน parseWarmConsoles ใน warm.js
function parseWarmConsoles(env) {
  const out = {};
  const raw = String((env && env.WARM_CONSOLES) || "");
  for (const pair of raw.split(",")) {
    const i = pair.indexOf(":");
    if (i < 1) continue;
    const src = pair.slice(0, i).trim().toLowerCase();
    const slug = pair.slice(i + 1).trim().toLowerCase();
    if (!/^[a-z]+$/.test(src) || !/^[a-z0-9-]{1,60}$/.test(slug)) continue;
    (out[src] = out[src] || []).push(slug);
  }
  return out;
}

// ---------------------------------------------------------------- เก็บข้อมูลสถานะทั้งหมด
export async function collectWarmStatus(env) {
  const kv = env && env.CONFIG_KV;
  if (!kv) {
    return { ok: false, error: "ยังไม่ได้ผูก KV namespace CONFIG_KV — ดูสถานะแคชไม่ได้ (ตั้งตาม DEPLOY-WORKERS.md)" };
  }
  const nowMs = Date.now();
  const enabled = enabledSources(env);

  // 1) list ทุก key ของแคชอุ่น (key ขึ้นต้น "warm:" — ไม่ชน key อื่น เช่น "mode" กับ "dl:" ของ dlstore)
  const keys = [];
  let cursor;
  try {
    while (true) {
      const page = await kv.list({ prefix: "warm:", cursor, limit: 1000 });
      for (const k of page.keys) keys.push(k);
      if (page.list_complete) break;
      cursor = page.cursor;
    }
  } catch (e) {
    return { ok: false, error: "อ่าน KV ไม่สำเร็จ: " + String((e && e.message) || e) };
  }

  // 2) จัดชนิด/หมวด + คิดความสดจาก expiration (เขียนเมื่อ ≈ expiration − KV_TTL)
  const expByName = new Map();
  const per = {};
  const warmedP1 = {};
  let newestMin = null, oldestMin = null;
  const buckets = { h1: 0, h3: 0, h9: 0, stale: 0 };
  let writesLastHour = 0;
  for (const k of keys) {
    const name = k.name.startsWith("warm:") ? k.name.slice(5) : k.name;
    expByName.set(name, k.expiration);
    const info = parseWarmKey(name);
    const label = SRC_LABEL[info.src] || info.src || "อื่น ๆ";
    const row = per[label] || (per[label] = { keys: 0, catalogs: 0, listings: 0, pages: 0, searches: 0, other: 0, newestMin: null, oldestMin: null });
    row.keys++;
    if (info.kind === "catalog") row.catalogs++;
    else if (info.kind === "listing" || info.kind === "listing-q") row.listings++;
    else if (info.kind === "page") row.pages++;
    else if (info.kind === "search") row.searches++;
    else row.other++;
    if ((info.kind === "listing" || info.kind === "page") && info.console && (info.page || 1) === 1) {
      (warmedP1[info.src] = warmedP1[info.src] || new Set()).add(info.console);
    }
    const m = ageMinutes(k.expiration, nowMs);
    if (m !== null) {
      if (newestMin === null || m < newestMin) newestMin = m;
      if (oldestMin === null || m > oldestMin) oldestMin = m;
      if (row.newestMin === null || m < row.newestMin) row.newestMin = m;
      if (row.oldestMin === null || m > row.oldestMin) row.oldestMin = m;
      if (m < 60) { buckets.h1++; writesLastHour++; }
      else if (m < 180) buckets.h3++;
      else if (m < 540) buckets.h9++;
      else buckets.stale++;
    }
  }

  // 3) catalog ล่าสุดของแต่ละแหล่ง (อ่านจาก KV ที่ hot เขียนไว้ · nsw เป็นค่าคงที่ในโค้ด) → ใช้นับความครอบคลุม
  setKvStore(kv);
  const catalogs = {};
  try { const c = await kvGetJson(kvKeyConsoles()); if (c && Array.isArray(c.consoles)) catalogs.romsgames = c.consoles.map((x) => x.slug).filter(Boolean); } catch { /* ยังไม่มี catalog → ครอบคลุมแสดง — */ }
  try { const c = await kvGetJson(rf.kvKeyConsoles()); if (c && Array.isArray(c.consoles)) catalogs.romsfun = c.consoles.map((x) => x.slug).filter(Boolean); } catch { /* เช่นเดียวกัน */ }
  try { const c = await kvGetJson(hh.kvKeyConsoles()); if (c && Array.isArray(c.consoles)) catalogs.gbdev = c.consoles.map((x) => x.slug).filter(Boolean); } catch { /* เช่นเดียวกัน */ }
  try { const c = await nsw.fetchGenres(); if (c && Array.isArray(c.consoles)) catalogs.nswpedia = c.consoles.map((x) => x.slug).filter(Boolean); } catch { /* เช่นเดียวกัน */ }

  // 4) ความครอบคลุมต่อแหล่ง + ความคืบหน้าของ sweep (หมวดที่เหลือหลังตัดหมวด hot ออก — เหมือน buildSweepItems)
  const wants = parseWarmConsoles(env);
  const coverage = [];
  let sweepTotal = 0, sweepWarmed = 0;
  for (const src of ["romsgames", "romsfun", "nswpedia", "gbdev"]) {
    if (!enabled.includes(src)) continue;
    const short = SRC_SHORT[src];
    const list = catalogs[src] || null;
    const warmedSet = warmedP1[short] || new Set();
    const hotSet = new Set(wants[src] || []);   // WARM_CONSOLES ใช้ชื่อแหล่งเต็ม (เช่น romsgames:gba) ตรงกับ src ของลูปนี้
    let total = null, warmed = null;
    if (list) {
      total = list.length;
      warmed = list.filter((s) => warmedSet.has(s)).length;
      for (const slug of list) {
        if (hotSet.has(slug)) continue;
        sweepTotal++;
        if (warmedSet.has(slug)) sweepWarmed++;
      }
    }
    coverage.push({
      source: src,
      keys: (per[src] && per[src].keys) || 0,
      consoles_total: total,
      consoles_warmed_p1: warmed,
    });
  }

  // 5) ความคืบหน้าของ sweep — หมุนครบทุกหมวดภายใน shards ชั่วโมง (คิดแบบเดียวกับ warm.js)
  const perRun = Math.max(1, Math.min(parseInt(env.WARM_PER_RUN, 10) || 11, 24));
  const slots = Math.max(1, parseInt(env.WARM_SLOTS, 10) || 2);
  const sweep = {
    enabled: String(env.WARM_SWEEP) !== "0",
    per_run: perRun,
    slots,
    per_hour: perRun * slots,
    items: sweepTotal,
    warmed: sweepWarmed,
    cycle_hours: sweepTotal > 0 ? Math.max(1, Math.ceil(sweepTotal / (perRun * slots))) : null,
    percent: sweepTotal > 0 ? Math.round((sweepWarmed / sweepTotal) * 100) : null,
  };

  // 6) หมวดยอดนิยม (hot อุ่นทุกชั่วโมง) — แสดงความสดรายหมวด
  const hot = [];
  for (const full of Object.keys(wants)) {
    const short = SRC_SHORT[full] || full;
    for (const slug of wants[full]) {
      const key = listingKey(short, slug);
      const exp = expByName.get(key);
      hot.push({
        item: (SRC_LABEL[short] || short) + ":" + slug,
        fresh: exp !== undefined,
        age_min: exp !== undefined ? ageMinutes(exp, nowMs) : null,
      });
    }
  }

  // 7) ประมาณการใช้โควตาเขียน — key ที่ถูกเขียนใน 1 ชม.ที่ผ่านมา × 24
  //    (hot เขียนชุดเดิมทุกชั่วโมง + sweep เขียนหมวดคนละชุดทุกชั่วโมง → คูณ 24 ได้ใกล้เคียงของจริง)
  const estimatedPerDay = writesLastHour * 24;
  return {
    ok: true,
    now: new Date(nowMs).toISOString(),
    ttl_hours: KV_TTL / 3600,
    enabled_sources: enabled,
    totals: {
      keys: keys.length,
      fresh_1h: buckets.h1,
      ok_3h: buckets.h3,
      old_9h: buckets.h9,
      stale_12h: buckets.stale,
      newest_age_min: newestMin === null ? null : Math.round(newestMin),
      oldest_age_min: oldestMin === null ? null : Math.round(oldestMin),
    },
    writes: {
      last_hour: writesLastHour,
      estimated_per_day: estimatedPerDay,
      free_quota_per_day: KV_FREE_WRITES_PER_DAY,
      percent: Math.min(100, Math.round((estimatedPerDay / KV_FREE_WRITES_PER_DAY) * 100)),
      note: "ประมาณจาก key ที่ถูกเขียนใน 1 ชม.ที่ผ่านมา × 24 · โควตาเขียนนับรวมทั้งบัญชี (ทุก worker + ลิงก์ดาวน์โหลด + หลังบ้าน)",
    },
    per_source: Object.entries(per)
      .map(([source, r]) => ({
        source,
        keys: r.keys, catalogs: r.catalogs, listings: r.listings, pages: r.pages, searches: r.searches, other: r.other,
        newest_age_min: r.newestMin === null ? null : Math.round(r.newestMin),
        oldest_age_min: r.oldestMin === null ? null : Math.round(r.oldestMin),
      }))
      .sort((a, b) => b.keys - a.keys),
    coverage,
    sweep,
    hot,
  };
}

// ---------------------------------------------------------------- ตอบกลับ (JSON / หน้า HTML)
export async function handleWarmStatus(request, env, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "รองรับเฉพาะ GET — เช่น curl .../api/warm-status" }, 405);
  }
  const now = Date.now();
  if (!_cached.data || now - _cached.at >= STATUS_CACHE_MS) {
    let data;
    try { data = await collectWarmStatus(env); }
    catch (e) { data = { ok: false, error: "เก็บสถานะไม่สำเร็จ: " + String((e && e.message) || e) }; }
    _cached = { at: now, data };
  }
  const st = _cached.data;
  const headers = { "Cache-Control": "no-store", ...CORS };
  if (pathname === "/api/warm-status") {
    return new Response(JSON.stringify(st, null, 2), {
      status: 200,
      headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
    });
  }
  return new Response(statusHtml(st), {
    status: 200,
    headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
  });
}

// ---------------------------------------------------------------- หน้า HTML (/status)
// เสิร์ฟจาก Worker เลย (ไม่อยู่ใน site/ เพื่อไม่โดน [assets] จับไปก่อน) — เก้ปแบบสี/ฟอนต์จากหน้า /admin
function bar(pct, color) {
  const w = Math.max(0, Math.min(100, Number(pct) || 0));
  return '<div class="bar"><div class="fill" style="width:' + w + '%;background:' + color + '"></div></div>';
}

function chip(text, ok) {
  return '<span class="chip ' + (ok ? "ok" : "miss") + '">' + esc(text) + "</span>";
}

function statusHtml(st) {
  const css = `
  body { font-family: system-ui, "Noto Sans Thai", "Segoe UI", sans-serif; margin: 0; background: #f2f5f8; color: #1c2733; }
  .wrap { max-width: 760px; margin: 32px auto; padding: 0 16px; }
  h1 { font-size: 21px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 0 0 10px; color: #33465a; }
  .sub { color: #51606f; font-size: 14px; margin: 0 0 20px; }
  .card { background: #fff; border: 1px solid #d9e1e8; border-radius: 12px; padding: 18px; margin-bottom: 14px; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 14px; }
  .stat { background: #fff; border: 1px solid #d9e1e8; border-radius: 12px; padding: 14px; text-align: center; }
  .num { font-size: 20px; font-weight: 700; }
  .lbl { font-size: 12px; color: #51606f; margin-top: 4px; }
  .bar { height: 10px; border-radius: 6px; background: #e3eaf1; overflow: hidden; }
  .fill { height: 100%; border-radius: 6px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th { text-align: left; color: #51606f; font-weight: 600; padding: 6px 8px; border-bottom: 1px solid #d9e1e8; font-size: 13px; }
  td { padding: 7px 8px; border-bottom: 1px solid #eef2f6; vertical-align: middle; }
  .chip { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 13px; margin: 3px 4px 3px 0; border: 1px solid #d9e1e8; }
  .chip.ok { background: #e8f5ec; border-color: #bfe3c9; color: #0a5c2e; }
  .chip.miss { background: #fdf1f0; border-color: #f0c4c0; color: #8f2b23; }
  .legend { font-size: 12px; color: #51606f; margin-top: 8px; line-height: 1.8; }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 4px; vertical-align: middle; }
  .muted { color: #51606f; font-size: 13px; line-height: 1.8; }
  .err { color: #b3261e; font-size: 15px; }
  code { background: #eef2f6; padding: 1px 6px; border-radius: 4px; font-size: 12px; }
  @media (max-width: 560px) { .grid { grid-template-columns: repeat(2, 1fr); } }`;

  const head = `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="120">
<title>สถานะแคช Cron — ROM Catalog API</title>
<style>${css}</style>
</head>
<body>
<div class="wrap">
<h1>สถานะแคช Cron (อุ่นล่วงหน้า)</h1>
<p class="sub">ข้อมูลจาก KV ทั่วโลก · รีเฟรชอัตโนมัติทุก 2 นาที · อ่านอย่างเดียว ไม่ใช้โควตาเขียน KV</p>`;

  if (!st.ok) {
    return head + `
<div class="card"><div class="err">${esc(st.error)}</div></div>
</div>
</body>
</html>`;
  }

  const t = st.totals;
  const covRows = st.coverage.map((c) => {
    const covTxt = c.consoles_total === null
      ? "— (ยังไม่มี catalog ใน KV)"
      : `${c.consoles_warmed_p1}/${c.consoles_total} หมวด`;
    const covBar = c.consoles_total
      ? bar((c.consoles_warmed_p1 / c.consoles_total) * 100, "#0b6bcb")
      : '<span class="muted">—</span>';
    return `<tr><td><b>${esc(c.source)}</b></td><td>${c.keys}</td><td>${covTxt}</td><td style="width:28%">${covBar}</td></tr>`;
  }).join("");

  const hotChips = st.hot.length
    ? st.hot.map((h) => chip(h.item + " · " + (h.fresh ? fmtAge(h.age_min) : "ยังไม่อุ่น"), h.fresh)).join("")
    : '<span class="muted">ไม่มีค่า WARM_CONSOLES ใน deployment นี้</span>';

  const s = st.sweep;
  const sweepLine = s.enabled
    ? `อุ่นแล้ว <b>${s.warmed}/${s.items}</b> หมวด (${s.percent === null ? "—" : s.percent + "%"}) · ` +
      `ความเร็ว ${s.per_hour} หน้า/ชั่วโมง (${s.slots} สล็อต × ${s.per_run} หน้า) · ` +
      `ครบวนทุกหมวด ~<b>${s.cycle_hours === null ? "—" : s.cycle_hours}</b> ชม.`
    : "ปิดอยู่ (WARM_SWEEP=0)";

  return head + `
<div class="grid">
  <div class="stat"><div class="num">${t.keys}</div><div class="lbl">key ในแคช</div></div>
  <div class="stat"><div class="num">${esc(fmtAge(t.newest_age_min))}</div><div class="lbl">อุ่นครั้งล่าสุด</div></div>
  <div class="stat"><div class="num">${st.writes.last_hour}</div><div class="lbl">เขียนใน 1 ชม.ที่ผ่านมา</div></div>
  <div class="stat"><div class="num">~${st.writes.estimated_per_day}</div><div class="lbl">ประมาณการเขียน/วัน</div></div>
</div>

<div class="card">
  <h2>โควตาเขียน KV (ฟรี 1,000 ครั้ง/วัน ทั้งบัญชี)</h2>
  ${bar(st.writes.percent, st.writes.percent > 90 ? "#b3261e" : "#0a7d32")}
  <div class="legend">ใช้ราว <b>${st.writes.percent}%</b> ของโควตา · ${esc(st.writes.note)}</div>
</div>

<div class="card">
  <h2>ความสดของ key ทั้งหมด (TTL ${st.ttl_hours} ชม.)</h2>
  <div class="bar" style="display:flex">
    <div class="fill" style="width:${(t.fresh_1h / Math.max(1, t.keys)) * 100}%;background:#0a7d32"></div>
    <div style="width:${(t.ok_3h / Math.max(1, t.keys)) * 100}%;background:#3fa34d"></div>
    <div style="width:${(t.old_9h / Math.max(1, t.keys)) * 100}%;background:#d9a441"></div>
    <div style="width:${(t.stale_12h / Math.max(1, t.keys)) * 100}%;background:#c25b4e"></div>
  </div>
  <div class="legend">
    <span class="dot" style="background:#0a7d32"></span>สดมาก &lt; 1 ชม.: ${t.fresh_1h} ·
    <span class="dot" style="background:#3fa34d"></span>&lt; 3 ชม.: ${t.ok_3h} ·
    <span class="dot" style="background:#d9a441"></span>&lt; 9 ชม.: ${t.old_9h} ·
    <span class="dot" style="background:#c25b4e"></span>ใกล้หมดอายุ: ${t.stale_12h}
    · เก่าที่สุด ${esc(fmtAge(t.oldest_age_min))}
  </div>
</div>

<div class="card">
  <h2>ครอบคลุมต่อแหล่ง (หน้า 1 ของหมวดอุ่นไว้แล้ว)</h2>
  <table>
    <thead><tr><th>แหล่ง</th><th>key ในแคช</th><th>หมวดที่อุ่นหน้า 1</th><th></th></tr></thead>
    <tbody>${covRows || '<tr><td colspan="4" class="muted">ยังไม่มี key ในแคช — รอ cron รอบถัดไป (นาที 13 / 37 / 49)</td></tr>'}</tbody>
  </table>
  <div class="legend">ตัวเลขนี้นับเฉพาะ "หน้า 1" ของแต่ละหมวดที่ cron อุ่นล่วงหน้า — หน้าถัด ๆ ไปจะถูกแคชเองเมื่อมีคนเปิด</div>
</div>

<div class="card">
  <h2>หมุนอุ่นทุกหมวด (sweep)</h2>
  ${bar(s.percent, "#0b6bcb")}
  <div class="legend">${sweepLine}</div>
</div>

<div class="card">
  <h2>หมวดยอดนิยม (อุ่นทุกชั่วโมง — สดไม่เกิน 1 ชม.)</h2>
  ${hotChips}
</div>

<p class="muted">
  โครงสร้าง cron ตาม [triggers] ใน wrangler.toml: hot นาที 13 ทุกชั่วโมง (catalog + หมวดยอดนิยม) ·
  sweep นาที 37 และ 49 (หมุนอุ่นหน้า 1 ของทุกหมวดทุกแหล่ง) ·
  "อุ่นครั้งล่าสุด" คำนวณจาก TTL คงเหลือของ key ใน KV — ระบบสถานะนี้อ่านอย่างเดียว ไม่เขียน KV เพิ่ม ·
  ดูแบบ JSON ได้ที่ <code>/api/warm-status</code>
</p>
</div>
</body>
</html>`;
}
