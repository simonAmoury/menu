"""为存量菜谱回填远程图床地址（cover_remote / steps[].img_remote）。

背景：早期爬虫只保存了本地图片路径，没留原始 CDN 地址；小程序端无法访问
本机图片，只能引用远程地址。本脚本重访每道菜的详情页，仅提取图片 URL
（不下载图片）。默认 6 并发、每请求后小停顿，可通过 --workers 调整。

⚠️ 必须在 scraper.py 全量爬取【停止后】运行，否则两个进程同时写
data/recipes.json 会互相覆盖（都是整文件原子写）。

断点续跑：每次启动只挑「没有 cover_remote」的菜，已回填的不会再请求。

用法：python wxapp/tools/backfill_remote_urls.py [--workers 6]
完成后再跑 export_wx_data.py 并重新部署 recipes 云函数。
"""
import argparse
import json
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests
from bs4 import BeautifulSoup

# 输出统一 UTF-8，不依赖启动方式
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8")
        except Exception:
            pass

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, ROOT)
from scraper import HEADERS  # 复用爬虫的 UA（不 import 其他逻辑，避免副作用）

RECIPES_PATH = os.path.join(ROOT, 'data', 'recipes.json')
INTERVAL = 0.2          # 每个请求后的小停顿（并发下保持礼貌）
SAVE_EVERY = 50         # 每完成 N 道存一次盘
DEFAULT_WORKERS = 6


def fetch(url):
    r = requests.get(url, headers=HEADERS, timeout=20)
    r.encoding = 'utf-8'
    if r.status_code in (403, 429):
        raise RuntimeError(f'{r.status_code} 被限流')
    r.raise_for_status()
    time.sleep(INTERVAL)
    return r.text


def extract_images(html):
    soup = BeautifulSoup(html, 'html.parser')
    cover = ''
    for img in soup.find_all('img'):
        src = (img.get('data-src') or img.get('src') or '').split('?')[0]
        if '/atta/recipe/' in src:
            cover = src
            break
    steps = []
    for li in soup.select('.recipeStep li'):
        src = (li.find('img').get('data-src') or li.find('img').get('src') or '') if li.find('img') else ''
        steps.append(src.split('?')[0])
    return cover, steps


def save(recipes):
    tmp = RECIPES_PATH + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(recipes, f, ensure_ascii=False)
    os.replace(tmp, RECIPES_PATH)


def main():
    ap = argparse.ArgumentParser(description='回填菜谱远程图片地址')
    ap.add_argument('--workers', type=int, default=DEFAULT_WORKERS, help='并发数，默认 6；被限流时降到 3-4')
    args = ap.parse_args()
    workers = max(1, min(16, args.workers))

    recipes = json.load(open(RECIPES_PATH, encoding='utf-8'))
    todo = [r for r in recipes if not r.get('cover_remote') and r.get('source')]
    print(f'共 {len(recipes)} 道，缺远程封面需回填 {len(todo)} 道（{workers} 并发）')
    if not todo:
        print('没有需要回填的菜谱，已是最新')
        return

    def work(r):
        return extract_images(fetch(r['source']))

    done = failed = 0
    t0 = time.time()
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(work, r): r for r in todo}
        for fut in as_completed(futs):
            r = futs[fut]
            try:
                cover, step_imgs = fut.result()
            except Exception as e:
                failed += 1
                print(f"[skip] {r['name']}: {e}")
                continue
            # 只在主线程改数据，避免并发写冲突
            if cover:
                r['cover_remote'] = cover
            for s, img in zip(r.get('steps', []), step_imgs):
                if img:
                    s['img_remote'] = s.get('img_remote') or img
            done += 1
            if done % SAVE_EVERY == 0:
                save(recipes)
                elapsed = time.time() - t0
                rate = done / elapsed if elapsed else 0
                left = (len(todo) - done - failed) / rate / 60 if rate else 0
                print(f'已回填 {done}/{len(todo)}（已存盘）· {rate * 60:.1f} 道/分钟 · 预计剩 {left:.0f} 分钟')
    save(recipes)
    print(f'完成：本次成功 {done} 道，失败 {failed} 道，用时 {time.time() - t0:.0f}s')


if __name__ == '__main__':
    main()
