"""补全 recipes.json 中缺失的本地封面：只从 CDN 拉图，不碰源站分类目录。
断点续跑：只处理 cover 字段为空且 cover_remote 存在的菜；每次成功立即写库。
用法：python -u backfill_covers.py [--limit N] [--workers W]
"""
import json
import os
import sys
import time
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT, "data")
IMG_DIR = os.path.join(DATA_DIR, "images")
RECIPES_PATH = os.path.join(DATA_DIR, "recipes.json")

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    "Referer": "https://home.meishichina.com/"
}
SLEEP = 0.15  # 每个 worker 两次图片请求的间隔，CDN 不限流


def download(url: str, dest: str) -> str:
    """返回 'ok' | 'not_found' | 'error'"""
    if os.path.exists(dest):
        return 'ok'
    try:
        r = requests.get(url, headers=HEADERS, timeout=15)
        if r.status_code == 200 and r.headers.get("Content-Type", "").startswith("image"):
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            tmp = dest + ".part"
            with open(tmp, "wb") as f:
                f.write(r.content)
            os.replace(tmp, dest)
            time.sleep(SLEEP)
            return 'ok'
        if r.status_code == 404:
            return 'not_found'
    except requests.RequestException:
        pass
    return 'error'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=0, help="本次最多补多少道（0=全部）")
    ap.add_argument("--workers", type=int, default=6)
    args = ap.parse_args()

    with open(RECIPES_PATH, encoding="utf-8") as f:
        recipes = json.load(f)

    todo = [r for r in recipes if r.get("cover_remote") and not r.get("cover")]
    if args.limit > 0:
        todo = todo[: args.limit]
    print(f"[start] 共 {len(recipes)} 道，本次需补 {len(todo)} 道；{args.workers} 个 worker 并发", flush=True)

    done = failed = notfound = 0
    t0 = time.time()
    by_id = {r["id"]: r for r in recipes}

    def job(r):
        dest = os.path.join(IMG_DIR, str(r["id"]), "cover.jpg")
        res = download(r["cover_remote"], dest)
        if res == 'ok':
            by_id[r["id"]]["cover"] = f"/images/{r['id']}/cover.jpg"
        return r["id"], res

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = [pool.submit(job, r) for r in todo]
        for i, fut in enumerate(as_completed(futs), 1):
            rid, res = fut.result()
            if res == 'ok':
                done += 1
            elif res == 'not_found':
                notfound += 1
            else:
                failed += 1
            if i % 50 == 0 or i == len(futs):
                tmp = RECIPES_PATH + ".tmp"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(recipes, f, ensure_ascii=False, indent=1)
                os.replace(tmp, RECIPES_PATH)
                rate = i / max(1, time.time() - t0)
                eta = (len(futs) - i) / max(0.01, rate)
                print(f"[progress] {i}/{len(futs)}  成功 {done}  404失效 {notfound}  网络错 {failed}  "
                      f"速率 {rate:.1f}/s  预计剩余 {eta / 60:.1f} 分钟", flush=True)

    print(f"[done] 补图完成：成功 {done} / 404失效 {notfound} / 网络错 {failed} / 总数 {len(todo)}", flush=True)


if __name__ == "__main__":
    main()
