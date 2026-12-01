// chats 云函数逻辑自测：内存版 cloud.db 桩，验证 save/list/get/delete + openid 隔离
const Module = require('module')
const orig = Module._load

function makeDb() {
  const store = new Map()
  const matches = cond => [...store.values()].filter(d =>
    Object.entries(cond).every(([k, v]) => d[k] === v))
  const builder = cond => {
    const state = { sort: null, limitN: Infinity, proj: null }
    const wrap = () => {
      let arr = matches(cond).map(d => ({ ...d, _id: d._id }))
      if (state.sort) {
        const [f, dir] = state.sort
        arr.sort((a, b) => (a[f] - b[f]) * (dir === 'desc' ? -1 : 1))
      }
      if (state.proj) arr = arr.map(d => {
        const o = {}; for (const k of Object.keys(state.proj)) o[k] = d[k]; o._id = d._id; return o
      })
      return arr.slice(0, state.limitN)
    }
    return {
      orderBy(f, dir) { state.sort = [f, dir]; return this },
      limit(n) { state.limitN = n; return this },
      field(p) { state.proj = p; return this },
      async get() { return { data: wrap() } },
      async update({ data }) {
        const arr = matches(cond)
        if (!arr.length) throw Object.assign(new Error('document not exists'), { errMsg: 'DATABASE: not found' })
        arr.forEach(d => Object.assign(d, data))
        return { stats: { updated: arr.length } }
      },
      async remove() { matches(cond).forEach(d => store.delete(d._id)); return { stats: {} } }
    }
  }
  return {
    async createCollection() { throw new Error('collection exists') },
    collection: () => ({
      add: async ({ data }) => {
        if (data._id && store.has(data._id)) throw new Error('duplicate _id')
        store.set(data._id, { ...data })
        return { _id: data._id }
      },
      where: builder
    })
  }
}

let openid = 'userA'
const sdk = {
  init() {},
  DYNAMIC_CURRENT_ENV: 1,
  database: makeDb,
  getWXContext: () => ({ OPENID: openid })
}
Module._load = function (request, ...a) {
  if (request === 'wx-server-sdk') return sdk
  return orig.apply(this, arguments)
}
const chats = require('../cloudfunctions/chats/index.js')
const ok = (name, cond) => console.log(cond ? '✓ ' + name : '✗ FAIL: ' + name)

;(async () => {
  const msgs = [{ role: 'user', kind: 'text', text: '今晚吃什么' },
                { role: 'assistant', kind: 'dishes', intro: 'x', dishes: [{ name: '红烧肉' }] }]

  let r = await chats.main({ action: 'save', id: 's1', title: '今晚吃什么', messages: msgs })
  ok('save 新增', r.ok === true)

  r = await chats.main({ action: 'save', id: 's1', title: '今晚吃什么（更新）', messages: [...msgs, { role: 'user', kind: 'text', text: '再来一个' }] })
  ok('save 重复 id 走更新', r.ok === true)

  r = await chats.main({ action: 'list' })
  ok('list 返回 1 条', r.sessions.length === 1)
  ok('list 投影不含 messages', r.sessions[0].messages === undefined)
  ok('list count=3', r.sessions[0].count === 3)
  ok('list title 为更新后', r.sessions[0].title === '今晚吃什么（更新）')

  r = await chats.main({ action: 'get', id: 's1' })
  ok('get 取回完整对话', r.messages.length === 3 && r.messages[1].dishes[0].name === '红烧肉')

  openid = 'userB'
  r = await chats.main({ action: 'list' })
  ok('openid 隔离：B 看不到 A 的记录', r.sessions.length === 0)
  r = await chats.main({ action: 'get', id: 's1' })
  ok('openid 隔离：B 取不到 A 的对话', r.notFound === true)

  openid = 'userA'
  r = await chats.main({ action: 'delete', id: 's1' })
  r = await chats.main({ action: 'list' })
  ok('delete 后列表为空', r.sessions.length === 0)

  r = await chats.main({ action: 'bogus' })
  ok('未知 action 报错', !!r.error)
})().catch(e => { console.error('测试崩溃:', e); process.exit(1) })
