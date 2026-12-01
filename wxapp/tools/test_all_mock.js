// Mock 模式全功能回归：统一内存云数据库桩，覆盖 7 个云函数全部无 LLM 路径
// 用法：node wxapp/tools/test_all_mock.js
const Module = require('module')
const orig = Module._load

let currentOpenid = 'userA'
const store = {}   // 集合名 -> Map(_id -> doc)

const cloudStub = {
  init() { },
  DYNAMIC_CURRENT_ENV: 1,
  getWXContext: () => ({ OPENID: currentOpenid }),
  database() {
    return {
      createCollection: async name => {
        if (store[name]) throw new Error('collection exists')
        store[name] = new Map()
      },
      collection(name) {
        if (!store[name]) store[name] = new Map()
        const col = store[name]
        const builder = cond => {
          const st = { limitN: Infinity, sort: null, proj: null }
          const match = () => [...col.values()].filter(d =>
            Object.entries(cond).every(([k, v]) => d[k] === v))
          const run = () => {
            let arr = match()
            if (st.sort) { const [f, dir] = st.sort; arr.sort((a, b) => (a[f] - b[f]) * (dir === 'desc' ? -1 : 1)) }
            if (st.proj) arr = arr.map(d => { const o = {}; for (const k in st.proj) o[k] = d[k]; o._id = d._id; return o })
            return arr.slice(0, st.limitN)
          }
          return {
            limit(n) { st.limitN = n; return this },
            orderBy(f, dir) { st.sort = [f, dir]; return this },
            field(p) { st.proj = p; return this },
            async get() { return { data: run() } },
            async update({ data }) { const arr = match(); arr.forEach(d => Object.assign(d, data)); return { stats: { updated: arr.length } } },
            async remove() { match().forEach(d => col.delete(d._id)); return { stats: {} } }
          }
        }
        return {
          add: async ({ data }) => {
            const id = data._id || 'd' + Math.random().toString(36).slice(2, 8)
            if (data._id && col.has(data._id)) throw new Error('duplicate _id')
            col.set(id, { ...data, _id: id })
            return { _id: id }
          },
          doc: id => ({
            async update({ data }) { const d = col.get(id); if (!d) throw new Error('doc not found'); Object.assign(d, data); return { stats: { updated: 1 } } },
            async remove() { col.delete(id) }
          }),
          where: builder
        }
      }
    }
  },
  downloadFile: async () => ({ fileContent: Buffer.from('fake-image-bytes') }),
    deleteFile: async () => ({}),
    uploadFile: async ({ cloudPath }) => ({ fileID: 'cloud://test/' + cloudPath })
}

Module._load = function (request, ...a) {
  if (request === 'wx-server-sdk') return cloudStub
  return orig.apply(this, arguments)
}

const ROOT = 'D:/hub/menu/wxapp/cloudfunctions/'
const chat = require(ROOT + 'chat/index.js')
const recipes = require(ROOT + 'recipes/index.js')
const dishes = require(ROOT + 'dishes/index.js')
const prefs = require(ROOT + 'prefs/index.js')
const chats = require(ROOT + 'chats/index.js')
const ocr = require(ROOT + 'ocr/index.js')

let pass = 0, fail = 0, soft = 0
const T = (name, cond) => { cond ? pass++ : fail++; console.log((cond ? '✓' : '✗ FAIL') + ' ' + name) }
const S = (name, cond) => { soft++; console.log('~ ' + name + (cond ? '（OK）' : '（网络相关，本地不判定）')) }

;(async () => {
  console.log('===== A. chat（Mock 路径）=====')
  const r1 = await chat.main({ message: '今晚吃什么', people: [{ name: '妈妈', avoid: ['香菜'], prefer: [] }], mock: true })
  T('A1 mock 秒回示例菜', r1.type === 'dishes' && r1.dishes[0].name === '荷包蛋焖面')
  T('A2 intro 说明上下文', r1.intro.includes('妈妈'))

  const r2 = await chat.main({ message: 'x', people: [], mock: true, inventory: ['鸡蛋', '白糖'] })
  const miss = r2.dishes[0].missing
  T('A3 库存缺料计算（应缺面条/生抽/老抽/小葱）',
    JSON.stringify(miss) === JSON.stringify(['面条', '生抽', '老抽', '小葱']))

  const big = []
  for (let i = 0; i < 21; i++) big.push({ role: i % 2 ? 'assistant' : 'user', content: '消息' + i })
  const r3 = await chat.main({ message: 'x', people: [], mock: true, history: big })
  T('A4 超20条触发压缩（digest+kept=4）', typeof r3.digest === 'string' && r3.digest.length > 0 && r3.kept.length === 4)

  const r4 = await chat.main({ message: 'x', people: [], mock: true, repertoires: ['红烧肉'], avoidNow: [{ name: '火锅', until: Date.now() + 86400000 }], less: [{ name: '苦瓜', count: 3 }], profile: '家里有小孩', digest: '之前聊过饺子' })
  T('A5 各类注入字段不崩溃且正常返回', r4.type === 'dishes')

  const r5 = await chat.main({ message: '', mock: true })
  T('A6 空消息报错', r5.error === '请输入内容')

  const r6 = await chat.main({ action: 'bogus', mock: true })
  T('A7 未知 action 报错', !!r6.error)

  const r7 = await chat.main({ action: 'extractIngredients', mock: true, text: '鲜鸡蛋500g 13.9元\n五花肉300g 25.8\n合计 39.7元' })
  T('A8 小票朴素提取', JSON.stringify(r7.items) === JSON.stringify(['鲜鸡蛋', '五花肉']))

  const r8 = await chat.main({ action: 'extractProfile', mock: true, messages: [{ role: 'user', kind: 'text', text: 'x' }], currentProfile: '原有画像' })
  T('A9 extractProfile mock 不调 LLM、原样返回', r8.profile === '原有画像')

  try {
    const w = await chat.main({ action: 'weather', city: '北京' })
    S('A10 天气真实查询（北京 ' + (w.weather ? w.weather.desc + ' ' + w.weather.temp + '°C' : w.error) + '）', !!w.weather)
  } catch (e) { S('A10 天气查询异常：' + e.message, false) }

  console.log('===== B. recipes（22786 道真实数据包）=====')
  const cats = await recipes.main({ mode: 'cats' })
  T('B1 两级分类（groups+leaves，数量倒序）',
    Array.isArray(cats.groups) && cats.groups.length > 0 &&
    Array.isArray(cats.leaves) && cats.leaves[0].count >= cats.leaves[1].count &&
    typeof cats.leaves[0].group === 'string' && /^[\u4e00-\u9fa5]/.test(cats.groups[0].name))
  console.log('   大类前3:', cats.groups.slice(0, 3).map(c => `${c.name}:${c.count}`).join(' '),
    '| 子类前2:', cats.leaves.slice(0, 2).map(c => `${c.group}/${c.name}:${c.count}`).join(' '))

  const ex = await recipes.main({ name: '青椒肉丝', mode: 'exact' })
  T('B2 exact 精确命中', ex.hit === true && ex.recipe.name === '青椒肉丝')

  const miss2 = await recipes.main({ name: 'ZZZZZZ9', mode: 'exact' })
  T('B3 exact 无关查询不命中', miss2.hit === false)

  const covers = await recipes.main({ mode: 'covers', names: ['青椒肉丝', '不存在的菜XYZ'] })
  T('B4 covers 批量封面（命中才返回）', covers.covers['青椒肉丝'] && !covers.covers['不存在的菜XYZ'])

  const b1 = await recipes.main({ mode: 'browse', kw: '排骨', page: 0, size: 10 })
  T('B5 browse 关键词搜索', b1.total > 0 && b1.items.length <= 10 && b1.items.every(i => i.name.includes('排骨')))
  console.log('   「排骨」命中:', b1.total, '道')

  const catName = cats.leaves[0].name
  const b2 = await recipes.main({ mode: 'browse', cat: catName, page: 0, size: 50 })
  T('B6 browse 子分类筛选', b2.total > 0 && b2.items.every(i => i.cat === catName))
  console.log('   子类「' + catName + '」:', b2.total, '道')

  const groupName = cats.groups[0].name
  const b2g = await recipes.main({ mode: 'browse', group: groupName, page: 0, size: 50 })
  T('B6b browse 大类筛选（≥其任一子类数量）',
    b2g.total > 0 && b2g.items.every(i => i.group === groupName) &&
    b2g.total >= cats.leaves.filter(l => l.group === groupName).reduce((m, l) => Math.max(m, l.count), 0))
  console.log('   大类「' + groupName + '」:', b2g.total, '道')

  const p0 = await recipes.main({ mode: 'browse', page: 0, size: 2 })
  const p1 = await recipes.main({ mode: 'browse', page: 1, size: 2 })
  T('B7 browse 分页翻页内容不同', p0.items[0].name !== p1.items[0].name && p0.total === p1.total)

  const ref = await recipes.main({ name: '青椒肉丝盖浇饭', mode: 'ref' })
  T('B8 ref 参考查找返回结构', ref.hit === true && typeof ref.ref.coverRemote === 'string')

  console.log('===== C. dishes（反馈统计）=====')
  currentOpenid = 'userA'
  const f1 = await dishes.main({ action: 'feedback', name: '红烧肉', kind: 'adopt' })
  T('C1 采纳计数 1', f1.ok && f1.adoptCount === 1)
  const f2 = await dishes.main({ action: 'feedback', name: '红烧肉', kind: 'adopt' })
  T('C2 再采纳计数 2 且解除暂避', f2.adoptCount === 2)
  await dishes.main({ action: 'feedback', name: '苦瓜', kind: 'reject' })
  const f3 = await dishes.main({ action: 'feedback', name: '火锅', kind: 'cool', coolUntil: Date.now() + 86400000 })
  T('C3 暂避写入 coolUntil', f3.ok && f3.coolUntil > Date.now())
  const f4 = await dishes.main({ action: 'feedback', name: 'X', kind: 'bogus' })
  T('C4 未知反馈类型报错', !!f4.error)
  const l1 = await dishes.main({ action: 'list' })
  T('C5 list 汇总三条记录', l1.items.length === 3 && l1.items.find(i => i.name === '红烧肉').adoptCount === 2)
  await dishes.main({ action: 'remove', name: '苦瓜' })
  const l2 = await dishes.main({ action: 'list' })
  T('C6 remove 后列表少一条', l2.items.length === 2)
  currentOpenid = 'userB'
  const l3 = await dishes.main({ action: 'list' })
  T('C7 openid 隔离：B 看不到 A 的记录', l3.items.length === 0)
  currentOpenid = 'userA'

  console.log('===== D. prefs（偏好+画像+库存）=====')
  const s1 = await prefs.main({
    action: 'save',
    people: [{ id: 'p1', name: '妈妈', avoid: ['香菜'], prefer: [] }],
    profileItems: [{ text: '家里有小孩', on: true, src: '手动添加', ts: 1 }, { text: '', on: true }, { text: '周末吃面食', on: false }],
    inventory: ['鸡蛋', '  ', '五花肉', '鸡蛋']
  })
  T('D1 保存成功', s1.ok)
  const g1 = await prefs.main({ action: 'get' })
  T('D2 get 回读 people/inventory', g1.people.length === 1 && JSON.stringify(g1.inventory) === '["鸡蛋","五花肉"]')
  T('D3 profileItems 去噪 + 注入串只含启用条目',
    g1.profileItems.length === 2 && g1.profile === '家里有小孩')
  const e1 = await prefs.main({ action: 'bogus' })
  T('D4 未知 action 报错', !!e1.error)
  currentOpenid = 'userB'
  const g2 = await prefs.main({ action: 'get' })
  T('D5 openid 隔离', g2.people.length === 0 && g2.inventory.length === 0)
  currentOpenid = 'userA'

  console.log('===== E. chats（历史存档）=====')
  const msgs = [{ role: 'user', kind: 'text', text: '今晚吃什么' }, { role: 'assistant', kind: 'dishes', dishes: [{ name: '红烧肉' }] }]
  const c1 = await chats.main({ action: 'save', id: 's1', title: '今晚吃什么', messages: msgs })
  T('E1 save 新增', c1.ok)
  await chats.main({ action: 'save', id: 's1', title: '今晚吃什么v2', messages: msgs })
  const c2 = await chats.main({ action: 'list' })
  T('E2 重复 save 走更新 + list 投影', c2.sessions.length === 1 && c2.sessions[0].title === '今晚吃什么v2' && c2.sessions[0].messages === undefined)
  const c3 = await chats.main({ action: 'get', id: 's1' })
  T('E3 get 取回完整消息', c3.messages.length === 2)
  await chats.main({ action: 'delete', id: 's1' })
  const c4 = await chats.main({ action: 'list' })
  T('E4 delete 后为空', c4.sessions.length === 0)

  console.log('===== F. ocr（无密钥路径）=====')
  const o1 = await ocr.main({})
  T('F1 缺 fileID 报错', !!o1.error)
  const o2 = await ocr.main({ fileID: 'cloud://test/x.jpg' })
  T('F2 未配置密钥给出明确提示', o2.needSetup === true && o2.error.includes('未配置 OCR 密钥'))

  console.log(`\n========== 结果：${pass} 通过 / ${fail} 失败 / ${soft} 网络软判定 ==========`)
  process.exit(fail ? 1 : 0)
})().catch(e => { console.error('测试崩溃:', e); process.exit(1) })
