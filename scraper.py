"""美食天下菜谱爬虫：分类列表发现 → 详情解析（菜名/食材及用量/步骤文字+步骤图/成品图）→ 图片落盘。

并发模型：
- 页面请求（列表/详情）：全局节流，任意两次请求间隔 >= PAGE_INTERVAL 秒（跨线程），
  详情页解析并发 DETAIL_CONCURRENCY 个线程——并发只为重叠网络等待，不提高全局速率；
- 图片下载：走 CDN（OSS），与源站无关，并发 IMG_CONCURRENCY、间隔小；
- 触发 403/429 自动退避 BACKOFF_SECONDS 再重试。

特性：断点续爬（重跑自动跳过已爬）、原子落盘（tmp + os.replace）防中途损坏。

用法：
  python scraper.py --pages 200 --cats all      # 全量（自动发现分类）
  python scraper.py --pages 5 --cats recai      # 指定分类
"""
import argparse
import json
import os
import queue
import random
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests
from bs4 import BeautifulSoup

# 输出/日志统一 UTF-8：不依赖启动方式与控制台代码页（Git Bash / cmd / 任务计划均可）
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8")
        except Exception:
            pass

BASE = "https://home.meishichina.com"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    "Referer": BASE + "/",
}

CATALOGS = {
    "recai": BASE + "/recipe/recai/",         # 热菜
    "liangcai": BASE + "/recipe/liangcai/",   # 凉菜
    "tanggeng": BASE + "/recipe/tanggeng/",   # 汤羹
    "zhushi": BASE + "/recipe/zhushi/",       # 主食
    "xiaochi": BASE + "/recipe/xiaochi/",     # 小吃
}

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(ROOT, "data")
IMG_DIR = os.path.join(DATA_DIR, "images")
# 只写美食天下自己的源文件；data/recipes.json 是三源合并产物，不能直接追加
RECIPES_PATH = os.path.join(DATA_DIR, "sources", "meishichina.json")
# 分类扫描状态：记录哪些分类已经翻到末页，断点续爬只跳过这些
STATE_PATH = os.path.join(DATA_DIR, "crawl_state.json")

PAGE_INTERVAL = 2.0            # 每个线程内两次页面请求的间隔（秒）
WORKERS = 5                    # 详情页并发线程数（各自随机 0~4s 错峰启动）
WORKER_START_JITTER = (0, 4)   # 线程启动随机延迟范围（秒）
IMG_CONCURRENCY = 4            # 单道菜图片并发下载数（CDN，不占源站配额）
IMG_SLEEP = 0.2                # 图片下载间隔（每 worker）
BACKOFF_SECONDS = 120          # 触发限流后的退避时长
# 新抓到的记录先追加到 jsonl（O(1)），每 SAVE_EVERY 条才全量重写一次主库，
# 否则 8 万条数据每条都重写百兆 JSON，会被磁盘 IO 拖死
PENDING_PATH = os.path.join(DATA_DIR, "sources", "meishichina.pending.jsonl")
FAILED_PATH = os.path.join(DATA_DIR, "crawl_failed.jsonl")
SAVE_EVERY = 500


def discover_categories() -> dict[str, str]:
    """从分类目录页自动发现全部分类。"""
    html = fetch(BASE + "/recipe-type.html")
    if not html:
        raise SystemExit("无法访问分类目录页")
    slugs = sorted(set(re.findall(r'href="https://home\.meishichina\.com(/recipe/[a-z]+)/?"', html)))
    return {s.rstrip('/').split('/')[-1]: BASE + s + '/' for s in slugs}


def atomic_write_json(path: str, obj, indent: int | None = 1) -> bool:
    """原子写 JSON；Windows 下文件被杀毒/索引占用时重试几次再放弃。"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=indent)
    for attempt in range(6):
        try:
            os.replace(tmp_path, path)
            return True
        except PermissionError:
            time.sleep(1 + attempt * 2)
    print(f"[warn] 写入失败（文件被占用）：{path}", flush=True)
    return False


def load_state() -> list[dict]:
    if os.path.exists(RECIPES_PATH):
        try:
            with open(RECIPES_PATH, encoding="utf-8") as f:
                return json.load(f)
        except json.JSONDecodeError:
            print("[warn] meishichina.json 损坏，从空库开始", flush=True)
    return []


def save_state(recipes: list[dict]):
    atomic_write_json(RECIPES_PATH, recipes)


def load_crawl_state() -> dict:
    if os.path.exists(STATE_PATH):
        try:
            with open(STATE_PATH, encoding="utf-8") as f:
                return json.load(f)
        except json.JSONDecodeError:
            pass
    return {}


def save_crawl_state(state: dict):
    atomic_write_json(STATE_PATH, state, indent=None)


def append_jsonl(path: str, rec: dict):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")


def drain_pending(recipes: list[dict], done_ids: set[str]) -> int:
    """把 jsonl 缓冲合并进内存主库并删除缓冲；返回新增条数。"""
    if not os.path.exists(PENDING_PATH):
        return 0
    n = 0
    try:
        with open(PENDING_PATH, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if rec.get("id") and rec["id"] not in done_ids:
                    recipes.append(rec)
                    done_ids.add(rec["id"])
                    n += 1
        os.remove(PENDING_PATH)
    except OSError as e:
        print(f"[warn] 合并缓冲失败：{e}", flush=True)
    return n


def mark_issues(rec: dict) -> dict:
    """缺内容/缺图的记录打标，后续按标签批量补抓，不用重新全量扫一遍。"""
    issues = []
    items = [it for g in (rec.get("ingredients") or []) for it in (g.get("items") or [])]
    if not items:
        issues.append("no_ingredients")
    steps = rec.get("steps") or []
    if not steps:
        issues.append("no_steps")
    if not rec.get("cover_remote"):
        issues.append("no_cover_url")
    local_cover = rec.get("cover") or ""
    if local_cover and not os.path.exists(os.path.join(DATA_DIR, local_cover.lstrip("/"))):
        issues.append("cover_file_missing")
    if steps and not any(s.get("img_remote") for s in steps):
        issues.append("no_step_img")
    rec["issues"] = issues
    rec["quality"] = "ok" if not issues else "partial"
    return rec


def fetch(url: str) -> str | None:
    for attempt in range(3):
        try:
            r = requests.get(url, headers=HEADERS, timeout=20)
            if r.status_code == 200:
                r.encoding = "utf-8"  # 站点为 UTF-8；requests 缺省会按 ISO-8859-1 误解成乱码
                time.sleep(PAGE_INTERVAL)  # 线程内节奏：每请求间隔 PAGE_INTERVAL
                return r.text
            print(f"[warn] {url} -> HTTP {r.status_code}", flush=True)
            if r.status_code in (403, 429):
                print(f"[warn] 触发限流，退避 {BACKOFF_SECONDS}s（第 {attempt + 1} 次）", flush=True)
                time.sleep(BACKOFF_SECONDS)
            else:
                time.sleep(PAGE_INTERVAL)
        except requests.RequestException as e:
            print(f"[warn] {url} -> {e}", flush=True)
            time.sleep(5)
    return None


def download_image(url: str, dest: str) -> bool:
    if os.path.exists(dest):
        return True
    try:
        r = requests.get(url, headers=HEADERS, timeout=20)
        if r.status_code == 200 and r.headers.get("Content-Type", "").startswith("image"):
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            tmp = dest + ".part"
            with open(tmp, "wb") as f:
                f.write(r.content)
            os.replace(tmp, dest)
            time.sleep(IMG_SLEEP)
            return True
    except requests.RequestException:
        pass
    return False


def _urls_from_html(html: str) -> list[str]:
    found_raw = re.findall(r'href="((?:https?://home\.meishichina\.com)?/recipe-\d+\.html)"', html)
    return [u if u.startswith("http") else BASE + u for u in found_raw]


def list_page_recipe_urls(list_url: str, max_pages: int,
                          first_html: str | None = None) -> tuple[list[str], bool]:
    """从分类列表页收集菜谱详情 URL（含翻页）。

    返回 (urls, complete)：complete=True 表示确实翻到了末页，
    只有这时才能把该分类记为「已扫描完成」，否则下次要回扫。
    """
    urls, page, seen_pages = [], 0, set()
    current, html = list_url, first_html
    complete = False
    while page < max_pages and current and current not in seen_pages:
        seen_pages.add(current)
        if html is None:
            html = fetch(current)
            if not html:
                break
        new = [u for u in dict.fromkeys(_urls_from_html(html)) if u not in urls]
        urls.extend(new)
        page += 1

        soup = BeautifulSoup(html, "html.parser")
        pager = soup.find(class_="ui-page-inner") or soup.find(class_="page")
        nxt = None
        if pager:
            for a in pager.find_all("a"):
                if a.get("href") and "下一页" in a.get_text():
                    nxt = a["href"]
            if not nxt:
                hrefs = [a.get("href") for a in pager.find_all("a") if a.get("href")]
                nxt = hrefs[-1] if hrefs else None
        html = None
        if not nxt:
            complete = True
            break
        nxt_url = nxt if nxt.startswith("http") else BASE + nxt
        # 末页的「下一页」通常指回当前页；出现回环就说明已经到底
        if nxt_url == current or nxt_url in seen_pages:
            complete = True
            break
        current = nxt_url
    return urls, complete


def parse_recipe(detail_url: str, category: str) -> dict | None:
    html = fetch(detail_url)
    if not html:
        return None
    soup = BeautifulSoup(html, "html.parser")
    rid = re.search(r"recipe-(\d+)", detail_url).group(1)

    # 菜名
    title_el = soup.find(id="recipe_title")
    name = (title_el.get("title") or title_el.get_text(strip=True)) if title_el else ""
    if not name:
        m = re.search(r"<title>([^<_]+)", html)
        name = m.group(1).strip() if m else ""
    name = re.sub(r"的做[法方]$", "", name.strip())  # 去掉标题后缀「的做法」（注意是做饭的「做」）
    if not name:
        return None

    # 食材（主料/辅料/调料，名称 + 用量）
    ingredients = []
    for p in soup.find_all(class_="particulars"):
        legend = p.find("legend")
        items = []
        for li in p.find_all("li"):
            ing_name = li.find(class_="category_s1")
            ing_amount = li.find(class_="category_s2")
            ing_name_text = ing_name.get_text(strip=True) if ing_name else ""
            if ing_name_text:
                items.append({"name": ing_name_text,
                              "amount": ing_amount.get_text(strip=True) if ing_amount else ""})
        if legend and items:
            ingredients.append({"kind": legend.get_text(strip=True), "items": items})

    # 步骤（文字 + 步骤图 data-src）
    steps = []
    steps_area = soup.find(class_="recipeStep")
    if steps_area:
        for li in steps_area.find_all("li"):
            text = re.sub(r"^\d+", "", li.get_text(strip=True)).strip()
            img = li.find("img")
            img_url = (img.get("data-src") or "").split("?")[0] if img else ""
            if text:
                steps.append({"text": text, "img_url": img_url})

    # 成品图（含 /atta/recipe/ 的图片）
    cover_url = ""
    for img in soup.find_all("img"):
        src = (img.get("data-src") or img.get("src") or "").split("?")[0]
        if "/atta/recipe/" in src:
            cover_url = src
            break

    # 图片并发下载（CDN，不占源站节流配额）
    img_dir = os.path.join(IMG_DIR, rid)
    with ThreadPoolExecutor(max_workers=IMG_CONCURRENCY) as pool:
        futs = {}
        if cover_url:
            futs[pool.submit(download_image, cover_url, os.path.join(img_dir, "cover.jpg"))] = "cover"
        for i, step in enumerate(steps, 1):
            if step["img_url"]:
                futs[pool.submit(download_image, step["img_url"],
                                 os.path.join(img_dir, f"step{i:02d}.jpg"))] = i - 1

        cover_local = ""
        for fut in as_completed(futs):
            tag = futs[fut]
            if not fut.result():
                continue
            fname = "cover.jpg" if tag == "cover" else f"step{tag + 1:02d}.jpg"
            rel = f"/images/{rid}/{fname}"
            if tag == "cover":
                cover_local = rel
            else:
                steps[tag]["img_local"] = rel

    for step in steps:
        step.setdefault("img_local", "")
        step["img_remote"] = step.pop("img_url", "")  # 保留远程图床地址（小程序端直接引用）

    return {
        "id": rid,
        "name": name,
        "category": category,
        "source": detail_url,
        "ingredients": ingredients,
        "cover": cover_local,
        "cover_remote": cover_url,
        "steps": steps,
    }


def crawl_all(cats: dict[str, str], max_pages: int,
              recipes: list[dict], done_ids: set[str]):
    """发现线程逐分类供料，WORKERS 个 worker 线程消费队列并发爬详情。

    每个 worker 启动时随机延迟 WORKER_START_JITTER 秒错峰；线程内请求间隔 PAGE_INTERVAL。
    """
    task_q = queue.Queue()
    save_lock = threading.Lock()
    seen_urls: set[str] = set()
    crawl_state = load_crawl_state()
    pending = 0

    def discover():
        for cat_key, cat_url in cats.items():
            # 只跳过「确实翻到过末页」的分类；上次被限流/中断的分类一定会回扫
            if crawl_state.get(cat_key, {}).get("complete"):
                print(f"===== 分类 {cat_key} ===== 已完整扫描，跳过", flush=True)
                continue

            first_html = fetch(cat_url)
            print(f"===== 分类 {cat_key} =====", flush=True)
            urls, complete = list_page_recipe_urls(cat_url, max_pages, first_html)
            added = 0
            for u in urls:
                rid = re.search(r"recipe-(\d+)", u).group(1)
                if rid not in done_ids and u not in seen_urls:
                    seen_urls.add(u)
                    task_q.put((u, cat_key))
                    added += 1
            crawl_state[cat_key] = {
                "complete": complete,
                "scanned_at": int(time.time()),
                "urls": len(urls),
            }
            save_crawl_state(crawl_state)
            print(f"  发现 {len(urls)} 道，新入队 {added} 道"
                  f"{'（已到末页）' if complete else '（未到末页，下次回扫）'}"
                  f"，队列 {task_q.qsize()}", flush=True)
        for _ in range(WORKERS):
            task_q.put(None)  # 结束哨兵

    def worker(wid: int):
        nonlocal pending
        time.sleep(random.uniform(*WORKER_START_JITTER))  # 随机错峰启动
        print(f"[w{wid}] 启动", flush=True)
        while True:
            item = task_q.get()
            if item is None:
                task_q.task_done()
                return
            url, cat_key = item
            try:
                rec = parse_recipe(url, cat_key)
            except Exception as e:
                rec = None
                print(f"[w{wid}] [err] {url}: {e}", flush=True)
            with save_lock:
                if rec and rec["id"] not in done_ids:
                    # 内容不全也先入库，只打标，后续按 issues 批量补抓
                    mark_issues(rec)
                    recipes.append(rec)
                    done_ids.add(rec["id"])
                    append_jsonl(PENDING_PATH, rec)
                    pending += 1
                    if pending >= SAVE_EVERY:
                        drain_pending(recipes, done_ids)
                        save_state(recipes)
                        pending = 0
                    n_img = sum(1 for s in rec["steps"] if s["img_local"])
                    flag = "" if rec["quality"] == "ok" else " [标记:" + ",".join(rec["issues"]) + "]"
                    print(f"[w{wid}] {rec['name']} 步骤{len(rec['steps'])} 图{n_img}{flag}"
                          f" | 库共{len(recipes)}道", flush=True)
                elif rec is None:
                    # 详情页拿不到（限流/404/解析失败）单独记账，后续只补这些
                    append_jsonl(FAILED_PATH, {"url": url, "category": cat_key,
                                               "at": int(time.time())})
                    print(f"[w{wid}] 失败跳过: {url}", flush=True)
            task_q.task_done()

    threading.Thread(target=discover, daemon=True).start()
    workers = [threading.Thread(target=worker, args=(i,), daemon=True) for i in range(WORKERS)]
    for w in workers:
        w.start()
    for w in workers:
        w.join()
    drain_pending(recipes, done_ids)
    save_state(recipes)
    print(f"\n完成，本地库共 {len(recipes)} 道菜谱 -> {RECIPES_PATH}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pages", type=int, default=500,
                    help="每个分类最多翻多少页（默认 500，实际到末页就停）")
    ap.add_argument("--cats", type=str, default="recai,tanggeng,zhushi",
                    help="分类 key 逗号分隔；传 all 自动发现并爬取全部分类")
    ap.add_argument("--mark-only", action="store_true",
                    help="只给存量数据打 issues/quality 标记，不发起爬取")
    args = ap.parse_args()

    recipes = load_state()
    done_ids = {r["id"] for r in recipes}
    # 上次中断留下的 jsonl 缓冲先合并，避免重复抓同样的菜
    recovered = drain_pending(recipes, done_ids)
    if recovered:
        print(f"从缓冲恢复 {recovered} 道", flush=True)
        save_state(recipes)

    # 存量补标：老数据没有 issues/quality，启动时统一刷新一次
    changed = 0
    for r in recipes:
        old = (r.get("quality"), r.get("issues"))
        mark_issues(r)
        if (r["quality"], r["issues"]) != old:
            changed += 1
    if changed:
        save_state(recipes)
        print(f"存量打标更新 {changed} 道", flush=True)

    from collections import Counter
    issue_cnt = Counter(i for r in recipes for i in r.get("issues", []))
    ok_cnt = sum(1 for r in recipes if r.get("quality") == "ok")
    print(f"库存 {len(recipes)} 道，完整 {ok_cnt} 道，待补 {len(recipes) - ok_cnt} 道", flush=True)
    if issue_cnt:
        print("待补原因：" + "、".join(f"{k}={v}" for k, v in issue_cnt.most_common()), flush=True)

    if args.mark_only:
        print("--mark-only：已打完标记，退出", flush=True)
        return

    done_ids = {r["id"] for r in recipes}
    print(f"已有 {len(recipes)} 道，继续增量爬取；{WORKERS} 个 worker 并发"
          f"（各自随机 0~{WORKER_START_JITTER[1]}s 错峰启动），线程内 {PAGE_INTERVAL}s/请求，"
          f"图片并发 {IMG_CONCURRENCY}", flush=True)

    if args.cats.strip() == "all":
        cats = discover_categories()
        print(f"自动发现 {len(cats)} 个分类", flush=True)
    else:
        cats = {k.strip(): CATALOGS[k.strip()] for k in args.cats.split(",") if k.strip() in CATALOGS}
        missing = [k.strip() for k in args.cats.split(",") if k.strip() not in CATALOGS]
        if missing:
            print(f"[skip] 未知分类: {missing}", flush=True)

    crawl_all(cats, args.pages, recipes, done_ids)


if __name__ == "__main__":
    main()
