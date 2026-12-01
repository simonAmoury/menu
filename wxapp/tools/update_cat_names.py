"""抓取美食天下分类目录页，生成两级分类映射 data/cats.json。
结构：{slug: {name: 中文名, group: 大类名}}（h3 大类 → 组内 /recipe/slug/ 子分类）
用法：python wxapp/tools/update_cat_names.py
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
from scraper import fetch  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
OUT = os.path.join(ROOT, 'data', 'cats.json')


def main():
    html = fetch('https://home.meishichina.com/recipe-type.html')
    if not html:
        print('目录页抓取失败')
        return
    body = re.sub(r'<script[\s\S]*?</script>|<head>[\s\S]*?</head>|<style[\s\S]*?</style>', '', html)
    # 交替匹配：h3 分组标题 | 分类链接（/recipe/slug/ + 链接文字）
    pattern = re.compile(
        r'<h3[^>]*>([\s\S]*?)</h3>'
        r'|href="(https://home\.meishichina\.com/recipe/([a-z0-9]+)/?)"[^>]*>([^<]{1,20})</a>')
    group = None
    mapping = {}
    for m in pattern.finditer(body):
        if m.group(1) is not None:
            group = re.sub(r'<[^>]+>', '', m.group(1)).strip()
        elif group:
            slug, name = m.group(3), m.group(4).strip()
            if name and slug not in mapping:
                mapping[slug] = { 'name': name, 'group': group }
    json.dump(mapping, open(OUT, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    groups = {}
    for slug, o in mapping.items():
        groups.setdefault(o['group'], 0)
        groups[o['group']] += 1
    print(f'共 {len(mapping)} 个子分类，{len(groups)} 个大类 -> {os.path.relpath(OUT, ROOT)}')
    for g, n in list(groups.items())[:20]:
        print(f'  {g}: {n} 个子类')


if __name__ == '__main__':
    main()
