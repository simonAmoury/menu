"""HowToCook (Anduin2017/HowToCook) → UnifiedRecipe
从 GitHub 拉程序员做饭指南，归一化后写入 data/sources/howtocook.json。

HowToCook 单菜有两种存放形式：
  1) dishes/<cat>/<菜名>.md          — 单文件
  2) dishes/<cat>/<菜名>/<菜名>.md   — 目录内含 md + 图
两种都要处理。

用法：python -u wxapp/tools/adapters/adapter_htc.py
"""
import json
import os
import re
import sys
import time
from urllib.parse import quote

import requests

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
OUT_PATH = os.path.join(ROOT, 'data', 'sources', 'howtocook.json')

REPO = 'Anduin2017/HowToCook'
RAW = f'https://raw.githubusercontent.com/{REPO}/master'
API = f'https://api.github.com/repos/{REPO}'
HEADERS = {
    'User-Agent': 'menu-adapter/1.0',
    'Accept': 'application/vnd.github+json',
}

# HowToCook 英文分类 → (业务大类, 子分类中文, 是否 condiment)
CAT_MAP = {
    'meat_dish': ('热菜/家常菜', '肉菜', False),
    'vegetable_dish': ('热菜/家常菜', '素菜', False),
    'aquatic': ('热菜/家常菜', '水产', False),
    'soup': ('热菜/家常菜', '汤', False),
    'staple': ('主食/饭面', '主食', False),
    'breakfast': ('主食/饭面', '早餐', False),
    'dessert': ('甜品/饮品', '甜品', False),
    'drink': ('甜品/饮品', '饮品', False),
    'condiment': ('配料/蘸料', '调料', True),
    'semi-finished': ('热菜/家常菜', '半成品', False),
}


def get(url, **kw):
    for attempt in range(3):
        try:
            r = requests.get(url, headers=HEADERS, timeout=20, **kw)
            if r.status_code == 200:
                return r
            if r.status_code in (403, 429):
                wait = 30 * (attempt + 1)
                print(f'[warn] {r.status_code} 限流，等 {wait}s', flush=True)
                time.sleep(wait)
                continue
            print(f'[warn] {url} -> {r.status_code}', flush=True)
        except requests.RequestException as e:
            print(f'[warn] {url} -> {e}', flush=True)
            time.sleep(3)
    return None


def parse_difficulty(md):
    """预估烹饪难度：★★★  → 3"""
    m = re.search(r'预估烹饪难度[：:]\s*(★+)', md)
    if m:
        return len(m.group(1))
    return None


def parse_calories(md):
    """预估卡路里：960 大卡  → 960"""
    m = re.search(r'预估卡路里[：:]\s*([0-9]+)\s*大卡', md)
    if m:
        return int(m.group(1))
    return None


def parse_md(md: str, category: str, name: str, source_url: str):
    """HowToCook 单菜 md 结构：
       # 菜名的做法
       简介 + 难度 + 卡路里
       ## 必备原料和工具（名字）
       ## 计算（份量）
       ## 操作（步骤）
       ## 附加内容（提示）
    """
    # 1) 必备原料和工具（只含名字）
    must_have = []
    m1 = re.search(r'##\s*必备原料和工具\s*[：:]?[ \t]*\n([\s\S]*?)(?=^##\s|\Z)', md, re.M)
    if m1:
        for line in m1.group(1).split('\n'):
            line = line.strip()
            m = re.match(r'^[-*]\s*(.+)$', line)
            if m:
                must_have.append(m.group(1).strip())

    # 2) 计算区（带份量）
    calc_items = []
    m2 = re.search(r'##\s*计算\s*[：:]?[ \t]*\n([\s\S]*?)(?=^##\s|\Z)', md, re.M)
    if m2:
        for line in m2.group(1).split('\n'):
            line = line.strip()
            m = re.match(r'^[-*]\s*(.+)$', line)
            if not m:
                continue
            text = m.group(1).strip()
            # 拆「鸡翅 10 ～ 12 只」「可乐 500ml」「白糖 10 克」
            mm = re.match(r'^(.+?)\s+([0-9０-９]+(?:\s*[～~\-]\s*[0-9０-９]+)?\s*(?:g|克|ml|毫升|kg|L|个|颗|根|片|块|勺|碗|条|段|只|粒|瓣|滴|撮|把|捆|听|瓶|袋|包|卷|cm|厘米).*)$', text)
            if mm:
                calc_items.append((mm.group(1).strip(), mm.group(2).strip()))
            else:
                calc_items.append((text, ''))

    # 合并：以 calc 为主，没份量的从 must_have 补
    calc_dict = {n: a for n, a in calc_items}
    ingredients = []
    for n, a in calc_items:
        ingredients.append({'name': n, 'amount': a})
    for n in must_have:
        if n not in calc_dict:
            ingredients.append({'name': n, 'amount': ''})

    # 3) 操作步骤：注意步骤常放在 `### 简易版本` 这类三级标题下，
    #    结束边界必须是真正的二级标题，不能用 `^##`（会误匹配 ###）
    steps = []
    m3 = re.search(r'##\s*操作\s*[：:]?[ \t]*\n([\s\S]*?)(?=^##\s|\Z)', md, re.M)
    if m3:
        for line in m3.group(1).split('\n'):
            line = line.strip()
            # 形如 `1. xxx`，可能有嵌套 `  * 子提示`
            m = re.match(r'^(\d+)[.、]\s*(.+)$', line)
            if m:
                text = m.group(2).strip().rstrip('。')
                if text:
                    steps.append({'text': text, 'img_url': '', 'img_local': ''})

    # 4) 封面（HowToCook 多数菜没有图，有就在目录里 菜名.jpg）
    cover_remote = ''
    m_img = re.search(r'!\[[^\]]*\]\(([^)]+\.(?:png|jpg|jpeg))\)', md, re.I)
    if m_img:
        rel = m_img.group(1).replace('../', '').lstrip('/')
        if rel.startswith('dishes/'):
            cover_remote = f'{RAW}/{quote(rel)}'
        else:
            # 相对当前菜的路径，需要外层拼接（暂时跳过）
            pass

    big_cat, sub_cat, is_condiment = CAT_MAP.get(category, ('热菜/家常菜', category, False))
    rid = f'htc_{name}'
    return {
        'id': rid,
        'name': name,
        'category': big_cat,
        'subcategory': sub_cat,
        'source': 'howtocook',
        'source_url': source_url,
        'kind': 'condiment' if is_condiment else 'dish',
        'ingredients': ingredients,
        'steps': steps,
        'cover': '',
        'cover_remote': cover_remote,
        'difficulty': parse_difficulty(md),
        'calories': parse_calories(md),
    }


def main():
    print('[htc] 拉取仓库树', flush=True)
    # HowToCook 主分支叫 master
    r = get(f'{API}/git/trees/master?recursive=1')
    if not r:
        print('[htc] 拉树失败', flush=True)
        sys.exit(1)
    tree = r.json()['tree']

    # 筛选 dishes/<cat>/ 下的 md
    md_files = []  # (category, name, path)
    for entry in tree:
        p = entry['path']
        if not p.startswith('dishes/'):
            continue
        if not p.endswith('.md'):
            continue
        if entry.get('type') != 'blob':
            continue
        parts = p.split('/')
        if len(parts) < 3:
            continue
        cat = parts[1]
        if cat not in CAT_MAP:
            continue
        fname = parts[-1]
        if fname in ('README.md', 'template.md'):
            continue
        name = fname[:-3]
        # 去掉「的做法」后缀
        if name.endswith('的做法'):
            name = name[:-3]
        md_files.append((cat, name, p))

    print(f'[htc] 待抓取 {len(md_files)} 道', flush=True)

    out = []
    seen_names = set()
    for i, (cat, name, path) in enumerate(md_files, 1):
        # 同名跳过（目录形式和单文件形式可能重复）
        key = f'{cat}/{name}'
        if key in seen_names:
            continue
        seen_names.add(key)

        url = f'{RAW}/{quote(path)}'
        r = get(url)
        if not r:
            print(f'  [{i}/{len(md_files)}] {name} 拉取失败', flush=True)
            continue
        md = r.content.decode('utf-8', errors='replace')
        src = f'https://github.com/{REPO}/blob/master/{quote(path)}'
        try:
            rec = parse_md(md, cat, name, src)
            out.append(rec)
            if i % 30 == 0 or i == len(md_files):
                print(f'  [{i}/{len(md_files)}] 已解析 {len(out)}', flush=True)
        except Exception as e:
            print(f'  [{i}] {name} 解析失败: {e}', flush=True)
        time.sleep(0.2)

    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f'[htc] 完成：{len(out)} 道 -> {OUT_PATH}', flush=True)


if __name__ == '__main__':
    main()
