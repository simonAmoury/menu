// dishes：菜品反馈统计（采纳/拒绝/暂避），云托管版
// 个人数据按 openid 隔离；加入家庭后按 familyId 共享
let _db = null
function db() {
  if (_db) return _db
  const cloudbase = require('@cloudbase/node-sdk')
  _db = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV }).database()
  return _db
}

async function ensureCollection(name) {
  try { await db().createCollection(name) } catch (e) { /* 已存在 */ }
}

async function familyOf(openid) {
  try {
    const r = await db().collection('family_members').where({ openid }).limit(1).get()
    return r.data.length ? (r.data[0].familyId || '') : ''
  } catch { return '' }
}

const cleanName = s => String(s || '').trim().slice(0, 30)

module.exports = async (body, openid) => {
  const action = body.action
  try {
    await ensureCollection('dishes')
    const col = db().collection('dishes')
    const familyId = await familyOf(openid)
    const scopeWhere = familyId ? { familyId } : { openid }

    if (action === 'feedback') {
      const name = cleanName(body.name)
      const kind = body.kind // adopt | reject | cool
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
            createdBy: openid, updatedAt: now
          }
        })
        doc = { _id: added._id, adoptCount: 0, rejectCount: 0, coolUntil: 0, lastAdoptAt: 0 }
      }
      const data = { updatedAt: now }
      if (kind === 'adopt') {
        data.adoptCount = (doc.adoptCount || 0) + 1
        data.lastAdoptAt = now
        data.coolUntil = 0   // 采纳即解除暂避
      } else if (kind === 'reject') {
        data.rejectCount = (doc.rejectCount || 0) + 1
      } else {
        data.coolUntil = +body.coolUntil || 0
      }
      await col.doc(doc._id).update({ data })
      return { ok: true, ...data }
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
      const name = cleanName(body.name)
      if (!name) return { error: '缺少菜名' }
      await col.where({ ...scopeWhere, name }).remove()
      return { ok: true }
    }

    return { error: '未知 action: ' + action }
  } catch (e) {
    return { error: 'dishes 服务错误：' + (e.errMsg || e.message || e) }
  }
}
