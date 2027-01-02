// routes.js — handler ของทุก endpoint (แยกออกจาก index.js): handler ดีฟอลต์ของแหล่ง romsgames
// และ handler ของแหล่งอื่น (nswpedia/romsfun/gbdev) + handleFile (พร็อกซีสตรีมดาวน์โหลด)
// router ที่เลือกใช้ handler เหล่านี้อยู่ใน index.js — โยน error ขึ้นไปให้ errorGuard จับแล้วเปลี่ยนเป็น JSON ให้เอง
import {
  BASE, fetchPage, fetchSearch, fetchConsoles, getDownloadLink,
  openFileStream, isRomsUrl, UpstreamHTTPError,
} from "./core.js";
import { CORS, json } from "./shared.js";
import { makeDownloadLink, getDownloadRef } from "./dlstore.js";
import * as nsw from "./sources/nswpedia.js";
import * as rf from "./sources/romsfun.js";
import * as hh from "./sources/gbdev.js";

// ---------------------------------------------------------------- รวม romsfun เข้ากับ romsgames (merge)
// เมื่อเรียก /api/games หรือ /api/search ด้วย source=romsgames (ค่าเริ่มต้น) และ deployment เปิด
// romsfun ด้วย ระบบจะยิง romsfun พร้อมกันแล้ว "สลับรายการ 1:1" กลับมาเป็น list เดียว:
//   • เกมทุกตัวมี field `source` ระบุที่มา ("romsgames" | "romsfun") — ผู้เรียก (แอป) ใช้ค่านี้
//     เรียกกลับ: /api/resolve?source=<ค่า field source>&url=<games[].url>  ให้ตรงต่อเกมเสมอ
//   • เกมจาก romsfun ตอบเป็น files[] หลายไฟล์ (ผ่าน /api/resolve?source=romsfun) ไม่ใช่ link เดียว
//   • ใส่ &merge=0 เพื่อได้เฉพาะ romsgames เหมือนเดิม (integration เดิมที่ยังไม่อัปเดต)
//   • การจับคู่หมวดเครื่อง: เทียบ "ชื่อกลาง" ของหมวดจาก catalog ทั้งสองแหล่ง (Cron อุ่นไว้ใน KV
//     แล้ว → อ่านเร็ว ไม่เพิ่มโควตาเขียนเลย) — หมวดไหนจับคู่ไม่ได้ รายการนั้นแสดงเฉพาะ romsgames
//   • เจอเกมชื่อเดียวกันทั้งสองเว็บ = โชว์ทั้งคู่พร้อมป้าย source (ไฟล์/region อาจต่างกันจริง)
//   • response เดิมของ romsgames ไม่ถูกเปลี่ยน field เดิมใด ๆ — เพิ่ม source/merged เข้าไปเท่านั้น

// ตัดวงเล็บ/สัญลักษณ์ แล้วคงไว้แต่ a-z0-9 เป็นคำคั่น — ใช้เทียบชื่อหมวดแบบหลวม ๆ
const _normName = (s) => String(s || "").toLowerCase().replace(/\(.*?\)/g, " ")
  .replace(/[^a-z0-9]+/g, " ").trim();

// ชื่อกลางของหมวดเครื่อง — ยุบ "Gameboy Advance ROMs" / "GBA" / "Game Boy Advance" เป็นค่าเดียวกัน
// ลำดับ rule สำคัญ: เช็กชื่อยาวก่อนชื่อสั้นเสมอ (advance ก่อน gameboy · 3ds ก่อน ds · 2600 ก่อน atari)
export function canonConsole(name) {
  const s = _normName(name);
  const rules = [
    [/game\s*boy\s*adv(ance)?\b|^gba\b/, "gameboy advance"],
    [/game\s*boy\s*col(or)?\b|^gbc\b/, "gameboy color"],
    [/game\s*boy\b|^gb\b|^dmg\b/, "gameboy"],
    [/nintendo\s*3\s*ds\b|^3ds\b/, "3ds"],
    [/nintendo\s*ds\b|^nds\b|^ds\b/, "ds"],
    [/super\s*nintendo\b|snes\b|super\s*famicom\b/, "super nintendo"],
    [/nintendo\s*64\b|^n64\b/, "nintendo 64"],
    [/play\s*station\s*2\b|^ps2\b/, "playstation 2"],
    [/play\s*station\s*portable\b|^psp\b/, "psp"],
    [/play\s*station\b|^psx\b|^ps ?1\b/, "playstation"],
    [/sega\s*genesis\b|mega\s*drive\b/, "sega genesis"],
    [/master\s*system\b/, "sega master system"],
    [/game\s*gear\b/, "game gear"],
    [/atari\s*2600\b/, "atari 2600"],
    [/virtual\s*boy\b/, "virtual boy"],
    [/wonder\s*swan\s*col(or)?\b/, "wonderswan color"],
    [/wonder\s*swan\b/, "wonderswan"],
    [/^nes\b|famicom\b/, "nes"],
  ];
  for (const [re, key] of rules) if (re.test(s)) return key;
  return s;   // นอกเหนือจากนี้เทียบ "ตรงตัวหลัง norm" เท่านั้น — ไม่เดา กันจับคู่ผิดเครื่อง
}

// จับคู่ slug หมวด romsgames → slug หมวด romsfun จาก catalog ทั้งคู่ — ไม่เจอ/พลาด คืน null
// ลำดับการเทียบ: (1) slug ตรงตัว (หลายเว็บใช้ slug คล้ายกัน) → (2) ชื่อกลางตรงกัน
// (catalog ผ่าน Map → KV ที่ Cron อุ่นไว้ จึงแพงแค่ 0-2 subrequest เมื่อ isolate อุ่นแล้ว)
export function mapRgConsoleToRf(slug, rgCat, rfCat) {
  try {
    const rfList = (rfCat && rfCat.consoles) || [];
    if (rfList.some((c) => c.slug === slug)) return slug;   // slug ตรงกันเป๊ะ → ใช้เลย
    const rgC = ((rgCat && rgCat.consoles) || []).find((c) => c.slug === slug);
    if (!rgC) return null;
    const key = canonConsole(rgC.name);
    if (!key) return null;
    const hit = rfList.find((c) => canonConsole(c.name) === key);
    return hit ? hit.slug : null;
  } catch { return null; }
}

// สลับรายการ 1:1 เริ่มที่ romsgames แล้วติด field source ให้ทุกตัว — ผู้เรียกใช้แยกที่มาได้ทันที
export function mergeGameLists(rgGames, rfGames) {
  const a = (rgGames || []).map((g) => ({ ...g, source: "romsgames" }));
  const b = (rfGames || []).map((g) => ({ ...g, source: "romsfun" }));
  const out = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (i < a.length) out.push(a[i]);
    if (i < b.length) out.push(b[i]);
  }
  return out;
}

const filterByQ = (games, q) => q
  ? (games || []).filter((g) => (g.title || "").toLowerCase().includes(q))
  : (games || []);

async function handleGames(qs, canMerge = false) {
  const slug = (qs.get("console") || "").trim();
  if (!/^[a-z0-9-]{2,60}$/.test(slug)) {
    return json({ error: "ต้องระบุ console=slug (ดูรายชื่อจาก /api/consoles)" }, 400);
  }
  let page = parseInt(qs.get("page") || "1", 10);
  if (!Number.isFinite(page)) page = 1;
  page = Math.max(1, Math.min(page, 500));
  const q = (qs.get("q") || "").trim().toLowerCase();
  const merge = canMerge && (qs.get("merge") || "").trim() !== "0";
  let data;
  try {
    if (merge) {
      // ยิง 3 อย่างพร้อมกัน: หน้าลิสต์ romsgames + catalog ทั้งสองแหล่ง (สำหรับจับคู่หมวด)
      // — catalog ผ่านแคช Map/KV แล้วส่วนใหญ่ จึงเสียเวลาเพิ่มแค่ทริป romsfun เท่าตัว romsgames
      const [rgData, rgCat, rfCat] = await Promise.all([
        fetchPage(`${BASE}/roms/${slug}/?page=${page}&sort=popularity`),
        fetchConsoles().catch(() => null),
        rf.fetchGenres().catch(() => null),
      ]);
      data = rgData;
      const rfSlug = await mapRgConsoleToRf(slug, rgCat, rfCat);
      const rfData = rfSlug
        ? await rf.fetchGames({ console: rfSlug, page }).catch(() => null)
        : null;
      const games = mergeGameLists(filterByQ(data.games, q), rfData ? filterByQ(rfData.games, q) : null);
      const pages = [...new Set([...(data.pages || []), ...((rfData && rfData.pages) || [])])].sort((a, b) => a - b);
      return json({
        mode: "listing", source: "romsgames", url: data.url,
        games, page, pages,
        prev: pages.includes(page - 1) ? page - 1 : null,
        next: pages.includes(page + 1) ? page + 1 : null,
        merged: { sources: ["romsgames", "romsfun"], rf_console: rfSlug, rf_ok: Boolean(rfData) },
        ...(q ? { filtered_by: q } : {}),
      });
    }
    data = await fetchPage(`${BASE}/roms/${slug}/?page=${page}&sort=popularity`);
  } catch (e) {
    if (e instanceof UpstreamHTTPError && e.status === 404) {
      return json({ error: `ไม่พบหมวดเครื่อง '${slug}' (HTTP 404)` }, 404);
    }
    throw e;
  }
  // โหมดเดิม (merge=0 หรือ deployment ไม่เปิด romsfun) — คง response เดิม เพียงเติม field source
  return json({
    ...data,
    source: "romsgames",
    games: filterByQ(data.games, q).map((g) => ({ ...g, source: "romsgames" })),
    ...(q ? { filtered_by: q } : {}),
  });
}

async function handleSearch(qs, canMerge = false) {
  const q = (qs.get("q") || "").trim().slice(0, 80);
  if (!q) {
    return json({ error: "ต้องระบุ q=คำค้นหา เช่น /api/search?q=pokemon" }, 400);
  }
  const merge = canMerge && (qs.get("merge") || "").trim() !== "0";
  if (!merge) {
    const d = await fetchSearch(q);
    return json({
      ...d, source: "romsgames",
      games: (d.games || []).map((g) => ({ ...g, source: "romsgames" })),
    });
  }
  // ค้นสองเว็บพร้อมกัน — romsfun คืน 10 ผลแรกเท่านั้น (เว็บเขาไม่มีหน้าแบ่งของผลค้นหา)
  const [rg, rfd] = await Promise.all([fetchSearch(q), rf.fetchSearch(q).catch(() => null)]);
  const games = mergeGameLists(rg.games, rfd ? rfd.games : null);
  return json({
    ...rg, source: "romsgames", games,
    merged: { sources: ["romsgames", "romsfun"], rf_ok: Boolean(rfd) },
  });
}

async function handleLookup(qs) {
  const url = (qs.get("url") || "").trim();
  if (!isRomsUrl(url)) {
    return json({ error: "รองรับเฉพาะ URL ของแหล่งเริ่มต้นที่ deployment นี้เปิดใช้" }, 400);
  }
  return json(await fetchPage(url));
}

async function handleResolve(request, env, qs) {
  // รับได้ทั้ง URL เต็ม, slug เปล่า (เช่น gameboy-advance-rom-x) และ path แบบ relative
  // (เช่น /gameboy-advance-rom-x/) เพราะ response ของ API อ้างหน้าเกมเป็น path ตัดโดเมนออกแล้ว
  let url = (qs.get("url") || "").trim();
  let slug = (qs.get("slug") || "").trim();
  if (url && !url.startsWith("http")) {
    slug = url.replace(/^\/+|\/+$/g, "");   // ยอมรับค่าเดียวผ่าน url= ด้วย (เช่น url=/slug/)
    url = "";
  }
  if (slug) slug = slug.replace(/^\/+|\/+$/g, "");
  if (!url && slug) {
    if (!/^[a-z0-9-]{2,120}$/.test(slug)) {
      return json({ error: "รูปแบบ slug ไม่ถูกต้อง" }, 400);
    }
    url = `${BASE}/${slug}/`;
  }
  if (!url) {
    return json({ error: "ต้องระบุ url= หรือ slug= ของหน้าเกม" }, 400);
  }
  if (!isRomsUrl(url)) {
    return json({ error: "รองรับเฉพาะ URL ของแหล่งเริ่มต้นที่ deployment นี้เปิดใช้" }, 400);
  }
  const page = await fetchPage(url);
  if (page.mode !== "game") {
    return json({
      error: "URL นี้เป็นหน้ารวม ไม่ใช่หน้าเกม — ใช้ /api/games สำหรับหน้ารวม",
    }, 400);
  }
  const midRaw = (qs.get("mediaId") || "").trim();
  const mid = /^\d+$/.test(midRaw) ? parseInt(midRaw, 10) : page.mediaId;
  // ยิงขอลิงก์จริงด้วย URL เต็มของหน้าเกม (ตัวแปร url) — page.url เป็น path relative ไว้สำหรับ response
  const link = await getDownloadLink(url, mid);
  // สร้างลิงก์ดาวน์โหลด "พร้อมใช้" ผ่านเซิร์ฟเวอร์นี้ — ผู้เรียกไม่ต้องใส่ header Referer เอง
  // และ URL ไฟล์ต้นทางจะไม่กลับไปปรากฏใน response เลย (กันโหลดตรงจนเจอ
  // "Invalid request (bad hand off)" และกันการเปิดเผยโดเมนต้นทาง)
  const dl = await makeDownloadLink(env, request, link.url, link.name, "romsgames");
  return json({
    ...page,
    link: { ...link, url: dl.url, download_url: dl.url, proxied: true },
  });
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
      return json({ error: `ไม่พบหมวด '${slug}' (HTTP 404)` }, 404);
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
    return json({ error: "console= ต้องเป็น all, gb, gbc, gba หรือ nes (ดูรายการจาก /api/catalog?source=gbdev)" }, 400);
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

// ---------------------------------------------------------------- ตัวเลือกโหลดไฟล์ต่อแหล่ง + /api/dl
// host/header ที่ต้องใช้ตอนสตรีมไฟล์ของแต่ละแหล่ง — ใช้ร่วมกันทั้ง /api/download และ /api/dl
function fileOptsFor(source) {
  if (source === "romsfun") return { allowedHosts: rf.RF_FILE_HOSTS, referer: rf.RF_BASE + "/" };
  if (source === "gbdev") return { allowedHosts: hh.HH_FILE_HOSTS, referer: null };  // GitHub ไม่บังคับ Referer
  return {};   // romsgames: ค่าเริ่มต้นของ openFileStream (โฮสต์ของเว็บต้นทาง + แนบ Referer ให้เอง)
}

// GET /api/dl/<รหัส> — ดาวน์โหลดจากลิงก์ที่ /api/resolve สร้างให้ (ลิงก์ของเซิร์ฟเวอร์นี้เอง)
// อ่าน URL ไฟล์จริงจาก KV (dlstore.js) แล้วสตรีมให้พร้อมแนบ header ที่ต้นทางบังคับ —
// ผู้เรียกไม่ต้องตั้ง header เอง และไม่มีทางเห็นโดเมนไฟล์ต้นทาง
async function handleDl(request, env, id, enabled) {
  const rec = await getDownloadRef(env, id);
  if (!rec) {
    return json({
      error: "ลิงก์ดาวน์โหลดนี้ใช้ไม่ได้แล้ว (หมดอายุ ~6 ชม. หรือเพิ่งสร้างและยังเผยแพร่ไม่ทั่วถึง) — "
        + "เรียก /api/resolve รับลิงก์ใหม่ หรือลองซ้ำในอีกสักครู่",
    }, 404);
  }
  if (rec.src === "nswpedia") return handleNswDownloadNotAllowed();
  if (!enabled.includes(rec.src)) {
    return json({
      error: `แหล่ง '${rec.src}' ปิดใช้งานใน deployment นี้ — แหล่งที่เปิด: ${enabled.join(", ")}`,
    }, 403);
  }
  const qs = rec.name
    ? new URLSearchParams({ u: rec.u, name: rec.name })
    : new URLSearchParams({ u: rec.u });
  return handleFile(request, qs, fileOptsFor(rec.src));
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

export {
  handleGames, handleSearch, handleLookup, handleResolve,
  handleNswGames, handleNswSearch, handleNswLookup, handleNswResolve, handleNswDownloadNotAllowed,
  handleRfGames, handleRfSearch, handleRfLookup, handleRfResolve,
  handleHhGames, handleHhSearch, handleHhLookup, handleHhResolve,
  handleDl, fileOptsFor,
  handleFile,
};
