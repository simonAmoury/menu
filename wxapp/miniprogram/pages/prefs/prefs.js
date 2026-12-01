const app = getApp()
const api = require('../../api')

// 常用忌口/偏好预设（弹层网格快捷点选），与网页版保持一致
const COMMON_TAGS = {
  avoid: ['香菜', '动物内脏', '辣', '葱', '姜', '蒜', '洋葱', '芹菜', '韭菜',
          '羊肉', '牛肉', '海鲜', '虾', '蟹', '鸡蛋', '牛奶', '豆制品', '菌菇',
          '花椒', '肥肉', '生冷食物'],
  prefer: ['偏清淡', '偏辣', '爱喝汤', '爱面食', '爱吃米饭', '偏甜', '少油',
           '少盐', '爱火锅', '爱烧烤', '重口味', '软糯', '爽脆', '低脂', '高蛋白']
}

let personSeq = 0
const newId = () => 'p' + Date.now().toString(36) + (personSeq++).toString(36)

Page({
  data: {
    people: [],                 // [{id,name,avoid,prefer,_on}]
    isAdmin: false,
    usage: [],                  // 管理员：各用户 LLM 用量
    sheet: { open: false, pid: '', kind: 'avoid' },
    sheetTags: [],              // [{t,on}] 弹层网格：常用+已选自定义
    sheetCustom: '',
    saving: false,
    saveTip: ''
  },

  onShow() {
    if (!app.globalData.prefsLoaded) {
      app.prefsReadyCallback = () => { app.prefsReadyCallback = null; this.refresh() }
    }
    this.refresh()
    // 身份就绪后更新（避免 whoami 未返回时永远显示"获取中"）
    app.onWhoami(g => {
      this.setData({ isAdmin: !!g.isAdmin })
      if (g.isAdmin) this.refreshUsage()
    })
  },

  refresh() {
    const sel = app.globalData.mealSelection
    this.setData({
      people: app.globalData.people.map(p => ({
        ...p,
        _on: sel.includes(p.id)
      }))
    })
  },

  /** 视图模型 -> 存储模型，写回 globalData（改动即时生效，save 只负责落盘） */
  commit() {
    app.globalData.people = this.data.people
      .map(({ id, name, avoid, prefer }) => ({ id, name, avoid: avoid || [], prefer: prefer || [] }))
  },

  /* ---------- 本次同桌 ---------- */
  toggleMeal(e) {
    app.toggleMeal(e.currentTarget.dataset.id)
    this.refresh()
  },

  /* ---------- 成员增删改名 ---------- */
  addPerson() {
    wx.showModal({
      title: '添加成员',
      editable: true,
      placeholderText: '成员名字，如：妈妈',
      confirmColor: '#e8734a',
      success: res => {
        if (!res.confirm) return
        const name = (res.content || '').trim()
        if (!name) return
        app.globalData.people.push({ id: newId(), name, avoid: [], prefer: [] })
        this.refresh()
      }
    })
  },

  rename(e) {
    const id = e.currentTarget.dataset.id
    const v = (e.detail.value || '').trim()
    const p = this.data.people.find(x => x.id === id)
    if (p && v) { p.name = v; this.commit() }
  },

  removePerson(e) {
    const id = e.currentTarget.dataset.id
    const p = this.data.people.find(x => x.id === id)
    wx.showModal({
      title: `删除「${p ? p.name : ''}」？`,
      content: ' TA 的忌口偏好设置会一并删除',
      confirmColor: '#e8734a',
      success: res => {
        if (!res.confirm) return
        app.globalData.people = app.globalData.people.filter(x => x.id !== id)
        app.globalData.mealSelection = app.globalData.mealSelection.filter(x => x !== id)
        this.refresh()
      }
    })
  },

  /* ---------- 标签：卡片上点一下即删 ---------- */
  removeTag(e) {
    const { id, kind, t } = e.currentTarget.dataset
    const p = this.data.people.find(x => x.id === id)
    if (!p) return
    p[kind] = p[kind].filter(x => x !== t)
    this.commit()
    this.refresh()
    if (this.data.sheet.open && this.data.sheet.pid === id) this.syncSheet(id, kind)
  },

  /* ---------- 底部弹层：网格点选 + 自定义 ---------- */
  openSheet(e) {
    const { id, kind } = e.currentTarget.dataset
    this.setData({ sheet: { open: true, pid: id, kind }, sheetCustom: '' })
    this.syncSheet(id, kind)
  },

  closeSheet() {
    this.setData({ 'sheet.open': false })
  },

  noop() { /* 弹层内容区阻止冒泡 */ },

  syncSheet(pid, kind) {
    const p = this.data.people.find(x => x.id === pid)
    const selected = p ? (p[kind] || []) : []
    const tags = [...COMMON_TAGS[kind]]
    // 已选的自定义标签也进网格，方便在面板里取消
    for (const t of selected) if (!tags.includes(t)) tags.push(t)
    this.setData({
      sheetTags: tags.map(t => ({ t, on: selected.includes(t) }))
    })
  },

  toggleSheetTag(e) {
    const t = e.currentTarget.dataset.t
    const { pid, kind } = this.data.sheet
    const p = this.data.people.find(x => x.id === pid)
    if (!p) return
    const arr = p[kind] || (p[kind] = [])
    if (arr.includes(t)) p[kind] = arr.filter(x => x !== t)
    else arr.push(t)
    this.commit()
    this.refresh()
    this.syncSheet(pid, kind)
  },

  onSheetCustom(e) { this.setData({ sheetCustom: e.detail.value }) },

  addCustomTag() {
    const v = this.data.sheetCustom.trim()
    if (!v) return
    const { pid, kind } = this.data.sheet
    const p = this.data.people.find(x => x.id === pid)
    if (!p) return
    const arr = p[kind] || (p[kind] = [])
    if (!arr.includes(v)) {
      arr.push(v)
      this.commit()
      this.refresh()
    }
    this.setData({ sheetCustom: '' })
    this.syncSheet(pid, kind)
  },

  /* ---------- 管理员：LLM 额度管理 ---------- */
  refreshUsage() {
    api.call('chat', { action: 'admin', op: 'list' })
      .then(r => {
        const items = (r && r.items) || []
        items.forEach(it => { it.short = it.openid.slice(0, 12) + '…' })
        this.setData({ usage: items })
      })
      .catch(e => console.warn('额度列表失败', e))
  },

  tapUsage(e) {
    const it = this.data.usage[e.currentTarget.dataset.idx]
    if (!it) return
    wx.showActionSheet({
      itemList: ['设置每日额度', '重置今日计数'],
      success: res => {
        if (res.tapIndex === 0) {
          wx.showModal({
            title: '每日额度（-1 为不限）',
            editable: true,
            placeholderText: String(it.limit),
            confirmColor: '#e8734a',
            success: m => {
              if (!m.confirm) return
              const v = parseInt(m.content, 10)
              if (isNaN(v)) { wx.showToast({ title: '请输入数字', icon: 'none' }); return }
              api.call('chat', { action: 'admin', op: 'set', openid: it.openid, limit: v })
                .then(r => {
                  if (r && r.ok) { wx.showToast({ title: '已设置', icon: 'success' }); this.refreshUsage() }
                  else { console.warn('[prefs] admin set 失败:', r && (r.error || r.tips)); wx.showToast({ title: '设置失败', icon: 'none' }) }
                })
                .catch(e => { console.warn('[prefs] admin set catch:', e && e.message); wx.showToast({ title: '设置失败', icon: 'none' }) })
            }
          })
        } else {
          api.call('chat', { action: 'admin', op: 'reset', openid: it.openid })
            .then(r => {
              if (r && r.ok) { wx.showToast({ title: '已重置', icon: 'success' }); this.refreshUsage() }
            })
        }
      }
    })
  },

  /* ---------- 保存 ---------- */
  async save() {
    if (this.data.saving) return
    this.setData({ saving: true, saveTip: '' })
    try {
      await app.savePrefs()
      this.setData({ saveTip: '已保存 ✓' })
    } catch (e) {
      console.error(e)
      const raw = String((e && (e.errMsg || e.message)) || e)
      const tip = raw.includes('Environment not found')
        ? '云环境不存在：检查 config.js 的 ENV_ID 是否与控制台环境 ID 完全一致'
        : raw.includes('FunctionName parameter could not be found') || raw.includes('-501000')
          ? '云函数未部署：右键 cloudfunctions/prefs → 上传并部署（或当前环境选错）'
          : raw.includes('-502005')
            ? '数据库集合不存在：更新并部署 prefs 云函数（自动建表）'
            : '云端保存失败（已存本机）'
      this.setData({ saveTip: tip })
    } finally {
      this.setData({ saving: false })
      setTimeout(() => this.setData({ saveTip: '' }), 2000)
    }
  }
})
