// 云函数 chats：聊天记录存档（每次进小程序新开对话，历史可回看）
// 个人会话按 openid 隔离；加入家庭后按 familyId 共享，家庭成员可查看/删除
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()
const COL = 'chats'

async function ensureCollection() {
  try { await db.createCollection(COL) } catch (e) { /* 已存在 */ }
}

/** 当前用户所属家庭（未加入返回 ''） */
async function familyOf(openid) {
  try {
    const r = await db.collection('family_members').where({ openid }).limit(1).get()
    return r.data.length ? (r.data[0].familyId || '') : ''
  } catch { return '' }
}

exports.main = async event => {
  const { OPENID } = cloud.getWXContext()
  const col = db.collection(COL)
  const action = event.action

  try {
    await ensureCollection()  // 首次调用自动建集合（缺这步会报 -502005）
    const familyId = await familyOf(OPENID)

    if (action === 'save') {
      const id = String(event.id || '')
      if (!id) return { error: '缺少会话 id' }
      const messages = Array.isArray(event.messages) ? event.messages.slice(-40) : []
      const data = {
        title: String(event.title || '未命名对话').slice(0, 50),
        messages, count: messages.length, updatedAt: Date.now()
      }
      if (familyId) data.familyId = familyId
      try {
        await col.add({ data: { _id: id, openid: OPENID, createdAt: Date.now(), ...data } })
      } catch (e) {
        // _id 已存在：只允许本人或同一家庭成员更新
        const cur = await col.doc(id).get().catch(() => null)
        const doc = cur && cur.data
        if (!doc || (doc.openid !== OPENID && doc.familyId !== familyId)) return { error: '会话 id 冲突' }
        await col.doc(id).update({ data })
      }
      return { ok: true }
    }

    if (action === 'list') {
      const where = familyId ? { familyId } : { openid: OPENID }
      const r = await col.where(where)
        .orderBy('updatedAt', 'desc').limit(50)
        .field({ title: true, updatedAt: true, count: true }).get()
      return {
        sessions: r.data.map(d => ({ id: d._id, title: d.title, updatedAt: d.updatedAt, count: d.count }))
      }
    }

    if (action === 'get') {
      const id = String(event.id || '')
      const where = { _id: id }
      if (familyId) where.familyId = familyId
      else where.openid = OPENID
      const r = await col.where(where).field({ messages: true }).get()
      if (!r.data.length) return { notFound: true }
      return { messages: r.data[0].messages || [] }
    }

    if (action === 'delete') {
      const id = String(event.id || '')
      const where = { _id: id }
      if (familyId) where.familyId = familyId
      else where.openid = OPENID
      await col.where(where).remove()
      return { ok: true }
    }

    return { error: '未知 action: ' + action }
  } catch (e) {
    return { error: 'chats 云函数错误：' + (e.errMsg || e.message || e) }
  }
}
