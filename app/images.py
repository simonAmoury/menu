"""按菜名搜索菜品图片（Wikimedia Commons，免费无 key）。

该层不走 LLM，不受 LLM_MOCK 影响；查不到图由前端降级为纯文字卡片。
图片不直接把 wikimedia 外链给浏览器（大陆直连不可达），而是后端下载到
data/images/commons/ 缓存，返回本地 /images/commons/ 路径。
"""
import hashlib
import json
import os
import urllib.parse
import urllib.request

from fastapi import HTTPException

from . import config

COMMONS_API = "https://commons.wikimedia.org/w/api.php"
SEARCH_TIMEOUT_SECONDS = 8
DOWNLOAD_TIMEOUT_SECONDS = 10
MAX_IMAGE_BYTES = 5 * 1024 * 1024

CACHE_DIR = os.path.join(config.DATA_DIR, "images", "commons")

_cache: dict[str, str | None] = {}


def search_dish_image(dish: str) -> str | None:
    """返回缩略图 URL；查不到/出错返回 None（缓存避免重复请求）。"""
    dish = dish.strip()
    if not dish:
        return None
    if dish in _cache:
        return _cache[dish]

    params = urllib.parse.urlencode({
        "action": "query",
        "generator": "search",
        "gsrsearch": f"filetype:bitmap {dish}",
        "gsrnamespace": "6",
        "gsrlimit": "3",
        "prop": "imageinfo",
        "iiprop": "url",
        "iiurlwidth": "480",
        "format": "json",
    })
    req = urllib.request.Request(
        f"{COMMONS_API}?{params}",
        headers={"User-Agent": "personal-menu-agent/0.1 (local dev)"},
    )
    url = None
    try:
        with urllib.request.urlopen(req, timeout=SEARCH_TIMEOUT_SECONDS) as resp:
            data = json.load(resp)
        pages = data.get("query", {}).get("pages", {})
        # generator=search 结果无序，按 index 取相关性第一的
        for page in sorted(pages.values(), key=lambda p: p.get("index", 99)):
            infos = page.get("imageinfo") or []
            thumb = infos[0].get("thumburl") if infos else None
            if thumb:
                url = thumb
                break
    except Exception:
        url = None
    _cache[dish] = url
    return url


def _download_to_cache(remote_url: str) -> str | None:
    """下载到本地缓存（已存在直接复用），返回 /images/commons/ 下的相对路径。"""
    os.makedirs(CACHE_DIR, exist_ok=True)
    ext = os.path.splitext(urllib.parse.urlparse(remote_url).path)[1].lower()
    if ext not in (".jpg", ".jpeg", ".png", ".webp", ".gif"):
        ext = ".jpg"
    filename = hashlib.sha1(remote_url.encode("utf-8")).hexdigest() + ext
    local_path = os.path.join(CACHE_DIR, filename)
    if os.path.exists(local_path):
        return f"/images/commons/{filename}"

    req = urllib.request.Request(
        remote_url,
        headers={"User-Agent": "personal-menu-agent/0.1 (local dev)"},
    )
    try:
        with urllib.request.urlopen(req, timeout=DOWNLOAD_TIMEOUT_SECONDS) as resp:
            data = resp.read(MAX_IMAGE_BYTES + 1)
        if not data or len(data) > MAX_IMAGE_BYTES:
            return None
    except Exception:
        return None

    tmp_path = local_path + ".part"
    with open(tmp_path, "wb") as f:
        f.write(data)
    os.replace(tmp_path, local_path)
    return f"/images/commons/{filename}"


def dish_image_or_404(name: str) -> dict:
    remote = search_dish_image(name)
    if not remote:
        raise HTTPException(status_code=404, detail="no image found")
    local = _download_to_cache(remote)
    if not local:
        raise HTTPException(status_code=404, detail="image download failed")
    return {"url": local}
