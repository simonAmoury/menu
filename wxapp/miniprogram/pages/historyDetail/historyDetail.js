// 历史对话详情：只读回放（云端优先，本地镜像兜底）
const api = require('../../api')

Page({
  data: { messages: [], loading: true, failed: false },

  onLoad(options) {
    this.id = decodeURIComponent(options.id || '')
    this.load()
  },

  async load() {
    if (!this.id) { this.setData({ loading: false, failed: true }); return }

    // 先试本地（快），再试云端
    let messages = null
    try { messages = (wx.getStorageSync('chatlog:' + this.id) || {}).messages || null } catch {}
    if (!messages) {
      try {
        const r = await api.call('chats', { action: 'get', id: this.id })
        if (r && r.messages) messages = r.messages
      } catch (e) { console.warn('云端读取失败', e) }
    }
    if (messages && messages.length) {
      this.setData({ messages, loading: false })
    } else {
      this.setData({ loading: false, failed: true })
    }
  },

  previewImg(e) {
    const url = e.currentTarget.dataset.url
    if (url) wx.previewImage({ urls: [url] })
  }
})
