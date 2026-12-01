'use strict'
// 小程序页面加载器：用假的 Page / getApp / wx 捕获 Page({...}) 配置。
// 不启动小程序运行时，只测页面里的纯选择/计算逻辑（planCounts、弹层、chips）。

function makePageConfig(captured, app) {
  const inst = Object.assign({}, captured)
  inst.data = JSON.parse(JSON.stringify(captured.data || {}))
  inst.setData = function (patch, cb) {
    for (const [k, v] of Object.entries(patch || {})) {
      if (/[.[]/.test(k)) {
        // messages[0].x 这类路径：仅在测试选择逻辑时用不到，简单实现避免静默出错
        const parts = k.replace(/\[(\d+)\]/g, '.$1').split('.')
        let cur = this.data
        for (let i = 0; i < parts.length - 1; i++) {
          if (cur[parts[i]] === undefined) cur[parts[i]] = {}
          cur = cur[parts[i]]
        }
        cur[parts[parts.length - 1]] = v
      } else {
        this.data[k] = v
      }
    }
    if (typeof cb === 'function') cb()
  }
  inst._app = app
  return inst
}

function loadPage(pageFile, { app, wxStub } = {}) {
  const g = global
  const orig = { Page: g.Page, getApp: g.getApp, wx: g.wx }
  let captured = null
  g.Page = cfg => { captured = cfg }
  g.getApp = () => app
  if (wxStub) g.wx = wxStub
  try {
    const resolved = require.resolve(pageFile)
    delete require.cache[resolved]
    require(resolved)
  } finally {
    if (orig.Page === undefined) delete g.Page; else g.Page = orig.Page
    if (orig.getApp === undefined) delete g.getApp; else g.getApp = orig.getApp
    if (orig.wx === undefined) delete g.wx; else g.wx = orig.wx
  }
  if (!captured) throw new Error('页面没有调用 Page()：' + pageFile)
  return makePageConfig(captured, app)
}

function createAppStub(people = []) {
  return {
    globalData: {
      people,
      mealSelection: [],
      inventory: [],
      familyId: '',
      prefsLoaded: true,
      profile: ''
    },
    toggleMeal(id) {
      const sel = this.globalData.mealSelection
      const i = sel.indexOf(id)
      if (i >= 0) sel.splice(i, 1)
      else sel.push(id)
    },
    onPrefsReady(cb) { cb && cb(this.globalData) }
  }
}

const wxStub = {
  getStorageSync: () => undefined,
  setStorageSync: () => { },
  removeStorageSync: () => { },
  showToast: () => { },
  showModal: () => { },
  showActionSheet: () => { },
  getStorageInfoSync: () => ({ keys: [] })
}

module.exports = { loadPage, createAppStub, wxStub }
