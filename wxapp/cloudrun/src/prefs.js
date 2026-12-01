// prefs：偏好存取 + 家庭共享（云托管版）
// 个人数据按 openid 隔离；家庭数据 prefs/chats/dishes/contexts 按 familyId 共享
let _db = null
function db() {
  if (_db) return _db
  const cloudbase = require('@cloudbase/node-sdk')
  _db = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV }).database()
  return _db
}

let ensured = false
async function ensureCollections() {
  if (ensured) return
  for (const name of ['prefs', 'families', 'family_members', 'contexts']) {
    try { await db().createCollection(name) } catch (e) { /* 已存在 */ }
  }
  ensured = true
}

async function memberOf(openid) {
  try {
    const r = await db().collection('family_members').where({ openid }).limit(1).get()
    return r.data[0] || null
  } catch { return null }
}

async function familyInfo(openid, membership) {
  if (!membership) return null
  try {
    const f = await db().collection('families').doc(membership.familyId).get()
    const doc = f.data || {}
    const members = await db().collection('family_members').where({ familyId: membership.familyId }).get()
    return {
      familyId: membership.familyId,
      code: doc.code || '',
      name: doc.name || '我的家庭',
      ownerOpenid: doc.ownerOpenid || '',
      isOwner: doc.ownerOpenid === openid,
      memberCount: members.data.length,
      members: members.data.map(m => ({
        short: String(m.openid || '').slice(-6),
        isMe: m.openid === openid,
        isOwner: m.openid === doc.ownerOpenid,
        joinedAt: m.joinedAt || 0
      }))
    }
  } catch { return null }
}

async function readPrefs(openid, familyId) {
  const col = db().collection('prefs')
  const r = familyId
    ? await col.where({ familyId }).limit(1).get()
    : await col.where({ openid }).limit(1).get()
  const doc = r.data[0] || {}
  return {
    people: doc.people || [],
    profile: doc.profile || '',
    profileItems: doc.profileItems || [],
    profileUpdatedAt: doc.profileUpdatedAt || 0,
    inventory: doc.inventory || []
  }
}

async function writePrefs(openid, familyId, data) {
  const col = db().collection('prefs')
  if (familyId) {
    const cur = await col.where({ familyId }).limit(1).get()
    if (cur.data.length) await col.doc(cur.data[0]._id).update({ data })
    else await col.add({ data: { familyId, createdBy: openid, people: [], ...data } })
  } else {
    const cur = await col.where({ openid }).limit(1).get()
    if (cur.data.length) await col.doc(cur.data[0]._id).update({ data })
    else await col.add({ data: { openid, ...data } })
  }
}

async function adoptPersonalPrefs(openid, familyId) {
  const p = await db().collection('prefs').where({ openid }).limit(1).get()
  const mine = p.data[0]
  if (!mine) return false
  const cur = await db().collection('prefs').where({ familyId }).limit(1).get()
  if (cur.data.length) return false
  const data = { familyId, createdBy: openid, updatedAt: Date.now() }
  for (const k of ['people', 'profile', 'profileItems', 'inventory', 'profileUpdatedAt']) {
    if (mine[k] !== undefined) data[k] = mine[k]
  }
  await db().collection('prefs').add({ data })
  return true
}

function genCode() {
  return String(Math.floor(100000 + Math.random() * 900000))
}

async function newInviteCode() {
  for (let i = 0; i < 10; i++) {
    const code = genCode()
    const r = await db().collection('families').where({ code }).limit(1).get()
    if (!r.data.length) return code
  }
  return ''
}

async function familyCreate(body, openid) {
  const m = await memberOf(openid)
  if (m) return { error: '你已在家庭中，请先退出当前家庭' }
  const code = await newInviteCode()
  if (!code) return { error: '邀请码生成失败，请重试' }
  const name = String(body.name || '我的家庭').trim().slice(0, 20) || '我的家庭'
  const added = await db().collection('families').add({
    data: { code, name, ownerOpenid: openid, createdAt: Date.now() }
  })
  const familyId = added._id
  await db().collection('family_members').add({
    data: { openid, familyId, role: 'owner', joinedAt: Date.now() }
  })
  const adoptedPersonal = await adoptPersonalPrefs(openid, familyId)
  return { ok: true, family: await familyInfo(openid, await memberOf(openid)), adoptedPersonal }
}

async function familyJoin(body, openid) {
  const code = String(body.code || '').replace(/\D/g, '').slice(0, 6)
  if (!code) return { error: '请输入 6 位邀请码' }
  const m = await memberOf(openid)
  if (m) return { error: '你已在家庭中，请先退出当前家庭' }
  const f = await db().collection('families').where({ code }).limit(1).get()
  if (!f.data.length) return { error: '邀请码不存在或已失效' }
  const familyId = f.data[0]._id
  await db().collection('family_members').add({
    data: { openid, familyId, role: 'member', joinedAt: Date.now() }
  })
  const adoptedPersonal = await adoptPersonalPrefs(openid, familyId)
  return { ok: true, family: await familyInfo(openid, await memberOf(openid)), adoptedPersonal }
}

async function familyRename(body, openid) {
  const m = await memberOf(openid)
  if (!m) return { error: '尚未加入家庭' }
  const f = await db().collection('families').doc(m.familyId).get()
  if ((f.data || {}).ownerOpenid !== openid) return { error: '只有家庭创建者可以改名' }
  const name = String(body.name || '').trim().slice(0, 20)
  if (!name) return { error: '家庭名不能为空' }
  await db().collection('families').doc(m.familyId).update({ data: { name, updatedAt: Date.now() } })
  return { ok: true, family: await familyInfo(openid, m) }
}

async function familyLeave(openid) {
  const m = await memberOf(openid)
  if (!m) return { ok: true }
  await db().collection('family_members').where({ openid }).remove()
  const rest = await db().collection('family_members')
    .where({ familyId: m.familyId }).orderBy('joinedAt', 'asc').limit(1).get()
  if (rest.data.length) {
    await db().collection('families').doc(m.familyId).update({
      data: { ownerOpenid: rest.data[0].openid, updatedAt: Date.now() }
    })
    await db().collection('family_members').doc(rest.data[0]._id).update({ data: { role: 'owner' } })
  } else {
    try { await db().collection('families').doc(m.familyId).remove() } catch { }
  }
  return { ok: true }
}

module.exports = async (body, openid) => {
  const action = body.action
  await ensureCollections()
  const membership = await memberOf(openid)
  const familyId = membership ? membership.familyId : ''
  try {
    if (action === 'get') {
      const prefs = await readPrefs(openid, familyId)
      return { ...prefs, familyId, family: await familyInfo(openid, membership) }
    }

    if (action === 'save') {
      const data = { updatedAt: Date.now() }
      if (Array.isArray(body.people)) data.people = body.people
      if (Array.isArray(body.profileItems)) {
        const items = body.profileItems
          .filter(i => i && typeof i.text === 'string' && i.text.trim())
          .slice(0, 12)
          .map(i => ({
            text: i.text.trim().slice(0, 60),
            on: i.on !== false,
            coolUntil: +i.coolUntil || 0,
            src: String(i.src || '手动添加').slice(0, 20),
            ts: i.ts || Date.now()
          }))
        data.profileItems = items
        const now = Date.now()
        const normal = items.filter(i => i.on && !(i.coolUntil > now)).map(i => i.text)
        const cool = items.filter(i => i.on && i.coolUntil > now).map(i => i.text)
        data.profile = normal.concat(cool.length ? ['[近期暂避] ' + cool.join('；')] : []).join('\n')
        data.profileUpdatedAt = Date.now()
      } else if (typeof body.profile === 'string') {
        data.profile = body.profile.slice(0, 400)
        data.profileUpdatedAt = Date.now()
      }
      if (Array.isArray(body.inventory)) {
        data.inventory = [...new Set(body.inventory
          .filter(x => typeof x === 'string' && x.trim())
          .map(x => x.trim().slice(0, 12)))].slice(0, 60)
      }
      await writePrefs(openid, familyId, data)
      return { ok: true }
    }

    if (action === 'familyCreate') return familyCreate(body, openid)
    if (action === 'familyJoin') return familyJoin(body, openid)
    if (action === 'familyRename') return familyRename(body, openid)
    if (action === 'familyLeave') return familyLeave(openid)

    return { error: '未知 action: ' + action }
  } catch (e) {
    return { error: 'prefs 服务错误：' + (e.errMsg || e.message || e) }
  }
}
