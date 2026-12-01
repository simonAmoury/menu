"""为 data/recipes.json 全库补卡路里。
算法：遍历 ingredients，查食材热量表 + 份量估算，累加得到整盘大卡。

局限：这是粗估，仅供用户参考，不是精确营养计算。
HowToCook 自带的精确卡路里优先保留，不覆盖。

用法：python -u wxapp/tools/adapters/fill_calories.py [--dry-run]
"""
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
RECIPES = os.path.join(ROOT, 'data', 'recipes.json')

# 常见食材热量表（kcal/100g），来源：中国食物成分表（简版）
# 同名/别名尽量都列
KCAL = {
    # 主食谷物
    '大米': 346, '米饭': 116, '粳米': 345, '籼米': 351, '糯米': 350,
    '面粉': 344, '小麦粉': 344, '中筋面粉': 344, '低筋面粉': 340, '高筋面粉': 360,
    '全麦面粉': 340, '面条': 137, '挂面': 348, '方便面': 472, '意面': 371,
    '馒头': 221, '包子': 227, '饺子': 250, '馄饨': 250, '油条': 388, '烧饼': 326,
    '玉米': 112, '甜玉米': 107, '玉米面': 350, '燕麦': 338, '燕麦片': 367,
    '小米': 361, '紫米': 346, '黑米': 341, '薏米': 361, '荞麦': 337,
    '红薯': 102, '紫薯': 106, '白薯': 104, '地瓜': 102, '马铃薯': 77, '土豆': 77,
    '山药': 57, '芋头': 81, '藕': 47, '莲藕': 47,
    # 蛋白质：肉蛋奶
    '鸡蛋': 144, '土鸡蛋': 144, '鸭蛋': 180, '鹅蛋': 196, '鹌鹑蛋': 160,
    '鸡胸肉': 133, '鸡': 167, '鸡腿': 181, '鸡翅': 194, '鸡爪': 254, '鸡胗': 118,
    '鸭': 240, '鸭腿': 200, '鸭胸': 135, '鹅': 251,
    '猪肉': 395, '猪五花': 568, '五花肉': 568, '猪里脊': 155, '瘦肉': 143,
    '猪排': 264, '排骨': 264, '猪蹄': 260, '猪肝': 129, '猪肚': 110,
    '牛肉': 125, '牛里脊': 134, '牛腩': 332, '牛腱': 122, '肥牛': 310,
    '羊肉': 203, '羊排': 245, '羊腿': 197,
    '兔肉': 102, '驴肉': 116, '鹿肉': 105,
    '鱼': 113, '鲈鱼': 105, '鲫鱼': 108, '草鱼': 113, '鲤鱼': 109,
    '带鱼': 127, '三文鱼': 139, '金枪鱼': 132, '鳕鱼': 88, '巴沙鱼': 90,
    '虾': 87, '基围虾': 101, '明虾': 90, '龙虾': 90, '虾仁': 87, '虾皮': 153,
    '蟹': 95, '螃蟹': 95, '大闸蟹': 95,
    '贝': 80, '扇贝': 60, '蛤蜊': 62, '蛏子': 40, '牡蛎': 73, '生蚝': 73,
    '鱿鱼': 75, '墨鱼': 83, '章鱼': 135,
    '牛奶': 54, '全脂奶': 65, '脱脂奶': 33, '酸奶': 72, '奶酪': 328,
    '奶油': 879, '淡奶油': 350, '黄油': 888, '芝士': 328,
    '豆腐': 76, '嫩豆腐': 57, '老豆腐': 98, '内酯豆腐': 50,
    '豆干': 140, '豆腐皮': 402, '腐竹': 461, '豆浆': 14,
    # 蔬菜
    '白菜': 17, '大白菜': 17, '小白菜': 15, '青菜': 15, '油菜': 23,
    '菠菜': 28, '生菜': 13, '油麦菜': 15, '空心菜': 20, '苋菜': 30,
    '芹菜': 16, '韭菜': 25, '韭黄': 22, '蒜苗': 37, '蒜薹': 61,
    '西兰花': 36, '花菜': 24, '菜花': 24, '西葫芦': 19,
    '黄瓜': 16, '冬瓜': 12, '南瓜': 23, '丝瓜': 20, '苦瓜': 22, '葫芦': 16,
    '番茄': 20, '西红柿': 20, '圣女果': 22,
    '茄子': 23, '青椒': 22, '辣椒': 32, '彩椒': 22, '小米椒': 32,
    '洋葱': 40, '胡萝卜': 39, '白萝卜': 21, '红萝卜': 26,
    '豆角': 30, '四季豆': 28, '扁豆': 37, '豇豆': 32, '毛豆': 131,
    '豌豆': 111, '蚕豆': 111, '豆芽': 18, '黄豆芽': 47, '绿豆芽': 18,
    '蘑菇': 20, '香菇': 26, '平菇': 20, '金针菇': 32, '杏鲍菇': 31,
    '木耳': 21, '黑木耳': 21, '银耳': 25, '海带': 13, '紫菜': 207,
    '芦笋': 22, '莴笋': 15, '茭白': 23, '竹笋': 25,
    '包菜': 24, '卷心菜': 24, '紫甘蓝': 25, '芥蓝': 24,
    '娃娃菜': 13, '菜心': 28,
    # 水果
    '苹果': 53, '梨': 51, '香蕉': 93, '橙子': 48, '橘子': 45,
    '葡萄': 45, '草莓': 32, '蓝莓': 57, '猕猴桃': 61, '芒果': 65,
    '西瓜': 31, '哈密瓜': 34, '香瓜': 26, '木瓜': 30,
    '桃': 48, '油桃': 44, '李子': 38, '杏': 38, '樱桃': 46,
    '菠萝': 44, '凤梨': 44, '柠檬': 37, '柚子': 42, '西柚': 33,
    '火龙果': 55, '牛油果': 171, '榴莲': 150, '荔枝': 70, '龙眼': 60,
    '红枣': 125, '干红枣': 276, '枸杞': 258, '葡萄干': 341,
    # 坚果种子
    '花生': 574, '生花生': 574, '熟花生': 589, '花生仁': 574,
    '核桃': 627, '杏仁': 578, '腰果': 559, '开心果': 614,
    '瓜子': 597, '葵花籽': 597, '南瓜子': 566,
    '芝麻': 536, '黑芝麻': 559, '白芝麻': 536,
    '榛子': 561, '松子': 665, '碧根果': 691, '夏威夷果': 718,
    '板栗': 185, '栗子': 185,
    # 油脂调味
    '油': 899, '食用油': 899, '植物油': 899, '色拉油': 899,
    '大豆油': 899, '玉米油': 899, '葵花籽油': 899, '橄榄油': 899,
    '花生油': 899, '芝麻油': 898, '香油': 898, '猪油': 897,
    '生抽': 63, '老抽': 71, '酱油': 63, '蒸鱼豉油': 60,
    '醋': 31, '白醋': 6, '陈醋': 31, '香醋': 31,
    '料酒': 65, '黄酒': 66, '啤酒': 32, '白酒': 351,
    '盐': 0, '白糖': 400, '白砂糖': 400, '冰糖': 397, '红糖': 389,
    '糖': 400, '蜂蜜': 321, '糖浆': 310, '麦芽糖': 331,
    '蚝油': 107, '豆瓣酱': 78, '甜面酱': 139, '黄豆酱': 131,
    '辣椒酱': 85, '剁椒': 75, '泡椒': 28,
    '鸡精': 195, '味精': 268, '十三香': 218, '五香粉': 348,
    '花椒': 258, '八角': 281, '桂皮': 261, '香叶': 285,
    '姜': 27, '生姜': 27, '老姜': 27, '蒜': 126, '大蒜': 126,
    '葱': 32, '大葱': 32, '小葱': 27, '香葱': 27, '洋葱粉': 341,
    '香菜': 33, '芫荽': 33, '薄荷': 24,
    # 其他
    '紫菜蛋花汤': 30, '高汤': 5, '鸡汤': 10, '骨头汤': 15,
    '水': 0, '清水': 0, '凉白开': 0,
}

# 单位 → 克重（粗估）
UNIT_GRAM = {
    # 重量
    '克': 1, 'g': 1, 'G': 1,
    '千克': 1000, '公斤': 1000, 'kg': 1000, 'KG': 1000,
    '斤': 500, '市斤': 500, '两': 50,
    # 体积
    '毫升': 1, 'ml': 1, 'ML': 1,
    '升': 1000, 'L': 1000, 'l': 1000,
    # 勺
    '勺': 10, '汤匙': 15, '汤勺': 15, '大勺': 15, '茶匙': 5, '小勺': 5, '茶勺': 5,
    '调羹': 10, '勺子': 10,
    # 碗
    '碗': 200, '大碗': 300, '小碗': 150, '饭碗': 200, '汤碗': 250,
    '盘': 250, '碟': 50, '杯': 200, '大杯': 300,
    # 个数（按食材种类细分在外层）
    '个': 100, '只': 100, '颗': 100, '粒': 1,
    '根': 80, '条': 100, '段': 30, '节': 30,
    '片': 10, '块': 30, '丁': 5, '末': 5, '丝': 5,
    '瓣': 3, '头': 50, '整': 500,
    '把': 50, '捆': 200, '捧': 30, '撮': 2, '捏': 1,
    '听': 330, '瓶': 500, '袋': 200, '包': 200, '盒': 250, '罐': 250,
    '卷': 30, '张': 20, '层': 30, '朵': 20,
    '厘米': 10, 'cm': 10,
}

# 特殊食材的「个/只/颗/根」克重
SPECIAL_UNIT = {
    '鸡蛋': {'个': 50, '只': 50, '颗': 50},
    '鸭蛋': {'个': 60, '只': 60},
    '鹅蛋': {'个': 100},
    '鹌鹑蛋': {'个': 10},
    '鸡腿': {'个': 200, '只': 200},
    '鸡翅': {'个': 80, '只': 80},
    '鸡爪': {'个': 40, '只': 40},
    '番茄': {'个': 150, '颗': 150},
    '西红柿': {'个': 150},
    '土豆': {'个': 200},
    '洋葱': {'个': 200, '头': 200},
    '胡萝卜': {'根': 150, '个': 150},
    '白萝卜': {'根': 500, '个': 500},
    '黄瓜': {'根': 200, '条': 200},
    '茄子': {'个': 250, '根': 250, '条': 250},
    '青椒': {'个': 80, '只': 80},
    '辣椒': {'个': 10, '只': 10, '根': 10},
    '玉米': {'根': 250, '个': 250},
    '红薯': {'个': 200},
    '紫薯': {'个': 150},
    '香蕉': {'根': 150},
    '苹果': {'个': 200},
    '梨': {'个': 200},
    '蒜': {'瓣': 3, '头': 50},
    '姜': {'片': 3, '块': 30},
    '大葱': {'根': 50},
    '小葱': {'根': 10},
    '香菜': {'根': 5},
    '香菇': {'朵': 15},
    '蘑菇': {'朵': 20},
}

# 没有份量时的默认克重（按食材类别）
DEFAULT_GRAM = {
    '蔬菜': 100,
    '肉': 200,
    '调味': 5,
    '主食': 150,
}


def find_kcal(name):
    """模糊匹配食材名到热量表。去掉括号里的品牌，避免品牌名误配食材。"""
    if not name:
        return None
    name = re.sub(r'[（(][^）)]*[）)]', '', str(name)).strip()
    if not name:
        return None
    # 1) 完全匹配
    if name in KCAL:
        return KCAL[name]
    # 2) 包含匹配（按长度降序，优先长词）
    candidates = [(k, v) for k, v in KCAL.items() if k in name]
    if candidates:
        candidates.sort(key=lambda kv: -len(kv[0]))
        return candidates[0][1]
    # 3) 食材名是热量表 key 的子串（如「鸡蛋」匹配「土鸡蛋」）
    for k, v in KCAL.items():
        if name in k:
            return v
    return None


_FULLWIDTH = str.maketrans('０１２３４５６７８９．', '0123456789.')
_CN_NUM = {'半': 0.5, '一': 1, '两': 2, '二': 2, '三': 3, '四': 4, '五': 5,
           '六': 6, '七': 7, '八': 8, '九': 9, '十': 10}
_UNIT_PATTERN = '|'.join(re.escape(u) for u in sorted(UNIT_GRAM, key=len, reverse=True))
_AMOUNT_RE = re.compile(
    r'([0-9]+(?:\.[0-9]+)?|[0-9]+\s*/\s*[0-9]+|半|[一二两三四五六七八九十]+)'
    r'(?:\s*[-~～—至]\s*([0-9]+(?:\.[0-9]+)?))?\s*(' + _UNIT_PATTERN + r')', re.I)


def _number(text):
    text = text.translate(_FULLWIDTH).replace(' ', '')
    if text in _CN_NUM:
        return float(_CN_NUM[text])
    if '/' in text:
        a, b = text.split('/', 1)
        return float(a) / float(b)
    return float(text)


def parse_amount(amount_str, ingredient_name):
    """从份量字符串解析出克重，支持区间、分数、中文数字。失败返回 None。"""
    if not amount_str:
        return None
    s = str(amount_str).strip().translate(_FULLWIDTH)
    m = _AMOUNT_RE.search(s)
    if not m:
        if s in ('适量', '少许', '若干', '按需', '一点', '一点即可', '酌情'):
            return 5.0
        return None
    try:
        num = _number(m.group(1))
        if m.group(2):
            num = (num + float(m.group(2))) / 2
    except (ValueError, ZeroDivisionError):
        return None
    unit = m.group(3)
    # 食材名可能带品牌或制法，特殊单位按包含关系查找
    special_key = next((k for k in sorted(SPECIAL_UNIT, key=len, reverse=True)
                        if k in ingredient_name), None)
    sp = SPECIAL_UNIT.get(special_key, {})
    if unit in sp:
        return num * sp[unit]
    gram = UNIT_GRAM.get(unit, UNIT_GRAM.get(unit.lower()))
    return num * gram if gram is not None else None


def iter_ingredients(recipe):
    """同时兼容美食天下的分组食材和新源的平铺食材。"""
    for ing in recipe.get('ingredients', []):
        if not isinstance(ing, dict):
            continue
        items = ing.get('items')
        if isinstance(items, list):
            for item in items:
                if isinstance(item, dict):
                    yield item
        else:
            yield ing


_SEASONING_WORDS = (
    '盐', '酱油', '生抽', '老抽', '醋', '料酒', '黄酒', '鸡精', '味精', '蚝油',
    '豆瓣酱', '甜面酱', '黄豆酱', '辣椒酱', '剁椒', '泡椒', '十三香', '五香粉',
    '花椒', '八角', '桂皮', '香叶', '胡椒', '鸡汁', '调料', '香料',
)
_OIL_WORDS = ('食用油', '植物油', '色拉油', '大豆油', '玉米油', '葵花籽油', '橄榄油',
              '花生油', '芝麻油', '香油', '猪油', '菜籽油', '藤椒油')


def default_grams(name, kcal):
    """无用量食材的默认克重；调料和干货不能按肉的份量估算。"""
    if any(w in name for w in _OIL_WORDS):
        return 15.0
    if any(w in name for w in _SEASONING_WORDS):
        return 5.0
    if any(w in name for w in ('紫菜', '木耳', '银耳')):
        return 10.0
    if any(w in name for w in ('糖', '蜂蜜', '花生', '核桃', '杏仁', '腰果', '芝麻')):
        return 10.0
    if any(w in name for w in ('豆腐皮', '腐竹', '奶酪', '芝士', '奶油', '黄油')):
        return 30.0
    if kcal >= 400:
        return 10.0
    if kcal >= 100:
        return 150.0
    return 100.0


def estimate_calories(recipe):
    """按食材和份量估算整道菜的千卡数。"""
    total = 0.0
    matched = 0
    for ing in iter_ingredients(recipe):
        name = str(ing.get('name', '')).strip()
        amount = str(ing.get('amount', '')).strip()
        kcal = find_kcal(name)
        if kcal is None:
            continue
        gram = parse_amount(amount, name)
        if gram is None:
            gram = default_grams(name, kcal)
        total += kcal * gram / 100.0
        matched += 1
    return int(round(total)) if matched else None


def fallback_calories(recipe):
    """食材完全无法识别时按菜式给粗估值，保证每道菜都有参考热量。"""
    if recipe.get('kind') == 'condiment':
        return 120
    name = str(recipe.get('name', ''))
    cat = str(recipe.get('category', ''))
    if cat in ('热菜/家常菜', 'tanggeng') and any(x in name for x in ('汤', '羹')):
        return 180
    if name.endswith('茶'):
        return 30
    if name.endswith(('汁', '饮')):
        return 120
    if cat in ('主食/饭面', 'zhushi', 'staple', 'breakfast') or name.endswith(
            ('饭', '面', '粉', '粥', '馒头', '包子', '饺子', '馄饨', '饼')):
        return 450
    if cat in ('甜品/饮品', 'dessert', 'drink', 'dangao', 'dangaojuan', 'binggan'):
        return 280
    return 350


def main():
    dry = '--dry-run' in sys.argv
    with open(RECIPES, encoding='utf-8') as f:
        recipes = json.load(f)

    updated = 0
    skipped = 0
    fallback = 0
    for r in recipes:
        # 数据源已经提供的热量优先保留；0 千卡也是有效值
        if r.get('calories') is not None:
            r.setdefault('calories_origin', 'source')
            skipped += 1
            continue
        cal = estimate_calories(r)
        if cal is not None:
            r['calories'] = cal
            r['calories_origin'] = 'ingredients'
            updated += 1
        else:
            r['calories'] = fallback_calories(r)
            r['calories_origin'] = 'category'
            fallback += 1

    print(f'[cal] 总菜数 {len(recipes)}', flush=True)
    print(f'[cal] 按食材新估算 {updated} 道', flush=True)
    print(f'[cal] 按菜式粗估 {fallback} 道', flush=True)
    print(f'[cal] 数据源已有热量保留 {skipped} 道', flush=True)
    no_cal = sum(1 for r in recipes if r.get('calories') is None)
    print(f'[cal] 仍无卡路里 {no_cal} 道', flush=True)

    if not dry:
        with open(RECIPES, 'w', encoding='utf-8') as f:
            json.dump(recipes, f, ensure_ascii=False, indent=1)
        print(f'[cal] 已写回 {RECIPES}', flush=True)
    else:
        print('[cal] dry-run，未写盘', flush=True)
        wanted = ('焗葡国鸡饭', '咖喱炒蟹', '响油鳝丝', '五彩鸡丝拌面', 'Q 弹虾滑馄饨')
        samples = [r for name in wanted for r in recipes if r.get('name') == name]
        samples += [r for r in recipes if r.get('calories_origin') == 'category'][:3]
        for s in samples:
            print(f"  {s['name']}: 约 {s['calories']} 千卡（{s['calories_origin']}）", flush=True)


if __name__ == '__main__':
    main()
