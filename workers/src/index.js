// index.js — Cloudflare Worker หลัก: ROM Catalog API (port จาก api/*.py ของเวอร์ชัน Vercel)
// จุดขาย: paths เหมือนเวอร์ชัน Vercel ทุก endpoint (/api/*) เปลี่ยนแค่ base URL ก็ใช้ได้ทันที
// และ /api/download + /api/file สตรีมไฟล์ใหญ่ได้ต่อเนื่อง ไม่มี maxDuration ตัดกลางทาง
// เพราะเราส่ง upstream.body (ReadableStream) ต่อออกไปเฉย ๆ — ไม่ buffer ทั้งไฟล์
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

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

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

function infoResponse() {
  return json({
    app: "rom-catalog",
    version: "1.0.0",
    runtime: "cloudflare-workers",
    source: "https://www.romsgames.net",
    docs: "/docs",
    endpoints: {
      "GET /api/ping": "ตรวจสถานะ API",
      "GET /api/consoles": "รายชื่อหมวดเครื่องเกมทั้งหมด",
      "GET /api/games?console={slug}&page={n}&q={คำ}": "รายการเกมของหมวด (แบ่งหน้า, กรองด้วย q ได้)",
      "GET /api/search?q={คำ}": "ค้นหาเกมทั้งเว็บ",
      "GET /api/lookup?url={หน้า}": "อ่านหน้าเกม/หน้ารวม สรุปเป็น JSON (ยังไม่ดึงลิงก์)",
      "GET /api/resolve?url={หน้าเกม}|slug={slug}": "ดึงลิงก์ดาวน์โหลดจริงของเกม",
      "GET /api/download?u={ลิงก์ไฟล์}&name={ชื่อ}": "พร็อกซีดาวน์โหลด (แนบ Referer ให้, รองรับ Range)",
      "GET /api/catalog": "alias ของ /api/consoles",
      "GET /api/link?url={หน้าเกม}": "alias ของ /api/resolve (url เท่านั้น)",
      "GET /api/file?u={ลิงก์ไฟล์}": "alias ของ /api/download",
    },
    notes: [
      "ลิงก์ไฟล์มีอายุจำกัดหลายชั่วโมง หมดอายุให้ resolve ใหม่",
      "ไฟล์ต้องโหลดผ่าน /api/download (เว็บต้นทางบังคับ header Referer)",
      "เปิด CORS ทุก endpoint: Access-Control-Allow-Origin: *",
      "บน Workers สตรีมไฟล์ใหญ่ได้ต่อเนื่อง — ไม่มี timeout ตัดกลางทางแบบ serverless",
    ],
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

async function handleFile(request, qs) {
  const fileUrl = (qs.get("u") || "").trim();
  const name = (qs.get("name") || "").trim();
  const upstream = await openFileStream(fileUrl, request.headers.get("Range"));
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
  async fetch(request) {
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
    try {
      switch (p) {
        case "/":
        case "/docs":
        case "/api":
        case "/api/info":
          return infoResponse();
        case "/api/ping":
          return json({ ok: true, app: "rom-catalog", version: "1.0.0", docs: "/docs" });
        case "/api/consoles":
        case "/api/catalog":
          return json(await fetchConsoles());
        case "/api/games":
          return await handleGames(searchParams);
        case "/api/search":
          return await errorGuard(handleSearch(searchParams), "search");
        case "/api/lookup":
          return await errorGuard(handleLookup(searchParams), "page");
        case "/api/link":
          return await errorGuard(handleResolve(searchParams, false), "page");
        case "/api/resolve":
          return await errorGuard(handleResolve(searchParams, true), "page");
        case "/api/download":
        case "/api/file":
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
