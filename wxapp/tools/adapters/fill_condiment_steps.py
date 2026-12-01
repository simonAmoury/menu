"""给只有成分、没有做法的配料补「参考做法」。

老乡鸡官方只公布配料成分，不公布配比和做法；这里让 LLM 依据成分写出
家庭可操作的参考步骤，并标记 steps_note，前端明确提示非官方配方。
"""
import argparse
import json
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import requests

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8")
        except Exception:
            pass

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))  # adapters -> tools -> wxapp -> 项目根
SRC = os.path.join(ROOT, 'data', 'sources', 'cooklikehoc.json')
CFG = os.path.join(ROOT, 'wxapp', 'cloudfunctions', 'chat', 'llm-config.json')

PROMPT = """你是家常菜谱编辑。下面是一款中式配料/调味料，门店只公布了成分，没有公布做法。
请依据成分，写出 3-5 步家庭厨房可操作的参考做法（用于自制或使用该配料做菜）。

配料名：{name}
已知成分：{ingredients}

要求：
1. 步骤要具体可执行，每步一句话，不超过 40 字，不要编号
2. 涉及用量时给家庭常用量（如 2 勺、500g），不要编造精确配比
3. 不要出现「官方」「门店」等字样
4. 只输出 JSON，不要任何其他文字或 markdown：{{"steps":["步骤1","步骤2"]}}"""


def load_cfg():
    with open(CFG, encoding='utf-8') as f:
        return json.load(f)


def build_steps(cfg, rec):
    names = '、'.join(i['name'] for i in rec.get('ingredients') or []) or '（未公布）'
    body = {
        'model': cfg['MODEL'],
        'messages': [{'role': 'user', 'content': PROMPT.format(name=rec['name'], ingredients=names)}],
        'max_tokens': 800,
        'stream': False,
        'thinking': {'type': 'disabled'},
    }
    r = requests.post(cfg['BASE_URL'].rstrip('/') + '/chat/completions',
                      headers={'Content-Type': 'application/json',
                               'Authorization': 'Bearer ' + cfg['API_KEY']},
                      json=body, timeout=60)
    r.raise_for_status()
    text = r.json()['choices'][0]['message']['content'].strip()
    m = re.search(r'\{[\s\S]*\}', text)
    if not m:
        return None
    data = json.loads(m.group(0))
    steps = [str(s).strip() for s in data.get('steps') or [] if str(s).strip()]
    return steps[:6] or None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--workers', type=int, default=4)
    args = ap.parse_args()

    cfg = load_cfg()
    recipes = json.load(open(SRC, encoding='utf-8'))
    todo = [r for r in recipes if r.get('kind') == 'condiment' and not r.get('steps')]
    print(f'[cond] 待补参考做法 {len(todo)} 道', flush=True)
    if not todo:
        return

    done = 0
    failed = []

    def run(rec):
        for attempt in range(3):
            try:
                steps = build_steps(cfg, rec)
                if steps:
                    return rec, steps
            except Exception as e:
                if attempt == 2:
                    return rec, e
                time.sleep(1 + attempt)
        return rec, None

    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for rec, res in pool.map(run, todo):
            if isinstance(res, list):
                rec['steps'] = [{'text': s, 'img_url': '', 'img_local': ''} for s in res]
                rec['steps_note'] = '以下为参考做法，非门店官方配方'
                done += 1
                print(f"  {rec['name']}: {len(res)} 步", flush=True)
            else:
                failed.append(rec['name'])
                print(f"  [fail] {rec['name']}: {res}", flush=True)

    print(f'[cond] 成功 {done} 道，失败 {len(failed)} 道', flush=True)
    if failed:
        print('[cond] 失败列表：' + '、'.join(failed), flush=True)
    if args.dry_run:
        print('[cond] dry-run，未写盘', flush=True)
        return
    with open(SRC, 'w', encoding='utf-8') as f:
        json.dump(recipes, f, ensure_ascii=False, indent=1)
    print(f'[cond] 已写回 {SRC}', flush=True)


if __name__ == '__main__':
    main()
