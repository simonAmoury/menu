// 历史聊天列表：云端为主，本地镜像兜底合并（按会话 id 去重）
const api = require('../../api')

function fmt(ts) {
  const d = new Date(ts)
  const now = new Date()
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const sameDay = d.toDateString() === now.toDateString()
  if (sameDay) return '今天 ' + hm
  const yest = new Date(now.getTime() - 86400000)
  if (d.toDateString() === yest.toDateString()) return '昨天 ' + hm
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

Page({
  data: {
    sessions: [],
    loading: true,
    cloudOk: true   // 云端是否可用（false 时列表来自本地镜像）
  },

  onLoad() { this.load() },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  async load() {
    const local = this.loadLocal()
    let sessions = local
    let cloudOk = false
    try {
      const r = await api.call('chats', { action: 'list' })
      if (r && Array.isArray(r.sessions)) {
        cloudOk = true
        const cloudIds = new Set(r.sessions.map(s => s.id))
        sessions = r.sessions.concat(local.filter(s => !cloudIds.has(s.id)))
      } else if (r && r.error) {
        console.warn('chats list 失败', r.error)
      }
    } catch (e) {
      console.warn('chats 服务不可用，仅显示本地记录', e)
    }
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    sessions = sessions.map(s => ({ ...s, timeText: fmt(s.updatedAt || 0) }))
    this.setData({ sessions, loading: false, cloudOk })
    return Promise.resolve()
  },

  loadLocal() {
    try {
      const info = wx.getStorageInfoSync()
      return info.keys
        .filter(k => k.indexOf('chatlog:') === 0)
        .map(k => wx.getStorageSync(k))
        .filter(Boolean)
    } catch { return [] }
  },

  open(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: '/pages/historyDetail/historyDetail?id=' + encodeURIComponent(id) })
  },

  remove(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({
      title: '删除这段对话？',
      content: '删除后不可恢复',
      confirmColor: '#e8734a',
      success: res => {
        if (!res.confirm) return
        try { wx.removeStorageSync('chatlog:' + id) } catch {}
        api.call('chats', { action: 'delete', id })
          .catch(err => console.warn('云端删除失败', err))
        this.setData({ sessions: this.data.sessions.filter(s => s.id !== id) })
      }
    })
  }
})
