"""本地菜谱库查询（数据来自 scraper.py 爬取的 data/recipes.json）。"""
import json
import os

from fastapi import HTTPException

from . import config

RECIPES_PATH = os.path.join(config.DATA_DIR, "recipes.json")

_cache = {"mtime": None, "recipes": []}


def load_recipes() -> list[dict]:
    """读取本地菜谱库，按文件修改时间自动刷新（爬虫增量写入后无需重启）。"""
    try:
        mtime = os.path.getmtime(RECIPES_PATH)
    except OSError:
        return []
    if mtime != _cache["mtime"]:
        try:
            with open(RECIPES_PATH, encoding="utf-8") as f:
                _cache["recipes"] = json.load(f)
            _cache["mtime"] = mtime
        except (OSError, json.JSONDecodeError):
            return []
    return _cache["recipes"]


# 数据整卡替换按方向分级防串菜：
# - 菜名 ⊂ 查询（如「青椒肉丝怎么做」⊃「青椒肉丝」）：安全方向，0.5 即可
# - 查询 ⊂ 菜名（如「青椒肉丝」⊂「青椒肉丝卷饼」，是不同的菜）：必须近乎全等 0.8
#   （旧版双向统一 0.5 导致 青椒肉丝 的卡片被 青椒肉丝卷饼 的做法覆盖）
NAME_IN_QUERY_RATIO = 0.5
QUERY_IN_NAME_RATIO = 0.8


def _ratio(a: str, b: str) -> float:
    return min(len(a), len(b)) / max(len(a), len(b))


def search_recipe(name: str) -> dict | None:
    """菜名匹配：完全相等，或长短名长度比足够高的双向包含（如 家常葱油拌面 -> 葱油拌面）。"""
    name = name.strip()
    if not name:
        return None
    recipes = load_recipes()
    for r in recipes:
        if r["name"] == name:
            return r
    scored = []
    for r in recipes:
        if r["name"] in name:
            need = NAME_IN_QUERY_RATIO
        elif name in r["name"]:
            need = QUERY_IN_NAME_RATIO
        else:
            continue
        rt = _ratio(name, r["name"])
        if rt >= need:
            # 同分偏好更短菜名（更接近查询本身），保证结果确定
            scored.append(((rt, -len(r["name"])), r))
    if not scored:
        return None
    return max(scored, key=lambda t: t[0])[1]


def _lcss_len(a: str, b: str) -> int:
    """最长公共子串长度（菜名都很短，DP 开销可忽略）。"""
    prev = [0] * (len(b) + 1)
    best = 0
    for i in range(1, len(a) + 1):
        cur = [0] * (len(b) + 1)
        for j in range(1, len(b) + 1):
            if a[i - 1] == b[j - 1]:
                cur[j] = prev[j - 1] + 1
                if cur[j] > best:
                    best = cur[j]
        prev = cur
    return best


# 食材词表与每道菜的食材词集合（爬虫只增量追加，按库长度缓存即可）
_token_cache = {"n": -1, "vocab": {}, "tokens": []}


def _ingredient_tokens(s: str) -> list[str]:
    """食材名拆词：'冰冻玉米，青豆，胡萝卜' -> ['冰冻玉米', '青豆', '胡萝卜']。"""
    for sep in ("，", "、", ",", "/", " "):
        s = s.replace(sep, "\n")
    return [t.strip() for t in s.split("\n") if len(t.strip()) >= 2]


def _build_token_index(recipes: list[dict]) -> None:
    vocab: dict[str, int] = {}
    tokens: list[set[str]] = []
    for r in recipes:
        toks: set[str] = set()
        for g in r.get("ingredients", []):
            for it in g.get("items", []):
                for t in _ingredient_tokens(it.get("name", "")):
                    toks.add(t)
                    vocab[t] = vocab.get(t, 0) + 1
        tokens.append(toks)
    _token_cache.update({"n": len(recipes), "vocab": vocab, "tokens": tokens})


def search_recipe_ref(name: str) -> dict | None:
    """本地库没有这道菜时，找一道主食材相近的菜，借它的成品图当参考图。

    只返回图片信息，不借食材/步骤——那是另一道菜的内容，不能冒充。
    """
    name = name.strip()
    if not name:
        return None
    recipes = load_recipes()
    if not recipes:
        return None
    with_cover = [r for r in recipes if r.get("cover")]

    # 1) 双向包含但长度比不够（如 米饭 -> 糯米饭包子）：整个查询词都在菜名里，直接可用
    contained = [r for r in with_cover if name in r["name"] or r["name"] in name]
    if contained:
        best = max(contained, key=lambda r: (_ratio(name, r["name"]), -len(r["name"])))
        return {"name": best["name"], "cover": best["cover"], "source": best.get("source")}

    # 2) 食材词匹配：查询菜名里出现库里哪些食材词，就找真正用了这些食材的菜。
    #    字面撞车不可靠（烤鸡翅 vs 烤鸡蛋饼只共享"烤鸡"两个字），食材命中才是同一主料。
    if _token_cache["n"] != len(recipes):
        _build_token_index(recipes)
    vocab = _token_cache["vocab"]
    tokens = _token_cache["tokens"]
    query_terms = [(df, t) for t, df in vocab.items() if t in name]
    if not query_terms:
        return None
    query_terms.sort()  # 罕见词优先：牛肉比番茄更难撞车
    term_set = {t for _, t in query_terms}

    scored = []
    for i, r in enumerate(recipes):
        if not r.get("cover"):
            continue
        hit = term_set & tokens[i]
        if hit:
            scored.append((len(hit), _lcss_len(name, r["name"]), -len(r["name"]), r))
    if not scored:
        return None
    best = max(scored, key=lambda t: t[:3])[3]
    return {"name": best["name"], "cover": best["cover"], "source": best.get("source")}


def recipe_or_404(name: str) -> dict:
    rec = search_recipe(name)
    if not rec:
        raise HTTPException(status_code=404, detail="recipe not found in local library")
    return rec


def recipe_ref_or_404(name: str) -> dict:
    rec = search_recipe_ref(name)
    if not rec:
        raise HTTPException(status_code=404, detail="no similar recipe in local library")
    return rec
