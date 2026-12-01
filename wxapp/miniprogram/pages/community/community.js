// 社区：今日厨榜（按菜名统计当天全站做菜人数与次数）
Page({
  data: {
    loading: true,
    error: '',
    range: 1,
    dayLabel: '',
    totalDishes: 0,
    totalCookers: 0,
    items: []
  },

  // 竞态保护：正在加载的请求 ID + 正在加载哪个 range
  _loadingId: 0,
  _loadingRange: 0,

  onShow() {
    // 正在加载中 → 等它回来就行，别并发再打一次
    if (this._loadingRange) return
    // 30 秒内且已有榜单数据时不重复请求；空榜或下拉刷新仍会重新拉
    if (this._loadedAt && Date.now() - this._loadedAt < 30000 && this.data.items.length) return
    this.load()
  },

  onPullDownRefresh() {
    this.load(true).then(() => wx.stopPullDownRefresh(), () => wx.stopPullDownRefresh())
  },

  switchRange(e) {
    const days = Number(e.currentTarget.dataset.days) || 1
    if (days === this.data.range && this.data.items.length && !this.data.loading) return
    // 正在加载同一个 range → 不用重复发
    if (this._loadingRange === days) return
    this.setData({ range: days }, () => this.load())
  },

  load(force) {
    const days = this.data.range
    // 正在加载这个 range 且不是强制刷新 → 跳过
    if (!force && this._loadingRange === days) return Promise.resolve()
    const id = ++this._loadingId
    this._loadingRange = days

    this.setData({ loading: true, error: '' })
    return wx.cloud.callFunction({ name: 'dishes', data: { action: 'leaderboard', days } })
      .then(async r => {
        // 期间发起了新的 load → 丢弃本次结果，避免覆盖
        if (id !== this._loadingId) return
        const d = (r && r.result) || {}
        if (d.error) throw new Error(d.error)
        let items = d.items || []

        // 并行补菜谱封面：精确命中菜名才有，没收录的就留空
        try {
          const names = items.slice(0, 30).map(i => i.name)
          const cr = await wx.cloud.callFunction({ name: 'recipes', data: { mode: 'covers', names } })
          // 封面补这期间又发起了新 load → 也丢弃
          if (id !== this._loadingId) return
          const covers = ((cr && cr.result) || {}).covers || {}
          items = items.map(i => ({ ...i, cover: covers[i.name] || '' }))
        } catch { /* 封面补不到就显示菜名本身 */ }

        // 记录成功加载时间，供 onShow 的 30 秒缓存判断使用
        this._loadedAt = Date.now()
        this.setData({
          loading: false,
          items,
          totalDishes: typeof d.totalDishes === 'number' ? d.totalDishes : items.length,
          totalCookers: d.totalCookers || 0,
          dayLabel: days > 1 ? this.fmtRange(d.from, d.day) : this.fmtDay(d.day)
        })
      })
      .catch(e => {
        if (id !== this._loadingId) return
        this.setData({ loading: false, error: '排行榜加载失败：' + (e.message || e) })
      })
      .then(() => {
        // 无论成败，清理 loading 标记（但只清自己的那一轮）
        if (this._loadingId === id) this._loadingRange = 0
      })
  },

  fmtDay(day) {
    if (!day) return ''
    const [y, m, d] = String(day).split('-')
    const dt = new Date(`${y}/${m}/${d}`)
    const week = '日一二三四五六'[dt.getDay()]
    return `${+m} 月 ${+d} 日 · 周${week}`
  },

  previewCover(e) {
    const cover = e.currentTarget.dataset.cover
    if (!cover) return
    // 合并榜单里所有已有封面的菜名，让预览页左右滑能看到其他上榜菜
    const urls = this.data.items.map(i => i.cover).filter(Boolean)
    wx.previewImage({ urls, current: cover })
  },

  fmtRange(from, to) {
    if (!from || !to) return ''
    const s = String(from).split('-')
    const e = String(to).split('-')
    return `${+s[1]} 月 ${+s[2]} 日 - ${+e[1]} 月 ${+e[2]} 日`
  },

  goRecommend() {
    wx.switchTab({ url: '/pages/index/index' })
  }
})
