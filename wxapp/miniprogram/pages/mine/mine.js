const app = getApp()
const api = require('../../api')

Page({
  data: {
    family: null,
    peopleCount: 0,
    invCount: 0,
    libCount: 0,
    profileCount: 0,
    loadingLib: false
  },

  onShow() {
    this.refresh()
    this.loadLibCount()
  },

  refresh() {
    const fill = () => {
      const g = app.globalData
      this.setData({
        family: g.family || null,
        peopleCount: (g.people || []).length,
        invCount: (g.inventory || []).length,
        profileCount: (g.profileItems || []).filter(x => x && x.on).length
      })
    }
    fill()
    app.onPrefsReady(fill)
  },

  /** 我的菜谱数量：云端反馈记录中采纳过的菜 */
  async loadLibCount() {
    if (this.data.loadingLib) return
    this.setData({ loadingLib: true })
    try {
      const r = await api.call('dishes', { action: 'list' })
      const n = ((r && r.items) || []).filter(x => (x.adoptCount || 0) > 0).length
      this.setData({ libCount: n })
    } catch { }
    this.setData({ loadingLib: false })
  },

  gotoFamily() {
    wx.navigateTo({ url: '/pages/family/family' })
  },
  gotoPrefs() {
    wx.navigateTo({ url: '/pages/prefs/prefs' })
  },
  gotoInventory() {
    wx.navigateTo({ url: '/pages/inventory/inventory' })
  },
  gotoScan() {
    wx.navigateTo({ url: '/pages/scan/scan' })
  },
  gotoRepertoire() {
    wx.navigateTo({ url: '/pages/repertoire/repertoire' })
  },
  gotoHistory() {
    wx.navigateTo({ url: '/pages/history/history' })
  },
  gotoProfile() {
    wx.navigateTo({ url: '/pages/profile/profile' })
  }
})
