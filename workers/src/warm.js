// warm.js — อุ่นแคชล่วงหน้าตามตารางเวลา (Cron Trigger ใน wrangler.toml [triggers])
//
// เป้าหมาย: ผู้ใช้ API เปิดมาเจอรายการเกมทันที โดยไม่ต้องเป็น "คนแรกที่รอ"
// กลไก: ทุกชั่วโมง Worker เรียก warmAll() เอง → ดึงหน้า catalog + หน้าลิสต์หน้า 1 ของหมวดที่เลือกไว้
// จากทุกแหล่งที่ deployment เปิด แล้วเขียนผลลัพธ์ (JSON ที่แกะแล้ว) ลง KV (binding CONFIG_KV)
// ภายใต้ key ขึ้นต้น "warm:" — KV เห็นทั่วโลกทุก colo request จริงที่พลาดแคช isolate/Cache API
// จึงอ่านจาก KV ได้ในราว 10-50ms โดยไม่ต้องยิงเว็บต้นทางและไม่โดนหน่วง 300ms ต่อคำขอ
//
// ปริมาณเขียนถูกคุมชัด ๆ: ราว 10-15 key/ชั่วโมง (catalog × 3 + หน้าลิสต์ตาม WARM_CONSOLES)
// รายชื่อหมวดที่อุ่น = var WARM_CONSOLES รูปแบบ "แหล่ง:slug" คั่นด้วย "," เช่น
//   WARM_CONSOLES = "romsgames:gameboy-advance,romsfun:gba,nswpedia:action"
// แหล่งที่ไม่มีในรายการ = อุ่นแค่ catalog อย่างเดียว · แหล่งที่ปิดใน deployment นี้ข้ามทั้งหมด
//
// ทำงานทีละรายการ (fetch แต่ละแหล่งหน่วงตามจังหวะสุภาพของตัวเองอยู่แล้ว) — พลาดรายการไหน
// ข้ามรายการนั้นรอบหน้าลองใหม่ แคชชั้นเดิม (Map isolate + Cache API) ยังค้ำผู้เรียกเสมอ

import {
  setKvStore, kvPutJson, fetchConsoles, fetchPage,
  kvKeyConsoles, kvKeyPage, BASE,
} from "./core.js";
import { enabledSources } from "./shared.js";
import * as nsw from "./sources/nswpedia.js";
import * as rf from "./sources/romsfun.js";
import * as hh from "./sources/gbdev.js";

const DEFAULT_WARM =
  "romsgames:gameboy-advance,nswpedia:all,gbdev:all,gbdev:gb,gbdev:gbc,gbdev:gba,gbdev:nes";
const MAX_LISTINGS = 20;   // เพดานกันยิงหน้าเยอะเกินต่อรอบ (โควตา subrequest ต่อ invocation)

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

// ดึงหน้าลิสต์หน้า 1 ของหมวดหนึ่ง แล้วคืน [key ของ KV, ข้อมูลที่แกะแล้ว]
async function warmListing(src, slug) {
  if (src === "nswpedia") {
    const args = { genre: slug === "all" ? "" : slug, page: 1 };
    const d = await nsw.fetchGames(args);
    return [nsw.kvKeyGames(args), d];
  }
  if (src === "romsfun") {
    const args = { console: slug, page: 1 };
    const d = await rf.fetchGames(args);
    return [rf.kvKeyGames(args), d];
  }
  if (src === "gbdev") {
    const args = { console: slug, page: 1 };
    const d = await hh.fetchGames(args);
    return [hh.kvKeyGames(args), d];
  }
  // romsgames — ใช้ URL เดียวกับที่ /api/games ใช้ (routes.js handleGames) เพื่อให้ key ตรงกันเป๊ะ
  const url = `${BASE}/roms/${slug}/?page=1&sort=popularity`;
  const d = await fetchPage(url);
  return [kvKeyPage(url), d];
}

export async function warmAll(env) {
  setKvStore(env && env.CONFIG_KV);
  if (!env || !env.CONFIG_KV) {
    setKvStore(null);
    return { warmed: 0, skipped: "ไม่มี KV binding (CONFIG_KV) — อุ่นแคชไม่ได้" };
  }
  const enabled = enabledSources(env);
  const wants = parseWarmConsoles(env);
  const jobs = [];
  // 1) catalog ของทุกแหล่งที่เปิด (nswpedia รายการหมวดเป็นค่าคงที่ในโค้ด ไม่ยิงเว็บ → ไม่ต้องอุ่น)
  if (enabled.includes("romsgames")) {
    jobs.push(() => fetchConsoles().then((d) => [kvKeyConsoles(), d]));
  }
  if (enabled.includes("romsfun")) {
    jobs.push(() => rf.fetchGenres().then((d) => [rf.kvKeyConsoles(), d]));
  }
  if (enabled.includes("gbdev")) {
    jobs.push(() => hh.fetchGenres().then((d) => [hh.kvKeyConsoles(), d]));
  }
  // 2) หน้าลิสต์หน้า 1 ของหมวดที่เลือกไว้ใน WARM_CONSOLES (ทำทีละอัน ไม่ยิงพร้อมกัน)
  let n = 0;
  for (const src of ["romsgames", "nswpedia", "romsfun", "gbdev"]) {
    if (!enabled.includes(src)) continue;
    for (const slug of (wants[src] || []).slice(0, MAX_LISTINGS - n)) {
      n++;
      jobs.push(() => warmListing(src, slug));
    }
  }
  let ok = 0;
  for (const run of jobs) {
    try {
      const [key, data] = await run();
      if (key && data) { await kvPutJson(key, data); ok++; }
    } catch { /* รายการเดียวพลาด → ข้าม รอบหน้าลองใหม่ */ }
  }
  setKvStore(null);   // ปิดการอ่าน KV — isolate นี้ถูกใช้ต่อเป็น request ปกติได้เหมือนเดิม
  return { warmed: ok };
}
