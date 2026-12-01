'use strict'
// wx-server-sdk 的本地替身：只提供云函数用到的 init/getWXContext/database/callFunction。

function createFakeSdk({ db, getOpenid, callFunction } = {}) {
  const ctx = {
    OPENID: '',
    APPID: 'test-appid',
    UNIONID: ''
  }
  const sdk = {
    DYNAMIC_CURRENT_ENV: 'test-env',
    init() { },
    getWXContext() {
      return {
        ...ctx,
        OPENID: typeof getOpenid === 'function' ? getOpenid() : ctx.OPENID
      }
    },
    database() {
      if (!db) throw new Error('fake-sdk: 未注入数据库')
      return db
    },
    async callFunction(args) {
      if (!callFunction) throw new Error('fake-sdk: 未注入 callFunction')
      return callFunction(args)
    }
  }
  return { sdk, ctx }
}

module.exports = { createFakeSdk }
