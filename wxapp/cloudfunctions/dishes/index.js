// 云函数 dishes：菜品反馈统计（采纳次数/拒绝次数/暂避到期）
// 个人数据按 openid 隔离；加入家庭后按 familyId 共享
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const COL = 'dishes'

async function ensureCollection(name = COL) {
  try { await db.createCollection(name) } catch (e) { /* 已存在 */ }
}

async function familyOf(openid) {
  try {
    const r = await db.collection('family_members').where({ openid }).limit(1).get()
    return r.data.length ? (r.data[0].familyId || '') : ''
  } catch { return '' }
}

const cleanName = s => String(s || '').trim().slice(0, 30)

// 同一道菜的同一种计数反馈，8 秒内只累加一次（挡住连点与网络重试）
const DEBOUNCE_MS = 8000

// 厨榜结果在云函数实例内缓存 15 秒：连续切换 tab / 多人同时打开时不重复查库
const LB_CACHE_MS = 15000
const lbCache = new Map()

// 北京时间当天（云函数运行时区是 UTC）
const dayCN = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)

// 在 yyyy-mm-dd 上加减天数（日期串按 UTC 处理，不受运行时区影响）
const addDays = (day, n) => {
  const [y, m, d] = String(day).split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d) + n * 86400e3).toISOString().slice(0, 10)
}

// 记录「今天做了这道菜」：同一人 + 同一天 + 同一道菜只占一条，重复点只加次数，避免刷榜
async function logCook(openid, name) {
  const col = db.collection('cook_logs')
  const day = dayCN()
  const now = Date.now()
  const r = await col.where({ openid, day, name }).limit(1).get()
  if (r.data.length) {
    const doc = r.data[0]
    await col.doc(doc._id).update({ data: { times: (doc.times || 1) + 1, updatedAt: now } })
  } else {
    await col.add({ data: { openid, day, name, times: 1, createdAt: now, updatedAt: now } })
  }
}

exports.main = async event => {
  const { OPENID } = cloud.getWXContext()
  const col = db.collection(COL)
  const action = event.action

  try {
    // 厨榜是全站只读聚合，不依赖个人 dishes 集合，也不依赖家庭关系：
    // 放在最前面直接算，省掉 ensureCollection + familyOf 两次数据库往返
    if (action === 'leaderboard') {
      const days = Math.max(1, Math.min(7, parseInt(event.days, 10) || 1))
      const endDay = /^\d{4}-\d{2}-\d{2}$/.test(String(event.day || '')) ? event.day : dayCN()
      const cacheKey = `${endDay}|${days}`
      const hit = lbCache.get(cacheKey)
      if (hit && Date.now() - hit.at < LB_CACHE_MS) return hit.data

      const dayList = []
      for (let i = days - 1; i >= 0; i--) dayList.push(addDays(endDay, -i))
      // 一次 in 查询取回整个窗口，避免逐天往返；单次上限 1000 条，超出后需要分页
      let rows = []
      try {
        const r = await db.collection('cook_logs').where({ day: db.command.in(dayList) }).limit(1000).get()
        rows = r.data || []
      } catch (e) {
        // 集合还没创建时按空榜处理，首次进入不报错
        if (!/collection.*not exist|-502005/i.test(String((e && (e.errMsg || e.message)) || e))) throw e
      }
      const map = new Map()
      const cookers = new Set()
      for (const d of rows) {
        cookers.add(d.openid)
        const it = map.get(d.name) || { name: d.name, users: new Set(), times: 0 }
        it.users.add(d.openid)
        it.times += d.times || 1
        map.set(d.name, it)
      }
      const items = [...map.values()]
        .map(it => ({ name: it.name, users: it.users.size, times: it.times }))
        .sort((a, b) => b.users - a.users || b.times - a.times || a.name.localeCompare(b.name))
        .slice(0, 50)
      const data = {
        ok: true, day: endDay, from: dayList[0], days, items,
        totalDishes: map.size,
        totalCookers: cookers.size,
        updatedAt: Date.now()
      }
      // 同一实例上的并发/连续访问直接复用，避免重复查库（数据本身按天累积，15 秒延迟无感）
      lbCache.set(cacheKey, { at: Date.now(), data })
      return data
    }

    await ensureCollection()
    const familyId = await familyOf(OPENID)
    const scopeWhere = familyId ? { familyId } : { openid: OPENID }

    if (action === 'feedback') {
      const name = cleanName(event.name)
      const kind = event.kind // adopt | reject | cool
      if (!name) return { error: '缺少菜名' }
      if (!['adopt', 'reject', 'cool'].includes(kind)) return { error: '未知反馈类型：' + kind }
      const now = Date.now()
      const r = await col.where({ ...scopeWhere, name }).limit(1).get()
      let doc
      if (r.data.length) {
        doc = r.data[0]
      } else {
        const added = await col.add({
          data: {
            ...scopeWhere, name, adoptCount: 0, rejectCount: 0, coolUntil: 0, lastAdoptAt: 0,
            createdBy: OPENID, updatedAt: now
          }
        })
        doc = { _id: added._id, adoptCount: 0, rejectCount: 0, coolUntil: 0, lastAdoptAt: 0 }
      }
      const data = { updatedAt: now }
      const isCount = kind === 'adopt' || kind === 'reject'
      if (isCount && doc.lastActionKind === kind && now - (doc.lastActionAt || 0) < DEBOUNCE_MS) {
        // 8 秒内重复提交：不累加、不写厨榜，直接回当前计数让前端对齐
        return {
          ok: true, debounced: true,
          adoptCount: doc.adoptCount || 0, rejectCount: doc.rejectCount || 0,
          coolUntil: doc.coolUntil || 0, lastAdoptAt: doc.lastAdoptAt || 0
        }
      }
      if (isCount) { data.lastActionKind = kind; data.lastActionAt = now }
      if (kind === 'adopt') {
        data.adoptCount = (doc.adoptCount || 0) + 1
        data.lastAdoptAt = now
        data.coolUntil = 0   // 采纳即解除暂避
      } else if (kind === 'reject') {
        data.rejectCount = (doc.rejectCount || 0) + 1
      } else {
        data.coolUntil = +event.coolUntil || 0
      }
      await col.doc(doc._id).update({ data })
      // 采纳 = 今天真的做了这道菜，同步进「厨榜」流水；失败不影响反馈本身
      if (kind === 'adopt') {
        try { await logCook(OPENID, name) } catch (e) { console.warn('[dishes] 厨榜记录失败:', e.message || e) }
      }
      return {
        ok: true,
        adoptCount: doc.adoptCount || 0, rejectCount: doc.rejectCount || 0,
        coolUntil: doc.coolUntil || 0, lastAdoptAt: doc.lastAdoptAt || 0,
        ...data
      }
    }

    if (action === 'list') {
      const r = await col.where(scopeWhere).limit(300).get()
      return {
        items: r.data.map(d => ({
          name: d.name, adoptCount: d.adoptCount || 0, rejectCount: d.rejectCount || 0,
          coolUntil: d.coolUntil || 0, lastAdoptAt: d.lastAdoptAt || 0
        }))
      }
    }

    if (action === 'remove') {
      const name = cleanName(event.name)
      if (!name) return { error: '缺少菜名' }
      await col.where({ ...scopeWhere, name }).remove()
      return { ok: true }
    }

    return { error: '未知 action: ' + action }
  } catch (e) {
    return { error: 'dishes 服务错误：' + (e.errMsg || e.message || e) }
  }
}
