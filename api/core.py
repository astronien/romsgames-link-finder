# -*- coding: utf-8 -*-
"""
core.py — โมดูล logic กลางของ ROM Catalog API (เวอร์ชัน Vercel)
คัดลอกจาก logic ที่ใช้งานจริงใน roms_app.py (พิสูจน์แล้วว่าทำงานกับเว็บต้นทางได้)

กลไกสำคัญ:
  - ลิงก์ไฟล์จริงได้จากการ POST ไปที่ {หน้าเกม}/?download (body: mediaId=...)
  - เซิร์ฟเวอร์ไฟล์ (static.romsgames.net) บังคับว่า request ต้องมี header Referer
    พร็อกซีดาวน์โหลด (/api/file) จึงแนบ Referer ให้เสมอ
  - มี cache ผล 15 นาที + หน่วง 0.3 วิ/คำขอ เพื่อความสุภาพต่อเว็บต้นทาง
"""
import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from html import unescape as _h

BASE = "https://www.romsgames.net"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
POLITE_DELAY = 0.3          # หน่วงก่อนยิงคำขอไปเว็บต้นทางแต่ละครั้ง
CACHE_TTL = 900             # วินาทีที่จำผลหน้า/ลิงก์ไว้
ALLOWED_FILE_HOSTS = ("static.romsgames.net", "www.romsgames.net")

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


def _req(url, data=None, headers=None, timeout=30):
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


# ---------------------------------------------------------------- แยกวิเคราะห์หน้า
RE_MEDIA_ID = re.compile(r'data-media-id="(\d+)"')
RE_TITLE = re.compile(r'property="rv-program-name" content="([^"]+)"')
RE_OG_TITLE = re.compile(r'property="og:title" content="([^"]+)"')
RE_OG_IMAGE = re.compile(r'property="og:image" content="([^"]+)"')
RE_THUMB = re.compile(r'src="(https://cache\.downloadroms\.io/[^"]+\.(?:jpe?g|png|webp))"')

RE_CARD_BLOCK = re.compile(r'<a href="/([a-z0-9-]+-rom-[a-z0-9-]+)/"[\s\S]*?</a>')
RE_CARD_IMG = re.compile(r'src="(https://cache\.downloadroms\.io/[^"]+\.(?:jpe?g|png|webp|gif))"')
RE_CARD_TITLE = re.compile(r'class="ml-2[^"]*">\s*([\s\S]*?)</div>')
RE_CARD_ALT = re.compile(r'alt="([^"]*)"')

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
    """รายชื่อหมวดเครื่องเกมทั้งหมดจากหน้า /roms/"""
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


def open_file_stream(file_url, range_header=None):
    """เปิด stream ดาวน์โหลดไฟล์จริง (แนบ Referer ให้เสมอ) — คืน response object"""
    host = urllib.parse.urlparse(file_url).netloc
    if not file_url.startswith("https://") or host not in ALLOWED_FILE_HOSTS:
        raise ValueError("ลิงก์ไฟล์ไม่ถูกต้อง (อนุญาตเฉพาะโดเมนของเว็บ)")
    _throttle()
    req = urllib.request.Request(file_url, headers={
        "User-Agent": UA,
        "Referer": BASE + "/",   # เซิร์ฟเวอร์ไฟล์บังคับมี Referer
        "Accept": "*/*",
    })
    if range_header:
        req.add_header("Range", range_header)
    return urllib.request.urlopen(req, timeout=60)


def is_roms_url(url):
    try:
        return "romsgames.net" in urllib.parse.urlparse(url).netloc
    except Exception:
        return False


# ---------------------------------------------------------------- handler ป้องกัน build error
# บน Vercel ทุกไฟล์ใน api/ ถูก build เป็น serverless function และต้อง export handler
# core.py เป็นโมดูลกลาง (ถูก import โดย endpoint อื่น) — จึงใส่ handler จำลองไว้ให้ผ่าน build
from http.server import BaseHTTPRequestHandler


class handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({
            "error": "core เป็นโมดูลภายใน ไม่ใช่ endpoint — ดูรายการที่ใช้ได้ที่ /api/info",
            "docs": "/docs",
        }, ensure_ascii=False).encode("utf-8")
        self.send_response(404)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)
