// recipes：本地菜谱库查询——移植自云函数版（数据包 recipes.compact.json.gz 随镜像打包）
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

const DATA_PATH = path.join(__dirname, '..', 'data', 'recipes.compact.json.gz')
let _recipes = null
let _tokens = null
let _vocab = null

function loadData() {
  if (_recipes) return
  const raw = zlib.gunzipSync(fs.readFileSync(DATA_PATH)).toString('utf8')
  _recipes = JSON.parse(raw)
}

function splitTokens(s) {
  for (const sep of ['，', '、', ',', '/', ' ']) s = s.split(sep).join('\n')
  return s.split('\n').map(t => t.trim()).filter(t => t.length >= 2)
}

function buildTokenIndex() {
  _vocab = {}
  _tokens = _recipes.map(r => {
    const toks = new Set()
    for (const g of (r.ingredients || [])) {
      for (const it of (g.items || [])) {
        for (const t of splitTokens(it.name || '')) {
          toks.add(t)
          _vocab[t] = (_vocab[t] || 0) + 1
        }
      }
    }
    return toks
  })
}

// 数据替换（exact 模式）按方向分级防串菜：
// 菜名 ⊂ 查询（「青椒肉丝怎么做」⊃「青椒肉丝」）安全，0.5 即可；
// 查询 ⊂ 菜名（「青椒肉丝」⊂「青椒肉丝卷饼」）是不同菜，必须近乎全等 0.8
const NAME_IN_QUERY_RATIO = 0.5
const QUERY_IN_NAME_RATIO = 0.8
const ratio = (a, b) => Math.min(a.length, b.length) / Math.max(a.length, b.length)

function lcssLen(a, b) {
  let prev = new Array(b.length + 1).fill(0)
  let best = 0
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1
        if (cur[j] > best) best = cur[j]
      }
    }
    prev = cur
  }
  return best
}

function searchExact(name) {
  const eq = _recipes.find(r => r.name === name)
  if (eq) return eq
  let best = null, bestScore = -1
  for (const r of _recipes) {
    const nameInQuery = name.includes(r.name)
    const queryInName = !nameInQuery && r.name.includes(name)
    if (!nameInQuery && !queryInName) continue
    const rt = ratio(name, r.name)
    const need = nameInQuery ? NAME_IN_QUERY_RATIO : QUERY_IN_NAME_RATIO
    if (rt < need) continue
    const score = rt * 100 - r.name.length
    if (score > bestScore) { best = r; bestScore = score }
  }
  return best
}

function searchRef(name) {
  const withCoverIdx = []
  _recipes.forEach((r, i) => { if (r.cover_remote) withCoverIdx.push(i) })

  const contained = withCoverIdx.filter(i => {
    const n = _recipes[i].name
    return name.includes(n) || n.includes(name)
  })
  if (contained.length) {
    let best = contained[0]
    for (const i of contained) {
      const n = _recipes[i].name
      if (ratio(name, n) > ratio(name, _recipes[best].name) ||
          (ratio(name, n) === ratio(name, _recipes[best].name) && n.length < _recipes[best].name.length)) best = i
    }
    return _recipes[best]
  }

  if (!_tokens) buildTokenIndex()
  const terms = Object.keys(_vocab).filter(t => name.includes(t))
  if (!terms.length) return null
  const termSet = new Set(terms)
  let bestIdx = -1, bestScore = null
  for (const i of withCoverIdx) {
    let hits = 0
    for (const t of termSet) if (_tokens[i].has(t)) hits++
    if (!hits) continue
    const score = [hits, lcssLen(name, _recipes[i].name), -_recipes[i].name.length]
    if (!bestScore || score.join(',') > bestScore.join(',')) { bestScore = score; bestIdx = i }
  }
  return bestIdx >= 0 ? _recipes[bestIdx] : null
}

const toClient = r => ({
  name: r.name,
  source: r.source || '',
  coverRemote: r.cover_remote || '',
  ingredients: r.ingredients || [],
  steps: (r.steps || []).map(s => ({ text: s.text, imgRemote: s.img_remote || '' }))
})

module.exports = async body => {
  const name = String(body.name || '').trim()
  const m = String(body.mode || 'exact')
  const mode = ['ref', 'covers', 'cats', 'browse'].includes(m) ? m : 'exact'
  if (mode !== 'covers' && mode !== 'cats' && mode !== 'browse' && !name) return { hit: false }
  try {
    loadData()
  } catch (e) {
    return { error: '菜谱数据未打包进镜像（data/recipes.compact.json.gz 缺失）：' + (e.message || e) }
  }
  if (mode === 'covers') {
    const names = Array.isArray(body.names) ? body.names.filter(x => typeof x === 'string').slice(0, 30) : []
    const covers = {}
    for (const n of names) {
      const hit = searchExact(n)
      if (hit && hit.cover_remote) covers[n] = hit.cover_remote
    }
    return { covers }
  }
  if (mode === 'cats') {
    const gCount = {}, lCount = {}
    for (const r of _recipes) {
      const g = r.group || '其他'
      const c = r.cat || '未分类'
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
    const kw = String(body.kw || '').trim()
    const cat = String(body.cat || '').trim()
    const group = String(body.group || '').trim()
    const page = Math.max(0, +body.page || 0)
    const size = Math.min(50, Math.max(1, +body.size || 24))
    const filtered = _recipes.filter(r =>
      (!group || (r.group || '其他') === group) &&
      (!cat || (r.cat || '未分类') === cat) &&
      (!kw || r.name.includes(kw)))
    const items = filtered.slice(page * size, page * size + size)
      .map(r => ({ name: r.name, cat: r.cat || '未分类', group: r.group || '其他', cover: r.cover_remote || '' }))
    return { total: filtered.length, items }
  }
  if (mode === 'exact') {
    const hit = searchExact(name)
    return hit ? { hit: true, recipe: toClient(hit) } : { hit: false }
  }
  const ref = searchRef(name)
  return ref
    ? { hit: true, ref: { name: ref.name, coverRemote: ref.cover_remote || '', source: ref.source || '' } }
    : { hit: false }
}
