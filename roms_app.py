#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ROM Catalog & Downloader — คลังเกม romsgames.net ในหน้าเว็บของเรา
================================================================
วิธีใช้ (โหมดแอป / มีหน้าจอ):
    python roms_app.py
    → เปิดเบราว์เซอร์ที่ http://127.0.0.1:8765
    → แท็บ "คลังเกม": เลือกหมวดเครื่อง → เลือกเกม → กดโหลดได้เลยในแอป
    → แท็บ "วาง URL": สำหรับวางลิงค์หน้าเกม/หน้ารวมจากเว็บโดยตรง

วิธีใช้ (โหมด command line):
    python roms_app.py --cli https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/
    python roms_app.py --cli <url1> <url2> --out links.txt

หมายเหตุการทำงาน:
  - ลิงค์ไฟล์จริงได้จากการ POST ไปที่ {หน้าเกม}/?download (body: mediaId=...)
  - เซิร์ฟเวอร์ไฟล์ (static.romsgames.net) บังคับว่า request ต้องมี header Referer
    (ค่าอะไรก็ได้) มิฉะนั้นจะตอบ 500 "Invalid request (bad hand off)"
    → แอปจึงต่อท่อดาวน์โหลดผ่านตัวเอง (/api/file) โดยแนบ Referer ให้
  - ใช้เฉพาะไลบรารีมาตรฐานของ Python ไม่ต้องติดตั้งอะไรเพิ่ม
  - เนื้อหาบนเว็บส่วนใหญ่เป็นลิขสิทธิ์ของเจ้าของเกม โปรดใช้ยูทิลนี้กับ
    ไฟล์ที่กฎหมายในพื้นที่ของท่านอนุญาต เช่น สำรองแผ่นที่ท่านมีอยู่จริง /
    โฮมเบรว์ / เกมสาธารณสมบัติ
"""

import argparse
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from html import unescape as _h
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = "https://www.romsgames.net"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
POLITE_DELAY = 0.3          # หน่วงก่อนยิงคำขอไปเว็บแต่ละครั้ง (ความสุภาพต่อเซิร์ฟเวอร์)
CACHE_TTL = 900             # วินาทีที่จำผลหน้า/ลิงค์ไว้

_last_hit = [0.0]
_lock = threading.Lock()
_cache = {}


# ---------------------------------------------------------------- HTTP พื้นฐาน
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
    """POST {page}/?download แล้วคืน dict สรุปลิงค์ + ข้อมูลไฟล์"""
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


# ---------------------------------------------------------------- แยกวิเคราะห์หน้า
RE_MEDIA_ID = re.compile(r'data-media-id="(\d+)"')
RE_TITLE = re.compile(r'property="rv-program-name" content="([^"]+)"')
RE_OG_TITLE = re.compile(r'property="og:title" content="([^"]+)"')
RE_OG_IMAGE = re.compile(r'property="og:image" content="([^"]+)"')
RE_THUMB = re.compile(r'src="(https://cache\.downloadroms\.io/[^"]+\.(?:jpe?g|png|webp))"')

# การ์ดเกมบนหน้ารวม/หน้าค้นหา: <a href="/xxx-rom-yyy/"> ... <img ...> ... <div class="ml-2 ...">ชื่อ</div> ... </a>
RE_CARD_BLOCK = re.compile(r'<a href="/([a-z0-9-]+-rom-[a-z0-9-]+)/"[\s\S]*?</a>')
RE_CARD_IMG = re.compile(r'src="(https://cache\.downloadroms\.io/[^"]+\.(?:jpe?g|png|webp|gif))"')
RE_CARD_TITLE = re.compile(r'class="ml-2[^"]*">\s*([\s\S]*?)</div>')
RE_CARD_ALT = re.compile(r'alt="([^"]*)"')

# การ์ดหมวดเครื่องบน /roms/ : ห้ามข้ามขอบเขต <a> (tempered dot) กันจับผิดตำแหน่ง
RE_CONSOLE_CARD = re.compile(
    r'href="/roms/([a-z0-9-]+)/"[^>]*>'
    r'(?:(?:(?!<a )[\s\S])*?<img src="([^"]+)"[^>]*alt="([^"]*)")?'
    r'(?:(?!<a )[\s\S])*?<div[^>]*>\s*([^<]+?)\s*</div>\s*<div[^>]*>([\d,]+) Games</div>')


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
        "title": title, "console": console,
        "thumb": thumb,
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
            "thumb": _h(img.group(1)) if img else "",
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


def fetch_page(url):
    key = ("page", url)
    hit = _cache.get(key)
    if hit and time.time() - hit["t"] < CACHE_TTL:
        return hit["v"]
    _throttle()
    html = http_get_text(url)
    data = parse_game_page(url, html) if RE_MEDIA_ID.search(html) else parse_listing_page(url, html)
    _cache[key] = {"t": time.time(), "v": data}
    return data


def fetch_consoles():
    """รายชื่อหมวดเครื่องเกมทั้งหมดจากหน้า /roms/ (เรียงตามความนิยมของเว็บต้นทาง)"""
    key = ("consoles",)
    hit = _cache.get(key)
    if hit and time.time() - hit["t"] < CACHE_TTL:
        return hit["v"]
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
            "icon": _h(icon or ""),
        })
    data = {"mode": "catalog", "consoles": out}
    _cache[key] = {"t": time.time(), "v": data}
    return data


def fetch_search(q):
    """ค้นหาเกมทั้งเว็บ (หน้า /search/?q=... ของเว็บต้นทาง)"""
    key = ("search", q.lower())
    hit = _cache.get(key)
    if hit and time.time() - hit["t"] < CACHE_TTL:
        return hit["v"]
    _throttle()
    url = BASE + "/search/?q=" + urllib.parse.quote(q)
    html = http_get_text(url)
    data = {"mode": "listing", "url": url, "games": parse_game_cards(html),
            "page": 1, "pages": [], "prev": None, "next": None}
    _cache[key] = {"t": time.time(), "v": data}
    return data


# ---------------------------------------------------------------- หน้าเว็บของแอป
PAGE_HTML = r"""<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ROM Catalog — romsgames.net</title>
<style>
:root{--bg:#0b1220;--card:#111a2e;--line:#22304d;--txt:#e6edf7;--dim:#8ea0bd;
--acc:#10e9b0;--acc2:#4686ff;--bad:#ff6b6b}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--txt);
font-family:'Segoe UI',system-ui,-apple-system,'Noto Sans Thai',sans-serif;line-height:1.55}
.wrap{max-width:1080px;margin:0 auto;padding:16px clamp(12px,3vw,24px) 48px}
h1{font-size:clamp(1.25rem,4.5vw,1.8rem);margin:.2rem 0 .2rem}
h1 .fa{color:var(--acc)}
.sub{color:var(--dim);font-size:.92rem;margin:0 0 14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;
padding:clamp(12px,3vw,20px);margin-bottom:16px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:10px}
button{cursor:pointer;border:none;border-radius:10px;padding:11px 18px;font-size:.95rem;font-weight:600}
.b-main{background:var(--acc);color:#04211a;flex-grow:1;min-width:170px}
.b-main:disabled,.b-ghost:disabled{opacity:.55;cursor:wait}
.b-ghost{background:transparent;color:var(--dim);border:1px solid var(--line)}
.b-sm{background:#1a2540;color:var(--txt);padding:8px 13px;font-size:.85rem}
label.opt{color:var(--dim);font-size:.88rem;display:flex;gap:6px;align-items:center}
input[type=number]{width:64px;background:#0d1526;color:var(--txt);
border:1px solid var(--line);border-radius:8px;padding:6px 8px}
textarea{width:100%;min-height:88px;background:#0d1526;color:var(--txt);
border:1px solid var(--line);border-radius:10px;padding:10px 12px;font-size:.95rem;resize:vertical}
textarea:focus,button:focus,.inp:focus{outline:2px solid var(--acc2)}
.inp{flex:1;min-width:150px;background:#0d1526;color:var(--txt);
border:1px solid var(--line);border-radius:10px;padding:10px 12px;font-size:.95rem}
.status{color:var(--dim);font-size:.9rem;margin:6px 0 12px;white-space:pre-wrap}
.status.err{color:var(--bad)}
.note{color:var(--dim);font-size:.8rem;margin-top:12px;border-top:1px dashed var(--line);padding-top:10px}
.tabs{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}
.tab{background:#0d1526;border:1px solid var(--line);color:var(--dim);
padding:9px 18px;border-radius:999px;font-weight:600;font-size:.95rem}
.tab.on{background:var(--acc);color:#04211a;border-color:var(--acc)}
.tab-doc{margin-left:auto;text-decoration:none;color:var(--acc2);
border:1px dashed var(--acc2);padding:8px 16px;border-radius:999px;
font-size:.9rem;font-weight:600}
/* หมวดเครื่องเกม */
.chips{display:grid;grid-template-columns:repeat(auto-fill,minmax(158px,1fr));gap:8px}
.chip{display:flex;gap:9px;align-items:center;text-align:left;background:#0d1526;
border:1px solid var(--line);border-radius:12px;padding:8px 10px;font-weight:500}
.chip:hover{border-color:var(--acc2);transform:translateY(-1px)}
.chip img{width:34px;height:34px;object-fit:contain;flex:none;background:#1a2540;border-radius:8px}
.chip .cn{font-size:.85rem;font-weight:700;line-height:1.25;color:var(--txt)}
.chip .cc{font-size:.72rem;color:var(--dim)}
/* กริดเกม */
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:10px}
.g{position:relative;background:#0d1526;border:1px solid var(--line);border-radius:12px;
padding:9px;cursor:pointer;display:flex;flex-direction:column;gap:6px}
.g:hover{border-color:var(--acc2)}
.g:has(input:checked){border-color:var(--acc);box-shadow:0 0 0 1px var(--acc)}
.g img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:8px;background:#1a2540}
.g .ph{width:100%;aspect-ratio:1;display:flex;align-items:center;justify-content:center;
background:#1a2540;border-radius:8px;font-size:1.7rem;color:var(--dim)}
.g .gt{font-size:.8rem;line-height:1.3;color:var(--txt);
max-height:2.6em;overflow:hidden;word-break:break-word}
.g input{position:absolute;top:7px;left:7px;width:19px;height:19px;
accent-color:var(--acc);z-index:2;cursor:pointer}
.g .q{position:absolute;top:6px;right:6px;background:var(--acc2);color:#fff;
border:none;border-radius:8px;padding:3px 9px;font-size:.85rem;z-index:2}
.g .q:hover{background:var(--acc);color:#04211a}
.pager{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.pager button{background:#1a2540;color:var(--txt);padding:6px 12px;font-size:.85rem}
.pager button.on{background:var(--acc);color:#04211a}
.pager .dots{color:var(--dim)}
/* แถบเลือกลอยล่าง */
.selbar{position:sticky;bottom:10px;z-index:30;display:flex;gap:10px;align-items:center;
flex-wrap:wrap;background:#0f1a30;border:1px solid var(--acc2);border-radius:14px;
padding:10px 14px;box-shadow:0 6px 24px rgba(0,0,0,.55);margin:6px 0 16px}
/* การ์ดผลลัพธ์ */
.game{display:flex;gap:12px;padding:12px;border:1px solid var(--line);
border-radius:12px;background:#0d1526;margin-bottom:10px;flex-wrap:wrap}
.game .thumbbox{width:72px;height:72px;flex:none}
.game .thumbbox img{width:100%;height:100%;object-fit:cover;border-radius:8px;background:#1a2540}
.game .thumbbox .ph{width:100%;height:100%;display:flex;align-items:center;justify-content:center;
background:#1a2540;border-radius:8px;font-size:1.5rem;color:var(--dim)}
.game .info{flex:1;min-width:200px}
.game .t{font-weight:700}
.badge{display:inline-block;background:#182540;color:var(--dim);
border:1px solid var(--line);border-radius:999px;padding:1px 10px;font-size:.75rem;margin-right:6px}
.link{font-family:ui-monospace,Consolas,monospace;font-size:.78rem;color:var(--acc);
word-break:break-all;background:#0a1120;border:1px solid var(--line);
border-radius:8px;padding:7px 9px;margin:7px 0;user-select:all}
.btns{display:flex;gap:8px;flex-wrap:wrap}
.b-dl{background:var(--acc2);color:#fff;text-decoration:none;padding:9px 16px;
border-radius:10px;font-weight:600;display:inline-block}
details{color:var(--dim);font-size:.88rem}
details summary{cursor:pointer;color:var(--txt)}
details code{background:#0a1120;padding:2px 6px;border-radius:6px;color:var(--acc);word-break:break-all}
li{margin:6px 0}
code{word-break:break-all}
</style>
</head>
<body>
<div class="wrap">
  <h1><span class="fa">🎮</span> ROM Catalog &amp; Downloader</h1>
  <p class="sub">คลังเกมจาก romsgames.net — เลือกหมวดเครื่อง → เลือกเกม → กดโหลดได้เลย
  ไฟล์จะถ่ายทอดผ่านเครื่องของท่านเอง (localhost) จึงไม่โดนปัญหา Referer</p>

  <div class="tabs">
    <button class="tab on" data-t="catalog">📚 คลังเกม (Catalog)</button>
    <button class="tab" data-t="url">🔗 วาง URL</button>
    <a class="tab-doc" href="/docs" title="เอกสาร API สำหรับผู้พัฒนา">📘 เอกสาร API</a>
  </div>

  <div id="status" class="status"></div>
  <div id="results"></div>

  <!-- ================= แท็บคลังเกม ================= -->
  <div id="tab-catalog">
    <div class="card">
      <div class="row" style="margin-top:0">
        <input id="q" class="inp" placeholder="🔍 ค้นหาชื่อเกมทั้งเว็บ เช่น zelda, pokemon... (กด Enter)">
        <button id="qgo" class="b-ghost">ค้นหา</button>
      </div>
    </div>

    <div id="viewConsoles" class="card">
      <div class="row" style="margin-top:0">
        <b>เลือกหมวดเครื่องเกม</b>
        <input id="cfilter" class="inp" placeholder="กรองชื่อเครื่อง เช่น nintendo, sega...">
      </div>
      <div id="chips" class="chips" style="margin-top:10px"></div>
    </div>

    <div id="viewGames" class="card" hidden>
      <div class="row" style="margin-top:0">
        <button id="back" class="b-ghost">← กลับหน้าหมวด</button>
        <b id="cTitle" style="font-size:1.05rem"></b>
        <span id="cHint" style="color:var(--dim);font-size:.82rem">ติ๊กเลือกหลายเกมแล้วกดแถบล่าง หรือกด ⬇ เพื่อโหลดเกมนั้นทันที</span>
      </div>
      <div id="grid" class="grid" style="margin-top:12px"></div>
      <div class="row">
        <button id="selAll" class="b-sm">✅ เลือกทั้งหมดในหน้านี้</button>
        <button id="selNone" class="b-sm">⬜ ล้างการเลือก</button>
        <div id="pager" class="pager" style="margin-left:auto"></div>
      </div>
    </div>
  </div>

  <!-- ================= แท็บวาง URL ================= -->
  <div id="tab-url" hidden>
    <div class="card">
      <textarea id="urls" placeholder="วาง URL หน้าเกม เช่น https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/
หรือ URL หน้ารวมของเครื่อง เช่น https://www.romsgames.net/roms/gameboy-advance/?page=2
ได้หลาย URL พร้อมกัน คั่นด้วยบรรทัดใหม่"></textarea>
      <div class="row">
        <button id="go" class="b-main">🚀 ดึงลิงค์ดาวน์โหลด</button>
        <label class="opt">จำกัดเกม/หน้ารวม <input type="number" id="limit" value="12" min="1" max="30"></label>
        <button id="clear" class="b-ghost">ล้างผล</button>
      </div>
    </div>
  </div>

  <div id="selbar" class="selbar" hidden>
    <span>เลือกอยู่ <b id="nsel">0</b> เกม</span>
    <button id="dlSel" class="b-main">⬇ ดึงลิงค์ + โหลดเลย</button>
    <button id="linkSel" class="b-ghost">ดึงลิงค์อย่างเดียว</button>
    <button id="selClear2" class="b-ghost">ยกเลิกการเลือก</button>
  </div>

  <div class="card">
    <details>
      <summary>ℹ️ วิธีใช้เพิ่มเติม / ทำไมต้องรันผ่าน localhost</summary>
      <ul>
        <li>ลิงก์ไฟล์ต้องแนบ header <b>Referer</b> จึงจะดาวน์โหลดได้ กดปุ่มในแอปนี้แล้วไฟล์จะไหลผ่าน
        <code>/api/file</code> ของเครื่องท่านเอง จึงโหลดติดเลย (อย่าเปิดแอปเป็นไฟล์ file://)</li>
        <li>กด ⬇ บนการ์ดเกมในกริด = ดึงลิงก์แล้วเริ่มดาวน์โหลดทันที</li>
        <li>ติ๊กเลือกหลายเกม (ข้ามหน้าก็ได้) แล้วกดแถบล่าง "ดึงลิงค์ + โหลดเลย" — ทำได้ครั้งละไม่เกิน 30 เกม
        ถ้าเบราว์เซอร์ถามเรื่องการดาวน์โหลดหลายไฟล์ ให้กดอนุญาต</li>
        <li>ใช้แบบ command line: <code>python roms_app.py --cli "URL" --out links.txt</code></li>
        <li>ลิงก์ที่คัดลอกไปใช้กับโปรแกรมอื่น (เช่น curl/IDM) ต้องแนบ Referer เอง:
        <code>curl -L -H "Referer: https://www.romsgames.net/" -o game.zip "ลิงค์"</code></li>
        <li>ลิงก์มีอายุจำกัด (มีวันที่ในรหัสลิงก์) หากโหลดไม่ได้ให้กดดึงลิงก์ใหม่</li>
      </ul>
    </details>
    <div class="note">⚖️ ไฟล์ ROM ส่วนใหญ่มีลิขสิทธิ์ — โปรดใช้เฉพาะที่กฎหมายอนุญาต
    (สำรองแผ่นของตนเอง / โฮมเบรว์ / สาธารณสมบัติ)</div>
  </div>
</div>
<script>
const $=id=>document.getElementById(id);
const statusBox=$('status'),results=$('results');
let busy=false,curMode='consoles',curSlug='',curPage=1,curTitle='';
const sel=new Map(); // url -> {t, img}
const esc=s=>(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function setStatus(t,err){statusBox.textContent=t;statusBox.className='status'+(err?' err':'');}
function fmtSize(n){if(!n)return'';const u=['B','KB','MB','GB'];let i=0;
while(n>=1024&&i<3){n/=1024;i++}return n.toFixed(n<10&&i>0?1:0)+' '+u[i];}
async function jget(path){const r=await fetch(path);if(!r.ok){let m='';try{m=(await r.json()).error||''}catch(e){}
throw new Error(m||('HTTP '+r.status));}return r.json();}
function dlFile(url,name){const a=document.createElement('a');
a.href='/api/file?u='+encodeURIComponent(url)+'&name='+encodeURIComponent(name||'rom.zip');
a.download='';document.body.appendChild(a);a.click();a.remove();}

/* ---------- การ์ดผลลัพธ์ ---------- */
function gameCard(g){
 const el=document.createElement('div');el.className='game';
 const link=g.link?g.link.url:'';const name=g.link?g.link.name:'';
 el.innerHTML=`<div class="thumbbox">${g.thumb?`<img src="${g.thumb}" alt="" onerror="this.style.visibility='hidden'">`:'<div class="ph">🎮</div>'}</div>
 <div class="info"><div class="t">${esc(g.title||'')}</div>
 <div style="margin:4px 0">${g.console?`<span class="badge">${esc(g.console)}</span>`:''}
 ${g.region?`<span class="badge">ภูมิภาค ${esc(g.region)}</span>`:''}
 ${g.link&&g.link.size?`<span class="badge">${fmtSize(g.link.size)}</span>`:''}
 ${g.link&&g.link.source?`<span class="badge">ที่มา ${esc(g.link.source)}</span>`:''}
 ${g.link&&g.link.hits?`<span class="badge">ยอดโหลด ${g.link.hits.toLocaleString()}</span>`:''}</div>
 ${link?`<div class="link">${link}</div>`:''}
 <div class="btns">${link?`<a class="b-dl" href="/api/file?u=${encodeURIComponent(g.link.url||'')}&name=${encodeURIComponent(g.link.name||'rom.zip')}">⬇ ดาวน์โหลด</a>
 <button class="b-sm" data-copy="${link}">📋 คัดลอกลิงค์</button>`:''}
 <a class="b-ghost b-sm" style="border:1px solid var(--line);text-decoration:none" href="${g.url}" target="_blank" rel="noopener">เปิดหน้าเดิม ↗</a></div></div>`;
 return el;
}
document.addEventListener('click',e=>{const b=e.target.closest('[data-copy]');if(!b)return;
 navigator.clipboard.writeText(b.dataset.copy).then(()=>{b.textContent='✅ คัดลอกแล้ว';
 setTimeout(()=>b.textContent='📋 คัดลอกลิงค์',1500);});});

/* ---------- แท็บ ---------- */
function tab(name){
 $('tab-catalog').hidden=name!=='catalog';$('tab-url').hidden=name!=='url';
 document.querySelectorAll('.tab').forEach(b=>b.classList.toggle('on',b.dataset.t===name));
}
document.querySelectorAll('.tab').forEach(b=>b.onclick=()=>tab(b.dataset.t));

/* ---------- หมวดเครื่องเกม ---------- */
let consoles=[];
async function loadCatalog(){
 if(consoles.length){renderChips();return;}
 setStatus('กำลังโหลดหมวดเครื่องเกม...');
 try{
  const d=await jget('/api/catalog');consoles=d.consoles||[];
  renderChips();setStatus(consoles.length?'':'ยังไม่พบหมวดเครื่อง (เว็บต้นทางอาจเปลี่ยนโครงสร้าง)',!consoles.length);
 }catch(e){setStatus('โหลดหมวดไม่สำเร็จ: '+e.message,true);}
}
function renderChips(){
 const f=$('cfilter').value.trim().toLowerCase();
 const box=$('chips');box.innerHTML='';
 const list=consoles.filter(c=>!f||c.name.toLowerCase().includes(f)||c.slug.includes(f));
 for(const c of list){
  const el=document.createElement('button');el.className='chip';
  el.innerHTML=`<img src="${c.icon}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
  <div><div class="cn">${esc(c.name)}</div><div class="cc">${c.count.toLocaleString()} เกม</div></div>`;
  el.onclick=()=>openConsole(c.slug,c.name);
  box.appendChild(el);
 }
}
$('cfilter').oninput=()=>renderChips();
function showConsoles(){
 curMode='consoles';$('viewGames').hidden=true;$('viewConsoles').hidden=false;
 $('selbar').hidden=sel.size===0;
}
function openConsole(slug,name){
 curMode='console';curSlug=slug;curPage=1;curTitle=name;
 $('viewConsoles').hidden=true;$('viewGames').hidden=false;
 loadGames();
}

/* ---------- กริดเกม ---------- */
async function loadGames(){
 const grid=$('grid');grid.innerHTML='';
 $('pager').innerHTML='';busy=true;
 try{
  let d;
  if(curMode==='search'){
   setStatus(`กำลังค้นหา "${curTitle}" ...`);
   d=await jget('/api/search?q='+encodeURIComponent(curTitle));
   $('cTitle').textContent=`ผลค้นหา: "${curTitle}" (${d.games.length} เกม)`;
  }else{
   setStatus('กำลังโหลดรายชื่อเกม...');
   d=await jget(`/api/games?console=${encodeURIComponent(curSlug)}&page=${curPage}`);
   $('cTitle').textContent=`${curTitle} — หน้า ${d.page}`;
  }
  renderGrid(d.games||[]);
  renderPager(d);
  setStatus((d.games&&d.games.length)?'':'ไม่พบเกม — ลองหน้าอื่นหรือคำค้นอื่น');
 }catch(e){setStatus('ผิดพลาด: '+e.message,true);}
 busy=false;
}
function renderGrid(games){
 const g=$('grid');
 for(const gm of games){
  const el=document.createElement('label');el.className='g';
  el.innerHTML=`<input type="checkbox" class="pick" data-u="${gm.url}" data-t="${esc(gm.title)}" data-img="${gm.thumb||''}">
  ${gm.thumb?`<img src="${gm.thumb}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`:'<div class="ph">🎮</div>'}
  <button class="q" title="ดึงลิงค์และเริ่มดาวน์โหลดเกมนี้ทันที">⬇</button>
  <div class="gt">${esc(gm.title)}</div>`;
  el.querySelector('.q').onclick=ev=>{ev.preventDefault();ev.stopPropagation();quickDl(gm.url,gm.title);};
  const cb=el.querySelector('.pick');
  if(sel.has(cb.dataset.u))cb.checked=true;
  cb.onchange=updSel;
  g.appendChild(el);
 }
}
function renderPager(d){
 const p=$('pager');p.innerHTML='';
 if(curMode!=='console')return;
 const pages=d.pages&&d.pages.length?d.pages:[d.page||1];
 const last=Math.max(...pages);
 const btn=(txt,n,on)=>{const b=document.createElement('button');b.textContent=txt;
  if(on)b.classList.add('on');
  b.onclick=()=>{curPage=n;loadGames();};p.appendChild(b);};
 if(d.prev)btn('← ก่อนหน้า',d.prev,false);
 const nums=[...new Set([1,d.prev,d.page,d.next,last])].filter(n=>n>=1&&n<=last).sort((a,b)=>a-b);
 let prev=0;
 for(const n of nums){
  if(n-prev>1){const s=document.createElement('span');s.className='dots';s.textContent='…';p.appendChild(s);}
  btn(n,n,n===d.page);prev=n;
 }
 if(d.next)btn('ถัดไป →',d.next,false);
}
$('back').onclick=showConsoles;
$('selAll').onclick=()=>{document.querySelectorAll('#grid .pick').forEach(cb=>cb.checked=true);updSel();};
$('selNone').onclick=clearSel;
$('selClear2').onclick=()=>{document.querySelectorAll('#grid .pick').forEach(cb=>cb.checked=false);clearSel();};
function clearSel(){sel.clear();updSel();}
function updSel(){
 document.querySelectorAll('#grid .pick').forEach(cb=>{
  if(cb.checked)sel.set(cb.dataset.u,{t:cb.dataset.t,img:cb.dataset.img});
  else sel.delete(cb.dataset.u);});
 $('nsel').textContent=sel.size;
 $('selbar').hidden=sel.size===0;
}

/* ---------- ค้นหา ---------- */
function doSearch(){
 const q=$('q').value.trim();if(!q)return;
 curMode='search';curTitle=q;curPage=1;
 $('viewConsoles').hidden=true;$('viewGames').hidden=false;
 loadGames();
}
$('qgo').onclick=doSearch;
$('q').addEventListener('keydown',e=>{if(e.key==='Enter')doSearch();});

/* ---------- ดึงลิงค์ + โหลด ---------- */
async function quickDl(url,title){
 if(busy)return;busy=true;setStatus('กำลังขอลิงค์: '+title+' ...');
 try{
  const g=await jget('/api/link?url='+encodeURIComponent(url));
  results.appendChild(gameCard(g));
  dlFile(g.link.url,g.link.name);
  setStatus('เริ่มดาวน์โหลดแล้ว: '+g.link.name);
 }catch(e){setStatus('ผิดพลาด: '+e.message,true);}
 busy=false;
}
async function batch(mode){ // mode: 'dl' | 'link'
 if(busy)return;
 const items=[...sel.entries()];
 if(!items.length)return;
 if(items.length>30){setStatus('เลือกได้ครั้งละไม่เกิน 30 เกม (ตอนนี้เลือก '+items.length+')',true);return;}
 busy=true;let ok=0,fail=0,i=0;
 for(const [u,item] of items){
  try{
   setStatus(`กำลังดึงลิงค์ (${++i}/${items.length}): ${item.t}`);
   const g=await jget('/api/link?url='+encodeURIComponent(u));
   results.appendChild(gameCard(g));
   if(mode==='dl')dlFile(g.link.url,g.link.name);
   ok++;
  }catch(e){fail++;setStatus('ข้ามรายการ (พลาด): '+e.message,true);}
 }
 busy=false;
 if(ok)results.scrollIntoView({behavior:'smooth',block:'start'});
 setStatus(`เสร็จ: ได้ลิงค์ ${ok} เกม`+(fail?` ล้มเหลว ${fail}`:'')+
  (mode==='dl'?' — ถ้าเบราว์เซอร์ถามเรื่องโหลดหลายไฟล์ ให้กด "อนุญาต"':' ✅'));
}
$('dlSel').onclick=()=>batch('dl');
$('linkSel').onclick=()=>batch('link');

/* ---------- แท็บวาง URL (โฟลว์เดิม) ---------- */
const pageUrl=(u,n)=>/[?&]page=\d+/.test(u)
 ?u.replace(/([?&])page=\d+/g,'$1page='+n)
 :u+(u.includes('?')?'&':'?')+'page='+n+'&sort=popularity';
$('clear').onclick=()=>{results.innerHTML='';setStatus('');};
$('go').onclick=async()=>{
 if(busy)return;const urls=$('urls').value.split(/\s+/).map(s=>s.trim()).filter(s=>/^https?:\/\//.test(s));
 if(!urls.length){setStatus('กรุณาวาง URL ก่อน',true);return;}
 busy=true;$('go').disabled=true;let done=0,fail=0;
 for(const u of urls){
  try{
   setStatus(`กำลังอ่าน ${u} ...`);
   const d=await jget('/api/lookup?url='+encodeURIComponent(u));
   if(d.mode==='game'){
    setStatus(`กำลังขอลิงค์สำหรับ "${d.title}" ...`);
    const g=await jget('/api/link?url='+encodeURIComponent(d.url)+'&mediaId='+d.mediaId);
    results.appendChild(gameCard(g));done++;
   }else{
    const limit=Math.min(parseInt($('limit').value)||12,30);
    const box=document.createElement('div');box.className='card';
    box.innerHTML=`<b>📁 หน้ารวม: ${d.games.length} เกม</b>
    <div style="color:var(--dim);font-size:.85rem;margin:4px 0 10px">เลือกเกมที่ต้องการ (ไม่เกิน ${limit} เกม) แล้วกดปุ่มด้านล่าง</div>`;
    const list=document.createElement('div');list.className='games';list.style.cssText='display:grid;gap:8px';
    d.games.slice(0,60).forEach(g=>{
     const l=document.createElement('label');l.style.cssText='display:flex;gap:8px;align-items:center;color:var(--txt);font-size:.9rem';
     l.innerHTML=`<input type="checkbox" value="${g.url}" style="accent-color:var(--acc)"> <span>${esc(g.title)}</span>`;
     list.appendChild(l);});
    const row=document.createElement('div');row.className='row';
    const btn=document.createElement('button');btn.className='b-main';btn.textContent='ดึงลิงค์เกมที่เลือก';
    btn.onclick=async()=>{
     const chosen=[...list.querySelectorAll('input:checked')].slice(0,limit).map(i=>i.value);
     if(!chosen.length){setStatus('ยังไม่ได้เลือกเกม',true);return;}
     let n=0;for(const gu of chosen){try{setStatus(`กำลังดึงลิงค์ (${++n}/${chosen.length}): ${gu}`);
      const g=await jget('/api/link?url='+encodeURIComponent(gu));
      results.appendChild(gameCard(g));}catch(e){fail++;setStatus('พลาด: '+e.message+' (ข้ามไปรายการถัดไป)',true);}}
     setStatus(`เสร็จ: ได้ลิงค์ ${n-fail} รายการ`+(fail?` ล้มเหลว ${fail}`:''));
    };
    row.appendChild(btn);box.appendChild(list);box.appendChild(row);
    if(d.pages&&d.pages.length){
     box.appendChild(document.createElement('hr'));
     const pg=document.createElement('div');pg.className='pager';
     d.pages.slice(0,20).forEach(n=>{const b=document.createElement('button');
      b.textContent='หน้า '+n;b.onclick=()=>{$('urls').value=pageUrl(u,n);$('go').click();};pg.appendChild(b);});
     box.appendChild(pg);
    }
    results.appendChild(box);done++;
   }
  }catch(e){fail++;setStatus('ผิดพลาด: '+e.message,true);}
 }
 busy=false;$('go').disabled=false;
 if(!fail)setStatus(`เสร็จสิ้น ${done} รายการ ✅`);
};

/* ---------- เริ่มต้น ---------- */
tab('catalog');
loadCatalog();
</script>
</body>
</html>
"""


API_INFO = {
    "app": "rom-catalog",
    "version": "1.0.0",
    "source": BASE,
    "docs": "/docs",
    "endpoints": {
        "GET /api/ping": "ตรวจสถานะ API",
        "GET /api/consoles": "รายชื่อหมวดเครื่องเกมทั้งหมด (alias: /api/catalog)",
        "GET /api/games?console={slug}&page={n}&q={คำ}": "รายการเกมของหมวด (แบ่งหน้า, กรองด้วย q ได้)",
        "GET /api/search?q={คำ}": "ค้นหาเกมทั้งเว็บ",
        "GET /api/resolve?url={หน้าเกม}|slug={slug}": "ดึงลิงก์ดาวน์โหลดจริง (alias: /api/link)",
        "GET /api/download?u={ลิงก์ไฟล์}&name={ชื่อ}": "พร็อกซีดาวน์โหลด (alias: /api/file)",
    },
    "notes": [
        "ลิงก์ไฟล์มีอายุจำกัดหลายชั่วโมง หมดอายุให้ resolve ใหม่",
        "ไฟล์ต้องโหลดผ่าน /api/download (เว็บต้นทางบังคับ header Referer)",
        "เปิด CORS ทุก endpoint: Access-Control-Allow-Origin: *",
    ],
}


DOCS_HTML = r"""<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>เอกสาร API — ROM Catalog</title>
<style>
:root{--bg:#0b1220;--card:#111a2e;--line:#22304d;--txt:#e6edf7;--dim:#8ea0bd;
--acc:#10e9b0;--acc2:#4686ff;--bad:#ff6b6b}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--txt);
font-family:'Segoe UI',system-ui,-apple-system,'Noto Sans Thai',sans-serif;line-height:1.6}
.wrap{max-width:920px;margin:0 auto;padding:20px clamp(12px,3vw,24px) 60px}
h1{font-size:clamp(1.3rem,4.5vw,1.8rem);margin:.2rem 0}
h2{font-size:1.1rem;margin:34px 0 8px;color:var(--acc)}
h2 code{background:none;padding:0;color:var(--txt);font-size:.95rem}
.sub{color:var(--dim);font-size:.92rem;margin:4px 0 10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;
padding:clamp(12px,3vw,20px);margin:12px 0}
a{color:var(--acc2)}
.back{text-decoration:none;font-size:.9rem}
table{width:100%;border-collapse:collapse;font-size:.86rem;margin:8px 0}
th,td{border:1px solid var(--line);padding:7px 10px;text-align:left;vertical-align:top}
th{background:#0d1526;color:var(--dim)}
code{font-family:ui-monospace,Consolas,monospace;font-size:.84rem;
background:#0a1120;border:1px solid var(--line);border-radius:6px;
padding:2px 6px;color:var(--acc);word-break:break-all}
pre{background:#0a1120;border:1px solid var(--line);border-radius:10px;
padding:12px 14px;overflow-x:auto;font-size:.82rem;line-height:1.5;
white-space:pre;color:#c9e3ff}
pre code{background:none;border:none;padding:0;color:#c9e3ff}
.m{display:inline-block;background:#0d1526;border:1px solid var(--acc2);color:var(--acc2);
border-radius:6px;padding:1px 8px;font-size:.72rem;font-weight:700;margin-right:8px;vertical-align:middle}
.warn{border:1px solid var(--bad);background:rgba(255,107,107,.06);border-radius:12px;
padding:10px 14px;color:var(--bad);font-size:.88rem;margin:10px 0}
.dim{color:var(--dim);font-size:.85rem}
ul{margin:6px 0;padding-left:20px}
li{margin:5px 0}
</style>
</head>
<body>
<div class="wrap">
  <p><a class="back" href="/">← กลับหน้าคลังเกม</a></p>
  <h1>เอกสาร API — ROM Catalog</h1>
  <p class="sub">REST API แบบ JSON สำหรับดึงรายชื่อหมวดเครื่อง รายการเกม และลิงก์ดาวน์โหลดจาก
  <a href="https://www.romsgames.net" target="_blank" rel="noopener">romsgames.net</a>
  ใช้ทำแอปของท่านเองได้ทุกภาษา — ทุก endpoint เปิด CORS ให้ทุก origin
  (<code>Access-Control-Allow-Origin: *</code>)</p>

  <div class="card">
    <b>Base URL</b> ของหน้านี้: <code class="base">…</code>
    <div class="dim">หน้านี้เติม base URL ให้อัตโนมัติตามโดเมนที่ท่านกำลังเปิดอยู่
    (เว็บออนไลน์บน Vercel หรือเครื่องโลคัล 127.0.0.1:8765 ก็ใช้เอกสารชุดเดียวกันได้)</div>
  </div>

  <h2>ภาพรวม endpoints</h2>
  <div class="card" style="overflow-x:auto">
    <table>
      <tr><th>Endpoint</th><th>ใช้ทำอะไร</th><th>พารามิเตอร์</th></tr>
      <tr><td><code>GET /api/ping</code></td><td>ตรวจว่า API พร้อมใช้ (health check)</td><td>—</td></tr>
      <tr><td><code>GET /api/consoles</code></td><td>รายชื่อหมวดเครื่องเกมทั้งหมด + จำนวนเกม</td><td>—</td></tr>
      <tr><td><code>GET /api/games</code></td><td>รายการเกมของหมวดหนึ่ง (แบ่งหน้า + กรองชื่อได้)</td><td><code>console</code> (บังคับ), <code>page</code>, <code>q</code></td></tr>
      <tr><td><code>GET /api/search</code></td><td>ค้นหาเกมทั้งเว็บ</td><td><code>q</code> (บังคับ)</td></tr>
      <tr><td><code>GET /api/resolve</code></td><td>ดึงลิงก์ดาวน์โหลดจริงของเกมหนึ่งเกม</td><td><code>url</code> หรือ <code>slug</code>, <code>mediaId</code> (เลือกได้)</td></tr>
      <tr><td><code>GET /api/download</code></td><td>พร็อกซีดาวน์โหลดไฟล์ (แนบ Referer ให้)</td><td><code>u</code> (บังคับ), <code>name</code></td></tr>
      <tr><td><code>GET /api/info</code></td><td>รายการ endpoints ทั้งหมดแบบ JSON</td><td>—</td></tr>
    </table>
    <div class="dim">ชื่อเก่าที่ยังใช้ได้ (เข้ากันได้กับ roms_app.py โลคัล):
    <code>/api/catalog</code> = /api/consoles · <code>/api/link</code> = /api/resolve · <code>/api/file</code> = /api/download ·
    <code>/api/lookup?url=</code> = อ่านหน้าเกม/หน้ารวมเฉย ๆ โดยยังไม่ดึงลิงก์</div>
  </div>

  <h2><span class="m">GET</span><code>/api/ping</code></h2>
  <div class="card">
    <pre><code class="base-curl">curl …/api/ping</code></pre>
    <pre><code>{ "ok": true, "app": "rom-catalog", "version": "1.0.0", "docs": "/docs" }</code></pre>
  </div>

  <h2><span class="m">GET</span><code>/api/consoles</code></h2>
  <p class="sub">รายชื่อหมวดเครื่องทั้งหมด (105 หมวด) เรียงตามความนิยมของเว็บต้นทาง — เอา <code>slug</code> ไปใช้กับ /api/games</p>
  <div class="card">
    <pre><code class="curl-consoles">curl …/api/consoles</code></pre>
    <pre><code>{
  "mode": "catalog",
  "consoles": [
    { "slug": "nintendo-ds", "url": "https://www.romsgames.net/roms/nintendo-ds/",
      "name": "Nintendo DS", "count": 6195, "icon": "https://…png" },
    { "slug": "gameboy-advance", "name": "Gameboy Advance", "count": 2304, … },
    … รวม 105 หมวด
  ]
}</code></pre>
  </div>

  <h2><span class="m">GET</span><code>/api/games?console={slug}&amp;page={n}&amp;q={คำ}</code></h2>
  <div class="card">
    <ul>
      <li><code>console</code> (บังคับ) — slug จาก /api/consoles เช่น <code>gameboy-advance</code></li>
      <li><code>page</code> — เลขหน้า เริ่มที่ 1 (ค่าเริ่มต้น 1, สูงสุด 500)</li>
      <li><code>q</code> — กรองเฉพาะเกมที่ชื่อมีคำนี้ในหน้านั้น ๆ</li>
    </ul>
    <pre><code class="curl-games">curl "…/api/games?console=gameboy-advance&amp;page=1"</code></pre>
    <pre><code>{
  "mode": "listing",
  "url": "https://www.romsgames.net/roms/gameboy-advance/?page=1&amp;sort=popularity",
  "games": [
    { "slug": "gameboy-advance-rom-pokemon-firered-version",
      "url": "https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/",
      "title": "Pokemon: FireRed Version",
      "thumb": "https://cache.downloadroms.io/….jpg" },
    … หน้าละประมาณ 36 เกม
  ],
  "page": 1,
  "pages": [1, 2, 3, … 64],     // เลขหน้าทั้งหมดที่พบจากลิงก์ในหน้า
  "prev": null, "next": 2
}</code></pre>
  </div>

  <h2><span class="m">GET</span><code>/api/search?q={คำค้น}</code></h2>
  <div class="card">
    <pre><code class="curl-search">curl "…/api/search?q=pokemon"</code></pre>
    <pre><code>{ "mode": "listing", "url": "https://www.romsgames.net/search/?q=pokemon",
  "games": [ { "slug": …, "url": …, "title": …, "thumb": … }, … ],
  "page": 1, "pages": [], "prev": null, "next": null }</code></pre>
  </div>

  <h2><span class="m">GET</span><code>/api/resolve?url={หน้าเกม}&amp;mediaId={เลข}</code></h2>
  <p class="sub">ดึงลิงก์ดาวน์โหลดจริงของเกม — รับ <code>url</code> (URL หน้าเกมเต็ม) หรือ <code>slug</code>
  (เช่น <code>gameboy-advance-rom-pokemon-firered-version</code>) · <code>mediaId</code> เลือกได้ ถ้าไม่ใส่จะอ่านจากหน้าเกมให้เอง</p>
  <div class="card">
    <pre><code class="curl-resolve">curl "…/api/resolve?url=https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/"</code></pre>
    <pre><code>{
  "mode": "game",
  "url": "https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/",
  "mediaId": 13459,
  "title": "Pokemon: FireRed Version",
  "console": "Gameboy Advance (GBA)",
  "thumb": "https://…",
  "link": {
    "ok": true,
    "url": "https://static.romsgames.net/a20261226XXXX/output.bin",
    "name": "Pokemon: FireRed Version.zip",
    "size": 5192434,
    "source": "Ahboi",
    "hits": 4482618,
    "region": ""
  }
}</code></pre>
    <div class="warn">ลิงก์ใน <code>link.url</code> มีอายุจำกัด (ประมาณไม่กี่ชั่วโมง) และโหลดตรง ๆ ไม่ได้
    เพราะเซิร์ฟเวอร์ไฟล์บังคับ header <code>Referer</code> — ต้องโหลดผ่าน /api/download
    หรือแนบ Referer เองเมื่อใช้ curl / โปรแกรมดาวน์โหลด</div>
  </div>

  <h2><span class="m">GET</span><code>/api/download?u={ลิงก์ไฟล์}&amp;name={ชื่อไฟล์}</code></h2>
  <p class="sub">พร็อกซีดาวน์โหลด — API จะยิงไปที่ลิงก์ไฟล์พร้อมแนบ
  <code>Referer: https://www.romsgames.net/</code> ให้ แล้วส่งไฟล์กลับมาเป็น stream
  รองรับ <code>Range</code> (โหลดต่อ) และตั้งชื่อไฟล์ด้วย <code>name=</code></p>
  <div class="card">
    <pre><code class="curl-download">curl -L -o game.zip "…/api/download?u=&lt;ลิงก์จาก /api/resolve&gt;&amp;name=game.zip"

# หรือโหลดตรงจากเครื่องท่านเองพร้อมแนบ Referer เอง (เหมาะกับไฟล์ใหญ่):
curl -L -H "Referer: https://www.romsgames.net/" -o game.zip "&lt;ลิงก์จาก /api/resolve&gt;"</code></pre>
    <div class="warn">ข้อจำกัดบนเว็บออนไลน์ (serverless): ไฟล์ขนาดใหญ่มากอาจโดนตัดกลางคัน
    ตามเวลาจำกัดของ function (~60 วินาที) ถ้าโหลดไม่สำเร็จ ให้ใช้วิธี curl แนบ Referer เองด้านบนแทน
    (แอปโลคัล roms_app.py ไม่มีข้อจำกัดนี้)</div>
  </div>

  <h2>ตัวอย่างโฟลว์ทั้งหมด (JavaScript)</h2>
  <div class="card">
    <pre><code>const BASE = "";   // เว็บเดียวกัน หรือใส่ URL เต็มก็ได้

// 1) หมวดเครื่องทั้งหมด
const cat = await (await fetch(BASE + "/api/consoles")).json();
const gba = cat.consoles.find(c =&gt; c.slug === "gameboy-advance");

// 2) เกมหน้าแรกของหมวด (เลื่อนหน้าด้วย d.next / d.prev)
const list = await (await fetch(`${BASE}/api/games?console=${gba.slug}&amp;page=1`)).json();

// 3) ลิงก์ดาวน์โหลดจริงของเกมแรก
const game = list.games[0];
const info = await (await fetch(`${BASE}/api/resolve?url=${encodeURIComponent(game.url)}`)).json();
console.log(info.title, info.link.name, info.link.size);

// 4) ดาวน์โหลดผ่านพร็อกซี (แนบ Referer ให้เอง)
location.href = `${BASE}/api/download?u=${encodeURIComponent(info.link.url)}`
              + `&amp;name=${encodeURIComponent(info.link.name)}`;</code></pre>
  </div>

  <h2>ข้อควรรู้</h2>
  <div class="card">
    <ul>
      <li><b>CORS</b> — ทุก endpoint ตอบ <code>Access-Control-Allow-Origin: *</code> เรียกจากเว็บ/แอปใดก็ได้ (รองรับ OPTIONS preflight)</li>
      <li><b>Cache</b> — ผลหน้าเว็บและลิงก์ถูกจำไว้ในเซิร์ฟเวอร์ 15 นาที ทำให้เรียกซ้ำเร็วและสุภาพต่อเว็บต้นทาง</li>
      <li><b>ความสุภาพ</b> — API หน่วง 0.3 วินาทีต่อคำขอไปเว็บต้นทาง ควรเรียกแบบเหลื่อมเวลา ไม่ยิงพร้อมกันเป็นสิบ ๆ</li>
      <li><b>ลิงก์หมดอายุ</b> — ถ้า /api/download ตอบ 502 "ลิงก์อาจหมดอายุ" ให้เรียก /api/resolve ใหม่</li>
      <li><b>ความปลอดภัย</b> — /api/resolve รับเฉพาะโดเมน romsgames.net และ /api/download รับเฉพาะไฟล์จาก
      <code>static.romsgames.net</code> / <code>www.romsgames.net</code> เท่านั้น</li>
      <li><b>ลิขสิทธิ์</b> — ไฟล์ ROM ส่วนใหญ่เป็นลิขสิทธิ์ของเจ้าของเกม โปรดใช้เฉพาะที่กฎหมายในพื้นที่ของท่านอนุญาต
      เช่น สำรองแผ่นที่ท่านมีอยู่จริง / โฮมเบรว์ / เกมสาธารณสมบัติ</li>
    </ul>
  </div>

<script>
const BASE = location.origin;
document.querySelectorAll(".base").forEach(e => e.textContent = BASE);
document.querySelector(".base-curl").textContent = "curl " + BASE + "/api/ping";
document.querySelector(".curl-consoles").textContent = "curl " + BASE + "/api/consoles";
document.querySelector(".curl-games").textContent = 'curl "' + BASE + '/api/games?console=gameboy-advance&page=1"';
document.querySelector(".curl-search").textContent = 'curl "' + BASE + '/api/search?q=pokemon"';
document.querySelector(".curl-resolve").textContent = 'curl "' + BASE + '/api/resolve?url=https://www.romsgames.net/gameboy-advance-rom-pokemon-firered-version/"';
</script>
</div>
</body>
</html>
"""


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):  # เงียบๆ พอ
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if not getattr(self, "_is_head", False):
            self.wfile.write(body)

    def _error(self, msg, code=400):
        self._json({"error": str(msg)}, code)

    def do_GET(self):
        self._is_head = False
        self._route()

    def do_HEAD(self):
        # HEAD = เหมือน GET แต่ไม่ส่งเนื้อหา (สำหรับ curl -I / health check)
        self._is_head = True
        self._route()

    def _route(self):
        u = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(u.query)
        try:
            if u.path == "/":
                body = PAGE_HTML.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if not self._is_head:
                    self.wfile.write(body)
            elif u.path == "/api/ping":
                self._json({"ok": True, "app": "rom-catalog"})
            elif u.path == "/api/catalog":
                self._json(fetch_consoles())
            elif u.path == "/api/games":
                slug = (qs.get("console") or [""])[0].strip()
                if not re.fullmatch(r"[a-z0-9-]{2,60}", slug):
                    return self._error("ชื่อหมวดเครื่องไม่ถูกต้อง")
                try:
                    page = int((qs.get("page") or [1])[0])
                except ValueError:
                    page = 1
                page = max(1, min(page, 500))
                data = fetch_page(f"{BASE}/roms/{slug}/?page={page}&sort=popularity")
                qf = (qs.get("q") or [""])[0].strip().lower()
                if qf:
                    data = {**data, "games": [g for g in data.get("games", [])
                                              if qf in (g.get("title") or "").lower()],
                            "filtered_by": qf}
                self._json(data)
            elif u.path == "/api/search":
                q = (qs.get("q") or [""])[0].strip()[:60]
                if not q:
                    return self._error("ระบุคำค้นหา (q)")
                self._json(fetch_search(q))
            elif u.path == "/api/lookup":
                url = (qs.get("url") or [""])[0]
                if "romsgames.net" not in urllib.parse.urlparse(url).netloc:
                    return self._error("รองรับเฉพาะ URL ของ romsgames.net")
                self._json(fetch_page(url))
            elif u.path == "/api/link":
                url = (qs.get("url") or [""])[0]
                if "romsgames.net" not in urllib.parse.urlparse(url).netloc:
                    return self._error("รองรับเฉพาะ URL ของ romsgames.net")
                page = fetch_page(url)
                if page["mode"] != "game":
                    return self._error("URL นี้เป็นหน้ารวม ไม่ใช่หน้าเกม")
                mid = int((qs.get("mediaId") or [page["mediaId"]])[0])
                link = get_download_link(page["url"], mid)
                self._json({**page, "link": link})
            elif u.path == "/api/file":
                self._stream_file((qs.get("u") or [""])[0], (qs.get("name") or [""])[0])
            elif u.path == "/docs":
                body = DOCS_HTML.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if not self._is_head:
                    self.wfile.write(body)
            elif u.path == "/api/consoles":
                self._json(fetch_consoles())
            elif u.path == "/api/info":
                self._json(API_INFO)
            elif u.path == "/api/resolve":
                url = (qs.get("url") or [""])[0].strip()
                slug = (qs.get("slug") or [""])[0].strip()
                if url and not url.startswith("http"):
                    slug, url = url, ""
                if not url and slug:
                    if not re.fullmatch(r"[a-z0-9-]{2,120}", slug):
                        return self._error("รูปแบบ slug ไม่ถูกต้อง")
                    url = f"{BASE}/{slug}/"
                if not url:
                    return self._error("ต้องระบุ url= หรือ slug= ของหน้าเกม")
                if "romsgames.net" not in urllib.parse.urlparse(url).netloc:
                    return self._error("รองรับเฉพาะ URL ของ romsgames.net")
                page = fetch_page(url)
                if page["mode"] != "game":
                    return self._error("URL นี้เป็นหน้ารวม ไม่ใช่หน้าเกม — ใช้ /api/games สำหรับหน้ารวม")
                mid_raw = (qs.get("mediaId") or [""])[0]
                mid = int(mid_raw) if mid_raw.isdigit() else page["mediaId"]
                link = get_download_link(page["url"], mid)
                self._json({**page, "link": link})
            elif u.path == "/api/download":
                self._stream_file((qs.get("u") or [""])[0], (qs.get("name") or [""])[0])
            else:
                self._error("not found", 404)
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as e:
            self._error(f"ติดต่อเว็บไม่สำเร็จ: {e}", 502)
        except Exception as e:
            self._error(e, 500)

    def _stream_file(self, file_url, name):
        host = urllib.parse.urlparse(file_url).netloc
        if not file_url.startswith("https://") or host not in (
                "static.romsgames.net", "www.romsgames.net"):
            return self._error("ลิงค์ไฟล์ไม่ถูกต้อง (อนุญาตเฉพาะโดเมนของเว็บ)")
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
            return self._error(f"เว็บไฟล์ปฏิเสธ: {e.code} — ลิงค์อาจหมดอายุ ให้ดึงลิงค์ใหม่", 502)
        with upstream:
            self.send_response(upstream.status)
            for k in ("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"):
                v = upstream.headers.get(k)
                if v:
                    self.send_header(k, v)
            safe = re.sub(r'[^A-Za-z0-9._ ()\-\[\]]', '_', name or "rom.zip")
            utf8 = urllib.parse.quote(name or "rom.zip")
            self.send_header("Content-Disposition",
                             f'attachment; filename="{safe}"; filename*=UTF-8\'\'{utf8}')
            self.end_headers()
            if self._is_head:
                return  # HEAD: ส่งเฉพาะ header
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)


def run_server(port=8765, open_browser=True):
    # HOST/PORT จาก environment (ใช้ตอน deploy บนคลาวด์ที่กำหนดพอร์ตให้ เช่น 3000)
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", port))
    for p in range(port, port + 10):
        try:
            srv = ThreadingHTTPServer((host, p), Handler)
            break
        except OSError:
            print(f"พอร์ต {p} มีคนใช้อยู่ ลองพอร์ตถัดไป...")
    else:
        sys.exit("ไม่มีพอร์ตว่าง")
    url = f"http://127.0.0.1:{srv.server_address[1]}"
    print("=" * 60)
    print(" ROM Catalog & Downloader — คลังเกม romsgames.net")
    print(f" เปิดเบราว์เซอร์: {url}   (ปิดโปรแกรม = Ctrl+C)")
    print("=" * 60)
    if open_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nปิดแอปแล้ว สวัสดีครับ 👋")


# ---------------------------------------------------------------- โหมด CLI
def cli(urls, out=None, as_json=False):
    lines, results = [], []
    for u in urls:
        try:
            page = fetch_page(u)
            if page["mode"] == "listing":
                print(f"[หน้ารวม] {u}: {len(page['games'])} เกม — ใช้ URL หน้าเกมเพื่อได้ลิงค์", file=sys.stderr)
                continue
            link = get_download_link(page["url"], page["mediaId"])
            results.append({**page, "link": link})
            print(f"✅ {page['title']}  ({link['size']} bytes)", file=sys.stderr)
            lines.append(link["url"])
        except Exception as e:
            print(f"❌ {u}: {e}", file=sys.stderr)
    if as_json:
        text = json.dumps(results, ensure_ascii=False, indent=2)
    else:
        text = "\n".join(lines)
    if out:
        with open(out, "w", encoding="utf-8") as f:
            f.write(text + ("\n" if text and not text.endswith("\n") else ""))
        print(f"บันทึกลง {out}", file=sys.stderr)
    else:
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
        print(text)


def main():
    ap = argparse.ArgumentParser(description="คลังเกม + ดึงลิงค์ดาวน์โหลดจาก romsgames.net")
    ap.add_argument("urls", nargs="*", help="URL หน้าเกม (โหมด CLI)")
    ap.add_argument("--cli", action="store_true", help="รันโหมด command line (ไม่เปิดหน้าเว็บ)")
    ap.add_argument("--json", action="store_true", help="โหมด CLI: พิมพ์ผลเป็น JSON เต็ม")
    ap.add_argument("--out", help="โหมด CLI: บันทึกลิงค์ลงไฟล์")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true")
    a = ap.parse_args()
    if a.cli or a.urls:
        if not a.urls:
            ap.error("โหมด CLI ต้องระบุ URL อย่างน้อย 1 รายการ")
        cli(a.urls, out=a.out, as_json=a.json)
    else:
        run_server(port=a.port, open_browser=not a.no_browser)


if __name__ == "__main__":
    main()
