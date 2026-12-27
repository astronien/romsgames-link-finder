# -*- coding: utf-8 -*-
"""GET /api/catalog — alias ของ /api/consoles (เข้ากันได้กับ roms_app.py โลคัล)"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import json
import urllib.error
from http.server import BaseHTTPRequestHandler

from core import fetch_consoles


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
        try:
            _json(self, fetch_consoles())
        except urllib.error.HTTPError as e:
            _error(self, f"เว็บต้นทางตอบ {e.code}: {e}", 502)
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            _error(self, f"ติดต่อเว็บต้นทางไม่สำเร็จ: {e}", 502)
        except Exception as e:
            _error(self, e, 500)
