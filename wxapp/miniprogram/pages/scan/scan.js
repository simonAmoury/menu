// 扫购物小票：拍照 → OCR → LLM 提取食材 → 勾选确认 → 并入库存
const app = getApp()
const api = require('../../api')

Page({
  data: {
    state: 'idle',      // idle | ocr | extract | confirm
    rawText: '',
    candidates: [],     // [{t, on}]
    chosenCount: 0
  },

  chooseAndScan() {
    if (this.data.state === 'ocr' || this.data.state === 'extract') return
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: res => this.runScan(res.tempFiles[0].tempFilePath),
      fail: () => { }
    })
  },

  async runScan(filePath) {
    this.setData({ state: 'ocr', rawText: '', candidates: [], chosenCount: 0 })
    try {
      // 上传云存储（ocr 函数用完即删）
      const up = await new Promise((ok, no) =>
        wx.cloud.uploadFile({ cloudPath: `ocr/${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`, filePath, success: ok, fail: no }))
      const callWithTimeout = (name, data) =>
        new Promise((resolve, reject) =>
          wx.cloud.callFunction({ name, data, config: { timeout: 60000 }, success: res => resolve(res.result), fail: reject }))
      const tryOcr = async () => {
        for (let i = 0; i < 2; i++) {
          try {
            const r = await callWithTimeout('ocr', { fileID: up.fileID })
            if (!r || r.error) {
              // OCR 云函数可能刚部署还在冷启动，重试一次
              const errStr = String((r && (r.error || r.tips)) || '')
              if (i === 0 && /timeout|timed out|冷启动/i.test(errStr)) continue
              console.warn('[scan] OCR 失败:', errStr)
              wx.showModal({ title: '识别失败', content: '请稍后再试', showCancel: false, confirmColor: '#e8734a' })
              this.setData({ state: 'idle' })
              return null
            }
            return r
          } catch (e) {
            if (i === 0) continue
            throw e
          }
        }
        return null
      }
      const r = await tryOcr()
      if (!r) return
      this.setData({ rawText: r.text, state: 'extract' })
      const mock = wx.getStorageSync('mockMode') === true
      const ex = await api.call('chat', { action: 'extractIngredients', text: r.text, mock })
      const seen = new Set()
      const candidates = ((ex && ex.items) || [])
        .filter(t => { if (seen.has(t)) return false; seen.add(t); return true })
        .map(t => ({ t, on: true }))
      if (!candidates.length) {
        wx.showToast({ title: '没有从票里认出食材', icon: 'none' })
        this.setData({ state: 'idle' })
        return
      }
      this.setData({ state: 'confirm', candidates, chosenCount: candidates.length })
    } catch (e) {
      console.warn('扫描失败', e)
      wx.showToast({ title: '扫描失败：' + ((e && (e.errMsg || e.message)) || e), icon: 'none' })
      this.setData({ state: 'idle' })
    }
  },

  toggleC(e) {
    const idx = e.currentTarget.dataset.idx
    const candidates = this.data.candidates.map((c, k) => k === idx ? { ...c, on: !c.on } : c)
    this.setData({ candidates, chosenCount: candidates.filter(c => c.on).length })
  },

  confirmAdd() {
    const chosen = this.data.candidates.filter(c => c.on).map(c => c.t)
    if (!chosen.length) return
    const inv = app.globalData.inventory || (app.globalData.inventory = [])
    let added = 0
    for (const t of chosen) {
      if (!inv.includes(t) && inv.length < 60) { inv.push(t); added++ }
    }
    app.savePrefs()
      .then(() => {
        wx.showToast({ title: added ? `已添加 ${added} 项` : '全部已存在', icon: 'none' })
        setTimeout(() => wx.navigateBack(), 700)
      })
      .catch(() => {
        wx.showToast({ title: `已添加 ${added} 项（本机）`, icon: 'none' })
        setTimeout(() => wx.navigateBack(), 700)
      })
  },

  editC(e) {
    const idx = e.currentTarget.dataset.idx
    wx.showModal({
      title: '修改食材名',
      editable: true,
      placeholderText: this.data.candidates[idx].t,
      confirmColor: '#e8734a',
      success: res => {
        if (!res.confirm) return
        const v = (res.content || '').trim().slice(0, 12)
        if (!v) return
        const candidates = this.data.candidates.map((c, k) => k === idx ? { ...c, t: v, on: true } : c)
        this.setData({ candidates })
      }
    })
  }
})
