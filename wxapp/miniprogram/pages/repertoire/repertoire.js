// 我的菜谱：采纳过的菜，按做过次数倒序；可移除记录
const app = getApp()
const api = require('../../api')

function fmtDay(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  return `${d.getMonth() + 1}月${d.getDate()}日`
}

/** 统计文案：做过次数 / 最近一次 / 暂避 / 拒绝 */
function metaText(s) {
  let meta = `做过 ${s.adoptCount || 0} 次`
  if (s.lastAdoptAt) meta += ` · 最近 ${fmtDay(s.lastAdoptAt)}`
  if (s.coolUntil > Date.now()) meta += ' · 暂避中'
  if (s.rejectCount) meta += ` · 拒绝${s.rejectCount}次`
  return meta
}

Page({
  data: {
    items: [],      // [{name, adoptCount, lastAdoptAt, meta, cover}]
    loading: true
  },

  onShow() { this.load() },

  async load() {
    this.setData({ loading: true })
    // 本地即时渲染 + 云端合并（次数取大者）
    const stats = wx.getStorageSync('dishstats') || {}
    try {
      const r = await api.call('dishes', { action: 'list' })
      for (const it of (r && r.items) || []) {
        const s = stats[it.name] || {}
        s.adoptCount = Math.max(s.adoptCount || 0, it.adoptCount || 0)
        s.rejectCount = Math.max(s.rejectCount || 0, it.rejectCount || 0)
        s.coolUntil = Math.max(s.coolUntil || 0, it.coolUntil || 0)
        s.lastAdoptAt = Math.max(s.lastAdoptAt || 0, it.lastAdoptAt || 0)
        stats[it.name] = s
      }
      try { wx.setStorageSync('dishstats', stats) } catch { }
    } catch (e) {
      console.warn('云端菜品统计不可用，仅本机数据', e)
    }
    const items = Object.keys(stats)
      .filter(n => (stats[n].adoptCount || 0) > 0)
      .map(n => {
        const s = stats[n]
        return {
          name: n,
          adoptCount: s.adoptCount,
          lastAdoptAt: s.lastAdoptAt || 0,
          meta: metaText(s)
        }
      })
      .sort((a, b) => (b.adoptCount - a.adoptCount) || (b.lastAdoptAt - a.lastAdoptAt))
    this.setData({ items, loading: false })
    this.loadCovers(items)
  },

  /** 批量取封面：一次云调用拿回所有菜名的库内封面 */
  async loadCovers(items) {
    const names = items.map(i => i.name)
    if (!names.length) return
    try {
      const r = await api.call('recipes', { mode: 'covers', names })
      const covers = (r && r.covers) || {}
      const patch = {}
      items.forEach((it, idx) => {
        if (covers[it.name]) patch[`items[${idx}].cover`] = covers[it.name]
      })
      if (Object.keys(patch).length) this.setData(patch)
    } catch (e) {
      console.warn('封面批量获取失败', e)
    }
  },

  previewImg(e) {
    const url = e.currentTarget.dataset.url
    if (url) wx.previewImage({ urls: [url] })
  },

  /** 点击进入图文详情 */
  openDetail(e) {
    const name = e.currentTarget.dataset.name
    wx.navigateTo({ url: '/pages/dishDetail/dishDetail?name=' + encodeURIComponent(name) })
  },

  /** 点「移除」：二次确认后剔除 */
  removeItem(e) {
    const name = e.currentTarget.dataset.name
    wx.showModal({
      title: '从我的菜谱移除',
      content: `「${name}」将不再出现在我的菜谱里。`,
      confirmText: '移除',
      confirmColor: '#d9534f',
      success: res => {
        if (!res.confirm) return
        this.doRemove(name)
        wx.showToast({ title: '已移除', icon: 'none' })
      }
    })
  },

  doRemove(name) {
    const stats = wx.getStorageSync('dishstats') || {}
    delete stats[name]
    try { wx.setStorageSync('dishstats', stats) } catch { }
    api.call('dishes', { action: 'remove', name }).catch(() => { })
    this.load()
  },

  /** 又做了一次：次数 +1，更新最近时间并解除暂避 */
  cookAgain(e) {
    const name = e.currentTarget.dataset.name
    if (!api.once(`fb:${name}:adopt`, 1500)) return
    const stats = wx.getStorageSync('dishstats') || {}
    const s = stats[name] || { adoptCount: 0, rejectCount: 0, coolUntil: 0, lastAdoptAt: 0 }
    s.adoptCount = (s.adoptCount || 0) + 1
    s.lastAdoptAt = Date.now()
    s.coolUntil = 0
    stats[name] = s
    try { wx.setStorageSync('dishstats', stats) } catch { }
    this.patch(name, s)
    wx.showToast({ title: `「${name}」做过 ${s.adoptCount} 次`, icon: 'none' })
    // 云端累加（跨设备/家庭共享一致）
    api.call('dishes', { action: 'feedback', name, kind: 'adopt' })
      .then(r => {
        if (r && r.ok && typeof r.adoptCount === 'number') {
          const merged = Object.assign({}, s, {
            adoptCount: r.adoptCount,
            rejectCount: r.rejectCount || 0,
            coolUntil: r.coolUntil || 0,
            lastAdoptAt: r.lastAdoptAt || s.lastAdoptAt
          })
          const st = wx.getStorageSync('dishstats') || {}
          st[name] = merged
          try { wx.setStorageSync('dishstats', st) } catch { }
          this.patch(name, merged)
        }
      }).catch(() => { })
  },

  /* 行内就地刷新，避免整页重排 */
  patch(name, s) {
    const idx = this.data.items.findIndex(it => it.name === name)
    if (idx < 0) return
    this.setData({
      [`items[${idx}].adoptCount`]: s.adoptCount,
      [`items[${idx}].lastAdoptAt`]: s.lastAdoptAt || 0,
      [`items[${idx}].meta`]: metaText(s)
    })
  },

  /** 长按：移除记录 / 降低推荐 */
  tapItem(e) {
    const name = e.currentTarget.dataset.name
    wx.showActionSheet({
      itemList: ['从我的菜谱移除', '以后少推这道菜'],
      success: async res => {
        if (res.tapIndex === 0) {
          this.doRemove(name)
        } else {
          if (!api.once(`fb:${name}:reject`, 1500)) return
          const stats = wx.getStorageSync('dishstats') || {}
          const s = stats[name] || {}
          s.rejectCount = (s.rejectCount || 0) + 1
          stats[name] = s
          try { wx.setStorageSync('dishstats', stats) } catch { }
          api.call('dishes', { action: 'feedback', name, kind: 'reject' }).catch(() => { })
          wx.showToast({ title: '以后会少推', icon: 'none' })
          this.load()
        }
      }
    })
  }
})
