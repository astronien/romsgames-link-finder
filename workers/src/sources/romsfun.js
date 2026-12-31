// sources/romsfun.js — adapter สำหรับ romsfun.com (ROM ย้อนยุค 66 เครื่อง: GBA/NES/SNES/PS1/...)
// โครงสร้างที่แกะจากการโพรบจริง (28 ธ.ค. 2026):
//   catalog:       /roms/                    → การ์ดเครื่อง: a[href=/roms/<slug>/] + img[alt=ชื่อ] + "<n> ROM"
//   listing:       /roms/<console>[/page/<n>] → การ์ด rf-mini: thumb-anchor (มี title=) + h3.rf-mini-title
//                                             + rf-mini-ft (ยอดโหลด, ขนาด) + data-tip="Type: …"
//   search:        /?s=<q>                   → แถว rf-li: h3.rf-li-title + rf-li-th img + rf-li-con (data-tip เครื่อง)
//                                             คืน 10 ผลลัพธ์แรก (เว็บไม่มี pagination หน้าค้นหา) — มี "Found N results"
//   หน้าเกม:      /roms/<console>/<game>.html → og:title/og:image + ปุ่มชี้ /download/<slug>-<postId>
//   หน้าดาวน์โหลด: /download/<slug>-<postId>  → ตาราง "Normal download links": /download/<slug>-<id>/<fileNo>
//                                             + ชื่อไฟล์ / Type / ขนาด (คอลัมน์ตามลำดับ)
//   ลิงก์จริง:    ไม่ต้องเปิดหน้าต่อไฟล์ — POST wp-admin/admin-ajax.php action=k_get_download โดยตั้ง
//                  Referer = /download/<slug>-<id>/<fileNo> (server ใช้ Referer ระบุไฟล์, ไม่ใช้ cookie)
//                  ได้ ticket {ticket, wait} → รอ wait วินาที → POST ซ้ำพร้อม ticket ได้ download_url ตรง
//                  (ลิงก์เซ็น ?e=<unix>&s=<sig> อายุ ~24 ชม. จาก statics.romsfun.com / sto.romsfast.com)
//
// โมเดลการโหลด: resolve คืนลิงก์ CDN ตรงต่อไฟล์ — โฮสต์ไม่บังคับ Referer และรองรับ Range (206)
// จึงโหลดเองได้ หรือผ่าน /api/download?source=romsfun (สตรีมต่อเนื่อง) ก็ได้

import { httpGetText, cachedText, kvGetJson, htmlUnescape, UpstreamHTTPError } from "../core.js";

export let RF_BASE = "https://romsfun.com";
export function setRfBase(url) { RF_BASE = String(url).replace(/\/+$/, ""); }   // [test-only]

// โฮสต์ไฟล์ที่ลิงก์เซ็นชี้มา (router ใช้กรองก่อนเปิดพร็อกซี) — ขึ้นต้น "." = suffix match
export let RF_FILE_HOSTS = [".romsfun.com", ".romsfast.com"];
export function setRfFileHosts(hosts) { RF_FILE_HOSTS = hosts; }   // [test-only]
export function isRfFileUrl(url) {
  try {
    const h = new URL(url).hostname;
    return h.endsWith(".romsfun.com") || h.endsWith(".romsfast.com");
  } catch { return false; }
}

const RF_DELAY_MS = 300;   // หน่วงต่อเว็บต้นทาง (นับแยกจาก romsgames/nswpedia)
const CACHE_TTL = 900;     // วินาที — เท่า core.js
const _cache = new Map();
let _lastHit = 0;

function cacheGet(k) {
  const h = _cache.get(JSON.stringify(k));
  return h && Date.now() - h.t < CACHE_TTL * 1000 ? h.v : undefined;
}
function cacheSet(k, v) { _cache.set(JSON.stringify(k), { t: Date.now(), v }); }
async function throttle() {
  const w = RF_DELAY_MS - (Date.now() - _lastHit);
  if (w > 0) await new Promise((r) => setTimeout(r, w));
  _lastHit = Date.now();
}
async function getText(url) {
  const cached = await cachedText(url);   // เจอใน cache datacenter → ใช้เลย ไม่ throttle
  if (cached !== undefined) return cached;
  await throttle();
  try {
    return await httpGetText(url);
  } catch (e) {
    // 403 จาก romsfun มักเป็น Cloudflare challenge ต่อ TLS fingerprint ของ runtime ที่ยิงเข้าไป
    if (e instanceof UpstreamHTTPError && e.status === 403) {
      throw new Error(`romsfun.com ปฏิเสธการเข้าถึง (Cloudflare 403 — โดน challenge ที่ runtime นี้ `
        + `ตรวจด้วย curl จากเครื่องอื่น หรือรอ/เปลี่ยนจุด deploy)`);
    }
    throw e;
  }
}

export function isRomsfunUrl(url) {
  try {
    const h = new URL(url).hostname;
    const base = new URL(RF_BASE).hostname;
    return h === base || h.endsWith("." + base);
  } catch { return false; }
}

// ---------------------------------------------------------------- parsers
// ลิงก์เกมรูปเดียว: /roms/<console>/<game>.html (ใช้ได้ทั้งหน้า listing, ผลค้นหา, หน้าเกม)
// inner ยาวถึง 900 — anchor รูปที่ <img> มี srcset/attr เยอะจนเกิน 400 เคยถูกตัดทั้ง anchor หลุดไป
const RE_GAME_ANCHOR =
  /<a\s+href=["'](?:https?:\/\/romsfun\.com)?\/roms\/([a-z0-9-]+)\/([a-z0-9-]+)\.html["']([^>]*)>([\s\S]{0,900}?)<\/a>/gi;
const RE_CONSOLE_CARD =
  /<a\s+href=["'](?:https?:\/\/romsfun\.com)?\/roms\/([a-z0-9-]+)\/["'][^>]*>([\s\S]{0,2600}?)<\/a>/gi;
const RE_IMG_SRC = /<img[^>]+src="([^"]+)"/;
const RE_IMG_TAG_ANY = /<img[^>]*>/gi;
const RE_TITLE_ATTR = /\stitle="([^"]+)"/;
const RE_TYPE_TIP = /data-tip="Type:\s*([^"—]+?)(?:\s*[—-]\s*all consoles)?\s*"/;
const RE_PAGE_LINKS = /\/roms\/[a-z0-9-]+\/page\/(\d+)/g;
const RE_DL_LINK = /<a\s[^>]*?href=["'](?:https?:\/\/romsfun\.com)?\/download\/([a-z0-9-]+-\d+)\/?["']/i;
const RE_DL_ROW =
  /<a\s[^>]*?href=["'](?:https?:\/\/romsfun\.com)?\/download\/([a-z0-9-]+-\d+)\/(\d+)["'][^>]*>([\s\S]{0,600}?)<\/a>\s*<\/td>\s*<td[^>]*>\s*([\s\S]{0,200}?)\s*<\/td>\s*<td[^>]*>\s*([\s\S]{0,200}?)\s*<\/td>/gi;
const RE_OG_TITLE = /property="og:title" content="([^"]+)"/i;
const RE_OG_IMAGE = /property="og:image" content="([^"]+)"/i;
const RE_H1 = /<h1[^>]*>([\s\S]{0,200}?)<\/h1>/i;
const RE_DATA_POST = /data-post="(\d+)"/;
const RE_WP_JSON_ROM = /wp-json\/wp\/v2\/rom\/(\d+)/;
const RE_TOTAL_RESULTS = /Found\s+([\d,]+)\s+results/i;

function stripTags(s) { return htmlUnescape(String(s).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim(); }

// URL รูปจริงจากแท็ก <img> — รองรับ lazy-load: ถ้า src เป็น data: URI (placeholder) ให้ใช้ data-src* แทน
// (ถ้าต้นทาง lazy-load โดยให้ src เป็นรูป placeholder ตัวเดียวกันทั้งหน้า ทุกการ์ดจะได้ปกซ้ำกันหมด)
function imgSrcFromTag(tag) {
  const grab = (attr) => {
    const m = new RegExp("\\s" + attr + "=[\"']([^\"']+)[\"']", "i").exec(tag);
    return m && m[1] && !/^data:/i.test(m[1].trim()) ? m[1].trim() : "";
  };
  return grab("data-src") || grab("data-lazy-src") || grab("data-original") || grab("src");
}

// รูปปกแรกที่ใช้ได้จาก inner ของ anchor — anchor ห่อรูปของเกมนั้นเอง จึงไม่มีทางข้ามไปการ์ดอื่น
function pickThumb(inner) {
  for (const t of inner.matchAll(RE_IMG_TAG_ANY)) {
    const u = imgSrcFromTag(t[0]);
    if (u) return u;
  }
  return "";
}

// การ์ดเกมจากหน้า listing (rf-mini) / ผลค้นหา (rf-li) — ทั้งสองแบบมี anchor ชี้ .html หลายตัว
// ต่อ URL เดียว: ใช้ anchor ที่มี <h3> เป็นตัวตั้ง (title) แล้วอ่าน thumb/type/ขนาด/ยอดโหลดจากรอบ ๆ
export function parseRfCards(html) {
  const order = [];
  const byPath = new Map();
  for (const m of html.matchAll(RE_GAME_ANCHOR)) {
    const console_ = m[1], game = m[2];
    const path = `${console_}/${game}`;
    let rec = byPath.get(path);
    if (!rec) {
      rec = { console: console_, game, title: "", thumb: "", type: "", size: "", downloads: "" };
      byPath.set(path, rec);
      order.push(rec);
    }
    // 2 แบบ anchor ต่อ URL: (1) thumb-anchor — inner มี <img> (title อยู่ใน title=/alt)
    //                   (2) title-anchor — inner เป็นข้อความล้วน (h3/rf-li-title ครอบอยู่ข้างนอก)
    const img = pickThumb(m[4]);
    if (img) {
      if (!rec.thumb) rec.thumb = htmlUnescape(img);
      if (!rec.title) {
        const ta = RE_TITLE_ATTR.exec(m[3]);
        const alt = /alt="([^"]+)"/.exec(m[4]);
        rec.title = htmlUnescape((ta && ta[1]) || (alt && alt[1]) || "").trim();
      }
    } else if (!rec.title) {
      rec.title = stripTags(m[4]);
    }
    if (!rec.type) {
      const back = html.slice(Math.max(0, m.index - 300), m.index);
      const fwd = html.slice(m.index + m[0].length, m.index + m[0].length + 900);
      const tip = RE_TYPE_TIP.exec(fwd) || RE_TYPE_TIP.exec(back);
      if (tip) rec.type = tip[1].trim();
    }
    if (!rec.size || !rec.downloads) {
      // ขนาด window ใหญ่พอสำหรับ SVG icon จริง (path ยาวหลายร้อยตัวอักษร)
      const fwd = html.slice(m.index + m[0].length, m.index + m[0].length + 2800);
      const ft = /class="rf-mini-ft"([\s\S]{0,2600}?)<\/div>/.exec(fwd)
        || /class="rf-li-stats([\s\S]{0,1400}?)<\/div>/.exec(fwd);
      if (ft) {
        const text = stripTags(ft[0]);                      // เช่น "1,725 1.06 MB" หรือ "2,415 489.47 K"
        // เว็บแสดงขนาดย่อได้ทั้ง "MB" และ "M"/"K"/"G" (ไม่มี B) — รับทั้งสองแบบ
        const sm = /([\d.]+\s*[KMG]B?)\b/i.exec(text);
        if (sm && !rec.size) rec.size = sm[1].replace(/\s+/g, "").toUpperCase();
        if (!rec.downloads) {
          const nums = text.replace(/[\d.]+\s*[KMG]B?\b/ig, " ").match(/\d[\d,]*/);
          if (nums) rec.downloads = parseInt(nums[0].replace(/,/g, ""), 10);
        }
      }
    }
  }
  return order.map((r) => ({
    slug: `${r.console}/${r.game}`,
    url: `${RF_BASE}/roms/${r.console}/${r.game}.html`,
    title: r.title || r.game.replace(/-/g, " "),
    thumb: r.thumb,
    console: r.console,
    type: r.type,
    size: r.size,
    downloads: r.downloads ? parseInt(r.downloads, 10) : null,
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

// ---------------------------------------------------------------- catalog / listing / search
// key ของแคช KV — warm.js ใช้เรียบ key จาก args ชุดเดียวกับตอนอ่าน จึงตรงกันเสมอ
export const kvKeyConsoles = () => "rf:catalog";
export const kvKeyGames = ({ console = "", page = 1 } = {}) =>
  "rf:games:" + `/roms/${console}/${page > 1 ? `page/${page}/` : ""}`;
export const kvKeySearch = (q) => "rf:search:" + String(q || "").toLowerCase();
export const kvKeyPage = (url) => "rf:page:" + new URL(url).pathname.replace(/\/+$/, "");

export async function fetchGenres() {
  const hit = cacheGet(["genres"]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeyConsoles());   // แคชระดับโลก — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(["genres"], warm); return warm; }
  const html = await getText(RF_BASE + "/roms/");
  const consoles = [];
  const seen = new Set();
  for (const m of html.matchAll(RE_CONSOLE_CARD)) {
    const slug = m[1];
    if (slug === "feed" || seen.has(slug)) continue;
    const block = m[2];
    if (!/<img/.test(block)) continue;               // ลิงก์ธรรมดาไม่ใช่การ์ด
    const cnt = />([\d,]+)\s*ROM\b/.exec(block);
    const img = RE_IMG_SRC.exec(block);
    const alt = /alt="([^"]+)"/.exec(block);
    const nameDiv = /class="font-bold[^"]*">\s*([^<]+?)\s*<\/div>/.exec(block);
    seen.add(slug);
    consoles.push({
      slug,
      url: `${RF_BASE}/roms/${slug}/`,
      name: htmlUnescape((alt && alt[1]) || (nameDiv && nameDiv[1]) || slug).trim(),
      count: cnt ? parseInt(cnt[1].replace(/,/g, ""), 10) : null,
      icon: img ? htmlUnescape(img[1]) : "",
    });
  }
  const data = { mode: "catalog", source: "romsfun", consoles };
  cacheSet(["genres"], data);
  return data;
}

export async function fetchGames({ console = "", page = 1 } = {}) {
  page = Math.max(1, Math.min(parseInt(page, 10) || 1, 500));
  const path = `/roms/${console}/${page > 1 ? `page/${page}/` : ""}`;
  const hit = cacheGet(["games", path]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeyGames({ console, page }));   // แคชระดับโลก (อุ่นโดย Cron)
  if (warm !== undefined) { cacheSet(["games", path], warm); return warm; }
  const url = RF_BASE + path;
  const html = await getText(url);
  const data = {
    mode: "listing", source: "romsfun", url,
    games: parseRfCards(html),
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
  const url = RF_BASE + "/?s=" + encodeURIComponent(q);
  const html = await getText(url);
  const tm = RE_TOTAL_RESULTS.exec(html);
  const data = {
    mode: "listing", source: "romsfun", url,
    games: parseRfCards(html),
    total: tm ? parseInt(tm[1].replace(/,/g, ""), 10) : null,
    page: 1, pages: [], prev: null, next: null,
    notes: ["romsfun คืน 10 ผลลัพธ์แรกต่อคำค้น (เว็บต้นทางไม่มีหน้าแบ่งของผลค้นหา)"],
  };
  cacheSet(key, data);
  return data;
}

// ---------------------------------------------------------------- หน้าเกม / หน้าดาวน์โหลด
export async function fetchPage(url) {
  if (!isRomsfunUrl(url)) throw new Error("รองรับเฉพาะ URL ของ romsfun.com");
  const hit = cacheGet(["page", url]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeyPage(url));   // แคชระดับโลก — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(["page", url], warm); return warm; }
  const html = await getText(url);
  const dlM = RE_DL_LINK.exec(html);
  const tM = RE_OG_TITLE.exec(html);
  const iM = RE_OG_IMAGE.exec(html);
  let title = tM ? htmlUnescape(tM[1]).trim() : "";
  let consoleName = "";
  // og:title รูปแบบ "<ชื่อเกม> ROM - <ชื่อเครื่อง>" — ตัดจากท้ายเพื่อรองรับชื่อเกมที่มี " - " ข้างใน
  const mT = /^(.*?)\s+ROM\s+-\s+(.+)$/.exec(title);
  if (mT) {
    title = mT[1];
    consoleName = mT[2].trim();
  } else {
    title = title.replace(/\s+ROM$/i, "").trim();
    if (!title) { const h1 = RE_H1.exec(html); if (h1) title = stripTags(h1[1]); }
  }
  if (!title) { const h1 = RE_H1.exec(html); if (h1) title = stripTags(h1[1]); }
  const post = RE_DATA_POST.exec(html) || RE_WP_JSON_ROM.exec(html);
  const conM = /class="rf-li-con"[^>]*data-tip="([^"]+)"/.exec(html)
    || /href=["'](?:https?:\/\/romsfun\.com)?\/emulators\/([a-z0-9-]+)["']/.exec(html);
  const data = {
    mode: "game", source: "romsfun", url,
    title,
    image: iM ? htmlUnescape(iM[1]) : "",
    console: consoleName || "",
    console_slug: conM ? conM[1] : "",
    post_id: post ? parseInt(post[1], 10) : null,
    download_page: dlM ? `${RF_BASE}/download/${dlM[1]}` : "",
  };
  cacheSet(["page", url], data);
  return data;
}

// ---------------------------------------------------------------- ticket → ลิงก์ CDN ตรง
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function postForm(referer, body) {
  await throttle();
  let resp;
  try {
    resp = await fetch(RF_BASE + "/wp-admin/admin-ajax.php", {
      method: "POST",
      headers: {
        "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
          + "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"),
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "Referer": referer,
        "X-Requested-With": "XMLHttpRequest",
        "Accept": "*/*",
      },
      body,
    });
  } catch (e) {
    throw new TypeError(`ติดต่อ romsfun ไม่สำเร็จ: ${e.message}`);
  }
  if (!resp.ok) throw new UpstreamHTTPError(resp.status, RF_BASE + "/wp-admin/admin-ajax.php");
  try { return await resp.json(); } catch { return null; }
}

async function tradeTicket(row, ticketRes, tries = 0) {
  const base = { name: row.name, size: row.size, type: row.type, path: RF_BASE + row.path };
  if (!(ticketRes && ticketRes.success && ticketRes.data && ticketRes.data.ticket)) {
    const d = (ticketRes && ticketRes.data) || {};
    return { ...base, direct: false, url: base.path, reason: d.message || d.code || "รับ ticket ไม่สำเร็จ" };
  }
  const r = await postForm(base.path, "action=k_get_download&ticket=" + encodeURIComponent(ticketRes.data.ticket));
  if (r && r.success && r.data && r.data.download_url) {
    let host = "";
    try { host = new URL(r.data.download_url).hostname; } catch { /* ลิงก์ไม่ parse ได้ */ }
    return { ...base, direct: true, url: r.data.download_url, host: host || "romsfun" };
  }
  const d = (r && r.data) || {};
  if (d.code === "too_early" && tries < 2) {
    await sleep(Math.max(1, d.wait_left || 1) * 1000);
    return tradeTicket(row, ticketRes, tries + 1);
  }
  return { ...base, direct: false, url: base.path, reason: d.message || d.code || "เว็บไม่ส่ง download_url" };
}

async function resolveFiles(rows, limit) {
  const chosen = rows.slice(0, limit);
  // ขอ ticket ของทุกไฟล์พร้อมกัน — Referer ต่อไฟล์คือตัวระบุว่าเอาไฟล์ไหน
  const tickets = await Promise.all(chosen.map((r) =>
    postForm(RF_BASE + r.path, "action=k_get_download").catch(() => null)));
  const waitMs = Math.max(0, ...tickets.map((t) => ((t && t.data && t.data.wait) || 0) * 1000)) + 300;
  await sleep(waitMs);
  const files = await Promise.all(chosen.map((r, i) => tradeTicket(r, tickets[i])));
  return files;
}

async function buildDownloadPage(dlPath, gameUrl, limit) {
  const dlUrl = RF_BASE + dlPath;
  const hit = cacheGet(["dlpage", dlPath, limit]);
  if (hit !== undefined) return hit;
  const html = await getText(dlUrl);
  const rows = [];
  for (const m of html.matchAll(RE_DL_ROW)) {
    rows.push({
      path: `/download/${m[1]}/${m[2]}`,
      name: stripTags(m[3]),
      type: stripTags(m[4]),
      size: stripTags(m[5]),
    });
  }
  if (!rows.length) {
    throw new Error("หน้าดาวน์โหลดนี้ไม่มีรายการไฟล์ (อาจเป็นไฟล์สำหรับสมาชิกเท่านั้นหรือถูกลบไปแล้ว)");
  }
  const files = await resolveFiles(rows, limit);
  // หัวข้อ h1 ของหน้าดาวน์โหลดระบุชัด "Download <ชื่อ> rom" — og:title ของหน้านี้เป็นชื่อเว็บ generic
  let title = "";
  const h1dl = /<h1[^>]*>\s*Download\s+([\s\S]{0,200}?)\s+rom\s*<\/h1>/i.exec(html);
  if (h1dl) {
    title = stripTags(h1dl[1]);
  } else {
    const tM = RE_OG_TITLE.exec(html) || RE_H1.exec(html);
    title = stripTags(tM ? tM[1] : "");
    const hm = /^\s*Download\s+(.*?)\s+rom\s*$/i.exec(title);
    if (hm) title = hm[1];
  }
  const iM = RE_OG_IMAGE.exec(html);
  const anyDirect = files.some((f) => f.direct);
  const data = {
    mode: "game", source: "romsfun",
    url: gameUrl || dlUrl, download_page: dlUrl,
    title, image: iM ? htmlUnescape(iM[1]) : "",
    host: "romsfun CDN",
    files,
    notes: [
      "ลิงก์เซ็นจาก CDN ของ romsfun (statics.romsfun.com / sto.romsfast.com) อายุราว 24 ชั่วโมง — หมดอายุ resolve ใหม่ได้เสมอ",
      "โหลดเปิดตรงได้เลย หรือผ่าน /api/download?source=romsfun&u=<ลิงก์> (พร็อกซีสตรีม + รองรับ Range)",
      "ไฟล์ที่ direct:false ต้องเป็นสมาชิกของเว็บต้นทางถึงจะได้ลิงก์ (เปิด path บนเว็บเพื่อดู)",
    ],
    ...(anyDirect ? {} : { warning: "ไม่มีไฟล์ใดได้ลิงก์ตรงเลย — ทุกไฟล์อาจจำกัดไว้เฉพาะสมาชิก หรือเว็บจำกัดอัตราขอ (ลองใหม่ภายหลัง)" }),
  };
  cacheSet(["dlpage", dlPath, limit], data);
  return data;
}

export async function resolve(input, { limit = 10 } = {}) {
  // รับ URL เต็ม (หน้าเกม .html หรือหน้า /download/<slug>-<id>) หรือ slug หน้าดาวน์โหลด เช่น zoids-saga-34547
  let v = String(input || "").trim();
  if (!v) throw new Error("ต้องระบุ url= หรือ slug= ของ romsfun");
  if (!v.startsWith("http")) {
    if (!/^[a-z0-9-]+-\d+$/.test(v)) {
      throw new Error("slug ต้องเป็นรูปแบบหน้าดาวน์โหลด เช่น zoids-saga-34547 (ดู download_page จาก /api/lookup ก่อน)");
    }
    v = `${RF_BASE}/download/${v}`;
  }
  if (!isRomsfunUrl(v)) throw new Error("รองรับเฉพาะ URL ของ romsfun.com");
  const lim = Math.max(1, Math.min(parseInt(limit, 10) || 10, 15));
  const path = new URL(v).pathname.replace(/\/+$/, "");
  const hit = cacheGet(["resolve", path, lim]);
  if (hit !== undefined) return hit;
  let data;
  // ตัดรูปแบบโดยไม่ผูกตำแหน่งเริ่มต้น (RF_BASE อาจมีคำนำหน้า path ใน test เช่น /rf/download/...)
  const dlM = /(?:^|\/)download\/([a-z0-9-]+-\d+)$/.exec(path);
  if (dlM) {
    data = await buildDownloadPage(`/download/${dlM[1]}`, "", lim);
  } else {
    // หน้าเกม (.html) หรือหน้าอื่นที่มีลิงก์หน้าดาวน์โหลด — ให้ fetchPage หา download_page ให้
    const page = await fetchPage(v);
    if (!page.download_page) {
      throw new Error("ไม่พบลิงก์หน้าดาวน์โหลดในหน้านี้ (อาจเป็นหน้ารวม — ใช้ /api/games?source=romsfun แทน)");
    }
    const dlPathRaw = new URL(page.download_page).pathname;
    // normalize เหลือ "/download/<slug>-<id>" (pathname อาจมีคำนำหน้าของ RF_BASE เช่น /rf/download/...)
    const dm = /(?:^|\/)(download\/[a-z0-9-]+-\d+)$/.exec(dlPathRaw);
    data = await buildDownloadPage(dm ? "/" + dm[1] : dlPathRaw, page.url, lim);
    data.url = page.url;
    if (page.title) data.title = page.title;
    if (!data.image && page.image) data.image = page.image;
    if (page.console) data.console = page.console;
    if (page.post_id) data.post_id = page.post_id;
  }
  cacheSet(["resolve", path, lim], data);
  return data;
}
