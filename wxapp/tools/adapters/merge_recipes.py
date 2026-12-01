"""合并三个数据源到 data/recipes.json。
规则：
  - 美食天下 25,942 道 + CookLikeHOC + HowToCook
  - 同名菜去重优先级：CookLikeHOC > 美食天下 > HowToCook（老乡鸡配方最权威）
  - 同名保留时，新源有但旧源缺的字段做补充（如卡路里/难度）
  - condiment 单独打标

用法：python -u wxapp/tools/adapters/merge_recipes.py
"""
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
DATA = os.path.join(ROOT, 'data')
SRC_DIR = os.path.join(DATA, 'sources')
OUT = os.path.join(DATA, 'recipes.json')


def normalize_name(name):
    """菜名归一化：去括号注释、空格、「的做法」后缀"""
    s = str(name or '')
    s = re.sub(r'[（(][^）)]*[）)]', '', s)
    s = re.sub(r'\s+', '', s)
    if s.endswith('的做法'):
        s = s[:-3]
    return s


def load(path):
    if not os.path.exists(path):
        return []
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def upgrade_meishi(r):
    """美食天下的旧格式升级到 UnifiedRecipe：
       - id 保留数字
       - category 从 slug 改成占位（export 时还会用 BUSINESS_MAP 映射，所以这里保留 slug）
       - 补 kind/source/difficulty/calories
    """
    return {
        'id': r.get('id'),
        'name': r.get('name', ''),
        'category': r.get('category', ''),     # 保留 slug，export 走 BUSINESS_MAP
        'subcategory': '',
        'source': 'meishichina',
        'source_url': r.get('source', ''),
        'kind': 'dish',
        'ingredients': r.get('ingredients', []),
        'steps': r.get('steps', []),
        'cover': r.get('cover', ''),
        'cover_remote': r.get('cover_remote', ''),
        'difficulty': None,
        'calories': None,
        'calories_origin': '',
    }


def main():
    meishi_path = os.path.join(SRC_DIR, 'meishichina.json')
    # 如果 sources 下没有，则用老的 recipes.json 作为美食天下源
    if not os.path.exists(meishi_path):
        old = os.path.join(DATA, 'recipes.json')
        if os.path.exists(old):
            print(f'[merge] 把现有 recipes.json 当作美食天下源复制到 sources/', flush=True)
            import shutil
            os.makedirs(SRC_DIR, exist_ok=True)
            shutil.copy(old, meishi_path)
        else:
            print('[merge] 找不到美食天下源', flush=True)
            sys.exit(1)

    meishi = [upgrade_meishi(r) for r in load(meishi_path)]
    hoc = load(os.path.join(SRC_DIR, 'cooklikehoc.json'))
    htc = load(os.path.join(SRC_DIR, 'howtocook.json'))

    # 同一道菜源站常有多个作者版本：优先保留步骤图多的，其次步骤图/封面/步骤数，
    # 否则随机选到没图的版本，用户点进去看不到任何步骤照片
    def step_imgs(r):
        return sum(1 for s in r.get('steps') or [] if s.get('img_remote') or s.get('img_local'))

    def pick_best(records):
        best = {}
        for r in records:
            k = normalize_name(r['name'])
            if not k:
                continue
            score = (step_imgs(r), 1 if r.get('cover_remote') else 0, len(r.get('steps') or []))
            if k not in best or score > best[k][0]:
                best[k] = (score, r)
        return [v[1] for v in best.values()]

    n_meishi = len(meishi)
    meishi = pick_best(meishi)
    if n_meishi != len(meishi):
        print(f'[merge] 美食天下同菜多版本择优：{n_meishi} -> {len(meishi)}', flush=True)

    print(f'[merge] 美食天下 {len(meishi)} 道', flush=True)
    print(f'[merge] CookLikeHOC {len(hoc)} 道', flush=True)
    print(f'[merge] HowToCook {len(htc)} 道', flush=True)

    # 按归一化菜名去重：优先级 hoc > meishi > htc
    by_name = {}
    stats = {'hoc_new': 0, 'htc_new': 0, 'meishi_new': 0, 'dup': 0}

    def add(rec, source):
        rec.setdefault('calories_origin', 'source' if rec.get('calories') is not None else '')
        key = normalize_name(rec['name'])
        if not key:
            return
        if key not in by_name:
            by_name[key] = rec
            stats[source + '_new'] += 1
        else:
            stats['dup'] += 1
            # 字段补充：卡路里/难度/封面，旧缺新有则补
            old = by_name[key]
            if old.get('calories') is None and rec.get('calories') is not None:
                old['calories'] = rec['calories']
                old['calories_origin'] = rec.get('calories_origin') or 'source'
            if old.get('difficulty') is None and rec.get('difficulty') is not None:
                old['difficulty'] = rec['difficulty']
            # 封面：老没有则补
            if not old.get('cover_remote') and rec.get('cover_remote'):
                old['cover_remote'] = rec['cover_remote']

    # 优先级顺序：先 hoc，再 meishi，最后 htc
    for r in hoc:
        add(r, 'hoc')
    for r in meishi:
        add(r, 'meishi')
    for r in htc:
        add(r, 'htc')

    merged = list(by_name.values())
    # 排序：condiment 排最后，其他按 category 排
    merged.sort(key=lambda r: (r['kind'] != 'dish', r.get('category', ''), r['name']))

    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(merged, f, ensure_ascii=False, indent=1)

    print(f'[merge] 去重后总菜数 {len(merged)}', flush=True)
    print(f'  美食天下贡献 {stats["meishi_new"]} 道（覆盖同名 {stats["dup"]}）', flush=True)
    print(f'  CookLikeHOC 贡献 {stats["hoc_new"]} 道', flush=True)
    print(f'  HowToCook 贡献 {stats["htc_new"]} 道', flush=True)
    condiment = sum(1 for r in merged if r['kind'] == 'condiment')
    print(f'  其中 condiment {condiment} 道', flush=True)
    print(f'[merge] -> {OUT}', flush=True)


if __name__ == '__main__':
    main()
