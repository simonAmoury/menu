const { ENV_ID } = require('./config')
const api = require('./api')

App({
  globalData: {
    people: [],        // [{id, name, avoid:[], prefer:[]}]，从云数据库加载
    profile: '',       // 注入 LLM 的画像串（= profileItems 中启用条目逐行拼接）
    profileItems: [],  // [{text, on, src, ts}]：画像条目，可单独启停
    profileByPerson: {},// {personId: {items:[], updatedAt}}：按人的画像，互不混用
    profileArchive: [],// [{date:'YYYY-MM-DD', text, ts}]：带时间线的历史档案
    profileUpdatedAt: 0,
    inventory: [],     // 冰箱库存食材（字符串数组），推荐时注入并标注缺料
    openid: '',        // 当前用户 openid（管理员配置用）
    isAdmin: false,    // 是否小程序管理员（可管 LLM 额度）
    mealSelection: [], // 本次用餐人的 id，仅本机会话内有效
    familyId: '',      // 家庭 id（未加入家庭为空）
    family: null,      // 家庭信息：{name, code, isOwner, memberCount, members}
    prefsLoaded: false
  },

  onLaunch() {
    if (!wx.cloud) {
      console.error('微信基础库版本过低，不支持云开发（需 2.2.3+）')
      return
    }
    wx.cloud.init({ env: ENV_ID || undefined, traceUser: true })
    console.log('[cloud] init env =', ENV_ID || '(默认环境)')
    this.loadPrefs()
    this.cacheCovers()
    // 身份识别：管理员在偏好页可见额度管理卡片
    api.call('chat', { action: 'whoami' })
      .then(r => {
        this.globalData.openid = (r && r.openid) || ''
        this.globalData.isAdmin = !!(r && r.isAdmin)
      })
      .catch(() => { })
      .finally(() => {
        this._whoamiDone = true   // 失败也标记完成，页面显示"获取失败"而不是永远等待
        ;(this._whoamiCbs || []).forEach(f => { try { f(this.globalData) } catch { } })
        this._whoamiCbs = []
      })
  },

  /** 后台把 GitHub 图床封面转存到云存储（分批执行，完成一次后不再跑） */
  cacheCovers() {
    let state = null
    try { state = wx.getStorageSync('coverCacheState') } catch { }
    if (state && state.done) return
    const cursor = (state && state.cursor) || 0
    api.call('covercache', { cursor, limit: 8 })
      .then(r => {
        if (!r || typeof r.nextCursor !== 'number' || !r.total) return
        const done = r.nextCursor >= r.total
        try { wx.setStorageSync('coverCacheState', { cursor: r.nextCursor, done }) } catch { }
        if (!done) setTimeout(() => this.cacheCovers(), 800)
      })
      .catch(e => console.warn('[cover] 转存失败，下次启动继续', e))
  },

  /** 页面等身份就绪：已解析则立即回调，否则挂起（替代轮询） */
  onWhoami(cb) {
    if (this.globalData.openid || this._whoamiDone) { try { cb(this.globalData) } catch { } return }
    this._whoamiCbs = this._whoamiCbs || []
    this._whoamiCbs.push(cb)
  },

  toggleMeal(id) {
    const sel = this.globalData.mealSelection
    const i = sel.indexOf(id)
    if (i >= 0) sel.splice(i, 1)
    else sel.push(id)
  },

  /** 加载偏好：先读本机缓存（秒开），再异步拉云端覆盖；失败降级本机缓存 */
  async loadPrefs() {
    // 1. 先从本机缓存秒级恢复，页面无需等云端
    try {
      const cached = wx.getStorageSync('prefs_people')
      if (Array.isArray(cached) && cached.length) this.globalData.people = cached
      const inv = wx.getStorageSync('inventory')
      if (Array.isArray(inv)) this.globalData.inventory = inv
      const prof = wx.getStorageSync('prefs_profile')
      if (prof) this.globalData.profile = prof
      const arch = wx.getStorageSync('prefs_archive')
      if (Array.isArray(arch)) this.globalData.profileArchive = arch
    } catch { }
    this.globalData.prefsLoaded = true
    this.notifyPrefs()

    // 2. 异步拉云端最新数据覆盖
    try {
      const res = await api.call('prefs', { action: 'get' })
      this.globalData.familyId = (res && res.familyId) || ''
      this.globalData.family = (res && res.family) || null
      this.globalData.people = (res && res.people) || []
      this.globalData.profile = (res && res.profile) || ''
      this.globalData.profileUpdatedAt = (res && res.profileUpdatedAt) || 0
      this.globalData.profileItems = (res && Array.isArray(res.profileItems) && res.profileItems.length)
        ? res.profileItems
        : (this.globalData.profile
          ? this.globalData.profile.split(/\n/).filter(Boolean).map(t => ({ text: t, on: true, src: '早期总结', ts: 0 }))
          : [])
      this.globalData.inventory = (res && Array.isArray(res.inventory)) ? res.inventory : []
      this.globalData.profileByPerson = (res && res.profileByPerson && typeof res.profileByPerson === 'object')
        ? res.profileByPerson : {}
      this.globalData.profileArchive = (res && Array.isArray(res.profileArchive)) ? res.profileArchive : []
      // 云端拉取后刷新本机缓存
      try { wx.setStorageSync('prefs_people', this.globalData.people) } catch { }
      try { wx.setStorageSync('inventory', this.globalData.inventory) } catch { }
      if (this.globalData.profile) { try { wx.setStorageSync('prefs_profile', this.globalData.profile) } catch { } }
      try { wx.setStorageSync('prefs_archive', this.globalData.profileArchive) } catch { }
      // 通知页面刷新（人可能变了）
      this.globalData.prefsCloudLoaded = true
      this.notifyPrefs()
      this._prefsCbs = []
    } catch (e) {
      console.warn('云端偏好加载失败，用本机缓存', e)
      this.globalData.prefsCloudLoaded = true
      this._prefsCbs = []
    }
  },

  /** 偏好更新通知（缓存阶段与云端阶段各触发一次） */
  notifyPrefs() {
    if (this.prefsReadyCallback) { try { this.prefsReadyCallback() } catch { } }
    ;(this._prefsCbs || []).forEach(f => { try { f(this.globalData) } catch { } })
  },

  /** 页面等偏好就绪：已加载则立即回调；云端未回时登记一次二次回调 */
  onPrefsReady(cb) {
    if (this.globalData.prefsLoaded) { try { cb(this.globalData) } catch { } }
    if (this.globalData.prefsCloudLoaded) return
    this._prefsCbs = this._prefsCbs || []
    this._prefsCbs.push(cb)
  },

  /** 保存偏好：云端 + 本机缓存双写 */
  async savePrefs() {
    const people = this.globalData.people
    try { wx.setStorageSync('prefs_people', people) } catch { /* 忽略 */ }
    const res = await api.call('prefs', {
      action: 'save', people,
      profileItems: this.globalData.profileItems,
      profileByPerson: this.globalData.profileByPerson,
      inventory: this.globalData.inventory
    })
    if (!(res && res.ok)) {
      throw new Error((res && res.error) || '云端保存失败')
    }
  }
})
