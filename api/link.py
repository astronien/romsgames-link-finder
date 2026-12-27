# -*- coding: utf-8 -*-
"""GET /api/link?url={หน้าเกม}&mediaId={เลือกได้} — alias ของ /api/resolve
(เข้ากันได้กับ roms_app.py โลคัล; ต่างกันที่ /api/resolve รับ slug= ได้ด้วย)"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import json
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler

from core import fetch_page, get_download_link, is_roms_url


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
            url = (qs.get("url") or [""])[0]
            if not is_roms_url(url):
                return _error(self, "รองรับเฉพาะ URL ของ romsgames.net")
            page = fetch_page(url)
            if page["mode"] != "game":
                return _error(self, "URL นี้เป็นหน้ารวม ไม่ใช่หน้าเกม")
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
