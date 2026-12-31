// sources/gbdev.js — adapter สำหรับ Homebrew Hub API (gbdev.io) — แหล่งเนื้อหาฟรีลิขสิทธิ์
// เนื้อหา: เกมโฮมบริว/เดโม/hackrom/music ของชุมชน GB / GBC / GBA / NES ที่ผู้พัฒนาเผยแพร่เอง
// (repo ฐานข้อมูล: github.com/gbdev/database — GPLv3; แต่ละเกมมี license ของตัวเองตาม manifest)
//
// โครงสร้างที่โพรบจริง (29 ธ.ค. 2026):
//   metadata: GET {HH_BASE}/search?platform=GB&q=<คำ>&page=<n>
//             → { results, page_total, page_current, page_elements, sort, order, entries[] }
//             พารามิเตอร์จริงที่ใช้ได้: platform=, q= (ค้น contains), page=  (page_elements ถูก ignore)
//             (เอกสาร API.md เขียน ?title= contains แต่ hh3 จริง title= คือ match เป๊ะ — ใช้ q= แทน)
//   manifest: GET {HH_BASE}/entry/<slug>.json → { slug,title,typetag,developer,platform,
//             files:[{filename,type,playable,default,description}], screenshots[], tags[], ... }
//   ไฟล์ ROM: hh3 ไม่ได้เสิร์ฟไฟล์เอง (GET /entry/<slug>/<file> = 404) — ไฟล์อยู่ใน GitHub repo
//             ต้นทางของ entry (field baserepo) ที่ path entries/<slug>/<filename>:
//               GB/GBC → github.com/gbdev/database        GBA → github.com/gbadev-org/games
//               NES    → github.com/nesdev-org/homebrew-db
//             เข้าถึงด้วย raw.githubusercontent.com/<owner>/<repo>/HEAD/entries/<slug>/<filename>
//             (/HEAD/ = default branch ตามจริง ไม่ผูกชื่อ branch — ทดสอบแล้ว 200 ทุก repo,
//              content-type ถูกต้อง, รองรับ Range 206, filename ที่มี space/() ใช้ %20/%28 ได้)
//
// โมเดลการโหลด: ไฟล์เป็นโฮมบริวเผยแพร่ฟรีบน raw.githubusercontent.com — โหลดตรงได้เลย
// หรือผ่าน /api/download?source=gbdev (สตรีม + Range, ไม่ต้องแนบ Referer)

import { UpstreamHTTPError, kvGetJson } from "../core.js";

export let HH_BASE = "https://hh3.gbdev.io/api";
export function setHhBase(url) { HH_BASE = String(url).replace(/\/+$/, ""); }   // [test-only]

// GitHub raw base — [test-only] ชี้ไปที่ mock server ได้
export let HH_RAW = "https://raw.githubusercontent.com";
export function setHhRaw(url) { HH_RAW = String(url).replace(/\/+$/, ""); }

// โฮสต์ไฟล์ที่ router อนุญาตให้พร็อกซีผ่าน /api/download?source=gbdev (ขึ้นต้น "." = suffix match)
// raw.githubusercontent.com = ไฟล์ปกติ | media.githubusercontent.com = ปลายทาง redirect ของไฟล์ LFS
export let HH_FILE_HOSTS = ["raw.githubusercontent.com", "media.githubusercontent.com"];
export function setHhFileHosts(hosts) { HH_FILE_HOSTS = hosts; }   // [test-only]

const HH_DELAY_MS = 250;   // หน่วงต่อ API ของ gbdev (นับแยกจากแหล่งอื่น — API สาธารณะของชุมชน)
const CACHE_TTL = 900;     // วินาที — เท่า core.js
const _cache = new Map();
let _lastHit = 0;

function cacheGet(k) {
  const h = _cache.get(JSON.stringify(k));
  return h && Date.now() - h.t < CACHE_TTL * 1000 ? h.v : undefined;
}
function cacheSet(k, v) { _cache.set(JSON.stringify(k), { t: Date.now(), v }); }
async function throttle() {
  const w = HH_DELAY_MS - (Date.now() - _lastHit);
  if (w > 0) await new Promise((r) => setTimeout(r, w));
  _lastHit = Date.now();
}

async function apiGet(pathWithQuery) {
  await throttle();
  const url = HH_BASE + pathWithQuery;
  let resp;
  try {
    resp = await fetch(url, { headers: { "Accept": "application/json" } });
  } catch (e) {
    throw new TypeError(`ติดต่อ Homebrew Hub API ไม่สำเร็จ: ${e.message}`);
  }
  if (!resp.ok) throw new UpstreamHTTPError(resp.status, url);
  try { return await resp.json(); } catch {
    throw new Error("Homebrew Hub API ตอบกลับมาไม่ใช่ JSON");
  }
}

// platform ที่ Homebrew Hub รวมไว้ (slug ใช้ใน query string เหมือน console= ของแหล่งอื่น)
const PLATFORMS = [
  { slug: "gb", name: "Game Boy", platform: "GB" },
  { slug: "gbc", name: "Game Boy Color", platform: "GBC" },
  { slug: "gba", name: "Game Boy Advance", platform: "GBA" },
  { slug: "nes", name: "NES / Famicom", platform: "NES" },
];

export function isHhUrl(url) {
  try {
    const h = new URL(url).hostname;
    return h === "hh3.gbdev.io" || h.endsWith(".hh3.gbdev.io")
      || h === "hh.gbdev.io" || h.endsWith(".hh.gbdev.io");
  } catch { return false; }
}

// ---------------------------------------------------------------- URL ไฟล์จาก repo ต้นทาง
function rawRepoPath(entry) {
  // baserepo เช่น "https://github.com/gbdev/database" → "gbdev/database"
  const m = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)\/?$/.exec(
    String(entry.baserepo || "https://github.com/gbdev/database").trim());
  return m ? m[1] : "gbdev/database";
}

function fileUrl(entry, filename) {
  return `${HH_RAW}/${rawRepoPath(entry)}/HEAD/entries/${encodeURIComponent(entry.slug)}`
    + `/${encodeURIComponent(filename)}`;
}

function entryThumb(entry) {
  const s = Array.isArray(entry.screenshots) && entry.screenshots[0];
  return s ? fileUrl(entry, s) : "";
}

function developerName(d) {
  if (typeof d === "string") return d;
  if (Array.isArray(d)) return d.map((x) => developerName(x)).filter(Boolean).join(", ");
  return (d && d.name) || "";
}

function toGame(e) {
  return {
    slug: e.slug,
    url: `${HH_BASE}/entry/${e.slug}.json`,
    title: e.title || e.slug,
    thumb: entryThumb(e),
    developer: developerName(e.developer),
    platform: e.platform || "",
    typetag: e.typetag || "",
    tags: Array.isArray(e.tags) ? e.tags : [],
  };
}

function toPages(pageCurrent, pageTotal) {
  const total = Math.max(1, parseInt(pageTotal, 10) || 1);
  const cur = Math.max(1, parseInt(pageCurrent, 10) || 1);
  return {
    page: cur,
    pages: Array.from({ length: total }, (_, i) => i + 1),
    prev: cur > 1 ? cur - 1 : null,
    next: cur < total ? cur + 1 : null,
  };
}

// ---------------------------------------------------------------- catalog / listing / search
// key ของแคช KV — warm.js ใช้เรียบ key จาก args ชุดเดียวกับตอนอ่าน จึงตรงกันเสมอ
export const kvKeyConsoles = () => "hh:catalog";
export const kvKeyGames = ({ console = "all", page = 1, q = "" } = {}) => {
  const p = PLATFORMS.find((x) => x.slug === String(console || "all").toLowerCase());
  const pg = Math.max(1, Math.min(parseInt(page, 10) || 1, 500));
  const query = String(q || "").trim().slice(0, 80);
  return "hh:games:" + "/search?page=" + pg
    + (p ? `&platform=${p.platform}` : "")
    + (query ? `&q=${encodeURIComponent(query)}` : "");
};
export const kvKeySearch = (q) => {
  const query = String(q || "").trim().slice(0, 80);
  return "hh:search:" + "/search?page=1&q=" + encodeURIComponent(query);
};

export async function fetchGenres() {
  const hit = cacheGet(["genres"]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeyConsoles());   // แคชระดับโลก — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(["genres"], warm); return warm; }
  const targets = [{ slug: "all", name: "ทั้งหมด (Homebrew Hub)", platform: "" }, ...PLATFORMS];
  const resps = await Promise.all(targets.map((t) =>
    apiGet("/search?page=1" + (t.platform ? `&platform=${t.platform}` : ""))));
  const consoles = targets.map((t, i) => ({
    slug: t.slug,
    url: HH_BASE + "/search" + (t.platform ? `?platform=${t.platform}` : ""),
    name: t.name,
    count: parseInt(resps[i].results, 10) || 0,
    icon: "",
  }));
  const data = {
    mode: "catalog", source: "gbdev", consoles,
    notes: ["Homebrew Hub = คลังโฮมบริว/เดโม/hackrom ที่ผู้พัฒนาเผยแพร่เอง ไม่มี ROM เกมเชิงพาณิชย์"],
  };
  cacheSet(["genres"], data);
  return data;
}

export async function fetchGames({ console = "all", page = 1, q = "" } = {}) {
  const p = PLATFORMS.find((x) => x.slug === String(console || "all").toLowerCase());
  const pg = Math.max(1, Math.min(parseInt(page, 10) || 1, 500));
  const query = String(q || "").trim().slice(0, 80);
  const path = "/search?page=" + pg
    + (p ? `&platform=${p.platform}` : "")
    + (query ? `&q=${encodeURIComponent(query)}` : "");
  const hit = cacheGet(["games", path]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeyGames({ console, page, q }));   // แคชระดับโลก (อุ่นโดย Cron)
  if (warm !== undefined) { cacheSet(["games", path], warm); return warm; }
  const d = await apiGet(path);
  const data = {
    mode: "listing", source: "gbdev", url: HH_BASE + path,
    games: (d.entries || []).map(toGame),
    results: parseInt(d.results, 10) || null,
    ...toPages(d.page_current, d.page_total),
  };
  if (query) data.filtered_by = query;
  cacheSet(["games", path], data);
  return data;
}

export async function fetchSearch(q) {
  const query = String(q || "").trim().slice(0, 80);
  const path = "/search?page=1&q=" + encodeURIComponent(query);
  const key = ["search", query.toLowerCase()];
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson(kvKeySearch(q));   // แคชระดับโลก — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(key, warm); return warm; }
  const d = await apiGet(path);
  const data = {
    mode: "listing", source: "gbdev", url: HH_BASE + path,
    games: (d.entries || []).map(toGame),
    results: parseInt(d.results, 10) || null,
    ...toPages(d.page_current, d.page_total),
    notes: ["ค้นหาฝั่งเซิร์ฟเวอร์ด้วย q= (Homebrew Hub API) — 10 รายการ/หน้า"],
  };
  cacheSet(key, data);
  return data;
}

// ---------------------------------------------------------------- slug / URL ของ entry
export function slugFromInput(v) {
  let s = String(v || "").trim();
  if (!s) throw new Error("ต้องระบุ url= (หน้าเกมของ Homebrew Hub) หรือ slug= เช่น adjustris");
  if (!s.startsWith("http")) return s;   // slug ตรง ๆ — validate ต่อด้านล่าง
  try {
    const u = new URL(s);
    const path = decodeURIComponent(u.pathname).replace(/\/+$/, "");
    if (isHhUrl(s)) {
      const m = /(?:^|\/)entry\/([^/]+?)(?:\.json)?$/.exec(path);
      if (m) return m[1];
    }
    // github.com/<owner>/<repo>/(tree|blob)/<branch>/entries/<slug>[//...] หรือ raw .../entries/<slug>/<file>
    const g = /(?:^|\/)entries\/([^/]+?)(?:\/|$)/.exec(path);
    if (g && (u.hostname === "github.com" || u.hostname.endsWith("githubusercontent.com"))) return g[1];
  } catch { /* URL พัง → โยน error ด้านล่าง */ }
  throw new Error("รูปแบบ URL ไม่ใช่หน้าเกม/entry ของ Homebrew Hub (hh.gbdev.io/entry/<slug>, "
    + "hh3.gbdev.io/api/entry/<slug>.json หรือ repo github.com/gbdev/database/.../entries/<slug>)");
}

// ---------------------------------------------------------------- manifest → ข้อมูลเกม + ไฟล์
async function getManifest(slug) {
  if (!/^[a-z0-9._-]{1,120}$/.test(slug)) {
    throw new Error(`slug ไม่ถูกต้อง: '${slug}' (ต้องเป็น [a-z0-9._-] เช่น adjustris)`);
  }
  return apiGet(`/entry/${encodeURIComponent(slug)}.json`);
}

export async function fetchPage(url) {
  if (!isHhUrl(url)) throw new Error("รองรับเฉพาะ URL ของ Homebrew Hub (hh.gbdev.io / hh3.gbdev.io)");
  const slug = slugFromInput(url);
  const hit = cacheGet(["page", slug]);
  if (hit !== undefined) return hit;
  const warm = await kvGetJson("hh:page:" + slug);   // แคชระดับโลก — เจอ = ตอบทันที
  if (warm !== undefined) { cacheSet(["page", slug], warm); return warm; }
  const m = await getManifest(slug);
  const data = {
    mode: "game", source: "gbdev", url,
    slug: m.slug,
    title: m.title || m.slug,
    developer: developerName(m.developer),
    platform: m.platform || "",
    typetag: m.typetag || "",
    description: m.description || "",
    tags: Array.isArray(m.tags) ? m.tags : [],
    image: entryThumb(m),
    entry_url: `${HH_BASE}/entry/${m.slug}.json`,
  };
  cacheSet(["page", slug], data);
  return data;
}

export async function resolve(input, { limit = 10 } = {}) {
  const slug = slugFromInput(input);
  const lim = Math.max(1, Math.min(parseInt(limit, 10) || 10, 20));
  const hit = cacheGet(["resolve", slug, lim]);
  if (hit !== undefined) return hit;
  const m = await getManifest(slug);
  const disabled = Boolean(m["use-requirements"] && m["use-requirements"]["disable-downloads"]);
  const allFiles = disabled ? [] : (m.files || []);
  const files = allFiles.slice(0, lim).map((f) => {
    const ext = (/\.([a-z0-9]+)$/i.exec(f.filename || "") || [])[1] || "";
    return {
      name: f.filename || "",
      type: f.type || ext,
      size: null,
      url: fileUrl(m, f.filename),
      direct: true,
      playable: Boolean(f.playable),
      default: Boolean(f.default),
      description: f.description || "",
      host: "github",
    };
  });
  // ขนาดจริงจาก HEAD ของ GitHub (ยิงพร้อมกันจำกัด lim ไฟล์) — ไฟล์ไหน HEAD ไม่สำเร็จปล่อย size null
  await Promise.all(files.map(async (f) => {
    try {
      await throttle();
      const h = await fetch(f.url, { method: "HEAD" });
      const len = h.ok ? h.headers.get("content-length") : null;
      if (len) f.size = parseInt(len, 10) || null;
    } catch { /* ขนาดไม่จำเป็นต่อการโหลด */ }
  }));
  const data = {
    mode: "game", source: "gbdev",
    url: `${HH_BASE}/entry/${m.slug}.json`,
    slug: m.slug,
    title: m.title || m.slug,
    developer: developerName(m.developer),
    platform: m.platform || "",
    typetag: m.typetag || "",
    description: m.description || "",
    license: m.gameLicense || m.license || "",
    repository: m.repository || "",
    tags: Array.isArray(m.tags) ? m.tags : [],
    image: entryThumb(m),
    host: "raw.githubusercontent.com",
    files,
    notes: [
      "ไฟล์เป็นโฮมบริวที่ผู้พัฒนาเผยแพร่เอง (Homebrew Hub) — โหลดตรงจาก url ได้เลย "
        + "หรือผ่าน /api/download?source=gbdev (สตรีม + รองรับ Range)",
      "ขนาดไฟล์มาจาก HEAD ของ GitHub — ตัวที่ size null คือหาขนาดไม่ได้ (โหลดได้ปกติ)",
    ],
  };
  if (disabled) data.notes.push("เจ้าของเกมระบุ use-requirements.disable-downloads — entry นี้ไม่เปิดดาวน์โหลดไฟล์");
  if (allFiles.length > lim) data.notes.push(`มี ${allFiles.length} ไฟล์ — แสดง ${lim} ไฟล์แรก (เพิ่ม files= ได้ สูงสุด 20)`);
  cacheSet(["resolve", slug, lim], data);
  return data;
}
