@echo off
rem 断点续爬全量菜谱（独立进程运行，不随终端关闭而退出）
rem 双重保险：PYTHONUTF8 让本控制台所有 python 都走 UTF-8，-X utf8 再兜底
cd /d D:\hub\menu
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
python -X utf8 scraper.py --pages 200 --cats all >> crawl_full.log 2>&1
