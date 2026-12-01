'use strict'
// 内存版云数据库：只实现 chat / recipes / prefs 云函数实际用到的 API。
// 语义要点：where() 的某个字段为 undefined 时直接抛错，用来兜住
// 「openid 为空却 where({ openid: undefined })」这类真实事故。

function clone(x) {
  if (x === undefined) return undefined
  return JSON.parse(JSON.stringify(x))
}

function createFakeDb(seed = {}) {
  const store = new Map()
  let seq = 0
  const writes = []

  // 只实现代码里真实用到的查询指令
  const command = {
    in: values => ({ __op: 'in', values: Array.isArray(values) ? values.slice() : [values] })
  }

  const matchField = (doc, key, expected) => {
    if (expected && typeof expected === 'object' && expected.__op === 'in') {
      return expected.values.includes(doc[key])
    }
    return doc[key] === expected
  }

  const nextId = () => 'id' + (++seq)

  for (const [name, docs] of Object.entries(seed)) {
    store.set(name, (docs || []).map(d => ({ ...clone(d), _id: d._id || nextId() })))
  }

  const ensure = name => {
    if (!store.has(name)) store.set(name, [])
    return store.get(name)
  }

  function makeQuery(name, opts = {}) {
    const o = { cond: null, limit: null, order: null, ...opts }
    const query = {
      where(cond) {
        if (cond && typeof cond === 'object') {
          for (const k of Object.keys(cond)) {
            if (cond[k] === undefined) {
              throw new Error(`fake-db: ${name}.where() 收到 undefined 字段「${k}」`)
            }
          }
        }
        return makeQuery(name, { ...o, cond })
      },
      limit(n) { return makeQuery(name, { ...o, limit: n }) },
      orderBy(field, dir) { return makeQuery(name, { ...o, order: { field, dir: dir === 'desc' ? -1 : 1 } }) },
      async get() {
        let rows = ensure(name).filter(doc =>
          !o.cond || Object.keys(o.cond).every(k => matchField(doc, k, o.cond[k])))
        if (o.order) {
          const { field, dir } = o.order
          rows = rows.slice().sort((a, b) => ((a[field] || 0) - (b[field] || 0)) * dir)
        }
        if (typeof o.limit === 'number') rows = rows.slice(0, o.limit)
        return { data: rows.map(clone) }
      },
      async add({ data }) {
        const doc = { ...clone(data), _id: data._id || nextId() }
        ensure(name).push(doc)
        writes.push({ col: name, op: 'add', data: clone(data) })
        return { _id: doc._id }
      },
      doc(id) {
        return {
          async get() {
            const hit = ensure(name).find(d => d._id === id)
            if (!hit) throw { errMsg: `document ${id} not found` }
            return { data: clone(hit) }
          },
          async update({ data }) {
            const hit = ensure(name).find(d => d._id === id)
            if (!hit) throw { errMsg: `document ${id} not found` }
            Object.assign(hit, clone(data))
            writes.push({ col: name, op: 'update', id, data: clone(data) })
            return { stats: { updated: 1 } }
          },
          async remove() {
            const rows = ensure(name)
            const i = rows.findIndex(d => d._id === id)
            if (i >= 0) rows.splice(i, 1)
            writes.push({ col: name, op: 'remove', id })
            return { stats: { removed: i >= 0 ? 1 : 0 } }
          }
        }
      }
    }
    return query
  }

  const db = {
    command,
    async createCollection(name) {
      if (store.has(name)) throw new Error('collection already exists')
      store.set(name, [])
    },
    collection(name) { return makeQuery(name) }
  }

  return {
    db,
    store,
    writes,
    docs: name => clone(ensure(name)),
    resetWrites() { writes.length = 0 }
  }
}

module.exports = { createFakeDb, clone }
