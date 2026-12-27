# -*- coding: utf-8 -*-
"""GET /api/info — ข้อมูลภาพรวมของ API (ทุก endpoint + ลิงก์เอกสาร)"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import json
from http.server import BaseHTTPRequestHandler


class handler(BaseHTTPRequestHandler):
    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        body = json.dumps({
            "app": "rom-catalog",
            "version": "1.0.0",
            "source": "https://www.romsgames.net",
            "docs": "/docs",
            "endpoints": {
                "GET /api/ping": "ตรวจสถานะ API",
                "GET /api/consoles": "รายชื่อหมวดเครื่องเกมทั้งหมด",
                "GET /api/games?console={slug}&page={n}&q={คำ}": "รายการเกมของหมวด (แบ่งหน้า, กรองด้วย q ได้)",
                "GET /api/search?q={คำ}": "ค้นหาเกมทั้งเว็บ",
                "GET /api/resolve?url={หน้าเกม}|slug={slug}": "ดึงลิงก์ดาวน์โหลดจริงของเกม",
                "GET /api/download?u={ลิงก์ไฟล์}&name={ชื่อ}": "พร็อกซีดาวน์โหลด (แนบ Referer ให้)",
            },
            "notes": [
                "ลิงก์ไฟล์มีอายุจำกัดหลายชั่วโมง หมดอายุให้ resolve ใหม่",
                "ไฟล์ต้องโหลดผ่าน /api/download (เว็บต้นทางบังคับ header Referer)",
                "เปิด CORS ทุก endpoint: Access-Control-Allow-Origin: *",
            ],
        }, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.end_headers()
        self.wfile.write(body)
