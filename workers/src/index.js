// index.js — Cloudflare Worker หลัก: ROM Catalog API (port จาก api/*.py ของเวอร์ชัน Vercel)
// จุดขาย: paths เหมือนเวอร์ชัน Vercel ทุก endpoint (/api/*) เปลี่ยนแค่ base URL ก็ใช้ได้ทันที
// และ /api/download + /api/file สตรีมไฟล์ใหญ่ได้ต่อเนื่อง ไม่มี maxDuration ตัดกลางทาง
// เพราะเราส่ง upstream.body (ReadableStream) ต่อออกไปเฉย ๆ — ไม่ buffer ทั้งไฟล์
//
// ระบบเปิด/ปิดแหล่งข้อมูล: env ENABLED_SOURCES = รายชื่อแหล่งที่เปิด คั่นด้วย ","
//   ไม่ตั้ง = เปิดทุกแหล่ง (โหมดส่วนตัว/พัฒนา) · "gbdev" = โหมดแจกสาธารณะ (เหลือแหล่งฟรี)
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
  "Access-Control-Allow-Methods": "GET, OPTIONS",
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

function infoResponse(enabled) {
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
  return json({
    app: "rom-catalog",
    version: "1.0.0",
    runtime: "cloudflare-workers",
    source: "https://www.romsgames.net",
    docs: "/docs",
    sources: enabled,
    defaultSource: enabled[0],
    endpoints,
    notes,
  });
}

async function handleGames(qs) {
  const slug = (qs.get("console") || "").trim();
  if (!/^[a-z0-9-]{2,60}$/.test(slug)) {
    return json({ error: "ต้องระบุ console=slug (ดูรายชื่อจาก /api/consoles)" }, 400);
  }
  let page = parseInt(qs.get("page") || "1", 10);
  if (!Number.isFinite(page)) page = 1;
  page = Math.max(1, Math.min(page, 500));
  const q = (qs.get("q") || "").trim().toLowerCase();
  let data;
  try {
    data = await fetchPage(`${BASE}/roms/${slug}/?page=${page}&sort=popularity`);
  } catch (e) {
    if (e instanceof UpstreamHTTPError && e.status === 404) {
      return json({ error: `ไม่พบหมวดเครื่อง '${slug}' (HTTP 404)` }, 404);
    }
    throw e;
  }
  if (q) {
    const games = (data.games || []).filter((g) => (g.title || "").toLowerCase().includes(q));
    data = { ...data, games, filtered_by: q };
  }
  return json(data);
}

async function handleSearch(qs) {
  const q = (qs.get("q") || "").trim().slice(0, 80);
  if (!q) {
    return json({ error: "ต้องระบุ q=คำค้นหา เช่น /api/search?q=pokemon" }, 400);
  }
  return json(await fetchSearch(q));
}

async function handleLookup(qs) {
  const url = (qs.get("url") || "").trim();
  if (!isRomsUrl(url)) {
    return json({ error: "รองรับเฉพาะ URL ของ romsgames.net" }, 400);
  }
  return json(await fetchPage(url));
}

async function handleResolve(qs, allowSlug) {
  let url = (qs.get("url") || "").trim();
  let slug = (qs.get("slug") || "").trim();
  if (allowSlug) {
    if (url && !url.startsWith("http")) {
      slug = url;      // ยอมรับค่าเดียวผ่าน url= ด้วย
      url = "";
    }
    if (!url && slug) {
      if (!/^[a-z0-9-]{2,120}$/.test(slug)) {
        return json({ error: "รูปแบบ slug ไม่ถูกต้อง" }, 400);
      }
      url = `${BASE}/${slug}/`;
    }
    if (!url) {
      return json({ error: "ต้องระบุ url= หรือ slug= ของหน้าเกม" }, 400);
    }
  } else if (!url) {
    // /api/link (เหมือน link.py): url ว่าง = ผ่านเข้าเงื่อนไข is_roms_url ไม่ผ่าน
    return json({ error: "รองรับเฉพาะ URL ของ romsgames.net" }, 400);
  }
  if (!isRomsUrl(url)) {
    return json({ error: "รองรับเฉพาะ URL ของ romsgames.net" }, 400);
  }
  const page = await fetchPage(url);
  if (page.mode !== "game") {
    return json({
      error: allowSlug
        ? "URL นี้เป็นหน้ารวม ไม่ใช่หน้าเกม — ใช้ /api/games สำหรับหน้ารวม"
        : "URL นี้เป็นหน้ารวม ไม่ใช่หน้าเกม",
    }, 400);
  }
  const midRaw = (qs.get("mediaId") || "").trim();
  const mid = /^\d+$/.test(midRaw) ? parseInt(midRaw, 10) : page.mediaId;
  const link = await getDownloadLink(page.url, mid);
  return json({ ...page, link });
}

// ---------------------------------------------------------------- nswpedia handlers
async function handleNswGames(qs) {
  const genre = (qs.get("console") || "all").trim().toLowerCase();
  if (!/^[a-z0-9-]{1,40}$/.test(genre)) {
    return json({ error: "console= ต้องเป็น genre หรือ 'all' (ดูรายการจาก /api/catalog?source=nswpedia)" }, 400);
  }
  let page = parseInt(qs.get("page") || "1", 10);
  if (!Number.isFinite(page)) page = 1;
  page = Math.max(1, Math.min(page, 500));
  const q = (qs.get("q") || "").trim().toLowerCase();
  let data;
  try {
    data = await nsw.fetchGames({ genre: genre === "all" ? "" : genre, page });
  } catch (e) {
    if (e instanceof UpstreamHTTPError && e.status === 404) {
      return json({ error: `ไม่พบหมวด '${genre}' (HTTP 404)` }, 404);
    }
    throw e;
  }
  if (q) {
    const games = (data.games || []).filter((g) => (g.title || "").toLowerCase().includes(q));
    data = { ...data, games, filtered_by: q };
  }
  return json(data);
}

async function handleNswSearch(qs) {
  const q = (qs.get("q") || "").trim().slice(0, 80);
  if (!q) {
    return json({ error: "ต้องระบุ q=คำค้นหา เช่น /api/search?source=nswpedia&q=pokemon" }, 400);
  }
  return json(await nsw.fetchSearch(q));
}

async function handleNswLookup(qs) {
  const url = (qs.get("url") || "").trim();
  if (!nsw.isNswUrl(url)) {
    return json({ error: "รองรับเฉพาะ URL ของ nswpedia.com" }, 400);
  }
  return json(await nsw.fetchPage(url));
}

async function handleNswResolve(qs) {
  const url = (qs.get("url") || "").trim();
  const slug = (qs.get("slug") || "").trim();
  const input = url || slug;
  if (!input) {
    return json({ error: "ต้องระบุ url= (หน้าเกม/หน้าดาวน์โหลด) หรือ slug= เช่น rain-world-10023" }, 400);
  }
  try {
    return json(await nsw.resolve(input));
  } catch (e) {
    // input ไม่ถูกต้อง → 400 | network/upstream → ส่งต่อให้ errorGuard (502)
    if (e instanceof UpstreamHTTPError || e instanceof TypeError) throw e;
    return json({ error: e.message }, 400);
  }
}

function handleNswDownloadNotAllowed() {
  return json({
    error: "ไฟล์ของ nswpedia โฮสต์บน 1fichier — ไม่ผ่านพร็อกซีนี้ ให้เปิดลิงก์ตรงจาก "
      + "/api/resolve?source=nswpedia (โหมดฟรีของ 1fichier มีเวลารอ/โหลดทีละไฟล์ตามกติกาผู้ให้บริการ)",
  }, 400);
}

// ---------------------------------------------------------------- romsfun handlers
async function handleRfGames(qs) {
  const slug = (qs.get("console") || "").trim().toLowerCase();
  if (!/^[a-z0-9-]{1,60}$/.test(slug)) {
    return json({ error: "ต้องระบุ console=slug (ดูรายชื่อจาก /api/consoles?source=romsfun)" }, 400);
  }
  let page = parseInt(qs.get("page") || "1", 10);
  if (!Number.isFinite(page)) page = 1;
  page = Math.max(1, Math.min(page, 500));
  const q = (qs.get("q") || "").trim().toLowerCase();
  let data;
  try {
    data = await rf.fetchGames({ console: slug, page });
  } catch (e) {
    if (e instanceof UpstreamHTTPError && e.status === 404) {
      return json({ error: `ไม่พบหมวดเครื่อง '${slug}' (HTTP 404)` }, 404);
    }
    throw e;
  }
  if (q) {
    const games = (data.games || []).filter((g) => (g.title || "").toLowerCase().includes(q));
    data = { ...data, games, filtered_by: q };
  }
  return json(data);
}

async function handleRfSearch(qs) {
  const q = (qs.get("q") || "").trim().slice(0, 80);
  if (!q) {
    return json({ error: "ต้องระบุ q=คำค้นหา เช่น /api/search?source=romsfun&q=pokemon" }, 400);
  }
  return json(await rf.fetchSearch(q));
}

async function handleRfLookup(qs) {
  const url = (qs.get("url") || "").trim();
  if (!rf.isRomsfunUrl(url)) {
    return json({ error: "รองรับเฉพาะ URL ของ romsfun.com" }, 400);
  }
  return json(await rf.fetchPage(url));
}

async function handleRfResolve(qs) {
  const url = (qs.get("url") || "").trim();
  const slug = (qs.get("slug") || "").trim();
  const input = url || slug;
  if (!input) {
    return json({ error: "ต้องระบุ url= (หน้าเกม/หน้าดาวน์โหลด) หรือ slug= เช่น zoids-saga-34547" }, 400);
  }
  try {
    const limit = parseInt((qs.get("files") || "").trim(), 10) || 10;
    return json(await rf.resolve(input, { limit }));
  } catch (e) {
    // input ไม่ถูกต้อง → 400 | network/upstream → ส่งต่อให้ errorGuard (502)
    if (e instanceof UpstreamHTTPError || e instanceof TypeError) throw e;
    return json({ error: e.message }, 400);
  }
}

// ---------------------------------------------------------------- gbdev (Homebrew Hub) handlers
async function handleHhGames(qs) {
  const consoleSlug = (qs.get("console") || "all").trim().toLowerCase();
  if (!/^(all|gb|gbc|gba|nes)$/.test(consoleSlug)) {
    return json({ error: "console= ต้องเป็น all, gb, gbc, gba หรือ nes (ดูรายชื่อจาก /api/catalog?source=gbdev)" }, 400);
  }
  let page = parseInt(qs.get("page") || "1", 10);
  if (!Number.isFinite(page)) page = 1;
  page = Math.max(1, Math.min(page, 500));
  const q = (qs.get("q") || "").trim();
  return json(await hh.fetchGames({ console: consoleSlug, page, q }));   // q ส่งค้นฝั่งเซิร์ฟเวอร์
}

async function handleHhSearch(qs) {
  const q = (qs.get("q") || "").trim().slice(0, 80);
  if (!q) {
    return json({ error: "ต้องระบุ q=คำค้นหา เช่น /api/search?source=gbdev&q=puzzle" }, 400);
  }
  return json(await hh.fetchSearch(q));
}

async function handleHhLookup(qs) {
  const url = (qs.get("url") || "").trim();
  if (!url) {
    return json({ error: "ต้องระบุ url= เช่น https://hh.gbdev.io/entry/adjustris หรือใช้ slug= กับ /api/resolve" }, 400);
  }
  if (!hh.isHhUrl(url)) {
    return json({ error: "รองรับเฉพาะ URL ของ Homebrew Hub (hh.gbdev.io / hh3.gbdev.io)" }, 400);
  }
  try {
    return json(await hh.fetchPage(url));
  } catch (e) {
    if (e instanceof UpstreamHTTPError || e instanceof TypeError) throw e;
    return json({ error: e.message }, 400);
  }
}

async function handleHhResolve(qs) {
  const url = (qs.get("url") || "").trim();
  const slug = (qs.get("slug") || "").trim();
  const input = url || slug;
  if (!input) {
    return json({ error: "ต้องระบุ url= (หน้าเกม Homebrew Hub) หรือ slug= เช่น adjustris" }, 400);
  }
  const limit = parseInt((qs.get("files") || "").trim(), 10) || 10;
  try {
    return json(await hh.resolve(input, { limit }));
  } catch (e) {
    if (e instanceof UpstreamHTTPError) {
      if (e.status === 404) return json({ error: `ไม่พบเกม slug '${input}' ใน Homebrew Hub (HTTP 404)` }, 404);
      throw e;
    }
    if (e instanceof TypeError) throw e;
    return json({ error: e.message }, 400);
  }
}

async function handleFile(request, qs, opts = {}) {
  const fileUrl = (qs.get("u") || "").trim();
  const name = (qs.get("name") || "").trim();
  const upstream = await openFileStream(fileUrl, request.headers.get("Range"), opts);
  const headers = { ...CORS };
  for (const k of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
    const v = upstream.headers.get(k);
    if (v) headers[k] = v;
  }
  const fname = name || "rom.zip";
  const safe = fname.replace(/[^A-Za-z0-9._ ()\-\[\]]/g, "_");
  headers["Content-Disposition"] =
    `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(fname)}`;
  // ส่ง upstream.body ต่อออกไปเฉย ๆ = streaming แท้ ไม่กิน RAM ต่อไบต์
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method !== "GET") {
      return json({ error: "รองรับเฉพาะ GET/OPTIONS" }, 405);
    }
    const { pathname, searchParams } = new URL(request.url);
    // normalize: ยุบ "//" ที่เกิดจากต่อ base URL ที่ลงท้าย / (เช่น BASE="https://x.workers.dev/" + "/api/...")
    // แล้วค่อยตัด trailing slash — ทำให้ //api/ping และ /api/ping/ ตอบเหมือน /api/ping ไม่ติด 404
    let p = pathname.replace(/\/{2,}/g, "/");
    if (p.length > 1) p = p.replace(/\/+$/, "");
    // เลือกแหล่งข้อมูล — เฉพาะแหล่งที่ deployment นี้เปิด (env ENABLED_SOURCES)
    // ไม่ใส่ ?source= = ใช้แหล่งเริ่มต้นคือตัวแรกของรายการที่เปิด (ส่วนตัว: romsgames · ตัวแจก: gbdev)
    const enabled = enabledSources(env);
    const source = (searchParams.get("source") || "").trim().toLowerCase() || enabled[0];
    if (!ALL_SOURCES.includes(source)) {
      return json({
        error: `source '${source}' ไม่รู้จัก — รองรับ: ${ALL_SOURCES.join(", ")}`,
        sources: enabled,
      }, 400);
    }
    if (!enabled.includes(source)) {
      return json({
        error: `แหล่ง '${source}' ปิดใช้งานใน deployment นี้ (ENABLED_SOURCES) — แหล่งที่เปิด: ${enabled.join(", ")}`,
        sources: enabled,
      }, 403);
    }
    try {
      switch (p) {
        case "/":
        case "/docs":
        case "/api":
        case "/api/info":
          return infoResponse(enabled);
        case "/api/ping":
          return json({ ok: true, app: "rom-catalog", version: "1.0.0", docs: "/docs",
            sources: enabled, defaultSource: enabled[0] });
        case "/api/consoles":
        case "/api/catalog":
          return json(source === "nswpedia" ? await nsw.fetchGenres()
            : source === "romsfun" ? await rf.fetchGenres()
            : source === "gbdev" ? await hh.fetchGenres()
            : await fetchConsoles());
        case "/api/games":
          return source === "nswpedia"
            ? await errorGuard(handleNswGames(searchParams), "page")
            : source === "romsfun"
            ? await errorGuard(handleRfGames(searchParams), "page")
            : source === "gbdev"
            ? await errorGuard(handleHhGames(searchParams), "page")
            : await handleGames(searchParams);
        case "/api/search":
          return await errorGuard(
            source === "nswpedia" ? handleNswSearch(searchParams)
            : source === "romsfun" ? handleRfSearch(searchParams)
            : source === "gbdev" ? handleHhSearch(searchParams)
            : handleSearch(searchParams), "search");
        case "/api/lookup":
          return await errorGuard(
            source === "nswpedia" ? handleNswLookup(searchParams)
            : source === "romsfun" ? handleRfLookup(searchParams)
            : source === "gbdev" ? handleHhLookup(searchParams)
            : handleLookup(searchParams), "page");
        case "/api/link":
        case "/api/resolve":
          return await errorGuard(
            source === "nswpedia"
              ? handleNswResolve(searchParams)
            : source === "romsfun"
              ? handleRfResolve(searchParams)
            : source === "gbdev"
              ? handleHhResolve(searchParams)
            : handleResolve(searchParams, p === "/api/resolve"), "page");
        case "/api/download":
        case "/api/file":
          if (source === "nswpedia") return handleNswDownloadNotAllowed();
          if (source === "romsfun") {
            return await errorGuard(handleFile(request, searchParams, {
              allowedHosts: rf.RF_FILE_HOSTS,
              referer: rf.RF_BASE + "/",
            }), "file");
          }
          if (source === "gbdev") {
            return await errorGuard(handleFile(request, searchParams, {
              allowedHosts: hh.HH_FILE_HOSTS,
              referer: null,   // GitHub ไม่บังคับ Referer — ไม่ต้องแนบ
            }), "file");
          }
          return await errorGuard(handleFile(request, searchParams), "file");
        default:
          if (p.startsWith("/api/")) {
            return json({ error: `endpoint '${p}' ไม่รู้จัก — ดูรายการที่ /api/info` }, 404);
          }
          return json({ error: "ไม่พบหน้า — endpoint ทั้งหมดอยู่ใต้ /api/ (ดู /api/info)" }, 404);
      }
    } catch (e) {
      return errorResponse(e, "page");
    }
  },
};

// ช่วย map ข้อผิดพลาดของ handler ย่อย (ให้ข้อความตรงกับ .py ต้นฉบับ)
async function errorGuard(promise, kind) {
  try {
    return await promise;
  } catch (e) {
    return errorResponse(e, kind);
  }
}
