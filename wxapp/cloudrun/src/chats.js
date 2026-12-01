// chats：聊天记录存档（云托管版）
// 个人会话按 openid 隔离；加入家庭后按 familyId 共享，家庭成员可查看/删除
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

/** 当前用户所属家庭（未加入返回 ''） */
async function familyOf(openid) {
  try {
    const r = await db().collection('family_members').where({ openid }).limit(1).get()
    return r.data.length ? (r.data[0].familyId || '') : ''
  } catch { return '' }
}

module.exports = async (body, openid) => {
  const action = body.action
  try {
    await ensureCollection('chats')
    const col = db().collection('chats')
    const familyId = await familyOf(openid)

    if (action === 'save') {
      const id = String(body.id || '')
      if (!id) return { error: '缺少会话 id' }
      const messages = Array.isArray(body.messages) ? body.messages.slice(-40) : []
      const data = {
        title: String(body.title || '未命名对话').slice(0, 50),
        messages, count: messages.length, updatedAt: Date.now()
      }
      if (familyId) data.familyId = familyId
      const cur = await col.where({ _id: id }).limit(1).get()
      const doc = cur.data[0]
      if (doc) {
        // 只允许本人或同一家庭成员更新
        if (doc.openid !== openid && doc.familyId !== familyId) return { error: '会话 id 冲突' }
        await col.doc(id).update({ data })
      } else {
        await col.add({ data: { _id: id, openid, createdAt: Date.now(), ...data } })
      }
      return { ok: true }
    }

    if (action === 'list') {
      const where = familyId ? { familyId } : { openid }
      const r = await col.where(where).orderBy('updatedAt', 'desc').limit(50).get()
      return {
        sessions: r.data.map(d => ({ id: d._id, title: d.title, updatedAt: d.updatedAt, count: d.count }))
      }
    }

    if (action === 'get') {
      const id = String(body.id || '')
      const where = familyId ? { _id: id, familyId } : { _id: id, openid }
      const r = await col.where(where).limit(1).get()
      if (!r.data.length) return { notFound: true }
      return { messages: r.data[0].messages || [] }
    }

    if (action === 'delete') {
      const id = String(body.id || '')
      const where = familyId ? { _id: id, familyId } : { _id: id, openid }
      const r = await col.where(where).remove()
      return { ok: true, deleted: r.deleted || 0 }
    }

    return { error: '未知 action: ' + action }
  } catch (e) {
    return { error: 'chats 服务错误：' + (e.errMsg || e.message || e) }
  }
}
