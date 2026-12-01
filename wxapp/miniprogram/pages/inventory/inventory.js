const app = getApp()

Page({
  data: {
    inventory: [],
    invInput: '',
    loaded: false
  },

  onLoad() {
    const fill = () => {
      this.setData({ inventory: (app.globalData.inventory || []).slice(), loaded: true })
    }
    fill()
    app.onPrefsReady(fill)
  },

  onShow() {
    if (this.data.loaded) {
      this.setData({ inventory: (app.globalData.inventory || []).slice() })
    }
  },

  onInvInput(e) {
    this.setData({ invInput: e.detail.value })
  },

  /** 改动即时静默落库 */
  addInventory() {
    const v = (this.data.invInput || '').trim().slice(0, 12)
    if (!v) return
    const inv = app.globalData.inventory || (app.globalData.inventory = [])
    if (!inv.includes(v)) {
      inv.push(v)
      this.setData({ inventory: inv.slice(), invInput: '' })
      app.savePrefs().catch(() => wx.showToast({ title: '同步失败，稍后重试', icon: 'none' }))
    } else {
      this.setData({ invInput: '' })
    }
  },

  removeInventory(e) {
    const t = e.currentTarget.dataset.t
    const inv = (app.globalData.inventory || []).filter(x => x !== t)
    app.globalData.inventory = inv
    this.setData({ inventory: inv.slice() })
    app.savePrefs().catch(() => wx.showToast({ title: '同步失败，稍后重试', icon: 'none' }))
  }
})
