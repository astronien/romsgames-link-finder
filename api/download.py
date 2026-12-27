# -*- coding: utf-8 -*-
"""GET /api/download?u={ลิงก์ไฟล์}&name={ชื่อไฟล์} — พร็อกซีดาวน์โหลด (แนบ Referer ให้)

เซิร์ฟเวอร์ไฟล์ของเว็บต้นทางบังคับว่า request ต้องมี header Referer มิฉะนั้น
จะตอบ 500 "Invalid request (bad hand off)" — endpoint นี้จึงต่อท่อดาวน์โหลด
ผ่านตัวเองโดยแนบ Referer ให้ (รองรับ Range สำหรับโหลดต่อ)

ข้อจำกัดของ serverless: ไฟล์ใหญ่มากอาจโดนตัดตามเวลา/หน่วยความจำของ function
สำหรับไฟล์ใหญ่ แนะนำโหลดตรงจากเครื่องผู้ใช้พร้อมแนบ Referer เอง เช่น
curl -L -H "Referer: https://www.romsgames.net/" -o game.zip "ลิงก์"
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import json
import re
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler

from core import open_file_stream


def _error(self, msg, code=400):
    body = json.dumps({"error": str(msg)}, ensure_ascii=False).encode("utf-8")
    self.send_response(code)
    self.send_header("Content-Type", "application/json; charset=utf-8")
    self.send_header("Content-Length", str(len(body)))
    self.send_header("Access-Control-Allow-Origin", "*")
    self.end_headers()
    self.wfile.write(body)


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
        file_url = (qs.get("u") or [""])[0]
        name = (qs.get("name") or [""])[0]
        try:
            upstream = open_file_stream(file_url, self.headers.get("Range"))
        except ValueError as e:
            return _error(self, e, 403)
        except urllib.error.HTTPError as e:
            return _error(self, f"เว็บไฟล์ปฏิเสธ: {e.code} — ลิงก์อาจหมดอายุ ให้ /api/resolve ใหม่", 502)
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            return _error(self, f"ติดต่อเว็บไฟล์ไม่สำเร็จ: {e}", 502)

        with upstream:
            self.send_response(upstream.status)
            for k in ("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"):
                v = upstream.headers.get(k)
                if v:
                    self.send_header(k, v)
            fname = name or "rom.zip"
            safe = re.sub(r'[^A-Za-z0-9._ ()\-\[\]]', '_', fname)
            utf8 = urllib.parse.quote(fname)
            self.send_header("Content-Disposition",
                             f'attachment; filename="{safe}"; filename*=UTF-8\'\'{utf8}')
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            while True:
                chunk = upstream.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)
