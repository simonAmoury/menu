// 菜品详情：本地菜谱库的图文做法（封面/食材/步骤图），未收录时给搜索直达
const api = require('../../api')

Page({
  data: {
    name: '',
    loading: true,
    found: false,       // 库里有图文做法
    recipe: null,       // {coverRemote, ingredients, steps, source}
    refName: '',        // 未精确命中时参考的近似菜
    fbText: '',         // 采纳统计
    joined: false       // 是否已在我的菜谱
  },

  onLoad(options) {
    this.name = decodeURIComponent(options.name || '')
    this.setData({ name: this.name })
    wx.setNavigationBarTitle({ title: this.name || '菜品详情' })
    this.load()
  },

  async load() {
    try {
      const r = await api.call('recipes', { name: this.name, mode: 'exact' })
      const rec = r && r.hit && r.recipe
      // 配料类只有成分、没有步骤，也算收录，否则配料详情永远打不开
      const hasContent = rec && (
        (rec.steps && rec.steps.length) ||
        (rec.ingredients && rec.ingredients.length) ||
        rec.note
      )
      if (hasContent) {
        const recipe = rec
        const notes = {
          source: '热量来自菜谱来源的预估值，仅供参考',
          ingredients: '按食材与用量估算，为整道菜谱总热量，仅供参考',
          category: '按菜式粗略估算，为整道菜谱总热量，仅供参考'
        }
        recipe.calorieNote = notes[recipe.caloriesOrigin] || '热量为估算值，仅供参考'
        this.setData({ found: true, recipe, loading: false })
        this.loadStats()
        return
      }
      // 未精确收录：试参考近似菜（只借图示意）
      const ref = await api.call('recipes', { name: this.name, mode: 'ref' })
      if (ref && ref.hit && ref.ref) {
        this.setData({ found: false, refName: ref.ref.name, loading: false })
        return
      }
      this.setData({ found: false, loading: false })
    } catch (e) {
      console.warn('菜品详情加载失败', e)
      this.setData({ loading: false })
    }
  },

  async loadStats() {
    try {
      const r = await api.call('dishes', { action: 'list' })
      const it = ((r && r.items) || []).find(x => x.name === this.name)
      if (it && it.adoptCount) {
        this.setData({
          joined: true,
          fbText: `做过 ${it.adoptCount} 次${it.lastAdoptAt ? ' · 最近 ' + this.fmtDay(it.lastAdoptAt) : ''}`
        })
      }
    } catch { }
  },

  /** 加入我的菜谱（采纳一次，入库后可在「菜谱」tab 查看） */
  joinRepertoire() {
    if (this.data.joined) {
      wx.showToast({ title: '已在你的菜谱中', icon: 'none' })
      return
    }
    const name = this.name
    // 计数类操作防抖：1.5 秒内同一道菜只记一次，挡住连点
    if (!api.once(`fb:${name}:adopt`, 1500)) return
    const stats = wx.getStorageSync('dishstats') || {}
    const s = stats[name] || {}
    s.adoptCount = (s.adoptCount || 0) + 1
    s.lastAdoptAt = Date.now()
    s.coolUntil = 0
    stats[name] = s
    try { wx.setStorageSync('dishstats', stats) } catch { }

    this.setData({
      joined: true,
      fbText: `做过 ${s.adoptCount} 次 · 最近 ${this.fmtDay(s.lastAdoptAt)}`
    })
    wx.showToast({ title: '已加入我的菜谱', icon: 'success' })
    api.call('dishes', { action: 'feedback', name, kind: 'adopt' })
      .catch(e => console.warn('加入菜谱同步失败', e))
  },

  fmtDay(ts) {
    const d = new Date(ts)
    return `${d.getMonth() + 1}月${d.getDate()}日`
  },

  previewImg(e) {
    const url = e.currentTarget.dataset.url
    if (url) wx.previewImage({ urls: [url] })
  },

  /** 库里未收录时：跳外部搜索 */
  openSearch(e) {
    const url = e.currentTarget.dataset.url
    if (url) wx.setClipboardData({ data: url, success: () => wx.showToast({ title: '链接已复制，浏览器打开', icon: 'none' }) })
  }
})
