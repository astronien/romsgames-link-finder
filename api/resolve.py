# -*- coding: utf-8 -*-
"""GET /api/resolve?url={หน้าเกม}|slug={game-slug}&mediaId={เลือกได้} — ดึงลิงก์ดาวน์โหลดจริง

รับทั้ง URL หน้าเกมเต็ม และ slug สั้น (เช่น gameboy-advance-rom-pokemon-firered-version)
- ถ้าเป็นหน้ารวม จะคืน error ให้ไปใช้ /api/games แทน
- ลิงก์ที่ได้มีอายุจำกัด (หลายชั่วโมง) — หมดอายุเรียกใหม่ได้
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import json
import re
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler

from core import BASE, fetch_page, get_download_link, is_roms_url


def _json(self, obj, code=200):
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    self.send_response(code)
    self.send_header("Content-Type", "application/json; charset=utf-8")
    self.send_header("Content-Length", str(len(body)))
    self.send_header("Access-Control-Allow-Origin", "*")
    self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
    self.send_header("Access-Control-Allow-Headers", "*")
    self.end_headers()
    self.wfile.write(body)


def _error(self, msg, code=400):
    _json(self, {"error": str(msg)}, code)


class handler(BaseHTTPRequestHandler):
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(u.query)
        try:
            url = (qs.get("url") or [""])[0].strip()
            slug = (qs.get("slug") or [""])[0].strip()
            if url and not url.startswith("http"):
                slug, url = url, ""          # ยอมรับค่าเดียวผ่าน url= ด้วย
            if not url and slug:
                if not re.fullmatch(r"[a-z0-9-]{2,120}", slug):
                    return _error(self, "รูปแบบ slug ไม่ถูกต้อง")
                url = f"{BASE}/{slug}/"
            if not url:
                return _error(self, "ต้องระบุ url= หรือ slug= ของหน้าเกม")
            if not is_roms_url(url):
                return _error(self, "รองรับเฉพาะ URL ของ romsgames.net")
            page = fetch_page(url)
            if page["mode"] != "game":
                return _error(self, "URL นี้เป็นหน้ารวม ไม่ใช่หน้าเกม — ใช้ /api/games สำหรับหน้ารวม")
            mid_raw = (qs.get("mediaId") or [""])[0]
            mid = int(mid_raw) if mid_raw.isdigit() else page["mediaId"]
            link = get_download_link(page["url"], mid)
            _json(self, {**page, "link": link})
        except urllib.error.HTTPError as e:
            _error(self, f"เว็บต้นทางตอบ {e.code}: {e}", 502)
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            _error(self, f"ติดต่อเว็บต้นทางไม่สำเร็จ: {e}", 502)
        except Exception as e:
            _error(self, e, 500)
