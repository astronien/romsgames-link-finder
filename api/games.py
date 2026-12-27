# -*- coding: utf-8 -*-
"""GET /api/games?console={slug}&page={n}&q={คำค้น} — รายการเกมของหมวดหนึ่ง (แบ่งหน้า)

- console  (บังคับ)  slug ของหมวด จาก /api/consoles เช่น gameboy-advance
- page     (เลือก)   เลขหน้า เริ่มที่ 1
- q        (เลือก)   กรองชื่อเกมในหน้านั้น ๆ (ค้นหาทั้งเว็บใช้ /api/search)
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import json
import re
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler

from core import BASE, fetch_page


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
            slug = (qs.get("console") or [""])[0].strip()
            if not re.fullmatch(r"[a-z0-9-]{2,60}", slug):
                return _error(self, "ต้องระบุ console=slug (ดูรายชื่อจาก /api/consoles)")
            try:
                page = int((qs.get("page") or [1])[0])
            except ValueError:
                page = 1
            page = max(1, min(page, 500))
            q = (qs.get("q") or [""])[0].strip().lower()
            data = fetch_page(f"{BASE}/roms/{slug}/?page={page}&sort=popularity")
            if q:
                games = [g for g in data.get("games", [])
                         if q in (g.get("title") or "").lower()]
                data = {**data, "games": games, "filtered_by": q}
            _json(self, data)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                _error(self, f"ไม่พบหมวดเครื่อง '{slug}' (HTTP 404)", 404)
            else:
                _error(self, f"เว็บต้นทางตอบ {e.code}: {e}", 502)
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            _error(self, f"ติดต่อเว็บต้นทางไม่สำเร็จ: {e}", 502)
        except Exception as e:
            _error(self, e, 500)
