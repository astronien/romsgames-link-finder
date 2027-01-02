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
// ไฟล์โค้ดแบ่งเป็น 5 โมดูล (เดิมรวมอยู่ใน index.js ไฟล์เดียว เลิกใช้แล้วเพราะไฟล์ใหญ่เกิน):
//   shared.js  = CORS + ค่าคงที่แหล่ง + enabledSources(env) + json()
//   admin.js   = หลังบ้าน /admin ทั้งระบบ (โหมดจาก KV + ADMIN_KEY + หน้าปุ่ม)
//   dlstore.js = ลิงก์ดาวน์โหลดแบบไม่เปิดเผย URL ต้นทาง (ฝังลิงก์จริงใน KV → คืน /api/dl/<รหัส>)
//   routes.js  = handler ทุก endpoint ของทุกแหล่ง (games/search/lookup/resolve/download/dl)
//   index.js   = router dispatch + errorResponse + /api/info (ไฟล์นี้)
//   warm.js    = อุ่นแคชระดับโลกตามตารางเวลา (Cron Trigger → warmAll) — เปิดมาเจอรายการพร้อมเสมอ
//   warmstatus.js = หน้า /status + /api/warm-status รายงานความคืบหน้าของแคช Cron (อ่านอย่างเดียว)
//
// ตัวอย่างหลัง deploy:
//   curl https://romsgames-api.<account>.workers.dev/api/ping
//   curl ".../api/games?console=gameboy-advance&page=1"
//   curl ".../api/resolve?slug=<slug>"        ← ได้ link.download_url พร้อมโหลดทันที
//   curl -L -o game.zip "<ค่า link.download_url>"   ← ไม่ต้องตั้ง header เอง ระบบแนบให้หมด

import { fetchConsoles, setKvStore, UpstreamHTTPError, InvalidFileLinkError } from "./core.js";
import { CORS, json, ALL_SOURCES, enabledSources } from "./shared.js";
import { getRuntimeMode, effectiveSources, baseModeLabel, adminPageResponse, handleAdmin } from "./admin.js";
import { warmAll } from "./warm.js";
import { handleWarmStatus } from "./warmstatus.js";
import {
  handleGames, handleSearch, handleLookup, handleResolve,
  handleNswGames, handleNswSearch, handleNswLookup, handleNswResolve, handleNswDownloadNotAllowed,
  handleRfGames, handleRfSearch, handleRfLookup, handleRfResolve,
  handleHhGames, handleHhSearch, handleHhLookup, handleHhResolve,
  handleDl, fileOptsFor,
  handleFile,
} from "./routes.js";
import { selfDownloadRedirect } from "./dlstore.js";
import * as nsw from "./sources/nswpedia.js";
import * as rf from "./sources/romsfun.js";
import * as hh from "./sources/gbdev.js";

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
    "GET /status": "หน้าสถานะแคช Cron: อุ่นแล้วกี่หมวด สดแค่ไหน ใช้โควตาเขียน KV เท่าไร (เปิดในเบราว์เซอร์, รีเฟรชเองทุก 2 นาที)",
    "GET /api/warm-status": "สถานะแคช Cron แบบ JSON (ข้อมูลชุดเดียวกับหน้า /status)",
    "GET /api/consoles": "รายชื่อหมวดเครื่องเกมทั้งหมด",
    "GET /api/games?console={slug}&page={n}&q={คำ}": "รายการเกมของหมวด (แบ่งหน้า, กรองด้วย q ได้) — source=romsgames รวม romsfun ให้ด้วย (เกมทุกตัวมี field source · &merge=0 เพื่อเอาเฉพาะ romsgames)",
    "GET /api/search?q={คำ}": "ค้นหาเกมทั้งเว็บ — source=romsgames รวม romsfun ให้ด้วย (เกมทุกตัวมี field source · &merge=0 เพื่อปิด)",
    "GET /api/lookup?url={หน้า}": "อ่านหน้าเกม/หน้ารวม สรุปเป็น JSON (ยังไม่ดึงลิงก์)",
    "GET /api/resolve?url={หน้าเกม}|slug={slug}": "ดึงลิงก์ดาวน์โหลดพร้อมใช้ (link.download_url) — กดโหลดได้เลย ระบบแนบ header ที่จำเป็นให้เอง",
    "GET /api/dl/{รหัส}": "ดาวน์โหลดจากลิงก์ที่ /api/resolve สร้างให้ (แนบ header ให้อัตโนมัติ, รองรับ Range, อายุ ~6 ชม.)",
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
    notes.push("source=romsgames (ค่าเริ่มต้น): resolve คืน link.download_url พร้อมโหลดทันทีผ่านเซิร์ฟเวอร์นี้ (แนบ header ที่โฮสต์ไฟล์บังคับให้เอง, รองรับ Range, อายุ ~6 ชม. — หมดอายุ resolve ใหม่)");
    notes.push("หน้าเกม/หมวดของ romsgames ถูกอ้างแบบ path ตัดโดเมนออก (เช่น url=\"/gameboy-advance-rom-x/\") — เรียกกลับด้วย resolve?url=… หรือ slug=… ได้เท่ากัน และ response ไม่เปิดเผยโดเมนไฟล์ต้นทาง");
  }
  if (enabled.includes("romsgames") && enabled.includes("romsfun")) {
    notes.push("merge (สำหรับแอป): /api/games + /api/search ของ romsgames รวมผล romsfun ให้แล้ว (สลับ 1:1, ใส่ &merge=0 เพื่อปิด) — เกมทุกตัวมี field source ('romsgames'|'romsfun') ให้เรียก /api/resolve?source=<ค่า field นี้>&url=<games[].url> ให้ตรงต่อเกม · เกม romsfun ตอบเป็น files[] (หลายไฟล์ เลือกโหลดได้) ไม่ใช่ link เดียว · response มี field merged บอกสถานะการรวม");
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
    version: "1.2.0",
    runtime: "cloudflare-workers",
    source: "internal",
    docs: "/docs",
    sources: enabled,
    defaultSource: enabled[0],
    endpoints,
    notes,
  });
}


export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    // เดินสายแคชระดับโลก (KV) ให้ทุก request — ใช้เป็น "ตัวอ่าน" เท่านั้น
    // (การเขียนเกิดเฉพาะตอน Cron อุ่นเครื่องใน warm.js — ปริมาณเขียนจึงคุมได้)
    setKvStore(env && env.CONFIG_KV);
    const { pathname, searchParams } = new URL(request.url);
    // normalize: ยุบ "//" ที่เกิดจากต่อ base URL ที่ลงท้าย / (เช่น BASE="https://x.workers.dev/" + "/api/...")
    // แล้วค่อยตัด trailing slash — ทำให้ //api/ping และ /api/ping/ ตอบเหมือน /api/ping ไม่ติด 404
    let p = pathname.replace(/\/{2,}/g, "/");
    if (p.length > 1) p = p.replace(/\/+$/, "");
    // เส้นทางหลังบ้าน — จัดการก่อน gate GET และการเลือก source (เพราะ /api/admin/mode ต้องรับ POST และไม่ใช้ ?source=)
    if (p === "/admin") {
      return adminPageResponse();
    }
    if (p === "/api/admin/status" || p === "/api/admin/mode") {
      return await handleAdmin(request, env, p);
    }
    // หน้า/endpoint สถานะแคช Cron — จัดการก่อน gate GET และการเลือก source เหมือน /admin (ไม่ใช้ ?source=)
    if (p === "/status" || p === "/api/warm-status") {
      return await handleWarmStatus(request, env, p);
    }
    if (request.method !== "GET") {
      return json({ error: "รองรับเฉพาะ GET/OPTIONS (ยกเว้น POST /api/admin/mode)" }, 405);
    }
    // เลือกแหล่งข้อมูล — เฉพาะแหล่งที่ deployment นี้เปิด:
    // ฐาน = env ENABLED_SOURCES → ตัดกับโหมดที่กดในหน้า /admin (เก็บใน KV) — โหมดไม่มีสิทธิ์เกินฐาน
    // ไม่ใส่ ?source= = ใช้แหล่งเริ่มต้นคือตัวแรกของรายการที่เปิด (ส่วนตัว: romsgames · สาธารณะ/ตัวแจก: gbdev)
    const base = enabledSources(env);
    const mode = await getRuntimeMode(env);
    const enabled = effectiveSources(base, mode);
    const adminEnabled = !!(env && env.ADMIN_KEY);
    const source = (searchParams.get("source") || "").trim().toLowerCase() || enabled[0];
    if (!ALL_SOURCES.includes(source)) {
      return json({
        error: `source '${source}' ไม่รู้จัก — รองรับ: ${ALL_SOURCES.join(", ")}`,
        sources: enabled,
      }, 400);
    }
    if (!enabled.includes(source)) {
      return json({
        error: `แหล่ง '${source}' ปิดใช้งานใน deployment นี้ (โหมด: ${mode || "ตาม config"} · ฐานของ deployment: ${baseModeLabel(base)}) — แหล่งที่เปิด: ${enabled.join(", ")}`,
        sources: enabled,
      }, 403);
    }
    try {
      // ลิงก์ดาวน์โหลดแบบไม่เปิดเผยต้นทาง ที่ /api/resolve สร้างให้ (ดู dlstore.js)
      if (p.startsWith("/api/dl/")) {
        return await errorGuard(handleDl(request, env, p.slice("/api/dl/".length), enabled), "file");
      }
      switch (p) {
        case "/":
        case "/docs":
        case "/api":
        case "/api/info":
          return infoResponse(enabled, adminEnabled);
        case "/api/ping":
          return json({ ok: true, app: "rom-catalog", version: "1.2.0", docs: "/docs",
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
            // มาชุดนี้ = romsgames — เปิด merge ผล romsfun เมื่อ deployment เปิด romsfun ด้วย (merge=0 ปิดเองได้)
            : await handleGames(searchParams, enabled.includes("romsfun"));
        case "/api/search":
          return await errorGuard(
            source === "nswpedia" ? handleNswSearch(searchParams)
            : source === "romsfun" ? handleRfSearch(searchParams)
            : source === "gbdev" ? handleHhSearch(searchParams)
            : handleSearch(searchParams, enabled.includes("romsfun")), "search");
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
            : handleResolve(request, env, searchParams), "page");
        case "/api/download":
        case "/api/file": {
          if (source === "nswpedia") return handleNswDownloadNotAllowed();
          // u= ที่ชี้กลับมาที่ /api/dl/<รหัส> ของเซิร์ฟเวอร์นี้เอง (integration เก่าห่อลิงก์ซ้ำ) → พาไปลิงก์จริง
          const redir = selfDownloadRedirect(request, (searchParams.get("u") || "").trim());
          if (redir) return redir;
          return await errorGuard(handleFile(request, searchParams, fileOptsFor(source)), "file");
        }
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

  // Cron Trigger (ตารางเวลาใน wrangler.toml [triggers]) — อุ่นแคช KV ล่วงหน้าให้เปิดมาเจอรายการทันที
  // controller.cron บอกว่า "ตารางไหน" ยิงเข้ามา → warm.js เลือก tier ให้เอง:
  //   hot (นาที 13 ทุกชั่วโมง) = catalog ทุกแหล่ง + หมวดยอดนิยม · sweep (นาที 37/49) = หมุนอุ่น
  //   หน้า 1 ของ "ทุกหมวดทุกแหล่ง" ทีละชิ้นจนครบวน ~9 ชม. — ทั้งหมดอยู่ในโควตาฟรีของ KV/subrequest
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(warmAll(env, { cron: controller.cron }));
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
