// core.js — port ของ api/core.py สำหรับ Cloudflare Workers (JavaScript ES modules)
// โมดูล logic กลางของ ROM Catalog API: fetch + parse + resolve ลิงก์ดาวน์โหลด
//
// กลไกสำคัญ (เหมือนต้นฉบับ Python):
//   - ลิงก์ไฟล์จริงได้จากการ POST ไปที่ {หน้าเกม}/?download (body: mediaId=...)
//   - เซิร์ฟเวอร์ไฟล์ของเว็บต้นทางบังคับว่า request ต้องมี header Referer
//     open_file_stream() จึงแนบ Referer ให้เสมอ (คำขอหน้าเว็บ/ค้นหา/ขอลิงก์ก็แนบให้ด้วย
//     เพื่อให้ทราฟฟิกสมจริงเหมือนเปิดเว็บในเบราว์เซอร์ปกติ)
//   - cache ผล 15 นาที 3 ชั้น: Map ระดับ isolate + Cache API ระดับ datacenter (อยู่ข้าม isolate
//     เปิดซ้ำ/เปลี่ยนหน้าจึงเร็วขึ้นมาก ไม่ต้องยิงเว็บต้นทางใหม่ทุกครั้ง) + KV ระดับโลก
//     (อุ่นเครื่องล่วงหน้าด้วย Cron — เปิดมาเจอรายการพร้อมเสมอ) + หน่วง 300ms/คำขอ เพื่อความสุภาพต่อเว็บต้นทาง
//
// ข้อดีบน Workers: การส่ง response.body ต่อจาก fetch ของ upstream เป็น streaming
// แท้ ๆ (ไม่ buffer ทั้งไฟล์) และไม่มี maxDuration ตัดสายกลางทางแบบ serverless

export const UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
  + "(KHTML, like Gecko) Chrome/124.0 Safari/537.36");
export const POLITE_DELAY_MS = 300;   // หน่วงก่อนยิงคำขอไปเว็บต้นทางแต่ละครั้ง
export const CACHE_TTL = 900;         // วินาทีที่จำผลหน้า/ลิงก์ไว้

// BASE ให้เป็น export let เพื่อรองรับการ override ใน test เท่านั้น
// (production ไม่มีใครเรียก setBase — ค่าเดิมคือเว็บจริงตลอด)
export let BASE = "https://www.romsgames.net";
export function setBase(url) { BASE = url; }           // [test-only]
export let ALLOWED_FILE_HOSTS = ["static.romsgames.net", "www.romsgames.net"];
export let _allowHttp = false;
export function setAllowedHosts(hosts, opts = {}) {    // [test-only]
  ALLOWED_FILE_HOSTS = hosts;
  _allowHttp = Boolean(opts.allowHttp);
}

// ---------------------------------------------------------------- ตัดโดเมนออกจาก URL หน้าเว็บ
// response ของ API อ้างหน้าเกม/หมวดแบบ path (เช่น "/<slug>/") ไม่แสดงโดเมนต้นทางใน JSON เลย
// ฝั่งผู้ใช้เรียกกลับได้ด้วย resolve?url=/slug/ หรือ slug=<slug> (URL เต็มก็ยังใช้ได้เหมือนเดิม)
export function relUrl(url) {
  try {
    const u = new URL(url);
    const baseHost = new URL(BASE).hostname;
    if (u.hostname === baseHost || u.hostname.endsWith("." + baseHost)) {
      return (u.pathname || "/") + (u.search || "");
    }
  } catch { /* ไม่ใช่ URL ของเว็บต้นทาง → คืนค่าเดิม */ }
  return url;
}

// ---------------------------------------------------------------- ข้อผิดพลาด
export class UpstreamHTTPError extends Error {
  constructor(status, url) {
    super(`HTTP ${status} จาก ${url}`);
    this.name = "UpstreamHTTPError";
    this.status = status;
    this.url = url;
  }
}

export class InvalidFileLinkError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidFileLinkError";
  }
}

// ---------------------------------------------------------------- cache + throttle
const _cache = new Map();
let _lastHit = 0;

function cacheGet(key) {
  const hit = _cache.get(JSON.stringify(key));
  if (hit && Date.now() - hit.t < CACHE_TTL * 1000) return hit.v;
  return undefined;
}

function cacheSet(key, value) {
  _cache.set(JSON.stringify(key), { t: Date.now(), v: value });
}

async function throttle() {
  const wait = POLITE_DELAY_MS - (Date.now() - _lastHit);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  _lastHit = Date.now();
}

// ---------------------------------------------------------------- cache ข้าม isolate (Cache API ของ Cloudflare)
// เดิม cache มีแค่ Map ระดับ isolate — พอ isolate ถูกรีไซเคิล (ผู้ใช้ใหม่/colo ใหม่/หลับไปนิด)
// ต้องยิงเว็บต้นทางใหม่เสมอ ทำให้กว่ารายการเกมจะแสดงต้องรอทริป upstream ทุกครั้ง
// ชั้นนี้เก็บต่อ datacenter แชร์กันทุก isolate TTL เท่า CACHE_TTL — เจอใน cache = ตอบทันที
// ไม่ throttle เพราะไม่ได้ยิงเว็บต้นทาง (โค้ดแหล่งอื่น nswpedia/romsfun ใช้ชุดนี้ร่วมกัน)
const cacheable = (text, type) => new Response(text, {
  headers: {
    "Content-Type": type,
    "Cache-Control": "public, max-age=" + CACHE_TTL,   // ให้ cache หมดอายุตาม TTL เดียวกัน
  },
});

export async function cachedText(url) {
  // คืนข้อความถ้ามีใน cache datacenter / undefined ถ้าไม่มี (ต้องยิง upstream)
  try {
    const hit = await caches.default.match(url);
    if (hit) return await hit.text();
  } catch { /* runtime ไม่มี Cache API → ถือว่า miss ธรรมดา */ }
  return undefined;
}

export async function cachedJson(url) {
  try {
    const hit = await caches.default.match(url);
    if (hit) return await hit.json();
  } catch { /* ไม่ใช่ JSON หรือไม่มี Cache API → miss */ }
  return undefined;
}

export async function cachePutText(url, text, type = "text/html; charset=utf-8") {
  try { await caches.default.put(url, cacheable(text, type)); }
  catch { /* ใส่ cache ไม่ได้ในบาง runtime → ยังมี Map ระดับ isolate ค้ำอยู่ */ }
}

export async function cachePutJson(url, obj) {
  try { await caches.default.put(url, cacheable(JSON.stringify(obj), "application/json")); }
  catch { /* ข้ามเหมือนกัน */ }
}

// ---------------------------------------------------------------- cache ระดับโลก (KV) — อุ่นเครื่องล่วงหน้าด้วย Cron
// ชั้นที่ 3 ของแคช: Cache API อยู่เฉพาะ datacenter (colo) ที่คำขอวิ่งเข้า — คนละ colo = คลังแคช
// ชั้นนี้เก็บ "ผลที่แกะแล้ว" (JSON ของหน้าลิสต์/catalog) ลง KV binding CONFIG_KV ตัวเดียวกับ dlstore
// (key ขึ้นต้นด้วย KV_PREFIX ไม่ชนกับ key "dl:" ของลิงก์ดาวน์โหลด) — KV เห็นทั่วโลกทุก colo ใน ~10-50ms
// อ่าน: request ที่พลาด Map จะลอง KV ก่อนยิง upstream — เจอ = ตอบทันที ไม่ต้องไปเว็บต้นทาง ไม่โดนหน่วง
// เขียน: ทำเฉพาะตอน warmAll() ใน warm.js (Cron) เท่านั้น และ kvPutJson จะ "เทียบค่าเดิมก่อนเขียนเสมอ"
//        — เขียนเฉพาะวันที่เนื้อหาเปลี่ยนจริง (โควตาเขียนฟรี 1,000/วันทั้งบัญชี แต่อ่านได้ 100,000/วัน
// จึงใช้ "อ่าน 1 ครั้งแทนการเขียน" ทุกครั้งที่ทำได้ — การเขียนของระบบอุ่นแคชลดลงมากกว่า 10 เท่า)
let _kv = null;
export function setKvStore(kv) { _kv = kv && typeof kv.get === "function" ? kv : null; }

export const KV_TTL = 604800;  // วินาที (7 วัน) — ตั้งแต่ทำ "เขียนเมื่อข้อมูลเปลี่ยน" (ดู kvPutJson) TTL ไม่ได้
// กำหนดความสดของข้อมูลอีกต่อไป: cron ยิงตรวจกับต้นทางทุกรอบแล้ว เขียนใหม่เฉพาะวันที่เนื้อหาเปลี่ยนจริง
// TTL ยาวจึงทำหน้าที่เป็นตัวเก็บขยะเท่านั้น — key ของหมวดที่ถอดออกจากระบบจะหายไปเองใน 7 วัน
// (export เพื่อให้ warmstatus.js คำนวณ "เวลาที่เขียนล่าสุด" จาก expiration ของ key ได้ตรงกันเสมอ)

// prefix ของ key แคชอุ่น — warmstatus.js import ค่านี้ไป list ด้วย ต้องตรงกันเสมอ
// v2 (1 ม.ค. 2027): bump จาก "warm:" เพื่อเพิกถอนแคชชุดเก่าที่แกะภาพปกผิด (ปกซ้ำ/ปกไม่ตรงชื่อเกม)
// ทันทีหลัง deploy — ข้อมูลเก่าถูกทิ้งให้หมดอายุเอง (ไม่ใช้โควตาเขียน) ระบบอุ่นใหม่ด้วย parser ตัวใหม่
// ภายในรอบ cron (hot ≤1 ชม. · sweep ครบทุกหมวด ~12 ชม.) ช่วงว่าง API จะยิงหน้าจริงเอง ข้อมูลถูกต้องเสมอ
// (ครั้งต่อไปที่ต้องการ invalidates ทั้งชุด ให้เปลี่ยน v2 → v3)
export const KV_PREFIX = "warm2:";

export async function kvGetJson(key) {
  if (!_kv) return undefined;
  try {
    const raw = await _kv.get(KV_PREFIX + key);
    return raw ? JSON.parse(raw) : undefined;
  } catch { /* KV ขัดข้อง → ถือว่า miss ใช้ชั้นเดิมต่อ */ }
  return undefined;
}

// เขียนแบบประหยัดโควตา (1 ม.ค. 2027 — แก้อาการโดนแจ้งว่า "ใช้โควตา KV ฟรีเกิน 50% ของวัน"):
// ก่อน put ทุกครั้งจะ getWithMetadata ค่าเดิมมาเทียบ (1 read op — โควตาอ่าน 100,000/วัน เหลือเฟือ)
//   • เนื้อหาเหมือนเดิมเป๊ะ + TTL คงเหลือ > KV_REFRESH_AHEAD → ข้าม ไม่เขียน (เสียแค่ 1 read)
//   • เนื้อหาเหมือนเดิมแต่ TTL ใกล้หมด → เขียนทับเพื่อ keep-alive (กัน key ตายกลางคัน)
//   • เนื้อหาต่างจากเดิม → เขียนทับตามปกติ (TTL เริ่มนับใหม่)
// ผล: ระบบอุ่นแคชที่เดิมเขียน ~700 ครั้ง/วันทุกรอบ cron เหลือเขียนเฉพาะวันที่ข้อมูลต้นทางเปลี่ยนจริง
//      (~50-90 ครั้ง/วัน) — หมายเหตุ: เทียบเป็น string ทั้งก้อน ไม่ต้อง hash/parse ใด ๆ แม่นยำ 100%
export const KV_REFRESH_AHEAD = 172800;   // วินาที (48 ชม.) — เหลือน้อยกว่านี้แม้เนื้อหาเดิมก็เขียนทับ

export async function kvPutJson(key, obj) {
  if (!_kv || obj === undefined || obj === null) return false;
  try {
    const value = JSON.stringify(obj);
    const cur = await _kv.getWithMetadata(KV_PREFIX + key);
    if (cur && cur.value === value && cur.metadata && cur.metadata.expiration) {
      const remain = cur.metadata.expiration - Math.floor(Date.now() / 1000);
      if (remain > KV_REFRESH_AHEAD) return false;   // ข้อมูลเดิม + TTL ยังยาว → ไม่เสียโควตาเขียน
    }
    await _kv.put(KV_PREFIX + key, value, { expirationTtl: KV_TTL });
    return true;
  } catch { /* เกินโควตา/เขียนไม่ได้ → ข้าม ยังมีแคช Map + Cache API ค้ำอยู่ */ }
  return false;
}

// key ของแคช KV ฝั่ง romsgames — warm.js เรียบ key จาก args ชุดเดียวกับตอนอ่าน จึงตรงกันเสมอ
export const kvKeyConsoles = () => "rg:catalog";
export const kvKeyPage = (url) => "rg:page:" + relUrl(url);
export const kvKeySearch = (q) => "rg:search:" + String(q || "").toLowerCase();

// อ่านแบบรวมศูนย์สำหรับหน้า HTML: cache ก่อน → ไม่เจอค่อย throttle + ยิงของจริง
// (httpGetText เขียนกลับเข้า cache ให้เองทุกครั้งที่ยิงของจริง)
async function getText(url) {
  const cached = await cachedText(url);
  if (cached !== undefined) return cached;
  await throttle();
  return httpGetText(url);
}

// ---------------------------------------------------------------- HTTP พื้นฐาน
export async function httpGetText(url) {
  const resp = await fetch(url, {
    headers: {
      "User-Agent": UA,
      "Accept-Language": "en-US,en;q=0.9",
      "Accept": "text/html,application/xhtml+xml",
      "Referer": BASE + "/",   // แนบ Referer ให้หน้าเว็บ/ค้นหาด้วย เหมือนเปิดจากหน้าแรกของเว็บจริง
    },
    redirect: "follow",
  });
  if (!resp.ok) throw new UpstreamHTTPError(resp.status, url);
  const text = await resp.text();
  await cachePutText(url, text);   // เก็บต้นฉบับไว้ข้าม isolate — ครั้งหน้าไม่ต้องยิงซ้ำ
  return text;
}

// ---------------------------------------------------------------- unescape HTML
const _named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
export function htmlUnescape(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, ent) => {
    if (ent[0] === "#") {
      const code = (ent[1] === "x" || ent[1] === "X")
        ? parseInt(ent.slice(2), 16)
        : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return _named[ent] !== undefined ? _named[ent] : m;
  });
}

// ---------------------------------------------------------------- แยกวิเคราะห์หน้า
// (regex เหมือน api/core.py ทุกตัว)
export const RE_MEDIA_ID = /data-media-id="(\d+)"/;
export const RE_TITLE = /property="rv-program-name" content="([^"]+)"/;
export const RE_OG_TITLE = /property="og:title" content="([^"]+)"/;
export const RE_OG_IMAGE = /property="og:image" content="([^"]+)"/;
export const RE_THUMB = /src="(https:\/\/cache\.downloadroms\.io\/[^"]+\.(?:jpe?g|png|webp))"/;

export const RE_CARD_BLOCK = /<a href="\/([a-z0-9-]+-rom-[a-z0-9-]+)\/"[\s\S]*?<\/a>/g;
export const RE_CARD_IMG = /src="(https:\/\/cache\.downloadroms\.io\/[^"]+\.(?:jpe?g|png|webp|gif))"/;
export const RE_CARD_TITLE = /class="ml-2[^"]*">\s*([\s\S]*?)<\/div>/;
export const RE_CARD_ALT = /alt="([^"]*)"/;
const RE_IMG_TAG_ANY = /<img[^>]*>/gi;

// URL รูปจริงจากแท็ก <img> — รองรับ lazy-load: ถ้า src เป็น data: URI (placeholder) ให้ใช้ data-src* แทน
// (ถ้าต้นทาง lazy-load โดยให้ src เป็นรูป placeholder ตัวเดียวกันทั้งหน้า ทุกการ์ดจะได้ปกซ้ำกันหมด)
function imgSrcFromTag(tag) {
  const grab = (attr) => {
    const m = new RegExp("\\s" + attr + "=[\"']([^\"']+)[\"']", "i").exec(tag);
    return m && m[1] && !/^data:/i.test(m[1].trim()) ? m[1].trim() : "";
  };
  return grab("data-src") || grab("data-lazy-src") || grab("data-original") || grab("src");
}

// รูปปกของการ์ด — บล็อกคือ "ใน anchor ของเกมนั้นเอง" จึงไม่มีทางหยิบรูปการ์ดอื่นมาให้
// เลือก data-src (lazy) ก่อน src เสมอ กัน placeholder รูปเดียวกันทั้งหน้า (ปกซ้ำทุกการ์ด)
function pickCardImg(block) {
  for (const t of block.matchAll(RE_IMG_TAG_ANY)) {
    const u = imgSrcFromTag(t[0]);
    if (u) return u;
  }
  return "";
}

export const RE_CONSOLE_CARD = new RegExp(
  'href="/roms/([a-z0-9-]+)/"[^>]*>' +
  '(?:(?:(?!<a )[\\s\\S])*?<img src="([^"]+)"[^>]*alt="([^"]*)")?' +
  '(?:(?!<a )[\\s\\S])*?<div[^>]*>\\s*([^<]+?)\\s*</div>\\s*<div[^>]*>([\\d,]+) Games</div>',
  "g",
);

export const RE_PAGE_LINK = /href="\/roms\/[a-z0-9-]+\/\?page=(\d+)/g;
export const RE_CURRENT_PAGE = /[?&]page=(\d+)/;

export function parseGamePage(url, html) {
  const media = RE_MEDIA_ID.exec(html);
  let title = "";
  const t = RE_TITLE.exec(html);
  if (t) title = htmlUnescape(t[1]);
  if (!title) {
    const og = RE_OG_TITLE.exec(html);
    if (og) title = htmlUnescape(og[1]).split(" | Download ROMs")[0];
  }
  let consoleName = "";
  const ogT = RE_OG_TITLE.exec(html);
  if (ogT && ogT[1].includes(" - ")) {
    const head = htmlUnescape(ogT[1]).split(" | Download ROMs")[0];
    consoleName = head.split(" - ").slice(1).join(" - ");   // เหมือน split(" - ", 1)[1] ของ Python
  }
  const ogImg = RE_OG_IMAGE.exec(html);
  const thumbMatch = ogImg ? null : RE_THUMB.exec(html);
  const thumb = ogImg ? htmlUnescape(ogImg[1]) : (thumbMatch ? thumbMatch[1] : "");
  return {
    mode: "game", url: relUrl(url),
    mediaId: parseInt(media[1], 10),
    title, console: consoleName, thumb,
  };
}

export function parseGameCards(html) {
  // ดึงการ์ดเกม (slug / ชื่อ / ภาพปก) จากหน้ารวมหรือหน้าค้นหา
  const games = [];
  const seen = new Set();
  for (const m of html.matchAll(RE_CARD_BLOCK)) {
    const slug = m[1];
    if (seen.has(slug)) continue;
    const block = m[0];
    const t = RE_CARD_TITLE.exec(block);
    if (!t) continue;   // ลิงก์ปุ่มชิปท้ายหน้าไม่มีการ์ดชื่อ → ข้าม
    const title = t[1].replace(/<[^>]+>/g, " ");
    const clean = htmlUnescape(title).replace(/\s+/g, " ").trim();
    const img = pickCardImg(block);
    const alt = RE_CARD_ALT.exec(block);
    seen.add(slug);
    games.push({
      slug,
      url: "/" + slug + "/",
      title: clean || (alt ? alt[1] : slug.replace(/-/g, " ")),
      thumb: img ? htmlUnescape(img) : "",
    });
  }
  return games;
}

export function parseListingPage(url, html) {
  const games = parseGameCards(html);
  const pageNumbers = [];
  for (const m of html.matchAll(RE_PAGE_LINK)) {
    const n = parseInt(m[1], 10);
    if (!pageNumbers.includes(n)) pageNumbers.push(n);
  }
  pageNumbers.sort((a, b) => a - b);
  const cm = RE_CURRENT_PAGE.exec(url);
  const cur = cm ? parseInt(cm[1], 10) : 1;
  return {
    mode: "listing", url: relUrl(url), games,
    page: cur, pages: pageNumbers,
    prev: pageNumbers.includes(cur - 1) ? cur - 1 : null,
    next: pageNumbers.includes(cur + 1) ? cur + 1 : null,
  };
}

export async function fetchPage(url) {
  const hit = cacheGet(["page", url]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeyPage(url));   // แคชระดับโลก (อุ่นโดย Cron) — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(["page", url], warm); return warm; }
  const html = await getText(url);
  const data = RE_MEDIA_ID.test(html)
    ? parseGamePage(url, html)
    : parseListingPage(url, html);
  cacheSet(["page", url], data);
  return data;
}

export async function fetchConsoles() {
  // รายชื่อหมวดเครื่องเกมทั้งหมดจากหน้า /roms/
  const hit = cacheGet(["consoles"]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeyConsoles());   // แคชระดับโลก — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(["consoles"], warm); return warm; }
  const html = await getText(BASE + "/roms/");
  const out = [];
  const seen = new Set();
  for (const m of html.matchAll(RE_CONSOLE_CARD)) {
    const [, slug, icon, alt, name, cnt] = m;
    if (seen.has(slug)) continue;
    seen.add(slug);
    out.push({
      slug,
      url: `/roms/${slug}/`,
      name: htmlUnescape(alt || name).trim(),
      count: parseInt(cnt.replace(/,/g, ""), 10),
      icon: htmlUnescape(icon || ""),
    });
  }
  const data = { mode: "catalog", consoles: out };
  cacheSet(["consoles"], data);
  return data;
}

export async function fetchSearch(q) {
  // ค้นหาเกมทั้งเว็บ (หน้า /search/?q=... ของเว็บต้นทาง)
  const hit = cacheGet(["search", q.toLowerCase()]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeySearch(q));   // แคชระดับโลก — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(["search", q.toLowerCase()], warm); return warm; }
  const url = BASE + "/search/?q=" + encodeURIComponent(q);
  const html = await getText(url);
  const data = {
    mode: "listing", url: relUrl(url), games: parseGameCards(html),
    page: 1, pages: [], prev: null, next: null,
  };
  cacheSet(["search", q.toLowerCase()], data);
  return data;
}

export async function getDownloadLink(pageUrl, mediaId) {
  // POST {page}/?download แล้วคืน dict สรุปลิงก์ + ข้อมูลไฟล์
  const hit = cacheGet(["link", pageUrl, String(mediaId)]);
  if (hit !== undefined) return hit;
  // cache ข้าม isolate — เกมที่เคยขอลิงก์แล้ว (เปิดซ้ำ/คนอื่นเคยกด) ตอบได้ทันทีโดยไม่ POST ซ้ำ
  // key เป็น "ที่อยู่สมมุติ" ใช้เป็นกุญแจ cache อย่างเดียว ไม่มีใครเรียกจริง
  const l2Key = pageUrl + (pageUrl.includes("?") ? "&" : "?") + "__link=" + mediaId;
  const prev = await cachedJson(l2Key);
  if (prev) return prev;
  await throttle();
  const resp = await fetch(pageUrl + "?download", {
    method: "POST",
    headers: {
      "User-Agent": UA,
      "Accept-Language": "en-US,en;q=0.9",
      "Accept": "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "Referer": pageUrl,   // เหมือนกดปุ่มดาวน์โหลดจากหน้าเกมจริงในเบราว์เซอร์
    },
    body: new URLSearchParams({ mediaId: String(mediaId) }).toString(),
  });
  if (!resp.ok) throw new UpstreamHTTPError(resp.status, pageUrl + "?download");
  let payload;
  try {
    payload = await resp.json();
  } catch {
    throw new Error("เว็บต้นทางตอบกลับมาไม่ใช่ JSON (อาจถูกจำกัดหรือปรับระบบ)");
  }
  const media = payload.media || {};
  const asset = payload.asset || {};
  let name = payload.downloadName || "file.zip";
  try { name = decodeURIComponent(name); } catch { /* คงค่าเดิมถ้า decode ไม่ได้ */ }
  const out = {
    ok: Boolean(payload.downloadUrl),
    url: payload.downloadUrl || "",
    name,
    size: media.size || 0,
    source: media.sourceName || "",
    hits: asset.hits || 0,
    region: asset.region || "",
  };
  if (!out.ok) {
    throw new Error("เว็บไม่ส่ง downloadUrl กลับมา (อาจถูกจำกัดหรือปรับระบบ)");
  }
  cacheSet(["link", pageUrl, String(mediaId)], out);
  cachePutJson(l2Key, out);   // เขียน cache ข้าม isolate ด้วย
  return out;
}

export async function openFileStream(fileUrl, rangeHeader, opts = {}) {
  // เปิด stream ดาวน์โหลดไฟล์จริง (แนบ Referer ให้เสมอ) — คืน Response (stream ได้)
  // opts.allowedHosts: โฮสต์ที่อนุญาต (ขึ้นต้น "." = suffix match เช่น ".romsfun.com")
  // opts.referer: Referer ที่แนบให้ไฟล์ (แหล่งอื่นเช่น romsfun ใช้ Referer ของตัวเอง)
  let host = "";
  try { host = new URL(fileUrl).hostname; } catch { host = ""; }
  const schemeOk = _allowHttp || fileUrl.startsWith("https://");
  const allowed = opts.allowedHosts || ALLOWED_FILE_HOSTS;
  const hostOk = allowed.some((h) => (h.startsWith(".") ? host.endsWith(h) : host === h));
  if (!schemeOk || !hostOk) {
    throw new InvalidFileLinkError("ลิงก์ไฟล์ไม่ถูกต้อง (อนุญาตเฉพาะโดเมนของเว็บ)");
  }
  await throttle();
  const headers = {
    "User-Agent": UA,
    "Accept": "*/*",
  };
  // Referer: แหล่งที่ไม่บังคับ (เช่น gbdev → GitHub) ส่ง referer: null เพื่อเว้น header นี้
  const referer = "referer" in opts ? opts.referer : BASE + "/";
  if (referer) headers.Referer = referer;
  if (rangeHeader) headers.Range = rangeHeader;
  const resp = await fetch(fileUrl, { headers, redirect: "follow" });
  if (!resp.ok) throw new UpstreamHTTPError(resp.status, fileUrl);
  return resp;
}

export function isRomsUrl(url) {
  try {
    const host = new URL(url).hostname;
    const baseHost = new URL(BASE).hostname;
    return host === baseHost || host.endsWith("." + baseHost);
  } catch {
    return false;
  }
}
