// 云函数 prefs：偏好读写 + 家庭共享
// 个人数据：prefs 集合按 openid 隔离；家庭数据：prefs/chats/dishes/contexts 按 familyId 共享
// 首次调用自动创建所需集合，免去控制台手动建表/设权限
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database()

let ensured = false
async function ensureCollections() {
  if (ensured) return
  for (const name of ['prefs', 'families', 'family_members', 'contexts']) {
    try { await db.createCollection(name) } catch { /* 已存在 */ }
  }
  ensured = true
}

/* ---------- 画像条目：区间/周期特征的状态（与 chat 云函数保持一致） ---------- */
const pad2 = n => String(n).padStart(2, '0')
const cnDay = ts => {
  const d = new Date(+ts + 8 * 3600 * 1000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

function addDays(date, n) {
  const t = Date.parse(String(date) + 'T00:00:00Z')
  if (!t) return ''
  const d = new Date(t + n * 86400000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/** '' 长期 | active 当期 | upcoming 未开始 | pending 周期非当期 | expired 一次性区间已过 */
function timedState(it, today = cnDay(Date.now())) {
  if (!it || (!it.from && !it.to)) return ''
  if (it.from && today < it.from) return 'upcoming'
  if (it.to && today > it.to) return (it.cycleDays > 0) ? 'pending' : 'expired'
  return 'active'
}

function nextFrom(it) {
  if (!it.to || !(it.cycleDays > 0)) return ''
  const dur = it.durationDays > 0 ? it.durationDays : 1
  return addDays(it.to, Math.max(1, it.cycleDays - dur + 1))
}

function profileLine(it) {
  const st = timedState(it)
  if (!st) return it.text
  if (st === 'active') return `[当期${it.to ? ' 至' + it.to : ''}] ${it.text}`
  if (st === 'upcoming') return `[将于 ${it.from} 开始] ${it.text}`
  if (st === 'pending') {
    const nf = nextFrom(it)
    return `[周期·非当期${nf ? '，预计 ' + nf + ' 起' : ''}] ${it.text}`
  }
  return `[区间已过] ${it.text}`
}

/** 当前用户所属家庭（未加入返回 null） */
async function memberOf(openid) {
  try {
    const r = await db.collection('family_members').where({ openid }).limit(1).get()
    return r.data[0] || null
  } catch { return null }
}

/** 家庭信息（给前端展示邀请码、成员数、是否创建者） */
async function familyInfo(openid, membership) {
  if (!membership) return null
  try {
    const f = await db.collection('families').doc(membership.familyId).get()
    const doc = f.data || {}
    const members = await db.collection('family_members').where({ familyId: membership.familyId }).get()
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

/** 读取当前作用域偏好：入家庭读家庭文档，否则读个人文档 */
async function readPrefs(openid, familyId) {
  const col = db.collection('prefs')
  const r = familyId
    ? await col.where({ familyId }).limit(1).get()
    : await col.where({ openid }).limit(1).get()
  const doc = r.data[0] || {}
  return {
    people: doc.people || [],
    profile: doc.profile || '',
    profileItems: doc.profileItems || [],
    profileByPerson: doc.profileByPerson || {},
    profileArchive: doc.profileArchive || [],
    profileUpdatedAt: doc.profileUpdatedAt || 0,
    inventory: doc.inventory || []
  }
}

/** 写入当前作用域偏好（家庭文档用 familyId 作为唯一键） */
async function writePrefs(openid, familyId, data) {
  const col = db.collection('prefs')
  if (familyId) {
    const cur = await col.where({ familyId }).limit(1).get()
    if (cur.data.length) {
      await col.doc(cur.data[0]._id).update({ data })
    } else {
      await col.add({ data: { familyId, createdBy: openid, people: [], ...data } })
    }
  } else {
    const cur = await col.where({ openid }).limit(1).get()
    if (cur.data.length) {
      await col.doc(cur.data[0]._id).update({ data })
    } else {
      await col.add({ data: { openid, ...data } })
    }
  }
}

/** 把个人偏好复制进家庭（仅家庭还没有偏好文档时） */
async function adoptPersonalPrefs(openid, familyId) {
  const p = await db.collection('prefs').where({ openid }).limit(1).get()
  const mine = p.data[0]
  if (!mine) return false
  const cur = await db.collection('prefs').where({ familyId }).limit(1).get()
  if (cur.data.length) return false
  const data = { familyId, createdBy: openid, updatedAt: Date.now() }
  for (const k of ['people', 'profile', 'profileItems', 'profileByPerson', 'profileArchive', 'inventory', 'profileUpdatedAt']) {
    if (mine[k] !== undefined) data[k] = mine[k]
  }
  await db.collection('prefs').add({ data })
  return true
}

function genCode() {
  return String(Math.floor(100000 + Math.random() * 900000))
}

async function newInviteCode() {
  for (let i = 0; i < 10; i++) {
    const code = genCode()
    const r = await db.collection('families').where({ code }).limit(1).get()
    if (!r.data.length) return code
  }
  return ''
}

async function familyCreate(event, openid) {
  const m = await memberOf(openid)
  if (m) return { error: '你已在家庭中，请先退出当前家庭' }
  const code = await newInviteCode()
  if (!code) return { error: '邀请码生成失败，请重试' }
  const name = String(event.name || '我的家庭').trim().slice(0, 20) || '我的家庭'
  const added = await db.collection('families').add({
    data: { code, name, ownerOpenid: openid, createdAt: Date.now() }
  })
  const familyId = added._id
  await db.collection('family_members').add({
    data: { openid, familyId, role: 'owner', joinedAt: Date.now() }
  })
  const adoptedPersonal = await adoptPersonalPrefs(openid, familyId)
  return { ok: true, family: await familyInfo(openid, await memberOf(openid)), adoptedPersonal }
}

async function familyJoin(event, openid) {
  const code = String(event.code || '').replace(/\D/g, '').slice(0, 6)
  if (!code) return { error: '请输入 6 位邀请码' }
  const m = await memberOf(openid)
  if (m) return { error: '你已在家庭中，请先退出当前家庭' }
  const f = await db.collection('families').where({ code }).limit(1).get()
  if (!f.data.length) return { error: '邀请码不存在或已失效' }
  const familyId = f.data[0]._id
  await db.collection('family_members').add({
    data: { openid, familyId, role: 'member', joinedAt: Date.now() }
  })
  const adoptedPersonal = await adoptPersonalPrefs(openid, familyId)
  return { ok: true, family: await familyInfo(openid, await memberOf(openid)), adoptedPersonal }
}

async function familyRename(event, openid) {
  const m = await memberOf(openid)
  if (!m) return { error: '尚未加入家庭' }
  const f = await db.collection('families').doc(m.familyId).get()
  if ((f.data || {}).ownerOpenid !== openid) return { error: '只有家庭创建者可以改名' }
  const name = String(event.name || '').trim().slice(0, 20)
  if (!name) return { error: '家庭名不能为空' }
  await db.collection('families').doc(m.familyId).update({ data: { name, updatedAt: Date.now() } })
  return { ok: true, family: await familyInfo(openid, m) }
}

async function familyLeave(openid) {
  const m = await memberOf(openid)
  if (!m) return { ok: true }
  await db.collection('family_members').where({ openid }).remove()
  const rest = await db.collection('family_members')
    .where({ familyId: m.familyId }).orderBy('joinedAt', 'asc').limit(1).get()
  if (rest.data.length) {
    // 创建者退出：把家庭转给最早加入的成员
    await db.collection('families').doc(m.familyId).update({
      data: { ownerOpenid: rest.data[0].openid, updatedAt: Date.now() }
    })
    await db.collection('family_members').doc(rest.data[0]._id).update({ data: { role: 'owner' } })
  } else {
    // 最后一人退出：解散家庭（共享数据保留，重新加入同一家庭不会丢）
    try { await db.collection('families').doc(m.familyId).remove() } catch { }
  }
  return { ok: true }
}

exports.main = async event => {
  const { OPENID } = cloud.getWXContext()
  await ensureCollections()
  const action = event.action
  const membership = await memberOf(OPENID)
  const familyId = membership ? membership.familyId : ''

  try {
    if (action === 'get') {
      const prefs = await readPrefs(OPENID, familyId)
      return { ...prefs, familyId, family: await familyInfo(OPENID, membership) }
    }

    if (action === 'save') {
      const data = { updatedAt: Date.now() }
      if (Array.isArray(event.people)) data.people = event.people
      if (event.profileByPerson && typeof event.profileByPerson === 'object') {
        const out = {}
        for (const [pid, bucket] of Object.entries(event.profileByPerson)) {
          if (!pid || !bucket || !Array.isArray(bucket.items)) continue
          out[pid] = {
            items: bucket.items
              .filter(i => i && typeof i.text === 'string' && i.text.trim())
              .slice(0, 20)
              .map(i => ({
                text: i.text.trim().slice(0, 60),
                on: i.on !== false,
                coolUntil: +i.coolUntil || 0,
                src: String(i.src || '手动添加').slice(0, 20),
                ts: i.ts || Date.now()
              })),
            updatedAt: +bucket.updatedAt || Date.now()
          }
        }
        data.profileByPerson = out
      }
      if (Array.isArray(event.profileItems)) {
        const items = event.profileItems
          .filter(i => i && typeof i.text === 'string' && i.text.trim())
          .slice(0, 20)
          .map(i => {
            const row = {
              text: i.text.trim().slice(0, 60),
              on: i.on !== false,
              coolUntil: +i.coolUntil || 0,
              src: String(i.src || '手动添加').slice(0, 20),
              ts: i.ts || Date.now()
            }
            // 区间/周期特征：保留时间锚点与周期参数
            if (i.from || i.to) {
              row.kind = i.kind === 'event' ? 'event' : 'cycle'
              row.from = String(i.from || '').slice(0, 10)
              row.to = String(i.to || '').slice(0, 10)
              row.cycleDays = Math.max(0, Math.min(90, +i.cycleDays || 0))
              row.durationDays = Math.max(0, Math.min(30, +i.durationDays || 0))
            }
            return row
          })
        data.profileItems = items
        const now = Date.now()
        const normal = items
          .filter(i => i.on && !(i.coolUntil > now) && timedState(i) !== 'expired')
          .map(i => profileLine(i))
        const cool = items.filter(i => i.on && i.coolUntil > now).map(i => i.text)
        data.profile = normal.concat(cool.length ? ['[近期暂避] ' + cool.join('；')] : []).join('\n')
        data.profileUpdatedAt = Date.now()
      } else if (typeof event.profile === 'string') {
        data.profile = event.profile.slice(0, 400)
        data.profileUpdatedAt = Date.now()
      }
      if (Array.isArray(event.inventory)) {
        data.inventory = [...new Set(event.inventory
          .filter(x => typeof x === 'string' && x.trim())
          .map(x => x.trim().slice(0, 12)))].slice(0, 60)
      }
      await writePrefs(OPENID, familyId, data)
      return { ok: true }
    }

    if (action === 'familyCreate') return familyCreate(event, OPENID)
    if (action === 'familyJoin') return familyJoin(event, OPENID)
    if (action === 'familyRename') return familyRename(event, OPENID)
    if (action === 'familyLeave') return familyLeave(OPENID)

    return { error: '未知操作：' + action }
  } catch (e) {
    return { error: '数据库操作失败：' + (e.errMsg || e.message || e) }
  }
}
