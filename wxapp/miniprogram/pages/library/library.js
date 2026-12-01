// 菜库：左侧大类导轨 + 右侧子分类与图文网格；卡片带"我的菜谱"标识与一键加入/移出
const api = require('../../api')

Page({
  data: {
    kw: '',
    groups: [],        // 大类 [{name, count}]
    leaves: [],        // 当前大类下的子分类
    activeGroup: '',
    activeCat: '',
    items: [],         // [{name, cat, cover, inLib}]
    total: 0,
    libCount: 0,       // 我的菜谱数量
    page: 0,
    loading: false,
    loadingMore: false,
    noMore: false,
    error: '',
    _searchTimer: 0
  },

  onLoad() {
    this.dishStats = wx.getStorageSync('dishstats') || {}
    this._cache = {}      // 浏览结果缓存：同一筛选条件秒开
    this._seq = 0         // 请求序号：丢弃过期响应，避免快速切换时的错乱
    // 先用上次首屏结果占位（3 天内有效），网络回来再覆盖，避免白屏等待
    const cached = wx.getStorageSync('lib_first_page')
    if (cached && Array.isArray(cached.items) && cached.items.length && Date.now() - (cached.ts || 0) < 3 * 86400000) {
      this.setData({
        items: cached.items.map(it => ({ ...it, inLib: this.inLib(it.name) })),
        total: cached.total || 0,
        libCount: this.libCount()
      })
    }
    // 分类与首屏并行拉取，不再等「我的菜谱」合并完成
    this.loadCats()
    this.fetchPage(true)
    // 我的菜谱合并放后台，回来后只刷新角标
    this.mergeLib().then(() => this.flushLibFlags())
  },

  /** 把「已在菜谱」状态刷到当前列表（不重拉数据） */
  flushLibFlags() {
    if (!this.data.items.length) return
    const patch = {}
    this.data.items.forEach((it, i) => {
      const v = this.inLib(it.name)
      if (it.inLib !== v) patch[`items[${i}].inLib`] = v
    })
    patch.libCount = this.libCount()
    this.setData(patch)
  },

  /** 我的菜谱集合：本地 + 云端合并（次数取大者） */
  async mergeLib() {
    try {
      const r = await api.call('dishes', { action: 'list' })
      for (const it of (r && r.items) || []) {
        const s = this.dishStats[it.name] || {}
        s.adoptCount = Math.max(s.adoptCount || 0, it.adoptCount || 0)
        s.rejectCount = Math.max(s.rejectCount || 0, it.rejectCount || 0)
        s.coolUntil = Math.max(s.coolUntil || 0, it.coolUntil || 0)
        s.lastAdoptAt = Math.max(s.lastAdoptAt || 0, it.lastAdoptAt || 0)
        this.dishStats[it.name] = s
      }
      try { wx.setStorageSync('dishstats', this.dishStats) } catch { }
    } catch (e) {
      console.warn('云端菜品统计不可用，仅本机数据', e)
    }
  },

  inLib(name) {
    const s = this.dishStats[name]
    return !!(s && (s.adoptCount || 0) > 0)
  },

  libCount() {
    return Object.keys(this.dishStats).filter(n => (this.dishStats[n].adoptCount || 0) > 0).length
  },

  async loadCats() {
    try {
      const r = await api.call('recipes', { mode: 'cats' })
      if (r && Array.isArray(r.groups)) this.setData({ groups: r.groups })
      if (r && Array.isArray(r.leaves)) {
        this._allLeaves = r.leaves
        this.applyLeaves()
      }
    } catch (e) {
      console.warn('分类加载失败', e)
    }
  },

  applyLeaves() {
    const g = this.data.activeGroup
    const leaves = g ? (this._allLeaves || []).filter(l => l.group === g) : []
    this.setData({ leaves })
  },

  async fetchPage(reset) {
    // 翻页时避免并发；重置（切分类/搜索）允许打断在途请求，由 seq 丢弃旧结果
    if (!reset && (this.data.loading || this.data.loadingMore)) return
    const page = reset ? 0 : this.data.page + 1
    if (!reset && this.data.noMore) return
    const key = [this.data.kw, this.data.activeGroup, this.data.activeCat, page].join('|')
    // 命中缓存：直接渲染，不发请求
    const hit = this._cache[key]
    if (hit) {
      this._seq++   // 让在途请求失效
      this.setData({
        items: reset ? hit.items : this.data.items.concat(hit.items),
        total: hit.total,
        libCount: this.libCount(),
        page,
        noMore: hit.items.length < 24,
        loading: false,
        loadingMore: false,
        error: ''
      })
      this.flushLibFlags()
      return
    }
    const seq = ++this._seq
    this.setData(reset ? { loading: true, error: '' } : { loadingMore: true })
    try {
      const r = await api.call('recipes', {
        mode: 'browse',
        kw: this.data.kw, group: this.data.activeGroup, cat: this.data.activeCat,
        page, size: 24
      })
      if (seq !== this._seq) return   // 已有更新的请求，丢弃本次结果
      const items = ((r && r.items) || []).map(it => ({ ...it, inLib: this.inLib(it.name) }))
      const total = (r && r.total) || 0
      this._cache[key] = { items, total }
      // 首屏（无搜索无筛选）落盘，下次进入直接出图
      if (key === '|||0') {
        try { wx.setStorageSync('lib_first_page', { ts: Date.now(), items, total }) } catch { }
      }
      // 缓存上限，避免长期占用内存
      const keys = Object.keys(this._cache)
      if (keys.length > 80) delete this._cache[keys[0]]
      this.setData({
        items: reset ? items : this.data.items.concat(items),
        total,
        libCount: this.libCount(),
        page,
        noMore: items.length < 24,
        loading: false,
        loadingMore: false
      })
    } catch (e) {
      if (seq !== this._seq) return
      console.warn('菜库加载失败', e)
      this.setData({ loading: false, loadingMore: false, error: (e && (e.errMsg || e.message)) || '网络异常' })
    }
  },

  onSearchInput(e) {
    const kw = e.detail.value
    if (kw === this.data.kw) return
    this.setData({ kw })
    clearTimeout(this._searchTimer)
    this._searchTimer = setTimeout(() => this.fetchPage(true), 300)
  },

  onSearchConfirm() { this.fetchPage(true) },

  tapGroup(e) {
    const g = e.currentTarget.dataset.name
    const activeGroup = this.data.activeGroup === g ? '' : g
    this.setData({ activeGroup, activeCat: '' })
    this.applyLeaves()
    this.fetchPage(true)
  },

  tapCat(e) {
    const c = e.currentTarget.dataset.name
    const activeCat = this.data.activeCat === c ? '' : c
    this.setData({ activeCat })
    this.fetchPage(true)
  },

  retry() { this.loadCats(); this.fetchPage(true) },

  loadMore() { this.fetchPage(false) },

  openDetail(e) {
    wx.navigateTo({ url: '/pages/dishDetail/dishDetail?name=' + encodeURIComponent(e.currentTarget.dataset.name) })
  },

  /** 加入/移出我的菜谱（卡片角标，不触发详情跳转） */
  toggleLib(e) {
    const name = e.currentTarget.dataset.name
    const idx = this.data.items.findIndex(i => i.name === name)
    if (idx < 0) return
    if (!this.inLib(name)) {
      const s = this.dishStats[name] || { adoptCount: 0, rejectCount: 0, coolUntil: 0, lastAdoptAt: 0 }
      s.adoptCount = (s.adoptCount || 0) + 1
      s.lastAdoptAt = Date.now()
      s.coolUntil = 0
      this.dishStats[name] = s
      this.persistStats()
      api.call('dishes', { action: 'feedback', name, kind: 'adopt' }).catch(() => { })
      this.setData({ [`items[${idx}].inLib`]: true, libCount: this.libCount() })
      wx.showToast({ title: '已加入我的菜谱', icon: 'none' })
    } else {
      wx.showActionSheet({
        itemList: ['从我的菜谱移除', '以后少推这道菜'],
        success: res => {
          if (res.tapIndex === 0) {
            delete this.dishStats[name]
            this.persistStats()
            api.call('dishes', { action: 'remove', name }).catch(() => { })
            this.setData({ [`items[${idx}].inLib`]: false, libCount: this.libCount() })
            wx.showToast({ title: '已移出', icon: 'none' })
          } else {
            const s = this.dishStats[name] || { adoptCount: 0, rejectCount: 0, coolUntil: 0 }
            s.rejectCount = (s.rejectCount || 0) + 1
            this.dishStats[name] = s
            this.persistStats()
            api.call('dishes', { action: 'feedback', name, kind: 'reject' }).catch(() => { })
            wx.showToast({ title: '以后会少推', icon: 'none' })
          }
        }
      })
    }
  },

  persistStats() {
    try { wx.setStorageSync('dishstats', this.dishStats) } catch { }
  },

  previewImg(e) {
    const url = e.currentTarget.dataset.url
    if (url) wx.previewImage({ urls: [url] })
  }
})
