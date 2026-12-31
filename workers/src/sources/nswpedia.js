// sources/nswpedia.js — adapter สำหรับ nswpedia.com (Nintendo Switch ROMs: NSP/XCI/eShop)
// โครงสร้างที่แกะจากการโพรบจริง (28 ธ.ค. 2026):
//   listing:       /nintendo-switch-roms[/<genre>][/page/<n>]  (การ์ด: img + a.link-title > h2 + caption-1 version/category)
//   sort:          ?orderby=popular|newest|alphabet
//   หน้าเกม:      /nintendo-switch-roms/<genre>/<slug>         → มีลิงก์ /download/<slug>-<id>
//   หน้าดาวน์โหลด: /download/<slug>-<id>                        → ตารางไฟล์แยก host ต่อแถว (ชื่อ/ขนาด/ประเภท):
//                    download_list         = ลิสต์ปกติ
//                    download_list_aff     = 1Fichier          ← ใช้ตัวนี้ (host หลักของเว็บ)
//                    download_list_aff_pro = Multiup/Datanotes/Rushupload
//   หน้าต่อไฟล์ (…/<n>/download_list_aff) ฝังลิงก์ตรง https://1fichier.com/?<id>?af=<affiliate> → ตัด ?af ทิ้ง
//
// โมเดลการโหลด: resolve แล้ว "ส่งมอบลิงก์ 1fichier ตรง" — ไม่พร็อกซีผ่าน API ของเรา
// (ไฟล์ 1-20GB และ 1fichier ต้องผ่านหน้ารอ/เซสชันของมันเอง — /api/download จะปฏิเสธ source นี้)

import { httpGetText, cachedText, kvGetJson, htmlUnescape, UpstreamHTTPError } from "../core.js";

export let NP_BASE = "https://nswpedia.com";
export function setNswBase(url) { NP_BASE = String(url).replace(/\/+$/, ""); }   // [test-only]

const NP_DELAY_MS = 350;   // หน่วงต่อเว็บต้นทาง (นับแยกจาก romsgames)
const CACHE_TTL = 900;     // วินาที — เท่า core.js
const _cache = new Map();
let _lastHit = 0;

function cacheGet(k) {
  const h = _cache.get(JSON.stringify(k));
  return h && Date.now() - h.t < CACHE_TTL * 1000 ? h.v : undefined;
}
function cacheSet(k, v) { _cache.set(JSON.stringify(k), { t: Date.now(), v }); }
async function throttle() {
  const w = NP_DELAY_MS - (Date.now() - _lastHit);
  if (w > 0) await new Promise((r) => setTimeout(r, w));
  _lastHit = Date.now();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getText(url) {
  const cached = await cachedText(url);   // เจอใน cache datacenter → ใช้เลย ไม่ throttle
  if (cached !== undefined) return cached;
  await throttle();
  return httpGetText(url);   // ข้างในเขียนกลับเข้า cache ให้เอง
}

// genre ที่พบจากการสำรวจจริง (เว็บไม่เปิดรายการ genre ผ่านลิงก์บนหน้า listing — เก็บเป็น constants)
const GENRES = ["action", "adventure", "arcade", "indie", "puzzle", "racing", "rpg", "visual-novel"];
const GENRE_LABEL = { rpg: "RPG", "visual-novel": "Visual Novel" };

export function isNswUrl(url) {
  // เทียบกับ host ของ NP_BASE (test ชี้ NP_BASE ไปที่ mock server ได้)
  try {
    const h = new URL(url).hostname;
    const base = new URL(NP_BASE).hostname;
    return h === base || h.endsWith("." + base);
  } catch { return false; }
}

// ---------------------------------------------------------------- parsers
const RE_CARD_ANCHOR =
  /<a\s+href=["'](?:https?:\/\/nswpedia\.com)?\/nintendo-switch-roms\/([a-z0-9-]+)\/([a-z0-9-]+)\/?["'][^>]*>([\s\S]{0,600}?)<\/a>/gi;
const RE_CARD_H2 = /<h2[^>]*>([\s\S]*?)<\/h2>/;
const RE_VERSION = /class="caption-1 version">\s*([\s\S]*?)\s*<\/div>/;
const RE_IMG_TAG_ANY = /<img[^>]*>/gi;
// anchor รูปของการ์ด (href ชี้หน้าเกมเดียวกับ anchor ชื่อ) — inner ยาวถึง 900 พอสำหรับ <img> ที่มี srcset
const RE_IMG_ANCHOR =
  /<a\s[^>]*?href=["']([^"']*\/nintendo-switch-roms\/[a-z0-9-]+\/[a-z0-9-]+\/?(?:\?[^"']*)?)["'][^>]*>([\s\S]{0,900}?)<\/a>/gi;
const RE_PAGE_LINKS =
  /href=["'](?:https?:\/\/nswpedia\.com)?\/nintendo-switch-roms(?:\/[a-z0-9-]+)?\/page\/(\d+)["']/gi;
const RE_DL_LINK = /href=["'](?:https?:\/\/nswpedia\.com)?(\/download\/[a-z0-9-]+-\d+)\/?["']/i;
const RE_DL_ROW =
  /<a\s+href=["'](?:https?:\/\/nswpedia\.com)?(\/download\/[a-z0-9-]+\/(\d+)\/(download_list[a-z_]*))["'][^>]*>([\s\S]*?)<\/a>\s*<\/td>\s*<td>\s*([^<]*?)\s*<\/td>\s*<td>\s*([^<]*?)\s*<\/td>/gi;
const RE_1FICHIER = /https?:\/\/(?:www\.)?1fichier\.com\/\?[0-9a-z]{6,}/i;
const RE_OG_TITLE = /property="og:title" content="([^"]+)"/i;
const RE_OG_IMAGE = /property="og:image" content="([^"]+)"/i;
const RE_H1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i;

// URL รูปจริงจากแท็ก <img> — รองรับ lazy-load: ถ้า src เป็น data: URI (placeholder) ให้ใช้ data-src* แทน
// (ถ้าต้นทาง lazy-load โดยให้ src เป็นรูป placeholder ตัวเดียวกันทั้งหน้า ทุกการ์ดจะได้ปกซ้ำกันหมด)
function imgSrcFromTag(tag) {
  const grab = (attr) => {
    const m = new RegExp("\\s" + attr + "=[\"']([^\"']+)[\"']", "i").exec(tag);
    return m && m[1] && !/^data:/i.test(m[1].trim()) ? m[1].trim() : "";
  };
  return grab("data-src") || grab("data-lazy-src") || grab("data-original") || grab("src");
}

// การ์ดเกมจากหน้า listing / ผลค้นหา — การ์ดจริงมี 2 anchor (รูป + ชื่อ) ชี้ URL เดียวกัน
// ใช้ anchor ที่มี <h2> เป็นตัวตั้ง (title) แล้วผูกปกจาก "anchor รูปของเกมเดียวกัน" เสมอ
// (เดิมเดาปกจากตำแหน่ง: หยิบรูปล่าสุดก่อนถึงหัวข้อ ย้อนหลัง 700 ตัวอักษร — ถ้าการ์ดมีไอคอน/ป้ายรูปอื่นคั่น
//  หรือ DOM สลับลำดับ จะหยิบรูปของการ์ดข้าง ๆ มาให้ = ปกซ้ำ ๆ / ปกไม่ตรงชื่อ แม้ชื่อและลิงก์โหลดจะถูก)
export function parseNswCards(html) {
  const order = [];
  const bySlug = new Map();
  const imgByHref = new Map();   // "<genre>/<slug>" → URL ปก (จาก anchor รูปของเกมนั้นเอง)
  for (const m of html.matchAll(RE_IMG_ANCHOR)) {
    const pm = /\/nintendo-switch-roms\/([a-z0-9-]+)\/([a-z0-9-]+)/.exec(m[1]);
    if (!pm || pm[1] === "page") continue;   // ลิงก์แบ่งหน้า /page/N — ไม่มีปก
    let img = "";
    for (const t of m[2].matchAll(RE_IMG_TAG_ANY)) img = imgSrcFromTag(t[0]) || img;
    if (img) imgByHref.set(pm[1] + "/" + pm[2], htmlUnescape(img));
  }
  let prevTitleEnd = 0;   // ท้าย anchor ชื่อของการ์ดก่อนหน้า — กันหน้าต่างย้อนหลังข้ามไปการ์ดอื่น
  for (const m of html.matchAll(RE_CARD_ANCHOR)) {
    const genre = m[1], slug = m[2];
    if (genre === "page") continue;   // ลิงก์แบ่งหน้า /page/N เข้ารูปการ์ด — ข้าม
    let rec = bySlug.get(slug);
    if (!rec) {
      rec = { slug, genre, title: "", thumb: "", format: "", size: "" };
      bySlug.set(slug, rec);
      order.push(rec);
    }
    const h2 = RE_CARD_H2.exec(m[3]);
    if (!h2) continue;   // anchor รูป — รอ anchor ชื่อเป็นตัวหลัก
    if (!rec.title) rec.title = htmlUnescape(h2[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (!rec.thumb) rec.thumb = imgByHref.get(genre + "/" + slug) || "";
    if (!rec.thumb) {
      // fallback: รูปวางนอก anchor — มองย้อนหลังเฉพาะช่วง "ในการ์ดตัวเอง" เท่านั้น ไม่ข้ามการ์ดก่อนหน้า
      const back = html.slice(Math.max(prevTitleEnd, m.index - 700), m.index);
      let img = "";
      for (const t of back.matchAll(RE_IMG_TAG_ANY)) img = imgSrcFromTag(t[0]) || img;
      if (img) rec.thumb = htmlUnescape(img);
    }
    if (!rec.format) {
      const fwd = html.slice(m.index + m[0].length, m.index + m[0].length + 900);
      const ver = RE_VERSION.exec(fwd);
      if (ver) {
        rec.format = htmlUnescape(ver[1].split("+")[0].trim());
        const sm = /([\d.]+\s*[GM]B)/i.exec(ver[1]);
        if (sm) rec.size = sm[1].replace(/\s+/, " ").toUpperCase();
      }
    }
    prevTitleEnd = m.index + m[0].length;
  }
  return order.map((r) => ({
    slug: `${r.genre}/${r.slug}`,
    url: `${NP_BASE}/nintendo-switch-roms/${r.genre}/${r.slug}`,
    title: r.title || r.slug.replace(/-/g, " "),
    thumb: r.thumb,
    genre: r.genre,
    format: r.format,
    size: r.size,
  }));
}

function parsePagination(url, html) {
  const nums = new Set();
  for (const m of html.matchAll(RE_PAGE_LINKS)) nums.add(parseInt(m[1], 10));
  const cm = /\/page\/(\d+)/.exec(url);
  const cur = cm ? parseInt(cm[1], 10) : 1;
  nums.add(cur);
  const pages = [...nums].sort((a, b) => a - b);
  return {
    page: cur, pages,
    prev: pages.includes(cur - 1) ? cur - 1 : null,
    next: pages.includes(cur + 1) ? cur + 1 : null,
  };
}

// ---------------------------------------------------------------- fetchers
// key ของแคช KV — warm.js ใช้เรียบ key จาก args ชุดเดียวกับตอนอ่าน จึงตรงกันเสมอ
export const kvKeyGames = ({ genre = "", page = 1 } = {}) =>
  "nsw:games:" + `/nintendo-switch-roms${genre ? "/" + genre : ""}${page > 1 ? "/page/" + page : ""}`;
export const kvKeySearch = (q) => "nsw:search:" + String(q || "").toLowerCase();
export const kvKeyPage = (url) => "nsw:page:" + new URL(url).pathname.replace(/\/+$/, "");

export async function fetchGenres() {
  const hit = cacheGet(["genres"]);
  if (hit !== undefined) return hit;
  const consoles = [{
    slug: "all",
    url: NP_BASE + "/nintendo-switch-roms",
    name: "Nintendo Switch (ทั้งหมด)",
    count: null,
    icon: "",
  }];
  for (const g of GENRES) {
    consoles.push({
      slug: g,
      url: `${NP_BASE}/nintendo-switch-roms/${g}`,
      name: GENRE_LABEL[g] || g.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      count: null,
      icon: "",
    });
  }
  const data = { mode: "catalog", source: "nswpedia", consoles };
  cacheSet(["genres"], data);
  return data;
}

export async function fetchGames({ genre = "", page = 1 } = {}) {
  page = Math.max(1, Math.min(parseInt(page, 10) || 1, 500));
  const path = `/nintendo-switch-roms${genre ? "/" + genre : ""}${page > 1 ? "/page/" + page : ""}`;
  const hit = cacheGet(["games", path]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeyGames({ genre, page }));   // แคชระดับโลก (อุ่นโดย Cron)
  if (warm !== undefined) { cacheSet(["games", path], warm); return warm; }
  const url = NP_BASE + path;
  const html = await getText(url);   // 404 ของหมวดไม่มีจริง → UpstreamHTTPError (router จัดการ)
  const data = {
    mode: "listing", source: "nswpedia", url,
    games: parseNswCards(html),
    ...parsePagination(url, html),
  };
  cacheSet(["games", path], data);
  return data;
}

export async function fetchSearch(q) {
  const key = ["search", q.toLowerCase()];
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeySearch(q));   // แคชระดับโลก — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(key, warm); return warm; }
  const url = NP_BASE + "/?s=" + encodeURIComponent(q);
  const html = await getText(url);
  const data = {
    mode: "listing", source: "nswpedia", url,
    games: parseNswCards(html),
    page: 1, pages: [], prev: null, next: null,
  };
  cacheSet(key, data);
  return data;
}

// อ่านหน้าใดหน้าหนึ่งของ nswpedia แล้วสรุป (lookup) — หน้าเกมจะได้ download_page ไปใช้ต่อ
export async function fetchPage(url) {
  if (!isNswUrl(url)) throw new Error("รองรับเฉพาะ URL ของ nswpedia.com");
  const hit = cacheGet(["page", url]);
  if (hit !== undefined) return hit;
  const path = new URL(url).pathname.replace(/\/+$/, "");
  const warm = await kvGetJson(kvKeyPage(url));   // แคชระดับโลก — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(["page", url], warm); return warm; }
  if (/^\/download\/[a-z0-9-]+-\d+$/.test(path)) {
    const data = await buildDownloadPage(NP_BASE + path, "");
    cacheSet(["page", url], data);
    return data;
  }
  const html = await getText(url);
  const dlM = RE_DL_LINK.exec(html);
  const tM = RE_OG_TITLE.exec(html) || RE_H1.exec(html);
  const iM = RE_OG_IMAGE.exec(html);
  const data = {
    mode: "game", source: "nswpedia", url,
    title: tM ? htmlUnescape(tM[1]).trim() : "",
    image: iM ? htmlUnescape(iM[1]) : "",
    download_page: dlM ? NP_BASE + dlM[1] : "",
  };
  cacheSet(["page", url], data);
  return data;
}

// ---------------------------------------------------------------- resolve → ลิงก์ 1fichier ตรง
async function resolveDirect(path) {
  // path = /download/<slug>-<id>/<fileNo>/<mode> → หน้านี้ฝังลิงก์ 1fichier ตรง
  const hit = cacheGet(["direct", path]);
  if (hit !== undefined) return hit;
  const html = await getText(NP_BASE + path);
  const m = RE_1FICHIER.exec(html);
  const out = m ? m[0].replace(/\?af=\d+$/i, "") : "";   // ตัด affiliate ทิ้ง
  cacheSet(["direct", path], out);
  return out;
}

async function buildDownloadPage(dlUrl, gameUrl) {
  const html = await getText(dlUrl);
  const rows = [];
  for (const m of html.matchAll(RE_DL_ROW)) {
    rows.push({
      path: m[1], fileNo: m[2], mode: m[3],
      name: htmlUnescape(m[4].replace(/<[^>]+>/g, "")).trim(),
      size: m[5].trim(), type: m[6].trim(),
    });
  }
  // ใช้ตาราง 1Fichier เป็นหลัก — ถ้าเกมนั้นไม่มี ค่อยลองตารางลิสต์ปกติ
  const chosen = rows.filter((r) => r.mode === "download_list_aff");
  if (!chosen.length) for (const r of rows) if (r.mode === "download_list") chosen.push(r);
  // เดิม resolveDirect ทีละไฟล์ 12 ไฟล์เรียงกัน = กว่า resolve จะจบหลายวินาที
  // ใหม่: ยิงพร้อมกันแบบสลับจังหวะ 150ms/ไฟล์ — เร็วขึ้นหลายเท่า และไม่กระแทกเว็บต้นทางถึงกัน
  const files = await Promise.all(chosen.slice(0, 12).map(async (r, i) => {
    if (i) await sleep(i * 150);
    const direct = await resolveDirect(r.path);
    return {
      name: r.name, size: r.size, type: r.type,
      host: direct ? "1fichier" : "nswpedia",
      url: direct || NP_BASE + r.path,
      direct: Boolean(direct),
    };
  }));
  const tM = RE_OG_TITLE.exec(html) || RE_H1.exec(html);
  const iM = RE_OG_IMAGE.exec(html);
  let dlTitle = tM ? htmlUnescape(tM[1]).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";
  if (/^nswpedia/i.test(dlTitle)) {
    // og:title ของหน้าดาวน์โหลดบางหน้าเป็นชื่อเว็บ generic — ใช้ <title> แทน
    const tt = /<title>([^<]*)<\/title>/i.exec(html);
    dlTitle = tt ? htmlUnescape(tt[1]).trim() : "";
  }
  return {
    mode: "game", source: "nswpedia",
    url: gameUrl || dlUrl, download_page: dlUrl,
    title: dlTitle,
    image: iM ? htmlUnescape(iM[1]) : "",
    host: "1fichier",
    files,
    notes: [
      "ไฟล์โฮสต์บน 1fichier — เปิด url เพื่อโหลด (โหมดฟรีของ 1fichier มีเวลารอและโหลดทีละไฟล์ตามกติกาของผู้ให้บริการ)",
      "ตัดพารามิเตอร์ affiliate (?af=) ออกจากลิงก์แล้ว",
      "ไฟล์หาย/หมดอายุ → เรียก resolve ใหม่ได้เสมอ",
    ],
  };
}

export async function resolve(input) {
  // รับ URL เต็ม (หน้าเกม หรือหน้าดาวน์โหลด) หรือ slug หน้าดาวน์โหลด เช่น rain-world-10023
  let v = String(input || "").trim();
  if (!v) throw new Error("ต้องระบุ url= หรือ slug= ของ nswpedia");
  if (!v.startsWith("http")) {
    if (!/^[a-z0-9-]+-\d+$/.test(v)) {
      throw new Error("slug ต้องเป็นรูปแบบหน้าดาวน์โหลด เช่น rain-world-10023 (ดู url จาก /api/lookup หรือ /api/games ก่อน)");
    }
    v = `${NP_BASE}/download/${v}`;
  }
  if (!isNswUrl(v)) throw new Error("รองรับเฉพาะ URL ของ nswpedia.com");
  const path = new URL(v).pathname.replace(/\/+$/, "");
  const hit = cacheGet(["resolve", path]);
  if (hit !== undefined) return hit;
  let data;
  if (/^\/download\/[a-z0-9-]+-\d+$/.test(path)) {
    data = await buildDownloadPage(NP_BASE + path, "");
  } else {
    const page = await fetchPage(v);
    if (!page.download_page) {
      throw new Error("ไม่พบลิงก์หน้าดาวน์โหลดในหน้านี้ (อาจเป็นหน้ารวม — ใช้ /api/games?source=nswpedia แทน)");
    }
    data = await buildDownloadPage(page.download_page, page.url);
    if (page.title && (!data.title || /^nswpedia/i.test(data.title))) data.title = page.title;
    if (!data.image && page.image) data.image = page.image;
  }
  cacheSet(["resolve", path], data);
  return data;
}
