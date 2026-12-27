#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ROM Backend API — REST API สำหรับ app (เว็บ/มือถือ) ที่จะสร้าง
ให้บริการข้อมูลคลังเกม + ลิงก์ดาวน์โหลดจาก romsgames.net ในรูปแบบ JSON
แยกจากหน้าเว็บ UI (roms_app.py) — ตัวนี้ใส่ขึ้นเซิร์ฟเวอร์/รันค้างไว้ให้ app ยิงได้เลย

เริ่มใช้งาน:
    python roms_api.py                                    # http://127.0.0.1:8900
    python roms_api.py --port 9000                        # เปลี่ยนพอร์ต
    python roms_api.py --host 0.0.0.0 --key mysecret      # เปิดให้ภายนอก + บังคับ key

Endpoints (v1):
    GET /                        รายการ endpoint ทั้งหมด + ตัวอย่างการเรียก
    GET /v1/ping                 health check (ไม่บังคับ key)
    GET /v1/catalog              หมวดเครื่องเกมทั้งหมด (105 เครื่อง + ไอคอน + จำนวนเกม)
    GET /v1/consoles/{slug}/games?page=N    เกมในหมวดนั้น (36 เกม/หน้า + ข้อมูลเลื่อนหน้า)
    GET /v1/games?console=slug&page=N       (alias ของด้านบน สำหรับใครชอบ query param)
    GET /v1/search?q=...         ค้นหาเกมทั้งเว็บ
    GET /v1/game?url=...         ข้อมูลหน้าเกม (ชื่อ/เครื่อง/ภาพปก/mediaId)
    GET /v1/link?url=...         ลิงก์ดาวน์โหลดจริง + ขนาดไฟล์ + ที่มา
    GET /v1/download?u=...&name=  ต่อท่อดาวน์โหลดไฟล์จริงผ่าน API (แนบ Referer ให้ รองรับ Range)
    GET /v1/docs                 หน้าเอกสาร (HTML)
    GET /v1/openapi.json         สเปก OpenAPI 3 — เอาไป import Postman / สร้าง client ได้

ข้อควรรู้:
  - ทุก response มี CORS headers (*  + รองรับ preflight OPTIONS) app เว็บเรียกข้ามโดเมนได้
  - Error เป็นรูปแบบเดียว: {"error": "ข้อความ", "code": "bad_request"} + HTTP status ถูกต้อง
  - Cache ผลลัพธ์ 15 นาที ต่อ URL ใส่ ?refresh=1 เพื่อบังคับดึงใหม่
  - API มี throttle 0.3 วินาทีต่อคำขอที่ต้องยิงหาเว็บต้นทาง (ความสุภาพต่อเซิร์ฟเวอร์)
  - /v1/download จำเป็นเพราะเซิร์ฟเวอร์ไฟล์ต้นทางบังคับ header Referer — app โหลดตรงไม่ได้
  - ใช้เฉพาะไลบรารีมาตรฐาน Python 3 ไม่ต้องติดตั้งอะไรเพิ่ม
  - เนื้อหาบนเว็บส่วนใหญ่เป็นลิขสิทธิ์ของเจ้าของเกม โปรดใช้เฉพาะไฟล์ที่กฎหมายพื้นที่ของ
    ท่านอนุญาต เช่น สำรองแผ่นที่ท่านมีอยู่จริง / โฮมเบรว์ / เกมสาธารณสมบัติ
"""

import argparse
import json
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from html import unescape as _h
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = "https://www.romsgames.net"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
POLITE_DELAY = 0.3          # หน่วงก่อนยิงคำขอไปเว็บแต่ละครั้ง
CACHE_TTL = 900             # วินาทีที่จำผลหน้า/ลิงก์ไว้
SERVICE = "roms-backend-api"
VERSION = "1.0.0"

_last_hit = [0.0]
_lock = threading.Lock()
_cache = {}
_started = time.time()


# ================================================================ คอร์ scrape
# (คอร์เดียวกับ roms_app.py — พิสูจน์แล้วว่าทำงานได้, ทำสำเนามาให้ไฟล์นี้ deploy เดี่ยวได้)

def _throttle():
    with _lock:
        wait = POLITE_DELAY - (time.time() - _last_hit[0])
        if wait > 0:
            time.sleep(wait)
        _last_hit[0] = time.time()


def _req(url, data=None, headers=None, timeout=40):
    h = {"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"}
    if headers:
        h.update(headers)
    r = urllib.request.Request(url, data=data, headers=h)
    return urllib.request.urlopen(r, timeout=timeout)


def http_get_text(url):
    with _req(url, headers={"Accept": "text/html,application/xhtml+xml"}) as f:
        return f.read().decode("utf-8", "replace")


def get_download_link(page_url, media_id):
    """POST {page}/?download แล้วคืน dict สรุปลิงก์ + ข้อมูลไฟล์"""
    key = ("link", page_url, media_id)
    hit = _cache.get(key)
    if hit and time.time() - hit["t"] < CACHE_TTL:
        return hit["v"]
    _throttle()
    q = urllib.parse.urlencode({"mediaId": media_id}).encode()
    with _req(page_url + "?download", data=q,
              headers={"Accept": "application/json",
                       "Content-Type": "application/x-www-form-urlencoded"}) as f:
        payload = json.loads(f.read().decode("utf-8", "replace"))
    media = payload.get("media") or {}
    asset = payload.get("asset") or {}
    out = {
        "ok": bool(payload.get("downloadUrl")),
        "url": payload.get("downloadUrl") or "",
        "name": urllib.parse.unquote(payload.get("downloadName") or "file.zip"),
        "size": media.get("size") or 0,
        "source": media.get("sourceName") or "",
        "hits": asset.get("hits") or 0,
        "region": asset.get("region") or "",
    }
    if not out["ok"]:
        raise RuntimeError("เว็บไม่ส่ง downloadUrl กลับมา (อาจถูกจำกัดหรือปรับระบบ)")
    _cache[key] = {"t": time.time(), "v": out}
    return out


RE_MEDIA_ID = re.compile(r'data-media-id="(\d+)"')
RE_TITLE = re.compile(r'property="rv-program-name" content="([^"]+)"')
RE_OG_TITLE = re.compile(r'property="og:title" content="([^"]+)"')
RE_OG_IMAGE = re.compile(r'property="og:image" content="([^"]+)"')
RE_THUMB = re.compile(r'src="(https://cache\.downloadroms\.io/[^"]+\.(?:jpe?g|png|webp))"')

# การ์ดเกมบนหน้ารวม/หน้าค้นหา
RE_CARD_BLOCK = re.compile(r'<a href="/([a-z0-9-]+-rom-[a-z0-9-]+)/"[\s\S]*?</a>')
RE_CARD_IMG = re.compile(r'src="(https://cache\.downloadroms\.io/[^"]+\.(?:jpe?g|png|webp|gif))"')
RE_CARD_TITLE = re.compile(r'class="ml-2[^"]*">\s*([\s\S]*?)</div>')
RE_CARD_ALT = re.compile(r'alt="([^"]*)"')

# การ์ดหมวดเครื่องบน /roms/ (tempered dot — ห้ามข้ามขอบเขต <a>)
RE_CONSOLE_CARD = re.compile(
    r'href="/roms/([a-z0-9-]+)/"[^>]*>'
    r'(?:(?:(?!<a )[\s\S])*?<img src="([^"]+)"[^>]*alt="([^"]*)")?'
    r'(?:(?!<a )[\s\S])*?<div[^>]*>\s*([^<]+?)\s*</div>\s*<div[^>]*>([\d,]+) Games</div>')


def _abs_url(u):
    """ทำ URL รูปภาพให้เป็นแบบเต็มเสมอ — ต้นทางมีทั้ง //host/... (protocol-relative)
    และ /image/... (site-relative) ซึ่ง client บน file:// หรือมือถือจะ resolve ผิด"""
    u = u or ""
    if u.startswith("//"):
        return "https:" + u
    if u.startswith("/"):
        return BASE + u
    return u


def parse_game_page(url, html):
    media_id = RE_MEDIA_ID.search(html)
    title = _h(RE_TITLE.search(html).group(1)) if RE_TITLE.search(html) else ""
    if not title:
        og = RE_OG_TITLE.search(html)
        if og:
            title = _h(og.group(1)).split(" | Download ROMs")[0]
    console = ""
    og = RE_OG_TITLE.search(html)
    if og and " - " in og.group(1):
        console = _h(og.group(1)).split(" | Download ROMs")[0].split(" - ", 1)[1]
    og_img = RE_OG_IMAGE.search(html)
    thumb = _h(og_img.group(1)) if og_img else (RE_THUMB.search(html).group(1)
                                                if RE_THUMB.search(html) else "")
    return {
        "mode": "game", "url": url, "mediaId": int(media_id.group(1)),
        "title": title, "console": console, "thumb": _abs_url(thumb),
    }


def parse_game_cards(html):
    """ดึงการ์ดเกม (slug / ชื่อ / ภาพปก) จากหน้ารวมหรือหน้าค้นหา"""
    games, seen = [], set()
    for m in RE_CARD_BLOCK.finditer(html):
        slug = m.group(1)
        if slug in seen:
            continue
        block = m.group(0)
        t = RE_CARD_TITLE.search(block)
        if not t:  # ลิงก์ปุ่มชิปท้ายหน้าไม่มีการ์ดชื่อ → ข้าม
            continue
        title = re.sub(r"\s+", " ", _h(re.sub(r"<[^>]+>", " ", t.group(1)))).strip()
        img = RE_CARD_IMG.search(block)
        alt = RE_CARD_ALT.search(block)
        seen.add(slug)
        games.append({
            "slug": slug, "url": BASE + "/" + slug + "/",
            "title": title or (alt.group(1) if alt else slug.replace("-", " ")),
            "thumb": _abs_url(_h(img.group(1))) if img else "",
        })
    return games


def parse_listing_page(url, html):
    games = parse_game_cards(html)
    page_nums = []
    for m in re.finditer(r'href="/roms/[a-z0-9-]+/\?page=(\d+)', html):
        n = int(m.group(1))
        if n not in page_nums:
            page_nums.append(n)
    page_nums.sort()
    m = re.search(r'[?&]page=(\d+)', url)
    cur = int(m.group(1)) if m else 1
    return {
        "mode": "listing", "url": url, "games": games,
        "page": cur, "pages": page_nums,
        "prev": (cur - 1) if (cur - 1) in page_nums else None,
        "next": (cur + 1) if (cur + 1) in page_nums else None,
    }


def _cached(key, producer, refresh=False):
    if refresh:
        _cache.pop(key, None)
    hit = _cache.get(key)
    if hit and time.time() - hit["t"] < CACHE_TTL:
        return hit["v"]
    data = producer()
    _cache[key] = {"t": time.time(), "v": data}
    return data


def fetch_page(url, refresh=False):
    def produce():
        _throttle()
        html = http_get_text(url)
        return parse_game_page(url, html) if RE_MEDIA_ID.search(html) \
            else parse_listing_page(url, html)
    return _cached(("page", url), produce, refresh)


def fetch_consoles(refresh=False):
    """รายชื่อหมวดเครื่องเกมทั้งหมดจากหน้า /roms/ (เรียงตามความนิยมของเว็บต้นทาง)"""
    def produce():
        _throttle()
        html = http_get_text(BASE + "/roms/")
        out, seen = [], set()
        for m in RE_CONSOLE_CARD.finditer(html):
            slug, icon, alt, name, cnt = m.groups()
            if slug in seen:
                continue
            seen.add(slug)
            out.append({
                "slug": slug, "url": f"{BASE}/roms/{slug}/",
                "name": _h(alt or name).strip(),
                "count": int(cnt.replace(",", "")),
                "icon": _abs_url(_h(icon or "")),
            })
        return out
    return _cached(("consoles",), produce, refresh)


def fetch_search(q, refresh=False):
    """ค้นหาเกมทั้งเว็บ (หน้า /search/?q=... ของเว็บต้นทาง)"""
    def produce():
        _throttle()
        url = BASE + "/search/?q=" + urllib.parse.quote(q)
        html = http_get_text(url)
        return {"mode": "listing", "url": url, "games": parse_game_cards(html),
                "page": 1, "pages": [], "prev": None, "next": None}
    return _cached(("search", q.lower()), produce, refresh)


# ================================================================ เอกสาร API

ENDPOINTS = [
    ("GET", "/", "รายการ endpoint ทั้งหมด (JSON) + ตัวอย่างการเรียก", False),
    ("GET", "/v1/ping", "health check — ตอบสถานะเซิร์ฟเวอร์ (ไม่บังคับ key)", False),
    ("GET", "/v1/catalog", "หมวดเครื่องเกมทั้งหมด: slug, name, count, icon (เรียงตามความนิยม)", True),
    ("GET", "/v1/consoles/{slug}/games?page=1", "เกมในหมวด: 36 เกม/หน้า พร้อม page, prev, next, pages, ภาพปก", True),
    ("GET", "/v1/games?console={slug}&page=1", "alias ของ endpoint ด้านบน (query-param style)", True),
    ("GET", "/v1/search?q=zelda", "ค้นหาชื่อเกมทั้งเว็บ (หน้าละ ~50 ผลลัพธ์)", True),
    ("GET", "/v1/game?url={game_url}", "ข้อมูลหน้าเกม: title, console, thumb, mediaId", True),
    ("GET", "/v1/link?url={game_url}", "ลิงก์ดาวน์โหลดจริง + name, size, source, hits, region", True),
    ("GET", "/v1/download?u={file_url}&name={file_name}", "สตรีมไฟล์จริงผ่าน API (แนบ Referer ให้, รองรับ Range)", True),
    ("GET", "/v1/docs", "หน้าเอกสารฉบับมนุษย์ (HTML)", False),
    ("GET", "/v1/openapi.json", "สเปก OpenAPI 3.0 สำหรับ import ลง Postman / สร้าง client", False),
]

DOCS_HTML = r"""<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ROM Backend API — เอกสาร v1</title>
<style>
:root{--bg:#0b1220;--card:#111a2e;--line:#22304d;--txt:#e6edf7;--dim:#8ea0bd;
--acc:#10e9b0;--acc2:#4686ff;--warn:#ffb86b}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--txt);
font-family:'Segoe UI',system-ui,-apple-system,'Noto Sans Thai',sans-serif;line-height:1.6}
.wrap{max-width:880px;margin:0 auto;padding:20px clamp(12px,3vw,24px) 48px}
h1{font-size:clamp(1.3rem,4vw,1.9rem)}
h1 code{color:var(--acc);font-size:.8em}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;
padding:16px clamp(12px,3vw,20px);margin-bottom:16px}
table{width:100%;border-collapse:collapse;font-size:.9rem}
th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{color:var(--dim);font-weight:600}
.m{color:var(--acc);font-family:ui-monospace,Consolas,monospace;font-weight:700}
.p{font-family:ui-monospace,Consolas,monospace;font-size:.85rem;word-break:break-all}
code{background:#0a1120;padding:2px 6px;border-radius:6px;color:var(--acc);word-break:break-all}
pre{background:#0a1120;border:1px solid var(--line);border-radius:10px;padding:12px;
overflow-x:auto;font-size:.82rem;color:var(--warn)}
.dim{color:var(--dim)}
b.acc{color:var(--acc)}
ul{margin:8px 0;padding-left:22px}
li{margin:5px 0}
.note{color:var(--dim);font-size:.82rem}
</style>
</head>
<body>
<div class="wrap">
  <h1>🎮 ROM Backend API <code>v1</code></h1>
  <p class="dim">REST API สำหรับ app (เว็บ/มือถือ) — ข้อมูลคลังเกมและลิงก์ดาวน์โหลดจาก
  romsgames.net ในรูปแบบ JSON ทุก response มี CORS headers เรียกจากโดเมนไหนก็ได้</p>

  <div class="card">
    <h3>Endpoints</h3>
    <table>
      <tr><th>Method</th><th>Path</th><th>คำอธิบาย</th></tr>
      __ROWS__
    </table>
    <p class="note">🔒 ช่อง "key" ที่เครื่องหมายว่า <b>ต้องใช้</b> หมายถึงถ้าเซิร์ฟเวอร์รันด้วย
    <code>--key</code> endpoint เหล่านี้ต้องแนบ key ด้วย (header <code>X-API-Key</code> หรือ <code>?key=</code>)</p>
  </div>

  <div class="card">
    <h3>ตัวอย่างการเรียก (curl)</h3>
<pre># หมวดเครื่องเกมทั้งหมด
curl "http://127.0.0.1:8900/v1/catalog"

# เกมในหมวด Gameboy Advance หน้า 1
curl "http://127.0.0.1:8900/v1/consoles/gameboy-advance/games?page=1"

# ค้นหาเกม
curl "http://127.0.0.1:8900/v1/search?q=zelda"

# ขอลิงก์ดาวน์โหลดจริงของเกม (เอา url จากผลลัพธ์ข้างบน)
curl "http://127.0.0.1:8900/v1/link?url=https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/"

# ดาวน์โหลดไฟล์จริงผ่าน API (แนบ Referer ให้อัตโนมัติ)
curl -L -o game.zip "http://127.0.0.1:8900/v1/download?u=ลิงก์ไฟล์&name=game.zip"

# กรณีตั้ง --key
curl -H "X-API-Key: mysecret" "http://127.0.0.1:8900/v1/catalog"</pre>
  </div>

  <div class="card">
    <h3>Flow ที่แนะนำสำหรับ app</h3>
    <ul>
      <li><code>/v1/catalog</code> → สร้างหน้าหมวดเครื่อง (cache ไว้ใน app ได้)</li>
      <li><code>/v1/consoles/{slug}/games?page=N</code> → กริดเกม + เลื่อนหน้า (ใช้ <code>next</code>/<code>prev</code> ที่ API ส่งมาให้)</li>
      <li><code>/v1/search?q=</code> → ช่องค้นหา</li>
      <li>เมื่อผู้ใช้กดโหลด: <code>/v1/link?url=</code> → ได้ <code>link.url</code> + <code>link.name</code>
      → โหลดไฟล์จาก <code>/v1/download?u={link.url}&amp;name={link.name}</code>
      (ห้ามโหลดจากลิงก์ตรง เพราะเซิร์ฟเวอร์ไฟล์บังคับ Referer)</li>
      <li>ลิงก์มีอายุจำกัด (มีวันที่ฝังในรหัส) — โหลดไม่ได้ให้เรียก <code>/v1/link</code> ใหม่</li>
      <li>ใส่ <code>?refresh=1</code> ที่ endpoint ข้อมูลเพื่อบังคับดึงข้อมูลใหม่จากต้นทาง</li>
    </ul>
  </div>

  <div class="card">
    <h3>รูปแบบ Error</h3>
    <p>ทุก error เป็น JSON เดียวกัน พร้อม HTTP status ที่ถูกต้อง:</p>
<pre>{ "error": "ชื่อหมวดเครื่องไม่ถูกต้อง", "code": "bad_request" }   // 400
{ "error": "ติดต่อเว็บไม่สำเร็จ: ...", "code": "upstream_error" }  // 502
{ "error": "API key ไม่ถูกต้อง", "code": "unauthorized" }          // 401</pre>
    <p class="note">code ที่เป็นไปได้: bad_request, not_found, unauthorized, upstream_error, server_error</p>
  </div>

  <div class="card">
    <h3>เครื่องมือสำหรับนักพัฒนา</h3>
    <ul>
      <li><a href="/v1/openapi.json" style="color:var(--acc2)">/v1/openapi.json</a> —
      สเปก OpenAPI 3.0: import ลง Postman/Insomnia หรือใช้ openapi-generator สร้าง client ได้เลย</li>
      <li><a href="/" style="color:var(--acc2)">/</a> — รายการ endpoint แบบ JSON (ให้ app ใช้ introspect ได้)</li>
    </ul>
  </div>

  <p class="note">⚖️ ไฟล์ ROM ส่วนใหญ่มีลิขสิทธิ์ — โปรดใช้เฉพาะที่กฎหมายอนุญาต
  (สำรองแผ่นของตนเอง / โฮมเบรว์ / สาธารณสมบัติ) | service __SERVICE__ v__VERSION__</p>
</div>
</body>
</html>
"""

# ---- ตัวช่วยสร้าง parameter สำหรับสเปก OpenAPI ----
def _q_param(name, desc, required=False):
    return {"name": name, "in": "query", "required": required,
            "schema": {"type": "string"}, "description": desc}


def _path_param(name, desc):
    return {"name": name, "in": "path", "required": True,
            "schema": {"type": "string"}, "description": desc}


def _refresh_param():
    return {"name": "refresh", "in": "query", "required": False,
            "schema": {"type": "string", "enum": ["1"]},
            "description": "ใส่ 1 เพื่อบังคับดึงข้อมูลใหม่จากต้นทาง (ข้าม cache)"}


OPENAPI = {
    "openapi": "3.0.3",
    "info": {
        "title": "ROM Backend API",
        "description": "REST API ข้อมูลคลังเกม + ลิงก์ดาวน์โหลดจาก romsgames.net "
                       "สำหรับ app (เว็บ/มือถือ) — ทุก response มี CORS headers",
        "version": VERSION,
    },
    "servers": [{"url": "http://127.0.0.1:8900", "description": "เซิร์ฟเวอร์ท้องถิ่น"}],
    "paths": {
        "/v1/ping": {"get": {"summary": "Health check", "operationId": "ping",
                             "security": [], "responses": {"200": {"description": "สถานะเซิร์ฟเวอร์"}}}},
        "/v1/catalog": {"get": {"summary": "หมวดเครื่องเกมทั้งหมด", "operationId": "catalog",
                                "parameters": [_refresh_param()],
                                "responses": {"200": {"description": "รายการ 105 เครื่อง (slug, name, count, icon)"}}}},
        "/v1/consoles/{slug}/games": {"get": {"summary": "เกมในหมวด (36 เกม/หน้า)", "operationId": "consoleGames",
                                              "parameters": [_path_param("slug", "slug ของหมวด เช่น gameboy-advance"),
                                                             _q_param("page", "เลขหน้า (เริ่มที่ 1)"),
                                                             _refresh_param()],
                                              "responses": {"200": {"description": "เกม + ข้อมูลเลื่อนหน้า"}}}},
        "/v1/games": {"get": {"summary": "เกมในหมวด (alias query-param)", "operationId": "consoleGamesQuery",
                              "parameters": [_q_param("console", "slug ของหมวด", True),
                                             _q_param("page", "เลขหน้า"),
                                             _refresh_param()],
                              "responses": {"200": {"description": "เกม + ข้อมูลเลื่อนหน้า"}}}},
        "/v1/search": {"get": {"summary": "ค้นหาเกมทั้งเว็บ", "operationId": "search",
                               "parameters": [_q_param("q", "คำค้น (ภาษาอังกฤษ)", True), _refresh_param()],
                               "responses": {"200": {"description": "ผลค้นหา ~50 รายการ"}}}},
        "/v1/game": {"get": {"summary": "ข้อมูลหน้าเกม", "operationId": "gameInfo",
                             "parameters": [_q_param("url", "URL หน้าเกม romsgames.net", True), _refresh_param()],
                             "responses": {"200": {"description": "title, console, thumb, mediaId"}}}},
        "/v1/link": {"get": {"summary": "ลิงก์ดาวน์โหลดจริงของเกม", "operationId": "downloadLink",
                             "parameters": [_q_param("url", "URL หน้าเกม romsgames.net", True), _refresh_param()],
                             "responses": {"200": {"description": "ข้อมูลเกม + link {url, name, size, source, hits, region}"}}}},
        "/v1/download": {"get": {"summary": "สตรีมไฟล์จริง (แนบ Referer ให้, รองรับ Range)",
                                 "operationId": "downloadFile",
                                 "parameters": [_q_param("u", "ลิงก์ไฟล์จาก link.url", True),
                                                _q_param("name", "ชื่อไฟล์ที่ต้องการ")],
                                 "responses": {"200": {"description": "binary stream"},
                                               "206": {"description": "partial content (Range)"}}}},
        "/v1/openapi.json": {"get": {"summary": "สเปกนี้", "operationId": "openapi",
                                     "security": [], "responses": {"200": {"description": "OpenAPI JSON"}}}},
    },
    "components": {"securitySchemes": {
        "ApiKeyAuth": {"type": "apiKey", "in": "header", "name": "X-API-Key"}}},
}


# ================================================================ เซิร์ฟเวอร์

def _valid_game_url(url):
    try:
        host = urllib.parse.urlparse(url).netloc
    except ValueError:
        return False
    return "romsgames.net" in host and url.startswith("http")


def _valid_file_url(url):
    host = urllib.parse.urlparse(url).netloc
    return url.startswith("https://") and host in ("static.romsgames.net", "www.romsgames.net")


class ApiHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = f"RomAPI/{VERSION}"
    api_key = None  # กำหนดใน main()

    def log_message(self, fmt, *args):  # access log แบบสั้น
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    # ---- ตัวช่วย response -------------------------------------------------
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-API-Key")
        self.send_header("Access-Control-Max-Age", "86400")

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _error(self, msg, code=400, err="bad_request"):
        self._json({"error": str(msg), "code": err}, code)

    def _html(self, body, code=200):
        data = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    # ---- auth -------------------------------------------------------------
    def _authed(self):
        if not ApiHandler.api_key:
            return True
        if self.headers.get("X-API-Key") == ApiHandler.api_key:
            return True
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        return (qs.get("key") or [""])[0] == ApiHandler.api_key

    # ---- routes -----------------------------------------------------------
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        path = u.path.rstrip("/") or "/"
        qs = urllib.parse.parse_qs(u.query)
        refresh = (qs.get("refresh") or [""])[0] == "1"
        try:
            if path == "/":
                if not self._authed():
                    return self._error("API key ไม่ถูกต้อง — ส่งทาง header X-API-Key หรือ ?key=",
                                       401, "unauthorized")
                return self._service_info()
            if path == "/v1/ping":
                return self._json({"ok": True, "service": SERVICE, "version": VERSION,
                                   "time": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                                   "uptime_sec": round(time.time() - _started, 1)})
            if path == "/v1/docs":
                return self._html(self._docs_html())
            if path == "/v1/openapi.json":
                spec = json.loads(json.dumps(OPENAPI))  # deep copy
                if ApiHandler.api_key:
                    for p in spec["paths"].values():
                        p["get"]["security"] = [{"ApiKeyAuth": []}]
                    spec["security"] = [{"ApiKeyAuth": []}]
                return self._json(spec)
            # จุดนี้ต่อไปต้อง authed ทั้งหมด
            if not self._authed():
                return self._error("API key ไม่ถูกต้อง — ส่งทาง header X-API-Key หรือ ?key=",
                                   401, "unauthorized")
            if path == "/v1/catalog":
                return self._json({"mode": "catalog", "count": None,
                                   "consoles": fetch_consoles(refresh=refresh)})
            if path == "/v1/games":
                return self._games((qs.get("console") or [""])[0].strip(),
                                   (qs.get("page") or [1])[0], refresh)
            m = re.fullmatch(r"/v1/consoles/([a-z0-9-]{2,60})/games", path)
            if m:
                return self._games(m.group(1), (qs.get("page") or [1])[0], refresh)
            if path == "/v1/search":
                q = (qs.get("q") or [""])[0].strip()[:60]
                if not q:
                    return self._error("ระบุคำค้นหา: ?q=...")
                data = fetch_search(q, refresh=refresh)
                return self._json({"mode": "search", "query": q,
                                   "count": len(data["games"]), "games": data["games"]})
            if path == "/v1/game":
                return self._game((qs.get("url") or [""])[0].strip(), refresh)
            if path == "/v1/link":
                return self._link((qs.get("url") or [""])[0].strip(), refresh)
            if path == "/v1/download":
                return self._download((qs.get("u") or [""])[0],
                                      (qs.get("name") or [""])[0])
            return self._error(f"ไม่พบ endpoint: {path} — ดูรายการทั้งหมดที่ GET /", 404, "not_found")
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as e:
            self._error(f"ติดต่อเว็บต้นทางไม่สำเร็จ: {e}", 502, "upstream_error")
        except RuntimeError as e:
            self._error(e, 502, "upstream_error")
        except (BrokenPipeError, ConnectionResetError):
            pass  # ลูกค้าตัดการเชื่อมต่อกลางคัน (เช่น user กดยกเลิกดาวน์โหลด)
        except Exception as e:
            self._error(f"{type(e).__name__}: {e}", 500, "server_error")

    # ---- handlers ---------------------------------------------------------
    def _games(self, slug, page_raw, refresh):
        if not re.fullmatch(r"[a-z0-9-]{2,60}", slug):
            return self._error("ชื่อหมวดเครื่อง (console) ไม่ถูกต้อง — ดูรายชื่อที่ /v1/catalog")
        try:
            page = int(page_raw)
        except (TypeError, ValueError):
            page = 1
        page = max(1, min(page, 500))
        data = fetch_page(f"{BASE}/roms/{slug}/?page={page}&sort=popularity", refresh=refresh)
        if data["mode"] != "listing":  # หมวดมีเกมเดียวเว็บเด้งไปหน้าเกม
            return self._json({"mode": "listing", "console": slug, "page": page,
                               "pages": [], "prev": None, "next": None, "games": []})
        return self._json({"mode": "listing", "console": slug, **data,
                           "count": len(data["games"])})

    def _game(self, url, refresh):
        if not _valid_game_url(url):
            return self._error("url ต้องเป็นหน้าเกมของ romsgames.net เช่น "
                               "https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/")
        data = fetch_page(url, refresh=refresh)
        if data["mode"] != "game":
            return self._error("URL นี้เป็นหน้ารวม ไม่ใช่หน้าเกม — ใช้ /v1/games สำหรับหน้ารวม")
        return self._json(data)

    def _link(self, url, refresh):
        if not _valid_game_url(url):
            return self._error("url ต้องเป็นหน้าเกมของ romsgames.net เช่น "
                               "https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/")
        page = fetch_page(url, refresh=refresh)
        if page["mode"] != "game":
            return self._error("URL นี้เป็นหน้ารวม ไม่ใช่หน้าเกม — ใช้ /v1/games สำหรับหน้ารวม")
        if refresh:
            _cache.pop(("link", page["url"], page["mediaId"]), None)
        link = get_download_link(page["url"], page["mediaId"])
        out = dict(page)
        out["link"] = link
        return self._json(out)

    def _download(self, file_url, name):
        if not _valid_file_url(file_url):
            return self._error("ลิงก์ไฟล์ไม่ถูกต้อง (อนุญาตเฉพาะโดเมน static.romsgames.net / www.romsgames.net)")
        _throttle()
        req = urllib.request.Request(file_url, headers={
            "User-Agent": UA,
            "Referer": BASE + "/",  # เซิร์ฟเวอร์ไฟล์บังคับมี Referer
            "Accept": "*/*",
        })
        rng = self.headers.get("Range")
        if rng:
            req.add_header("Range", rng)
        try:
            upstream = urllib.request.urlopen(req, timeout=60)
        except urllib.error.HTTPError as e:
            return self._error(f"เว็บไฟล์ปฏิเสธ: HTTP {e.code} — ลิงก์อาจหมดอายุ ให้เรียก /v1/link ใหม่",
                               502, "upstream_error")
        with upstream:
            self.send_response(upstream.status)
            has_len = False
            for k in ("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"):
                v = upstream.headers.get(k)
                if v:
                    self.send_header(k, v)
                    has_len = has_len or (k == "Content-Length")
            safe = re.sub(r'[^A-Za-z0-9._ ()\-\[\]]', '_', name or "rom.zip")
            utf8 = urllib.parse.quote(name or "rom.zip")
            self.send_header("Content-Disposition",
                             f'attachment; filename="{safe}"; filename*=UTF-8\'\'{utf8}')
            self._cors()
            if not has_len:
                self.send_header("Connection", "close")
                self.close_connection = True
            self.end_headers()
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def _service_info(self):
        self._json({
            "service": SERVICE, "version": VERSION,
            "description": "REST API ข้อมูลคลังเกม + ลิงก์ดาวน์โหลดจาก romsgames.net",
            "docs": "/v1/docs", "openapi": "/v1/openapi.json",
            "auth": ("ส่ง X-API-Key header หรือ ?key= — เซิร์ฟเวอร์นี้รันด้วย --key"
                     if ApiHandler.api_key else "ไม่บังคับ (เซิร์ฟเวอร์ไม่ได้ตั้ง --key)"),
            "note": "ลิงก์ไฟล์ต้นทางบังคับ Referer — app ต้องโหลดไฟล์ผ่าน /v1/download เท่านั้น",
            "endpoints": [{"method": m, "path": p, "desc": d, "needs_key_when_set": k}
                          for m, p, d, k in ENDPOINTS],
            "examples": [
                "/v1/catalog",
                "/v1/consoles/gameboy-advance/games?page=1",
                "/v1/search?q=zelda",
                "/v1/link?url=https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/",
            ],
        })

    def _docs_html(self):
        rows = "".join(
            f'<tr><td class="m">{m}</td><td class="p">{p}</td><td>{d}'
            f'{" <span class=\"dim\">🔑</span>" if k and ApiHandler.api_key else ""}</td></tr>'
            for m, p, d, k in ENDPOINTS)
        return DOCS_HTML.replace("__ROWS__", rows) \
                        .replace("__SERVICE__", SERVICE) \
                        .replace("__VERSION__", VERSION)


# ================================================================ เริ่มรัน

def run_api(host="127.0.0.1", port=8900, key=None):
    ApiHandler.api_key = key
    srv = ThreadingHTTPServer((host, port), ApiHandler)
    print("=" * 62)
    print(f" ROM Backend API v{VERSION} — คลังเกม romsgames.net")
    print(f" Base URL : http://{host}:{srv.server_address[1]}")
    print(f" เอกสาร   : http://{host}:{srv.server_address[1]}/v1/docs")
    print(f" OpenAPI  : http://{host}:{srv.server_address[1]}/v1/openapi.json")
    print(f" API key  : {'เปิดใช้ (' + key[:4] + '...) ส่งทาง X-API-Key หรือ ?key=' if key else 'ปิด (ทุกคนเรียกได้)'}")
    print(" ปิดเซิร์ฟเวอร์ = Ctrl+C")
    print("=" * 62)
    if host == "0.0.0.0" and not key:
        print("⚠️  เปิด 0.0.0.0 โดยไม่มี --key = ทุกคนในเครือข่ายเรียกได้ แนะนำตั้ง --key")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nปิด API เซิร์ฟเวอร์แล้ว 👋")


def main():
    ap = argparse.ArgumentParser(description="ROM Backend API — REST API สำหรับ app (romsgames.net)")
    ap.add_argument("--host", default="127.0.0.1",
                    help="ที่อยู่ที่ bind (ค่าเริ่มต้น 127.0.0.1; ใช้ 0.0.0.0 เพื่อเปิดให้ภายนอก)")
    ap.add_argument("--port", type=int, default=8900)
    ap.add_argument("--key", help="บังคับ API key (app ต้องส่ง header X-API-Key หรือ ?key=)")
    a = ap.parse_args()
    run_api(host=a.host, port=a.port, key=a.key)


if __name__ == "__main__":
    main()
