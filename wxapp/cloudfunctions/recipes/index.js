// 云函数 recipes：本地菜谱库查询（数据由 tools/export_wx_data.py 打包为 recipes.compact.json.gz）
// 匹配逻辑移植自 FastAPI 版 app/recipes.py：精确/高置信包含 + 参考图（食材词匹配）
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const SHARD_COUNT = 16   // 与 tools/export_wx_data.py 的分片数、哈希算法保持一致
const BROWSE_PATH = path.join(__dirname, 'recipes.browse.json.gz')
let _recipes = null   // 全量（仅无 browse 索引的老包兜底用）
let _shards = {}      // 分片缓存：详情页只解析命中的一片
let _normIndex = null // 归一化菜名 -> 原始菜名（用于「完全一致」判定）
let _browse = null    // 轻量索引 [{n,c,g,v}]：浏览/分类只解析这一份

/** 分片序号：菜名码点求和取模（必须与导出脚本一致） */
function shardIndex(name) {
  let s = 0
  for (const ch of name) s += ch.codePointAt(0)
  return s % SHARD_COUNT
}

function loadShard(i) {
  if (_shards[i]) return _shards[i]
  const p = path.join(__dirname, `recipes.shard.${i}.json.gz`)
  _shards[i] = JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString('utf8'))
  return _shards[i]
}

/** 全量加载（只给 ref 相似度匹配用）：把所有分片拼起来 */
function loadData() {
  if (_recipes) return
  const all = []
  for (let i = 0; i < SHARD_COUNT; i++) all.push(...loadShard(i))
  _recipes = all
}

/** 浏览索引：优先读单独打包的轻量文件；老版本包没有该文件时退回全量数据构建 */
function loadBrowse() {
  if (_browse) return
  try {
    const raw = zlib.gunzipSync(fs.readFileSync(BROWSE_PATH)).toString('utf8')
    _browse = JSON.parse(raw)
  } catch {
    loadData()
    _browse = _recipes.map(r => ({
      n: r.name, c: r.cat || '未分类', g: r.group || '其他', v: r.cover_remote || '',
      k: r.kind || 'dish', cal: r.calories, co: r.calories_origin || ''
    }))
  }
}

/** 菜名归一化：去掉括号注释、空白、标点连接符，用于「完全一致」判定
 *  只抹平书写差异（如「西红柿炒蛋（家常）」↔「西红柿炒蛋」），不做任何近义替换 */
function normName(s) {
  return String(s || '')
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '')
    .replace(/[\s·・\-—_/\\、,，。.:：!！?？"'“”‘’]/g, '')
    .toLowerCase()
}

/** 归一化菜名索引：全量菜名只建一次，之后 O(1) 查「完全一致」 */
function normIndex() {
  if (_normIndex) return _normIndex
  loadBrowse()
  _normIndex = new Map()
  for (const b of _browse) {
    const k = normName(b.n)
    if (k && !_normIndex.has(k)) _normIndex.set(k, b.n)
  }
  return _normIndex
}

// 参考图（ref）只允许「高度相似」才借，避免把包子的图挂到炒菜上：
// 要求长度比 ≥ 0.9（即几乎同长）、较短名 ≥ 3 字、菜式尾字一致
const REF_MIN_RATIO = 0.9
const REF_MIN_LEN = 3

const ratio = (a, b) => Math.min(a.length, b.length) / Math.max(a.length, b.length)

/** 精确命中：菜名必须「完全一致」（原文相同或归一化后相同）才返回本地菜谱，
 *  任何「部分包含」都不算命中，避免图文张冠李戴 */
function searchExact(name) {
  const shard = loadShard(shardIndex(name))
  const eq = shard.find(r => r.name === name)
  if (eq) return eq

  const key = normName(name)
  if (!key) return null
  const realName = normIndex().get(key)
  if (!realName) return null
  return loadShard(shardIndex(realName)).find(r => r.name === realName) || null
}

/** 参考图：只借封面不借内容，且必须高度相似才借
 *  已移除「食材词 + 最长公共子序列」兜底 —— 那会把牛肉酸菜包配给酸菜炒牛肉 */
function searchRef(name) {
  // 1) 归一化完全一致
  const key = normName(name)
  if (key) {
    const realName = normIndex().get(key)
    if (realName) {
      const r = loadShard(shardIndex(realName)).find(x => x.name === realName)
      if (r && r.cover_remote) return r
    }
  }
  // 2) 仅允许近乎同长的包含关系（如「酸菜炒牛肉」↔「酸菜炒牛肉丝」仍拒绝）
  loadBrowse()
  const tail = name.slice(-1)
  let best = null
  for (const b of _browse) {
    if (!b.v) continue
    const n = b.n
    const inner = name.includes(n) ? n : (n.includes(name) ? name : null)
    if (!inner || inner.length < REF_MIN_LEN) continue
    if (ratio(name, n) < REF_MIN_RATIO) continue
    if (n.slice(-1) !== tail) continue   // 尾字不同 = 不同菜式（包/饼/汤/菜）
    if (!best) { best = b; continue }
    const rb = ratio(name, n), rbest = ratio(name, best.n)
    if (rb > rbest || (rb === rbest && n.length < best.n.length)) best = b
  }
  if (!best) return null
  return loadShard(shardIndex(best.n)).find(r => r.name === best.n) || null
}

const toClient = r => ({
  name: r.name,
  source: r.source || '',
  kind: r.kind || 'dish',
  coverRemote: r.cover_remote || '',
  difficulty: r.difficulty || null,
  calories: r.calories,
  caloriesOrigin: r.calories_origin || '',
  note: r.note || '',
  stepsNote: r.steps_note || '',
  ingredients: r.ingredients || [],
  steps: (r.steps || []).map(s => ({ text: s.text, imgRemote: s.img_remote || '' }))
})

// GitHub 图床在小程序里加载不到：命中这类封面时换成云存储 fileID（covercache 云函数写入）
let _coverMap = null
let _coverMapAt = 0
async function loadCoverMap() {
  if (_coverMap) return _coverMap
  if (Date.now() - _coverMapAt < 60000) return {}
  _coverMapAt = Date.now()
  try {
    const res = await cloud.database().collection('covermap').limit(1000).get()
    _coverMap = {}
    for (const x of res.data) if (x.url && x.fileID) _coverMap[x.url] = x.fileID
  } catch (e) {
    return {}
  }
  return _coverMap
}

async function fixCover(rec) {
  if (!rec || String(rec.cover_remote || '').indexOf('raw.githubusercontent.com') < 0) return rec
  const map = await loadCoverMap()
  return map[rec.cover_remote] ? Object.assign({}, rec, { cover_remote: map[rec.cover_remote] }) : rec
}

exports.main = async event => {
  const name = String(event.name || '').trim()
  const m = String(event.mode || 'exact')
  const mode = ['ref', 'covers', 'cats', 'browse', 'tool'].includes(m) ? m : 'exact'
  if (mode !== 'covers' && mode !== 'cats' && mode !== 'browse' && mode !== 'tool' && !name) return { hit: false }
  try {
    // 浏览/分类只解析轻量索引；exact/covers 懒加载单个分片；ref 由内部按需加载
    if (mode === 'browse' || mode === 'cats' || mode === 'tool') loadBrowse()
  } catch (e) {
    return { error: '菜谱数据未打包：请先运行 wxapp/tools/export_wx_data.py 并重新部署 recipes 云函数（' + (e.message || e) + '）' }
  }

  if (mode === 'tool') {
    // LLM 工具：按菜名返回库中候选，由模型从中挑真实存在的菜，避免推荐查不到的菜
    const kws = (Array.isArray(event.keywords) ? event.keywords : [event.keyword])
      .map(x => String(x || '').trim()).filter(Boolean).slice(0, 8)
    const keywordResult = {}
    for (const kw of kws) {
      const k = normName(kw)
      const exact = k ? _browse.filter(r => normName(r.n) === k) : []
      const prefix = _browse.filter(r => r.n.startsWith(kw))
        .sort((a, b) => a.n.length - b.n.length).slice(0, 6)
      const contains = _browse.filter(r => !r.n.startsWith(kw) && r.n.includes(kw)).slice(0, 6)
      const seen = new Set()
      keywordResult[kw] = (exact.length ? exact : prefix.concat(contains))
        .filter(r => (seen.has(r.n) ? false : seen.add(r.n)))
        .slice(0, 10)
        .map(r => ({ name: r.n, cat: r.c || '未分类', hasCover: !!r.v }))
    }
    return { keywordResult }
  }

  if (mode === 'covers') {
    // 批量取封面：names -> {菜名: coverRemote}（精确命中才有）
    const names = Array.isArray(event.names) ? event.names.filter(x => typeof x === 'string').slice(0, 30) : []
    const covers = {}
    const map = await loadCoverMap()
    for (const n of names) {
      const hit = searchExact(n)
      if (hit && hit.cover_remote) covers[n] = map[hit.cover_remote] || hit.cover_remote
    }
    return { covers }
  }
  if (mode === 'cats') {
    // 两级分类：大类（含数量）+ 子分类（含所属大类与数量）
    const gCount = {}, lCount = {}
    for (const r of _browse) {
      const g = r.g || '其他'
      const c = r.c || '未分类'
      gCount[g] = (gCount[g] || 0) + 1
      const k = g + '|' + c
      lCount[k] = (lCount[k] || 0) + 1
    }
    const groups = Object.keys(gCount).map(name => ({ name, count: gCount[name] }))
      .sort((a, b) => b.count - a.count)
    const leaves = Object.keys(lCount).map(k => {
      const [group, name] = k.split('|')
      return { name, group, count: lCount[k] }
    }).sort((a, b) => b.count - a.count)
    return { groups, leaves }
  }
  if (mode === 'browse') {
    // 浏览/筛选/分页：group 大类、cat 子分类必须完全一致；kw 三级匹配
    // 有「完全一致」的菜名时只返回它，避免搜「酸菜炒牛肉」却混进一堆含「牛肉」的菜
    const kw = String(event.kw || '').trim()
    const cat = String(event.cat || '').trim()
    const group = String(event.group || '').trim()
    const page = Math.max(0, +event.page || 0)
    const size = Math.min(50, Math.max(1, +event.size || 24))
    const base = _browse.filter(r =>
      (!group || (r.g || '其他') === group) &&
      (!cat || (r.c || '未分类') === cat))
    let filtered = base
    if (kw) {
      const k = normName(kw)
      const exactHit = k ? base.filter(r => normName(r.n) === k) : []
      if (exactHit.length) {
        filtered = exactHit
      } else {
        const prefix = base.filter(r => r.n.startsWith(kw))
          .sort((a, b) => a.n.length - b.n.length)   // 越短越接近查询本身（「红烧」先出「红烧肉」）
        const rest = base.filter(r => !r.n.startsWith(kw) && r.n.includes(kw))
        filtered = prefix.concat(rest)
      }
    }
    const items = filtered.slice(page * size, page * size + size)
      .map(r => ({
        name: r.n, cat: r.c || '未分类', group: r.g || '其他', cover: r.v || '',
        kind: r.k || 'dish', calories: r.cal, caloriesOrigin: r.co || ''
      }))
    return { total: filtered.length, items }
  }
  if (mode === 'exact') {
    const hit = await fixCover(searchExact(name))
    return hit ? { hit: true, recipe: toClient(hit) } : { hit: false }
  }
  const ref = searchRef(name)
  return ref
    ? { hit: true, ref: { name: ref.name, coverRemote: ref.cover_remote || '', source: ref.source || '' } }
    : { hit: false }
}
