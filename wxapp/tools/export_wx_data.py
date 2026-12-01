"""把本地菜谱库导出打包进 recipes 云函数（爬虫增量后重跑 + 重新部署即可更新）。

数据流转：data/recipes.json -> 去掉小程序用不到的本地图片路径 ->
compact JSON -> gzip 压缩 -> wxapp/cloudfunctions/recipes/recipes.compact.json.gz
（云函数冷启动用内置 zlib 解压，零依赖）
"""
import gzip
import json
import os
import sys

# 输出统一 UTF-8，不依赖启动方式
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8")
        except Exception:
            pass

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))  # wxapp/tools -> wxapp -> menu 项目根
SRC = os.path.join(ROOT, 'data', 'recipes.json')
DST = os.path.join(ROOT, 'wxapp', 'cloudfunctions', 'recipes', 'recipes.compact.json.gz')
# 浏览/分类用的轻量索引（只含名称/分类/封面），冷启动只解析这一份，比全量快一个量级
DST_BROWSE = os.path.join(ROOT, 'wxapp', 'cloudfunctions', 'recipes', 'recipes.browse.json.gz')
SHARD_COUNT = 16   # 按菜名分片：详情页只解析命中的一片（约 3MB），冷启动快


def main():
    data = json.load(open(SRC, encoding='utf-8'))
    # 源站分类映射：{slug: {name: 中文名, group: 原group}}（update_cat_names.py 生成）
    cat_names = {}
    cat_path = os.path.join(ROOT, 'data', 'cats.json')
    if os.path.exists(cat_path):
        cat_names = json.load(open(cat_path, encoding='utf-8'))

    # ===== 业务视角映射（核心） =====
    # 把源站运营目录的 slug 重新归到家庭做饭的「我想做…」视角
    # 每条：slug -> (新大类, 新子分类)
    BUSINESS_MAP = {
        # —— 热菜/家常菜 ——
        'chuancai': ('热菜/家常菜', '川菜'),
        'dongbeicai': ('热菜/家常菜', '东北菜'),
        'ecai': ('热菜/家常菜', '鄂菜'),
        'beijingcai': ('热菜/家常菜', '北京菜'),
        'gancai': ('热菜/家常菜', '赣菜'),
        'aomeicai': ('热菜/家常菜', '澳门美食'),
        'recai': ('热菜/家常菜', '家常热菜'),           # 原「常见菜式·热菜」并过来
        'chuantongmeishi': ('热菜/家常菜', '传统美食'),
        'chunjuan': ('热菜/家常菜', '传统美食·春卷'),
        'chunbing': ('热菜/家常菜', '传统美食·春饼'),
        'erren': ('热菜/家常菜', '二人世界'),
        # —— 主食/饭面 ——
        'baozi': ('主食/饭面', '包子'),
        'bing': ('主食/饭面', '饼'),
        'chaofan': ('主食/饭面', '炒饭'),
        'beijingxiaochi': ('主食/饭面', '北京小吃'),
        'chongqingxiaochi': ('主食/饭面', '重庆小吃'),
        'fujianxiaochi': ('主食/饭面', '福建小吃'),
        'dongbeixiaochi': ('主食/饭面', '东北小吃'),
        # —— 烘焙点心 ——
        'dangao': ('烘焙点心', '蛋糕'),
        'dangaojuan': ('烘焙点心', '蛋糕卷'),
        'binggan': ('烘焙点心', '饼干'),
        'fantang': ('烘焙点心', '翻糖'),
        # —— 甜品/饮品 ——
        'bingpin': ('甜品/饮品', '冰品'),
        'buding': ('甜品/饮品', '布丁'),
        'bingqilin': ('甜品/饮品', '冰淇淋'),
        'doujiang': ('甜品/饮品', '豆浆'),
        # —— 月子餐 ——
        'chanfu': ('月子餐', '产妇'),
        'buruqi': ('月子餐', '哺乳期'),
        # —— 儿童餐 ——
        'ertong': ('儿童餐', '儿童'),
        # —— 节日食俗 ——
        'duanwu': ('节日食俗', '端午节'),
        'ertongjie': ('节日食俗', '儿童节'),
        'dongzhi': ('节日食俗', '冬至'),
        'bailu': ('节日食俗', '白露'),
        'fuhuojie': ('节日食俗', '复活节'),
        'chushu': ('节日食俗', '处暑'),
        'chongyangjie': ('节日食俗', '重阳节'),
        'eryueer': ('节日食俗', '二月二'),
        'chunfen': ('节日食俗', '春分'),
        'daxue': ('节日食俗', '大雪'),
        'dahan': ('节日食俗', '大寒'),
        'dashu': ('节日食俗', '大暑'),
        # —— 药膳食补 ——
        'bianmi': ('药膳食补', '便秘'),
        'bugai': ('药膳食补', '补钙'),
        'fangfushe': ('药膳食补', '防辐射'),
        # —— 外国美食 ——
        'faguocai': ('外国美食', '法国菜'),
        # —— 季节食谱 ——
        'chunji': ('季节食谱', '春季食谱'),
        'dongji': ('季节食谱', '冬季食谱'),
    }

    def is_business_source(r):
        return r.get('source') in ('cooklikehoc', 'howtocook')

    def cat_of(r):
        if is_business_source(r):
            return r.get('subcategory') or '未分类'
        slug = r.get('category', '')
        if slug in BUSINESS_MAP:
            return BUSINESS_MAP[slug][1]
        # 未来可能新增的 slug（爬虫续爬剩余分类时），兜底取原中文名
        o = cat_names.get(slug, {})
        return o.get('name') or slug or '未分类'

    def group_of(r):
        if is_business_source(r):
            return r.get('category') or '其他'
        slug = r.get('category', '')
        if slug in BUSINESS_MAP:
            return BUSINESS_MAP[slug][0]
        # 兜底：原 group 归一（把源站那些「废 group」折叠成统一的「其他」）
        o = cat_names.get(slug, {})
        orig = o.get('group', '') or '其他'
        # 原 group 为这些的，说明爬虫没爬过真正有内容的分类，折叠到「其他」
        _waste = {'常见菜式', '食疗食补', '外国美食', '场景', '传统美食'}
        return '其他' if orig in _waste else orig

    # 同名去重：爬虫会从多个分类页重复收录同一道菜（鱼香肉丝最多 101 条），
    # 不去重会导致菜库重复铺满、精确匹配命中到随机一条（图文可能不符）
    def quality(r):
        ingredients = r.get('ingredients') or []
        ing_count = sum(len(g.get('items') or []) if isinstance(g, dict) and 'items' in g else 1
                        for g in ingredients)
        return (
            1 if r.get('cover_remote') else 0,
            sum(1 for s in (r.get('steps') or []) if s.get('img_remote') or s.get('img_local')),
            len(r.get('steps') or []),
            ing_count,
        )

    def ingredients_of(r):
        """详情页统一使用分组结构，新源的平铺食材在这里转换。"""
        ingredients = r.get('ingredients') or []
        if not ingredients or (isinstance(ingredients[0], dict) and 'items' in ingredients[0]):
            return ingredients
        kind = '配料' if r.get('kind') == 'condiment' else '食材'
        return [{'kind': kind, 'items': ingredients}]

    best = {}
    for r in data:
        name = str(r.get('name', '')).strip()
        if not name:
            continue
        if name not in best or quality(r) > quality(best[name]):
            best[name] = r
    n_before = len(data)
    data = list(best.values())
    print(f'同名去重：{n_before} -> {len(data)}（合并 {n_before - len(data)} 条重复）')

    compact = [{
        'name': r['name'],
        'cat': cat_of(r),
        'group': group_of(r),
        'kind': r.get('kind', 'dish'),
        'source': r.get('source', ''),
        'cover_remote': r.get('cover_remote', ''),
        'difficulty': r.get('difficulty'),
        'calories': r.get('calories'),
        'calories_origin': r.get('calories_origin', ''),
        'note': r.get('note', ''),
        'steps_note': r.get('steps_note', ''),
        'ingredients': ingredients_of(r),
        'steps': [{'text': s.get('text', ''), 'img_remote': s.get('img_remote', '')}
                  for s in r.get('steps', [])],
    } for r in data]

    os.makedirs(os.path.dirname(DST), exist_ok=True)

    # 轻量索引：字段名缩短，减少体积与解析耗时
    browse = [{'n': r['name'], 'c': r['cat'], 'g': r['group'], 'v': r['cover_remote'],
               'k': r['kind'], 'cal': r['calories'], 'co': r['calories_origin']} for r in compact]
    braw = json.dumps(browse, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    with open(DST_BROWSE, 'wb') as f:
        f.write(gzip.compress(braw, 9))

    n_remote = sum(1 for r in data if r.get('cover_remote'))
    # 按菜名分片（哈希算法必须与云函数 shardIndex 完全一致）
    shards = [[] for _ in range(SHARD_COUNT)]
    for r in compact:
        shards[sum(ord(ch) for ch in r['name']) % SHARD_COUNT].append(r)
    shard_bytes = 0
    for i, arr in enumerate(shards):
        p = os.path.join(ROOT, 'wxapp', 'cloudfunctions', 'recipes', f'recipes.shard.{i}.json.gz')
        with open(p, 'wb') as f:
            f.write(gzip.compress(json.dumps(arr, ensure_ascii=False, separators=(',', ':')).encode('utf-8'), 9))
        shard_bytes += os.path.getsize(p)
    # 旧的全量包不再需要，删掉避免云函数包翻倍
    if os.path.exists(DST):
        os.remove(DST)
    print(f'{len(compact)} 道菜谱 -> {os.path.relpath(DST, ROOT)}（已改为 {SHARD_COUNT} 个分片，合计 {shard_bytes / 1024 / 1024:.1f} MB）')
    print(f'  浏览索引 -> {os.path.relpath(DST_BROWSE, ROOT)}（{os.path.getsize(DST_BROWSE) / 1024 / 1024:.2f} MB）')
    print(f'  带远程封面地址 {n_remote} 道（爬虫新版起自动记录；存量可用 backfill_remote_urls.py 回填）')
    print('下一步：微信开发者工具中右键 recipes 云函数 -> 上传并部署：云端安装依赖')


if __name__ == '__main__':
    main()
