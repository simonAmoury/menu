"""CookLikeHOC (Gar-b-age/CookLikeHOC) → UnifiedRecipe
从 GitHub 拉老乡鸡开源菜谱，归一化后写入 data/sources/cooklikehoc.json。

用法：python -u wxapp/tools/adapters/adapter_hoc.py
"""
import json
import os
import re
import sys
import time
from urllib.parse import quote

import requests

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
OUT_PATH = os.path.join(ROOT, 'data', 'sources', 'cooklikehoc.json')

REPO = 'Gar-b-age/CookLikeHOC'
RAW = f'https://raw.githubusercontent.com/{REPO}/main'
API = f'https://api.github.com/repos/{REPO}'
HEADERS = {
    'User-Agent': 'menu-adapter/1.0',
    'Accept': 'application/vnd.github+json',
}

# CookLikeHOC 中文分类 → (业务大类, 是否 condiment)
CAT_MAP = {
    '炒菜': ('热菜/家常菜', False),
    '炖菜': ('热菜/家常菜', False),
    '蒸菜': ('热菜/家常菜', False),
    '砂锅菜': ('热菜/家常菜', False),
    '煮锅': ('热菜/家常菜', False),
    '烫菜': ('热菜/家常菜', False),
    '卤菜': ('热菜/家常菜', False),
    '凉拌': ('热菜/家常菜', False),
    '炸品': ('热菜/家常菜', False),
    '烤类': ('热菜/家常菜', False),
    '汤': ('热菜/家常菜', False),
    '早餐': ('主食/饭面', False),
    '主食': ('主食/饭面', False),
    '饮品': ('甜品/饮品', False),
    '配料': ('配料/蘸料', True),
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


def parse_md(md: str, category: str, name: str, source_url: str):
    """从 CookLikeHOC 的单菜 md 解析出食材/步骤/封面。"""
    # 食材区：兼容「## 配料」「## 原料：」「## 已知成分」等写法（原文标题常带冒号）
    ing = []
    m_ing = re.search(
        r'##\s*(?:配料|原料|主料|食材|配料表|已知成分|所需原料)\s*[：:]?[ \t]*\n([\s\S]*?)(?=^##\s|\Z)',
        md, re.M)
    if m_ing:
        for line in m_ing.group(1).split('\n'):
            line = line.strip()
            m = re.match(r'^[-*]\s*(.+)$', line)
            if not m:
                continue
            text = m.group(1).strip()
            # 老乡鸡配料只公布成分，常写成「水、干咸肉、母鸡、菜籽油、盐等」，按顿号拆开
            if '、' in text and not re.search(r'[0-9０-９]', text):
                for part in text.replace('等含量', '').replace('等', '').split('、'):
                    part = part.strip()
                    if part:
                        ing.append({'name': part, 'amount': ''})
                continue
            # 拆「名字+份量」：如「大豆油75g」「香肠 100g」
            mm = re.match(r'^(.+?)\s*([0-9０-９]+(?:\.[0-9]+)?\s*(?:g|克|ml|毫升|kg|L|个|颗|根|片|块|勺|碗|条|段|只|粒|瓣|滴|撮|把|捆|听|瓶|袋|包).*)$', text)
            if mm:
                ing.append({'name': mm.group(1).strip(), 'amount': mm.group(2).strip()})
            else:
                ing.append({'name': text, 'amount': ''})

    # 步骤区：兼容「## 步骤：」「## 做法」「## 制作步骤」等写法
    steps = []
    m_step = re.search(
        r'##\s*(?:步骤|做法|制作步骤|制作方法|烹饪步骤|操作步骤)\s*[：:]?[ \t]*\n([\s\S]*?)(?=^##\s|\Z)',
        md, re.M)
    if m_step:
        for line in m_step.group(1).split('\n'):
            raw = line
            line = line.strip()
            if not line:
                continue
            # 缩进的列表项是补充说明，不算独立步骤
            if len(raw) - len(raw.lstrip()) > 0:
                continue
            # 兼容三种写法：`- 1. xxx`、`1. xxx`、`- xxx`
            m = re.match(r'^(?:[-*]\s*)?(\d+)[.、]\s*(.+)$', line)
            if m:
                text = m.group(2).strip().rstrip('；;。')
            elif line.startswith(('-', '*')):
                text = line[1:].strip().rstrip('；;。')
                if len(text) < 4:
                    continue
            else:
                continue
            if text:
                steps.append({'text': text, 'img_url': '', 'img_local': ''})

    # 封面：![菜名](../images/菜名.png)
    cover_remote = ''
    m_img = re.search(r'!\[[^\]]*\]\(([^)]+\.(?:png|jpg|jpeg))\)', md, re.I)
    if m_img:
        rel = m_img.group(1).replace('../', '').lstrip('/')
        cover_remote = f'{RAW}/{quote(rel)}'

    # 配料页多为门店预制品，官方只公布成分、不给做法；把说明文字留下来给详情页展示
    note = ''
    if not steps:
        for line in md.split('\n'):
            s = line.strip()
            if not s or s.startswith(('#', '-', '*', '!', '|', '>')):
                continue
            note = s[:120]
            break

    big_cat, is_condiment = CAT_MAP.get(category, ('热菜/家常菜', False))
    rid = f'hoc_{name}'
    return {
        'id': rid,
        'name': name,
        'category': big_cat,
        'subcategory': category,
        'source': 'cooklikehoc',
        'source_url': source_url,
        'kind': 'condiment' if is_condiment else 'dish',
        'ingredients': ing,
        'steps': steps,
        'note': note,
        'cover': '',
        'cover_remote': cover_remote,
        'difficulty': None,
        'calories': None,
    }


def main():
    print('[hoc] 拉取仓库树', flush=True)
    r = get(f'{API}/git/trees/main?recursive=1')
    if not r:
        print('[hoc] 拉树失败', flush=True)
        sys.exit(1)
    tree = r.json()['tree']

    md_files = []
    for entry in tree:
        p = entry['path']
        if not p.endswith('.md'):
            continue
        if p.startswith('docs/') or p in ('README.md', 'index.md'):
            continue
        if entry.get('type') != 'blob':
            continue
        parts = p.split('/')
        if len(parts) != 2:
            continue
        cat, fname = parts
        if cat not in CAT_MAP:
            continue
        if fname == 'README.md':
            continue
        name = fname[:-3]
        md_files.append((cat, name, p))

    print(f'[hoc] 待抓取 {len(md_files)} 道', flush=True)

    out = []
    for i, (cat, name, path) in enumerate(md_files, 1):
        url = f'{RAW}/{quote(path)}'
        r = get(url)
        if not r:
            print(f'  [{i}/{len(md_files)}] {name} 拉取失败，跳过', flush=True)
            continue
        md = r.content.decode('utf-8', errors='replace')
        src = f'https://github.com/{REPO}/blob/main/{quote(path)}'
        try:
            rec = parse_md(md, cat, name, src)
            out.append(rec)
            if i % 20 == 0 or i == len(md_files):
                print(f'  [{i}/{len(md_files)}] 已解析 {len(out)}', flush=True)
        except Exception as e:
            print(f'  [{i}] {name} 解析失败: {e}', flush=True)
        time.sleep(0.2)

    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f'[hoc] 完成：{len(out)} 道 -> {OUT_PATH}', flush=True)


if __name__ == '__main__':
    main()
