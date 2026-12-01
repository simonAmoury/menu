// 个人档案页：条目三态管理（正常 / 暂避降权-到期自动恢复 / 长期停用）
const app = getApp()
const api = require('../../api')

function fmtTime(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  const now = new Date()
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (d.toDateString() === now.toDateString()) return `今天 ${hm}`
  const yest = new Date(now.getTime() - 86400000)
  if (d.toDateString() === yest.toDateString()) return `昨天 ${hm}`
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
}

function fmtDay(ts) {
  const d = new Date(ts)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

/** 历史档案日期：2026-11-05 → 11月5日（跨年补年份） */
function fmtArcDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''))
  if (!m) return String(s || '')
  const [y, mo, d] = [+m[1], +m[2], +m[3]]
  return (y !== new Date().getFullYear() ? y + '年' : '') + mo + '月' + d + '日'
}

/* ---------- 区间/周期特征：状态与注入行（与云端逻辑一致） ---------- */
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

/** '' 长期 | active 当期 | upcoming 未开始 | pending 周期非当期 | expired 一次性已过 */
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

Page({
  data: {
    items: [],          // [{text, on, coolUntil, src, ts, eff, statusText}]
    archive: [],        // [{date, dateText, text}]：历史档案，最新在上
    persons: [],        // 家人列表（每个人一份画像）
    activePid: '',      // '' = 通用画像；其他 = 某个人的画像
    activeName: '',
    updatedAtText: '',
    refreshing: false,
    hasAny: false,
    hasArchive: false,
    onCount: 0,
    coolCount: 0
  },

  onShow() { this.syncFromGlobal() },

  syncFromGlobal() {
    const persons = (app.globalData.people || []).map(p => ({ id: p.id, name: p.name }))
    const by = app.globalData.profileByPerson || {}
    let pid = this.data.activePid
    if (pid && !persons.some(p => p.id === pid)) pid = ''
    this.setData({
      persons,
      activePid: pid,
      activeName: pid ? (persons.find(p => p.id === pid) || {}).name || '' : ''
    })
    this.loadBucket(pid)
    this.applyArchive(app.globalData.profileArchive || [])
  },

  switchPerson(e) {
    const pid = e.currentTarget.dataset.pid || ''
    const p = (app.globalData.people || []).find(x => x.id === pid)
    this.setData({ activePid: pid, activeName: p ? p.name : '' }, () => this.loadBucket(pid))
  },

  /** 读取某个人的画像条目；没有则回退到通用 */
  loadBucket(pid) {
    let items, updatedAt = app.globalData.profileUpdatedAt || 0
    if (pid) {
      const bucket = (app.globalData.profileByPerson || {})[pid]
      items = (bucket && Array.isArray(bucket.items)) ? bucket.items : []
      updatedAt = (bucket && bucket.updatedAt) || 0
    } else {
      items = app.globalData.profileItems
    }
    if (!Array.isArray(items) || !items.length) {
      if (!pid) {
        const raw = app.globalData.profile || ''
        items = raw.split('\n').filter(Boolean)
          .filter(l => !l.startsWith('[近期暂避]'))
          .map(t => ({ text: t.trim(), on: true, coolUntil: 0, src: '早期总结', ts: 0 }))
      } else {
        items = []
      }
    }
    this._loading = true
    this.applyItems(items, updatedAt)
    this._loading = false
  },

  /** 历史档案：按时间线，最新在上；区间特征显示起止日 */
  applyArchive(list) {
    const archive = (Array.isArray(list) ? list : [])
      .filter(a => a && a.text)
      .map((a, i) => ({
        date: a.date || '',
        endDate: a.endDate || '',
        dateText: fmtArcDate(a.date) + (a.endDate && a.endDate !== a.date ? ' – ' + fmtArcDate(a.endDate) : ''),
        text: a.text,
        key: (a.date || '') + '#' + i
      }))
      .reverse()
    this.setData({ archive, hasArchive: archive.length > 0 })
  },

  /** 条目生效态：off 长期停用；cool 暂避中；expired 一次性区间已过；on 正常 */
  applyItems(items, updatedAt) {
    const now = Date.now()
    const annotated = items.map(i => {
      const tst = timedState(i)
      const eff = i.on === false ? 'off'
        : (i.coolUntil && i.coolUntil > now ? 'cool'
          : (tst === 'expired' ? 'expired' : 'on'))
      let statusText = ''
      if (eff === 'cool') statusText = `暂避中 · ${fmtDay(i.coolUntil)}恢复`
      else if (tst === 'active') statusText = `进行中${i.to ? ' · ' + fmtArcDate(i.to) + '结束' : ''}`
      else if (tst === 'upcoming') statusText = `${fmtArcDate(i.from)}开始`
      else if (tst === 'pending') {
        const nf = nextFrom(i)
        statusText = `非当期${nf ? ' · 预计' + fmtArcDate(nf) + '起' : ''}`
      }
      else if (tst === 'expired') statusText = '已过 · 仅存档'
      return { ...i, eff, statusText, timeText: i.ts ? fmtTime(i.ts) : '' }
    })
    this.setData({
      items: annotated,
      hasAny: annotated.length > 0,
      onCount: annotated.filter(i => i.eff === 'on').length,
      coolCount: annotated.filter(i => i.eff === 'cool').length,
      updatedAtText: updatedAt ? fmtTime(updatedAt) : ''
    })
    this.persistLocal(annotated)
  },

  /** 注入串 = 正常条目 + [近期暂避] 段；区间/周期带状态标签，过期的跳过 */
  persistLocal(annotated) {
    if (this._loading) return  // 切 tab 时的初始化加载，不写回
    const plain = annotated.map(i => {
      const o = { text: i.text, on: i.on, coolUntil: i.coolUntil, src: i.src, ts: i.ts }
      if (i.from || i.to) {
        o.kind = i.kind
        o.from = i.from
        o.to = i.to
        o.cycleDays = i.cycleDays || 0
        o.durationDays = i.durationDays || 0
        o.updatedAt = i.updatedAt
      }
      return o
    })
    if (this.data.activePid) {
      // 写回这个人的独立画像，不影响其他人
      app.globalData.profileByPerson = {
        ...(app.globalData.profileByPerson || {}),
        [this.data.activePid]: { items: plain, updatedAt: Date.now() }
      }
      return
    }
    app.globalData.profileItems = plain
    const now = Date.now()
    const normal = plain
      .filter(i => i.on && !(i.coolUntil > now) && timedState(i) !== 'expired')
      .map(i => profileLine(i))
    const cool = plain.filter(i => i.on && i.coolUntil > now).map(i => i.text)
    app.globalData.profile = normal.concat(cool.length ? ['[近期暂避] ' + cool.join('；')] : []).join('\n')
    try { wx.setStorageSync('prefs_profile', app.globalData.profile) } catch { }
  },

  /** 点条目弹出状态操作单（按当前状态给不同选项） */
  tapItem(e) {
    const idx = e.currentTarget.dataset.idx
    const item = this.data.items[idx]
    if (!item) return
    let options, values
    if (item.eff === 'on') {
      options = ['今天先别推', '这周少推', '这个月少推', '长期停用', '查看详情']
      values = ['today', 'week', 'month', 'off', 'detail']
    } else if (item.eff === 'cool') {
      options = ['立即恢复', '改成长期停用', '查看详情']
      values = ['restore', 'off', 'detail']
    } else if (item.eff === 'expired') {
      options = ['重新记录 7 天', '长期停用', '查看详情']
      values = ['restore', 'off', 'detail']
    } else {
      options = ['恢复正常', '今天先别推', '查看详情']
      values = ['restore', 'today', 'detail']
    }
    wx.showActionSheet({
      itemList: options,
      success: res => {
        if (values[res.tapIndex] === 'detail') return this.showItemDetail(item)
        this.setItemState(idx, values[res.tapIndex])
      }
    })
  },

  /** 条目详情：完整内容 + 区间/周期 + 来源 + 时间 + 状态 */
  showItemDetail(item) {
    const lines = [item.text]
    if (item.from || item.to) {
      lines.push('区间：' + (item.from ? fmtArcDate(item.from) : '?') + (item.to ? ' – ' + fmtArcDate(item.to) : ''))
      if (item.cycleDays) lines.push(`周期：约 ${item.cycleDays} 天一次，每次约 ${item.durationDays || 1} 天`)
    }
    lines.push(
      '',
      '来源：' + (item.src || '未知'),
      '时间：' + (item.timeText || '未记录'),
      '状态：' + (item.eff === 'on' ? '生效中（会注入推荐）'
        : item.eff === 'cool' ? ('暂避中 · ' + fmtDay(item.coolUntil) + '自动恢复')
          : item.eff === 'expired' ? '区间已过（仅存档，不影响推荐）'
            : '已停用（不参与推荐）')
    )
    wx.showModal({
      title: '档案详情',
      content: lines.join('\n'),
      showCancel: false,
      confirmText: '关闭',
      confirmColor: '#e8734a'
    })
  },

  /** 历史档案某一天的全部内容 */
  showArchive(e) {
    const idx = e.currentTarget.dataset.idx
    const a = this.data.archive[idx]
    if (!a) return
    wx.showModal({
      title: a.dateText || '历史档案',
      content: a.text,
      showCancel: false,
      confirmText: '关闭',
      confirmColor: '#e8734a'
    })
  },

  setItemState(idx, action) {
    const now = Date.now()
    const endOfToday = new Date(); endOfToday.setHours(24, 0, 0, 0)
    const items = this.data.items.map((i, k) => {
      if (k !== idx) return i
      const base = { ...i, on: true, coolUntil: 0 }
      switch (action) {
        case 'today': return { ...base, coolUntil: endOfToday.getTime() }
        case 'week': return { ...base, coolUntil: now + 7 * 86400000 }
        case 'month': return { ...base, coolUntil: now + 30 * 86400000 }
        case 'off': return { ...base, on: false, coolUntil: 0 }
        default: {   // restore
          // 一次性区间已过：恢复视为重新记录一轮（今天起 7 天）
          if (timedState(i) === 'expired') {
            const from = cnDay(now)
            return { ...base, from, to: addDays(from, 6), updatedAt: now }
          }
          return base
        }
      }
    })
    this.applyItems(items, Date.now())
    app.savePrefs().then(() => {
      const t = { today: '今天先不推了', week: '这周少推', month: '这个月少推', off: '已停用', restore: '已恢复' }[action]
      wx.showToast({ title: t, icon: 'none' })
    }).catch(() => wx.showToast({ title: '已设置（本机）', icon: 'none' }))
  },

  /** 手动添加一条 */
  addItem() {
    wx.showModal({
      title: '添加档案条目',
      editable: true,
      placeholderText: '如：周末常给小孩做面食',
      confirmColor: '#e8734a',
      success: res => {
        if (!res.confirm) return
        const text = (res.content || '').trim()
        if (!text) return
        this.applyItems([...this.data.items, { text, on: true, coolUntil: 0, src: '手动添加', ts: Date.now() }], Date.now())
        app.savePrefs().then(() => wx.showToast({ title: '已添加', icon: 'success' }))
          .catch(() => wx.showToast({ title: '已添加（本机）', icon: 'none' }))
      }
    })
  },

  /** 增量总结：只处理未总结的会话，再与历史档案压缩（保留时间线） */
  async refreshFromChats() {
    if (this.data.refreshing) return
    if (wx.getStorageSync('mockMode') === true) {
      wx.showToast({ title: 'Mock 模式下不调用 LLM 总结', icon: 'none' })
      return
    }
    this.setData({ refreshing: true })
    try {
      const r = await api.call('chat', { action: 'summarizeProfile', mock: false })
      if (r && (r.error || r.tips)) {
        console.warn('[profile] summarizeProfile 失败:', r.error || r.tips)
        wx.showToast({ title: r.tips || '总结失败，请稍后再试', icon: 'none' })
        return
      }
      const cnt = (r && r.summarizedCount) || 0
      if (!cnt) {
        wx.showToast({ title: '没有未总结的新会话', icon: 'none' })
        return
      }
      if (r.profile) app.globalData.profile = r.profile
      if (r.profileByPerson && typeof r.profileByPerson === 'object') app.globalData.profileByPerson = r.profileByPerson
      app.globalData.profileArchive = Array.isArray(r.archive) ? r.archive : []
      app.globalData.profileUpdatedAt = r.profileUpdatedAt || Date.now()
      try { wx.setStorageSync('prefs_profile', app.globalData.profile) } catch { }
      try { wx.setStorageSync('prefs_archive', app.globalData.profileArchive) } catch { }
      if (Array.isArray(r.profileItems)) app.globalData.profileItems = r.profileItems
      this.loadBucket(this.data.activePid)
      this.applyArchive(app.globalData.profileArchive)
      wx.showToast({ title: `已总结 ${cnt} 段对话`, icon: 'success' })
    } catch (e) {
      console.warn('总结失败', e)
      wx.showToast({ title: '总结失败：' + ((e && (e.errMsg || e.message)) || e), icon: 'none' })
    } finally {
      this.setData({ refreshing: false })
    }
  }
})
