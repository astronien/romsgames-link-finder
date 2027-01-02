// warmstatus.js — หน้า/endpoint รายงานสถานะแคช Cron (หน้านี้อ่านอย่างเดียว ไม่เขียน KV เอง)
//
// ที่มาของข้อมูล 2 ส่วน:
//   1) KV list คืน "expiration" ของทุก key — ตัวอุ่น (warm.js) เขียนแคชด้วย TTL 7 วันเสมอ
//      เวลาที่เขียนครั้งล่าสุดจึงคำนวณย้อนได้ = expiration − 7 วัน → รู้ว่าเขียนเมื่อไร ใช้โควตาเขียนเท่าไร
//      (ตั้งแต่ 1 ม.ค. 2027 แคช "เขียนเฉพาะเมื่อข้อมูลเปลี่ยน" — key เก่าไม่ได้แปลว่าข้อมูลเก่า เพราะ
//       cron ยังยิงตรวจกับต้นทางทุกรอบ แล้วข้ามการเขียนถ้าเนื้อหาเหมือนเดิม)
//   2) key stats (KV_PREFIX + "stats" = warm2:stats) ที่ warm.js รวมทุกรอบอุ่น — จำนวนเกมในหน้าแรกที่อุ่นแล้วต่อเครื่อง (g)
//      ขนาดคลังเป็นหน้า (p) และจำนวนเกมทั้งคลังที่แหล่งรายงาน (r เฉพาะ gbdev) จับคู่กับ catalog ใน KV
//      เพื่อโชว์ "อุ่นแล้วกี่เครื่อง เครื่องละกี่เกม" โดยไม่ต้องอ่าน key หน้าลิสต์ทุกใบ (จะเกินเพดาน subrequest)
//      (ถ้าให้ cron เขียน key สถานะทุกรอบ จะกินโควตาเขียน 1,000/วัน — warm.js เขียนเฉพาะเมื่อตัวเลขเปลี่ยน)
//
// endpoint:
//   GET /status          → หน้า HTML ภาษาไทย (เบราว์เซอร์รีเฟรชตัวเองทุก 2 นาที)
//   GET /api/warm-status → ข้อมูลชุดเดียวกันเป็น JSON (เอาไปตรวจอัตโนมัติ/วาดกราฟต่อได้)
// การดู 1 ครั้งใช้ KV ~5-7 ครั้ง (list 1-2 + อ่าน catalog 3 + key สถานะ 1) — เทียบกับโควตาอ่าน 100,000/วัน
// ถือว่าไม่มีผล และผลถูก cache ไว้ใน isolate 60 วินาที กันกดรีเฟรชรัวแล้ว list ซ้ำเร็วเกินจำเป็น

import { setKvStore, kvGetJson, kvKeyConsoles, KV_TTL, KV_PREFIX } from "./core.js";
import { STATS_KEY } from "./warm.js";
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

function fmtNum(n) {
  return (Number(n) || 0).toLocaleString("en-US");
}

function esc(s) {
  return String(s === undefined || s === null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ---------------------------------------------------------------- แยก key ของแคช → ชนิด + หมวด
// (รูปแบบ key ต้องตรงกับที่ core.js / sources/*.js เรียบไว้ — ดูคอมเมนต์ kvKey* ของแต่ละไฟล์)
export function parseWarmKey(name) {
  // rg:catalog | rg:page:<path> | rg:search:<q> | rf:catalog | rf:games:<path> | rf:search:<q>
  // | rf:page:<path> | nsw:games:<path> | nsw:search:<q> | nsw:page:<path>
  // | hh:catalog | hh:games:<qs> | hh:search:<qs>
  // คืน { src, kind, console, page, query }
  const m = /^(rg|rf|nsw|hh):(catalog|page|search|games)(?::(.*))?$/.exec(name);
  if (!m) return { src: "?", kind: "other" };
  const srcFull = { rg: "romsgames", rf: "romsfun", nsw: "nswpedia", hh: "gbdev" }[m[1]];
  const out = { src: m[1], srcFull, kind: m[2], console: "", page: null, query: "" };
  const rest = m[3] || "";
  if (out.kind === "page") {
    // rg:page:/<slug>/ | rf:page:/roms/<c>/<g>.html | nsw:page:/nintendo-switch-roms/<genre>/<slug>
    const cm = /^\/roms\/([a-z0-9-]+)\//.exec(rest);
    out.console = cm ? cm[1] : "";
  } else if (out.kind === "games") {
    // rf:games:/roms/<console>/[page/N/] · nsw:games:/nintendo-switch-roms[/genre][/page/N]
    // hh:games:/search?page=N&platform=XX&q=...
    const cm = rest.startsWith("/roms/")
      ? /^\/roms\/([a-z0-9-]+)\//.exec(rest)
      : rest.startsWith("/nintendo-switch-roms")
        ? /^\/nintendo-switch-roms\/(?:([a-z0-9-]+))/.exec(rest)
        : null;
    if (cm) {
      out.console = cm[1] === "page" ? "" : cm[1];
      if (!out.console && cm[1] === "page") out.console = "";
    }
    const pm = /\/page\/(\d+)/.exec(rest);
    out.page = pm ? parseInt(pm[1], 10) : 1;
    const qm = /[?&]q=([^&]*)/.exec(rest);
    out.query = qm ? decodeURIComponent(qm[1]) : "";
  } else if (out.kind === "search") {
    out.query = rest;
  }
  return out;
}

// ---------------------------------------------------------------- รวมข้อมูลทุกส่วน
// คืน object เดียวสำหรับทั้งหน้า HTML และ JSON — จำกัดความยาวข้อความ error ให้พอดีบรรทัด
export async function collectWarmStatus(env) {
  const kv = env && env.CONFIG_KV;
  if (!kv) {
    return { ok: false, error: "ยังไม่ได้ผูก KV namespace CONFIG_KV — ดูสถานะแคชไม่ได้ (ตั้งตาม DEPLOY-WORKERS.md)" };
  }
  const nowMs = Date.now();
  const enabled = enabledSources(env);

  // 1) list ทุก key ของแคชอุ่น (key ขึ้นต้น KV_PREFIX — ไม่ชน key อื่น เช่น "mode" กับ "dl:" ของ dlstore)
  const keys = [];
  let cursor;
  try {
    while (true) {
      const page = await kv.list({ prefix: KV_PREFIX, cursor, limit: 1000 });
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
    const name = k.name.startsWith(KV_PREFIX) ? k.name.slice(KV_PREFIX.length) : k.name;
    if (name === "stats") continue;   // key ตัวนับเกมต่อเครื่อง — อ่านแยกเฉพาะเจาะจงในขั้น 5 ไม่นับรวมตรงนี้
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

  // 3) catalog ล่าสุดของแต่ละแหล่ง (อ่านจาก KV ที่ hot เขียนไว้ · nsw เป็นค่าคงที่ในโค้ด)
  //    เก็บเป็น object เต็ม {slug, name, count} — ใช้ทั้งนับความครอบคลุมและจับคู่ "เกมทั้งคลัง" ต่อเครื่อง
  setKvStore(kv);
  const catalogs = {};
  try { const c = await kvGetJson(kvKeyConsoles()); if (c && Array.isArray(c.consoles)) catalogs.romsgames = c.consoles; } catch { /* ยังไม่มี catalog → ครอบคลุมแสดง — */ }
  try { const c = await kvGetJson(rf.kvKeyConsoles()); if (c && Array.isArray(c.consoles)) catalogs.romsfun = c.consoles; } catch { /* เช่นเดียวกัน */ }
  try { const c = await kvGetJson(hh.kvKeyConsoles()); if (c && Array.isArray(c.consoles)) catalogs.gbdev = c.consoles; } catch { /* เช่นเดียวกัน */ }
  try { const c = await nsw.fetchGenres(); if (c && Array.isArray(c.consoles)) catalogs.nswpedia = c.consoles; } catch { /* เช่นเดียวกัน */ }

  // 4) ความครอบคลุมต่อแหล่ง (อุ่นหน้า 1 แล้วกี่หมวด) + ขนาดคลังรวมของแหล่ง (จาก count ใน catalog)
  //    + ความคืบหน้าของ sweep (หมวดที่เหลือหลังตัดหมวด hot ออก — เหมือน buildSweepItems)
  const wants = parseWarmConsoles(env);
  const coverage = [];
  let sweepTotal = 0, sweepWarmed = 0;
  for (const src of ["romsgames", "romsfun", "nswpedia", "gbdev"]) {
    if (!enabled.includes(src)) continue;
    const short = SRC_SHORT[src];
    const list = catalogs[src] || null;
    const warmedSet = warmedP1[short] || new Set();
    const hotSet = new Set(wants[src] || []);   // WARM_CONSOLES ใช้ชื่อแหล่งเต็ม (เช่น romsgames:gba) ตรงกับ src ของลูปนี้
    let total = null, warmed = null, library = null;
    if (list) {
      total = list.length;
      warmed = list.filter((c) => warmedSet.has(c.slug)).length;
      library = list.reduce((s, c) => s + (parseInt(c.count, 10) || 0), 0);
      if (hotSet.size) {
        const rest = list.filter((c) => !hotSet.has(c.slug));
        sweepTotal += rest.length;
        sweepWarmed += rest.filter((c) => warmedSet.has(c.slug)).length;
      } else {
        sweepTotal += total;
        sweepWarmed += warmed;
      }
    }
    coverage.push({
      source: src, label: SRC_LABEL[short] || src, short,
      keys: (per[src] || {}).keys || 0,
      consoles: total, warmedP1: warmed, library,
      hot: [...hotSet],
      coveragePct: total ? Math.round((warmed / total) * 100) : null,
    });
  }

  // 5) ตัวนับเกมต่อเครื่อง (จาก key stats ที่ cron เขียน) — รูปแบบ { v, w, consoles: [{src, c, g, p?, r?}] }
  let stats = null;
  try {
    const s = await kvGetJson(STATS_KEY);
    if (s && Array.isArray(s.consoles)) stats = s;
  } catch { /* ยังไม่มี key stats → แสดงข้อความรอรอบแรก */ }

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    enabledSources: enabled,
    totalKeys: keys.length,
    kvPrefix: KV_PREFIX,
    writesLastHour,
    kvFreeWritesPerDay: KV_FREE_WRITES_PER_DAY,
    buckets,
    newestAgeMin: newestMin === null ? null : Math.round(newestMin),
    oldestAgeMin: oldestMin === null ? null : Math.round(oldestMin),
    perSource: Object.entries(per).map(([label, r]) => ({
      source: label, keys: r.keys, catalogs: r.catalogs, listings: r.listings,
      pages: r.pages, searches: r.searches, other: r.other,
      newestAgeMin: r.newestMin === null ? null : Math.round(r.newestMin),
      oldestAgeMin: r.oldestMin === null ? null : Math.round(r.oldestMin),
    })),
    coverage,
    sweep: {
      total: sweepTotal, warmed: sweepWarmed,
      percent: sweepTotal ? Math.round((sweepWarmed / sweepTotal) * 100) : 0,
    },
    gamesByConsole: stats ? stats.consoles : null,
    statsWrittenAt: stats ? new Date(stats.w * 1000).toISOString() : null,
  };
}

// ---------------------------------------------------------------- อ่าน WARM_CONSOLES จาก env (ตรงกับ warm.js)
function parseWarmConsoles(env) {
  const raw = (env && env.WARM_CONSOLES) || "romsgames:gameboy-advance,nswpedia:all,gbdev:all";
  const wants = {};
  for (const part of String(raw).split(",")) {
    const p = part.trim();
    if (!p) continue;
    const c = p.indexOf(":");
    if (c <= 0) continue;
    const src = p.slice(0, c).trim();
    const rest = p.slice(c + 1).trim();
    if (!src || !rest) continue;
    (wants[src] = wants[src] || []).push(rest);
  }
  return wants;
}

// ---------------------------------------------------------------- หน้า HTML (ภาษาไทย)
export async function handleWarmStatus(request, env) {
  const url = new URL(request.url);
  const wantsJson = url.pathname.endsWith("/api/warm-status");
  let data = _cached.data;
  if (!data || Date.now() - _cached.at > STATUS_CACHE_MS) {
    data = await collectWarmStatus(env);
    _cached = { at: Date.now(), data };
  }
  const headers = {
    "Content-Type": wantsJson ? "application/json; charset=utf-8" : "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  };
  if (wantsJson) {
    return new Response(JSON.stringify(data, null, 2), { status: 200, headers });
  }
  return new Response(renderHtml(data), { status: 200, headers });
}

function bar(pct, color) {
  const p = Math.max(0, Math.min(100, pct || 0));
  return `<div class="bar"><div style="width:${p}%;background:${color}"></div></div>`
    + `<div class="barlbl">${p}%</div>`;
}

export function renderHtml(d) {
  if (!d.ok) {
    return `<!DOCTYPE html><html lang="th"><meta charset="utf-8"><title>สถานะแคช</title>
<body style="font-family:sans-serif;padding:2rem"><h1>สถานะแคช</h1>
<p style="color:#c25b4e">${esc(d.error || "ไม่ทราบสาเหตุ")}</p></body></html>`;
  }
  const now = new Date(d.generatedAt);
  const t = {
    fresh_1h: d.buckets.h1, old_3h: d.buckets.h3, old_9h: d.buckets.h9,
    stale_12h: d.buckets.stale, oldest_age_min: d.oldestAgeMin,
  };
  // ตาราง "เกมต่อเครื่อง"
  const consoleRows = (d.gamesByConsole || []).map((r) => {
    const label = SRC_LABEL[r.src] || r.src;
    const lib = r.r !== undefined && r.r !== null ? fmtNum(r.r) : "—";
    const pages = r.p ? ` · ${fmtNum(r.p)} หน้า` : "";
    return `<tr><td>${esc(label)}</td><td>${esc(r.c || "—")}</td><td>${fmtNum(r.g)}${pages ? ` <span class="muted">(${pages.slice(3)})</span>` : ""}</td><td>${lib}</td><td class="muted">—</td></tr>`;
  }).join("");
  const gamesSummary = d.gamesByConsole
    ? `รวม ${(d.gamesByConsole || []).length} รายการหมวด · เขียนตัวนับล่าสุด ${esc(fmtAge(
        d.statsWrittenAt ? (Date.now() - new Date(d.statsWrittenAt).getTime()) / 60000 : null))} ที่แล้ว`
    : "ยังไม่มีตัวนับ — รอ cron รอบแรกหลัง deploy";
  // ตารางครอบคลุมต่อแหล่ง
  const covRows = d.coverage.map((c) => {
    const hotChips = c.hot.length
      ? c.hot.map((h) => `<code>${esc(h)}</code>`).join(" ")
      : "—";
    return `<tr><td>${esc(c.label)}</td><td>${fmtNum(c.keys)}</td>
      <td>${c.consoles !== null ? `${fmtNum(c.warmedP1)}/${fmtNum(c.consoles)}` : "—"}
        ${c.coveragePct !== null ? `<span class="muted">(${c.coveragePct}%)</span>` : ""}</td>
      <td class="muted">${hotChips}</td></tr>`;
  }).join("");
  const hotChips = (d.coverage || []).flatMap((c) => (c.hot || []).map((h) =>
    `<span class="chip">${esc(c.label)}: ${esc(h)}</span>`)).join("") || '<span class="muted">—</span>';
  const sweepLine = `อุ่นหน้า 1 แล้ว ${fmtNum(d.sweep.warmed)} / ${fmtNum(d.sweep.total)} หมวด (นอกเหนือจากหมวดยอดนิยม)`;
  const srcRows = d.perSource.map((s) => {
    return `<tr><td>${esc(s.source)}</td><td>${fmtNum(s.keys)}</td>
      <td>${fmtNum(s.catalogs)}</td><td>${fmtNum(s.listings)}</td><td>${fmtNum(s.pages)}</td><td>${fmtNum(s.searches)}</td>
      <td>${esc(fmtAge(s.newestAgeMin))}</td><td>${esc(fmtAge(s.oldestAgeMin))}</td></tr>`;
  }).join("");
  return `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="120">
<title>สถานะแคช Cron — ROM Catalog</title>
<style>
body{font-family:system-ui,'Noto Sans Thai',sans-serif;background:#f3f5f9;color:#1c2430;margin:0;padding:2rem 1rem}
.wrap{max-width:960px;margin:0 auto}
h1{font-size:1.5rem;margin:0 0 .25rem}
.muted{color:#69758a;font-size:.85rem}
.card{background:#fff;border-radius:12px;padding:1rem 1.25rem;margin:1rem 0;box-shadow:0 1px 3px rgba(20,30,50,.08)}
table{width:100%;border-collapse:collapse;font-size:.9rem}
th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #e6eaf2;vertical-align:top}
th{color:#69758a;font-weight:600;font-size:.8rem}
code{background:#eef1f7;border-radius:4px;padding:.05rem .3rem;font-size:.82rem}
.chip{display:inline-block;background:#eef1f7;border-radius:999px;padding:.15rem .6rem;font-size:.8rem;margin:.15rem .15rem 0 0}
.bar{height:10px;background:#e6eaf2;border-radius:999px;overflow:hidden}
.bar>div{height:100%;border-radius:999px}
.barlbl{font-size:.85rem;color:#69758a;margin-top:.25rem}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:.25rem}
.legend{font-size:.82rem;color:#69758a;margin-top:.5rem}
</style>
</head>
<body><div class="wrap">
<h1>สถานะแคช Cron</h1>
<p class="muted">รวม ${fmtNum(d.totalKeys)} key ในคลัง (prefix <code>${esc(d.kvPrefix)}</code>) ·
  เขียนจริงล่าสุด 1 ชม. ${fmtNum(d.writesLastHour)} ครั้ง (โควตา ${fmtNum(d.kvFreeWritesPerDay)}/วันทั้งบัญชี — เขียนน้อย = ปกติ เพราะเขียนเฉพาะเมื่อข้อมูลเปลี่ยน) ·
  เปิดใช้ ${d.enabledSources.map((s) => `<code>${esc(s)}</code>`).join(" ")} ·
  อัปเดต ${esc(now.toLocaleTimeString("th-TH"))} (หน้ารีเฟรชเองทุก 2 นาที)</p>

<div class="card">
  <h2>ความสดของแคช</h2>
  <div class="legend">
    <span class="dot" style="background:#2e9e5b"></span>&lt; 1 ชม.: ${t.fresh_1h} ·
    <span class="dot" style="background:#7a956b"></span>&lt; 3 ชม.: ${t.old_3h} ·
    <span class="dot" style="background:#d9a441"></span>&lt; 9 ชม.: ${t.old_9h} ·
    <span class="dot" style="background:#c25b4e"></span>เขียนล่าสุด &gt; 9 ชม.: ${t.stale_12h}
    · เก่าที่สุด ${esc(fmtAge(t.oldest_age_min))}
  </div>
  <div class="legend">ตั้งแต่ 1 ม.ค. 2027 ระบบ "เขียนเฉพาะเมื่อข้อมูลเปลี่ยน" — cron ยังยิงตรวจกับต้นทางทุกรอบ
    (หมวดยอดนิยมทุกชั่วโมง · หมวดอื่นหมุนตรวจครบทุก ~12 ชม.) แล้วข้ามการเขียนถ้าเนื้อหาเหมือนเดิม
    key ที่เขียนนานแล้วจึงไม่ได้แปลว่าข้อมูลเก่า — เนื้อหาใน key ตรงกับต้นทางตอนตรวจครั้งล่าสุดเสมอ</div>
</div>

<div class="card">
  <h2>เกมต่อเครื่อง (นับจากหน้าที่ cron อุ่นล่าสุด)</h2>
  <table>
    <thead><tr><th>เครื่อง / หมวด</th><th>เกมเปิดได้ทันที</th><th>ทั้งคลัง</th><th>อุ่นเมื่อ</th></tr></thead>
    <tbody>${consoleRows || `<tr><td colspan="4" class="muted">ยังไม่มีตัวนับ — จะเริ่มนับหลัง cron รอบแรกหลัง deploy (นาที 13) และครบทุกหมวดภายใน ~12 ชม.</td></tr>`}</tbody>
  </table>
  <div class="legend">${gamesSummary}</div>
  <div class="legend">"เกมเปิดได้ทันที" = เกมในหน้าแรกของหมวดที่ cron อุ่นไว้ใน KV เปิด API หมวดนั้นแล้วตอบจากแคชทันที
    · หน้าถัด ๆ ไปจะถูกแคชเองเมื่อมีคนเปิด
    · "ทั้งคลัง" มาจาก catalog ของแหล่งนั้น (gbdev ใช้ผลรวมจาก API · nswpedia ไม่รายงานจำนวนรวมจึงขึ้น —)
    · ตัวนับเก็บใน key เดียว (<code>${KV_PREFIX}stats</code>) ที่ cron รวมทุกรอบอุ่น เขียนเฉพาะเมื่อตัวเลขเปลี่ยน</div>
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
  ${bar(d.sweep.percent, "#0b6bcb")}
  <div class="legend">${sweepLine}</div>
</div>

<div class="card">
  <h2>หมวดยอดนิยม (ตรวจกับต้นทางทุกชั่วโมง — ข้อมูลสดไม่เกิน 1 ชม.)</h2>
  ${hotChips}
</div>

<p class="muted">
  โครงสร้าง cron ตาม [triggers] ใน wrangler.toml: hot นาที 13 ทุกชั่วโมง (catalog + หมวดยอดนิยม) ·
  sweep นาที 37 และ 49 (หมุนอุ่นหน้า 1 ของทุกหมวดทุกแหล่ง) ·
  "อุ่นครั้งล่าสุด" คำนวณจาก TTL คงเหลือของ key ใน KV (TTL 7 วัน — เนื้อหาเดิมจะเขียนทับกันหมดอายุเมื่อ TTL เหลือ &lt; 48 ชม.) — ระบบสถานะนี้อ่านอย่างเดียว ไม่เขียน KV เพิ่ม ·
  ตัวนับเกมต่อเครื่องมาจาก key <code>${KV_PREFIX}stats</code> ที่ cron รวมทุกรอบอุ่น ·
  ดูแบบ JSON ได้ที่ <code>/api/warm-status</code>
</p>
</div>
</body>
</html>`;
}
