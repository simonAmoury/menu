const app = getApp()
const api = require('../../api')

Page({
  data: {
    family: null,
    joinCode: ''
  },

  onShow() {
    const fill = () => this.setData({ family: app.globalData.family || null })
    fill()
    app.onPrefsReady(fill)
  },

  /* ---------- 创建 / 加入 / 改名 / 复制邀请码 / 退出 ---------- */
  createFamily() {
    wx.showModal({
      title: '创建家庭',
      editable: true,
      placeholderText: '家庭名称，如：我们一家',
      confirmColor: '#e8734a',
      success: res => {
        if (!res.confirm) return
        const name = (res.content || '').trim() || '我的家庭'
        this.familyCall('familyCreate', { name }, '家庭已创建')
      }
    })
  },

  onJoinInput(e) { this.setData({ joinCode: e.detail.value }) },

  joinFamily() {
    const code = (this.data.joinCode || '').replace(/\D/g, '')
    if (code.length !== 6) {
      wx.showToast({ title: '请输入 6 位邀请码', icon: 'none' })
      return
    }
    this.familyCall('familyJoin', { code }, '已加入家庭')
  },

  renameFamily() {
    const f = this.data.family
    if (!f) return
    wx.showModal({
      title: '修改家庭名',
      editable: true,
      placeholderText: f.name || '家庭名称',
      confirmColor: '#e8734a',
      success: res => {
        if (!res.confirm) return
        const name = (res.content || '').trim()
        if (!name) return
        this.familyCall('familyRename', { name }, '已改名')
      }
    })
  },

  copyCode() {
    const f = this.data.family
    if (!f || !f.code) return
    wx.setClipboardData({ data: String(f.code) })
  },

  leaveFamily() {
    wx.showModal({
      title: '退出家庭？',
      content: '退出后将回到你自己的偏好设置，家庭共享的配置与对话记忆不再同步。',
      confirmColor: '#e8734a',
      success: res => {
        if (!res.confirm) return
        this.familyCall('familyLeave', {}, '已退出家庭')
      }
    })
  },

  async familyCall(action, extra, okText) {
    wx.showLoading({ title: '处理中…', mask: true })
    try {
      const r = await api.call('prefs', Object.assign({ action }, extra))
      wx.hideLoading()
      if (r && r.error) {
        console.warn('[family] 操作失败:', r.error)
        wx.showModal({ title: '操作失败', content: '请稍后再试', showCancel: false })
        return
      }
      // 家庭成员关系变了，偏好作用域也会变：重新拉取并清掉旧的本次同桌选择
      app.globalData.mealSelection = []
      await app.loadPrefs()
      this.setData({ family: app.globalData.family || null, joinCode: '' })
      const adopted = r && r.adoptedPersonal
      wx.showToast({ title: adopted ? okText + '，已同步你的偏好' : okText, icon: 'none' })
    } catch (e) {
      wx.hideLoading()
      console.warn('家庭操作失败', e)
      wx.showToast({ title: '操作失败，请重试', icon: 'none' })
    }
  }
})
