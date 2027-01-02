// warm.js — อุ่นแคชล่วงหน้าตามตารางเวลา (Cron Trigger ใน wrangler.toml [triggers])
//
// เป้าหมาย: ผู้เรียก API เปิดมาเจอรายการเกม "ทุกหมวด" ทันที โดยไม่ต้องเป็น "คนแรกที่รอ"
// ยิงดึงหน้าลิสต์จากเว็บต้นทางล่วงหน้า แล้วเขียนผล (JSON ที่แกะแล้ว) ลง KV (binding CONFIG_KV)
// ภายใต้ key ขึ้นต้น "warm2:" — KV เห็นทั่วโลกทุก datacenter request จริงที่พลาดแคช isolate
// จึงอ่านจาก KV ได้ในราว 10-50ms โดยไม่ต้องยิงเว็บต้นทางและไม่โดนหน่วงสุภาพ 300ms ต่อคำขอ
//
// โควตาฟรีของ Cloudflare เป็นข้อจำกัดจริงที่ต้องออกแบบให้พอดี:
//   • KV เขียนได้ 1,000 ครั้ง/วัน ต่อ "บัญชี" (นับรวมทั้ง 2 Worker + ลิงก์ดาวน์โหลด dlstore + หลังบ้าน)
//     kvPutJson "เทียบค่าเดิมก่อนเขียน" (1 ม.ค. 2027) — เขียนเฉพาะวันที่ข้อมูลต้นทางเปลี่ยนจริง
//     งบของระบบอุ่นจึงลดจาก ~700 เหลือ ~50-90 เขียน/วัน → เหลือสำรองให้ dlstore/หลังบ้าน 900+/วัน
//   • subrequest 50 ครั้ง/invocation (นับทุกอย่าง: fetch + KV + Cache API)
//     หน้า HTML ใช้ ~5 ต่อหน้า แย่สุด (cache match + fetch + cache put + อ่านเทียบ KV + เขียน KV)
//     จึงจำกัดหน้า/รอบด้วย WARM_PER_RUN (ค่าเริ่ม 8 → 8×5 + อ่าน catalog 3 + key สถิติ ≤2 = 45 < 50)
//   • CPU 10ms/invocation (รอบแรกของ isolate แจกค่า warm-up ~30ms ครั้งเดียว หน้าถัด ๆ ไป ~1-2ms/หน้า)
//   • wall clock ของ Cron ยาว 15 นาที — ทำงานทีละรายการแบบสุภาพไม่มีทางหมดเวลา
//
// 3 tier จัดตาม cron ที่ยิงเข้ามา (dispatch จาก controller.cron):
//   hot   — ทุกชั่วโมง (นาที 13): catalog ทุกแหล่ง + หน้า 1 ของหมวดใน WARM_CONSOLES (สด ≤1 ชม.)
//   sweep — ทุกชั่วโมง (นาที 37 และ 49): หมุนอุ่นหน้า 1 ของ "ทุกหมวดทุกแหล่ง" ที่เหลือ ทีละ WARM_PER_RUN
//           หน้า แบ่งเป็น shard ตามชั่วโมง UTC — ครบวนทุกหน้าภายใน ~12 ชม. ไม่ต้องเก็บสถานะใด ๆ
//   stats — ทุก tier จบด้วยการรวม "ตัวนับเกมต่อเครื่อง" เข้า key stats (หน้า /status ใช้โชว์ว่าอุ่นแล้ว
//           กี่เครื่อง เครื่องละกี่เกม) — เขียนเฉพาะเมื่อตัวเลขเปลี่ยนหรือ key เก่ากว่า 24 ชม. (~2-5 เขียน/วัน)
//   แหล่งที่ปิดใน deployment นี้ข้ามทั้งหมด · รายการไหนพลาดข้ามไปก่อน รอบถัดไป (อีก ~12 ชม.) ลองใหม่
//   แคชชั้นเดิม (Map isolate + Cache API) ยังค้ำผู้เรียกเสมอ และ KV TTL ยาว 7 วัน (เป็นตัวเก็บขยะเท่านั้น)
//   ข้อมูลที่อุ่นไว้จึงไม่มีวันหมดอายุก่อนจะถูกเขียนทับด้วยข้อมูลใหม่ (ถ้า Cron ทำงานปกติ)

import {
  setKvStore, kvGetJson, kvPutJson, fetchConsoles, fetchPage,
  kvKeyConsoles, kvKeyPage, BASE,
} from "./core.js";
import { enabledSources } from "./shared.js";
import * as nsw from "./sources/nswpedia.js";
import * as rf from "./sources/romsfun.js";
import * as hh from "./sources/gbdev.js";

const DEFAULT_WARM = "romsgames:gameboy-advance,nswpedia:all,gbdev:all";
const MAX_LISTINGS = 6;           // เพดานหมวดยอดนิยม (hot) — catalog แย่สุด ~14 + 6×5 + สถิติ 2 = 46 < 50
const DEFAULT_PER_RUN = 8;        // หน้าสูงสุดต่อรอบ sweep — 8×5 + อ่าน catalog 3 + สถิติ 2 = 45 < 50 (ดูหัวไฟล์)
const DEFAULT_SLOTS = 2;          // จำนวน cron สล็อตของ sweep (นาที 37 และ 49)

// key ของ "ตัวนับเกมต่อเครื่อง" — kvPutJson จะต่อ prefix เป็น "warm2:stats" ให้เอง · หน้า /status
// (warmstatus.js) import STATS_KEY ตัวนี้ไปอ่าน โชว์ "อุ่นแล้วกี่เครื่อง เครื่องละกี่เกม" โดยไม่ต้อง
// อ่าน key หน้าลิสต์ทุกใบ (จะกิน subrequest เกิน 50 ทันที) และไม่ต้องเขียน key สถานะเพิ่มต่อรอบ
export const STATS_KEY = "stats";
const STATS_REFRESH_MS = 24 * 3600_000;  // รีเฟรช key stats อย่างน้อยทุก 24 ชม. (TTL ตอนเขียน = 7 วัน ไม่ต้องถี่)

// cron → tier ที่ต้องทำ (ค่าเริ่มตรงกับ wrangler.toml ทั้ง 2 ตัว · ถ้าเปลี่ยนเวลา cron ให้เซ็ต
// var WARM_TIERS ทับ เช่น "13 * * * *=hot,37 * * * *=sweep:0,49 * * * *=sweep:1")
const TIER_BY_CRON = {
  "13 * * * *": "hot",
  "37 * * * *": "sweep:0",
  "49 * * * *": "sweep:1",
  "23 */2 * * *": "hot",     // ตัวแจกสาธารณะ (ทุก 2 ชม.)
  "13 */2 * * *": "hot",     // ทางเลือก: ตัวหลักทุก 2 ชม.
};

function resolveTier(cron, env) {
  const c = String(cron || "").trim();
  if (TIER_BY_CRON[c]) return TIER_BY_CRON[c];
  const raw = String((env && env.WARM_TIERS) || "");
  for (const pair of raw.split(",")) {
    const i = pair.indexOf("=");
    if (i < 1) continue;
    if (pair.slice(0, i).trim() === c) return pair.slice(i + 1).trim() || "hot";
  }
  return "hot";   // cron ไม่รู้จัก → ทำ hot (เขียนน้อยและสำคัญที่สุด ปลอดภัยสุด)
}

function parseWarmConsoles(env) {
  const out = {};
  const raw = String((env && env.WARM_CONSOLES) || DEFAULT_WARM);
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

// สรุปหน้าลิสต์ที่อุ่นเป็น "ตัวนับเกมต่อเครื่อง" 1 รายการ — id รูปแบบ "<ย่อแหล่ง>:<slug>" เช่น rf:gba
//   g = จำนวนเกมในหน้าที่แคช (เปิด API หมวดนี้แล้วตอบทันทีกี่เกม)
//   p = หน้าสุดท้ายที่เห็นจากลิงก์แบ่งหน้า (ประมาณขนาดคลังเป็นหน้า — เว้นไว้ถ้าอ่านไม่ได้)
//   r = จำนวนเกมทั้งคลังที่ API ของแหล่งรายงานมาให้ (เฉพาะ gbdev ที่คืน results)
function statEntry(short, slug, d) {
  if (!d || !Array.isArray(d.games) || !d.games.length) return null;
  const e = { g: d.games.length };
  const pages = Array.isArray(d.pages) ? d.pages : [];
  const last = pages.length ? Math.max(...pages) : 1;
  if (last > 1) e.p = last;
  if (d.results != null) e.r = d.results;
  return { id: short + ":" + slug, e };
}

// ดึงหน้าลิสต์หน้า 1 ของหมวดหนึ่ง แล้วคืน [key ของ KV, ข้อมูลที่แกะแล้ว, ตัวนับเกมหรือ null]
// ใช้ร่วมกันทั้ง hot และ sweep — key เรียบจาก args ชุดเดียวกับตอนอ่านจึงตรงกันเป๊ะทุกแหล่ง
async function warmListing(src, slug) {
  if (src === "nswpedia") {
    const args = { genre: slug === "all" ? "" : slug, page: 1 };
    const d = await nsw.fetchGames(args);
    return [nsw.kvKeyGames(args), d, statEntry("nsw", slug, d)];
  }
  if (src === "romsfun") {
    const args = { console: slug, page: 1 };
    const d = await rf.fetchGames(args);
    return [rf.kvKeyGames(args), d, statEntry("rf", slug, d)];
  }
  if (src === "gbdev") {
    const args = { console: slug, page: 1 };
    const d = await hh.fetchGames(args);
    return [hh.kvKeyGames(args), d, statEntry("hh", slug, d)];
  }
  // romsgames — ใช้ URL เดียวกับที่ /api/games ใช้ (routes.js handleGames) เพื่อให้ key ตรงกันเป๊ะ
  const url = `${BASE}/roms/${slug}/?page=1&sort=popularity`;
  const d = await fetchPage(url);
  return [kvKeyPage(url), d, statEntry("rg", slug, d)];
}

// รวมตัวนับ "เกมต่อเครื่อง" ของรอบนี้เข้า key stats — อ่าน 1 ครั้ง + เขียนเฉพาะเมื่อจำเป็น (≤1 ครั้ง)
// เขียนเมื่อ (1) ตัวเลขของหมวดที่อุ่นรอบนี้เปลี่ยนจากครั้งก่อน หรือ (2) key เก่ากว่า 24 ชม.
// (กัน key หมดอายุเพราะช่วงนั้นไม่มีตัวเลขไหนเปลี่ยนเลย) — ปกติรวมกันเขียนราว 2-5 ครั้ง/วัน เท่านั้น
async function mergeStats(kv, stats) {
  if (!stats.size) return null;
  try {
    setKvStore(kv);
    const prev = (await kvGetJson(STATS_KEY)) || {};
    const consoles = { ...(prev.consoles || {}) };
    let changed = false;
    const t = Date.now();
    for (const [id, e] of stats) {
      e.t = t;
      const cur = consoles[id];
      if (!cur || cur.g !== e.g || cur.p !== e.p || cur.r !== e.r) changed = true;
      consoles[id] = e;
    }
    const out = { tracked: Object.keys(consoles).length, wrote: false };
    if (!changed && prev.w && t - prev.w < STATS_REFRESH_MS) return out;
    await kvPutJson(STATS_KEY, { v: 1, w: t, consoles });
    out.wrote = true;
    return out;
  } catch { /* key สถิติพลาด → ไม่กระทบการอุ่นแคช */ }
  finally { setKvStore(null); }
  return null;
}

// catalog ของแหล่งหนึ่งสำหรับ "เลือกหมวด" ของ sweep — อ่านจาก KV (ที่ hot เขียนไว้ก่อนแล้วทุกชั่วโมง)
// ถ้ายังไม่มีใน KV (รอบแรกหลัง deploy) ค่อยดึงหน้าจริง แต่ "ไม่เขียน KV" — การเขียน catalog เป็นหน้าที่
// ของ hot เท่านั้น เพื่อให้นับจำนวนเขียนต่อวันได้แม่น
async function sweepCatalog(src) {
  if (src === "nswpedia") return nsw.fetchGenres();          // ค่าคงที่ในโค้ด — ไม่ยิงเว็บ ไม่ใช้ KV
  const key = src === "romsfun" ? rf.kvKeyConsoles()
    : src === "gbdev" ? hh.kvKeyConsoles()
    : kvKeyConsoles();
  const warm = await kvGetJson(key);
  if (warm && Array.isArray(warm.consoles)) return warm;
  if (src === "romsfun") return rf.fetchGenres();
  if (src === "gbdev") return hh.fetchGenres();
  return fetchConsoles();
}

// ลิสต์หมวด "ทุกหมวดทุกแหล่งที่เปิด" สำหรับ sweep — เรียงตามแหล่ง (rg → rf → nsw → hh) คงที่เสมอ
// ตัดหมวดที่อยู่ใน WARM_CONSOLES (hot จัดการเองทุกชั่วโมง) ออก ไม่ให้เขียนซ้ำเปลืองโควตา
async function buildSweepItems(kv, enabled, wants) {
  const items = [];
  for (const src of ["romsgames", "romsfun", "nswpedia", "gbdev"]) {
    if (!enabled.includes(src)) continue;
    const skip = new Set(wants[src] || []);
    let consoles = [];
    try {
      setKvStore(kv);                       // เปิด KV เพื่ออ่าน catalog ที่ hot เขียนไว้ (1 subrequest)
      const cat = await sweepCatalog(src);
      consoles = (cat && cat.consoles) || [];
    } catch { /* catalog แหล่งเดียวพลาด → ข้ามแหล่งนั้นรอบหน้า */ }
    for (const c of consoles) {
      const slug = String((c && c.slug) || "");
      if (!slug || skip.has(slug)) continue;
      items.push({ src, slug });
    }
  }
  return items;
}

// ตัดส่วนที่รอบนี้ (slot นี้) ต้องอุ่น — shard จากชั่วโมง UTC ปัจจุบัน หมุนวนครบทุก shards ชั่วโมง
// เช่น 180 หมวด, perRun 8, slots 2 → 16 หน้า/ชม. → 12 shards → ครบวน 12 ชม. ทุกหน้าโดนรอบเดียว
export function sweepSlice(items, { slot, slots, perRun, now }) {
  const perRound = perRun * slots;
  const shards = Math.max(1, Math.ceil(items.length / perRound));
  const shard = Math.floor(now / 3600_000) % shards;
  const start = shard * perRound + slot * perRun;
  return { slice: items.slice(start, start + perRun), shards, shard, perRound };
}

export async function warmAll(env, opts = {}) {
  setKvStore(env && env.CONFIG_KV);
  if (!env || !env.CONFIG_KV) {
    setKvStore(null);
    return { warmed: 0, skipped: "ไม่มี KV binding (CONFIG_KV) — อุ่นแคชไม่ได้" };
  }
  const kv = env.CONFIG_KV;
  const enabled = enabledSources(env);
  const tier = resolveTier(opts.cron, env);
  const perRun = Math.max(1, Math.min(parseInt(env.WARM_PER_RUN, 10) || DEFAULT_PER_RUN, 24));
  const slots = Math.max(1, parseInt(env.WARM_SLOTS, 10) || DEFAULT_SLOTS);

  let jobs = [];   // array ของ () => [key, data, stat] — ทำทีละรายการ ไม่ยิงพร้อมกัน
  const meta = { tier };

  if (tier.startsWith("sweep")) {
    if (String(env.WARM_SWEEP) === "0") {
      setKvStore(null);
      return { tier, warmed: 0, skipped: "WARM_SWEEP=0 — ปิด sweep" };
    }
    let slot = parseInt(tier.split(":")[1], 10) || 0;
    if (!(slot >= 0 && slot < slots)) slot = 0;
    const wants = parseWarmConsoles(env);
    const items = await buildSweepItems(kv, enabled, wants);
    const now = Number(opts.now) || Date.now();
    const { slice, shards, shard } = sweepSlice(items, { slot, slots, perRun, now });
    Object.assign(meta, { slot, shard, shards, items: items.length, run: slice.length });
    jobs = slice.map((it) => () => warmListing(it.src, it.slug));
  } else {
    // hot — catalog ของทุกแหล่งที่เปิด (nswpedia รายการหมวดเป็นค่าคงที่ในโค้ด ไม่ยิงเว็บ → ไม่ต้องอุ่น)
    if (enabled.includes("romsgames")) {
      jobs.push(() => fetchConsoles().then((d) => [kvKeyConsoles(), d, null]));
    }
    if (enabled.includes("romsfun")) {
      jobs.push(() => rf.fetchGenres().then((d) => [rf.kvKeyConsoles(), d, null]));
    }
    if (enabled.includes("gbdev")) {
      jobs.push(() => hh.fetchGenres().then((d) => [hh.kvKeyConsoles(), d, null]));
    }
    // + หน้าลิสต์หน้า 1 ของหมวดยอดนิยมตาม WARM_CONSOLES
    const wants = parseWarmConsoles(env);
    let n = 0;
    for (const src of ["romsgames", "nswpedia", "romsfun", "gbdev"]) {
      if (!enabled.includes(src)) continue;
      for (const slug of (wants[src] || []).slice(0, MAX_LISTINGS - n)) {
        n++;
        jobs.push(() => warmListing(src, slug));
      }
    }
    meta.run = jobs.length;
  }

  let ok = 0;
  const stats = new Map();   // id → ตัวนับเกมของหมวดที่อุ่นสำเร็จรอบนี้ (เอาไปรวมใน key stats)
  for (const run of jobs) {
    try {
      setKvStore(null);                    // ยิง fetch โดยไม่อ่าน KV — ประหยัด 1 subrequest/หน้า
      const [key, data, stat] = await run();   //  (ผลจะถูกเขียนทับทันที การอ่านก่อนหน้าไม่มีประโยชน์)
      if (key && data) { setKvStore(kv); await kvPutJson(key, data); ok++; }
      if (stat && data) stats.set(stat.id, stat.e);
    } catch { /* รายการเดียวพลาด → ข้าม รอบหน้าลองใหม่ */ }
  }
  setKvStore(null);   // ปิดการอ่าน KV — isolate นี้ถูกใช้ต่อเป็น request ปกติได้เหมือนเดิม
  meta.stats = await mergeStats(kv, stats);   // รวมตัวนับเกมต่อเครื่อง (อ่าน 1 + เขียนเมื่อจำเป็น)
  return { warmed: ok, ...meta };
}
