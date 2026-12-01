'use strict'
// 云函数加载器：用 Module._load 钩子把 wx-server-sdk / https / fs 换成替身。
// chat/index.js 在模块顶层就 require('wx-server-sdk') 并读取 llm-config.json，
// 所以必须「先挂钩子、再 require、最后还原」，并且清掉 require 缓存以便每个用例拿到独立实例。

const Module = require('module')
const realFs = require('fs')
const path = require('path')
const { createFakeDb } = require('./fake-db')
const { createFakeSdk } = require('./fake-sdk')
const { createFakeHttps } = require('./fake-https')

function fsWithConfig(cfg) {
  return new Proxy(realFs, {
    get(target, prop, receiver) {
      if (prop === 'readFileSync') {
        return function (file, ...rest) {
          if (cfg && String(file).endsWith('llm-config.json')) return JSON.stringify(cfg)
          return target.readFileSync(file, ...rest)
        }
      }
      return Reflect.get(target, prop, receiver)
    }
  })
}

/**
 * @param {string} fnFile 绝对路径（如 wxapp/cloudfunctions/chat/index.js）
 * @param {{sdk?:object, https?:object, cfg?:object}} opts
 */
function loadCloudFunction(fnFile, opts = {}) {
  const { sdk, https, cfg } = opts
  const origLoad = Module._load
  const fsProxy = cfg ? fsWithConfig(cfg) : realFs

  Module._load = function (request, parent, isMain) {
    if (request === 'wx-server-sdk') {
      if (!sdk) throw new Error('测试未注入 wx-server-sdk 替身')
      return sdk
    }
    if (request === 'https' && https) return https
    if (request === 'fs') return fsProxy
    return origLoad.call(this, request, parent, isMain)
  }

  try {
    const resolved = require.resolve(fnFile)
    delete require.cache[resolved]
    return require(resolved)
  } finally {
    Module._load = origLoad
  }
}

/** 北京时间当天 YYYY-MM-DD（与 chat 云函数 nowCN().slice(0,10) 口径一致） */
function todayCN() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function fnsDir(name) {
  return path.join(__dirname, '..', '..', 'cloudfunctions', name, 'index.js')
}

/** 静音云函数里的 console.log/warn（按文件串行执行，结束前还原） */
function silenceConsole() {
  const orig = { log: console.log, warn: console.warn, error: console.error }
  console.log = () => { }
  console.warn = () => { }
  console.error = () => { }
  return () => Object.assign(console, orig)
}

/**
 * 装配一个可测试的 chat 云函数实例。
 * @param {{cfg?:object, db?:object, getOpenid?:()=>string, callFunction?:Function, net?:object}} opts
 */
function loadChat(opts = {}) {
  const fake = createFakeDb(opts.seed)
  const db = opts.db || fake.db
  const net = opts.net || createFakeHttps()
  const { sdk } = createFakeSdk({ db, getOpenid: opts.getOpenid, callFunction: opts.callFunction })
  const fn = loadCloudFunction(fnsDir('chat'), {
    sdk,
    https: net.https,
    // 默认配置：必须显式打开真实 LLM 分支，测试里全部走 https 替身
    cfg: Object.assign({
      MOCK: false,
      API_KEY: 'test-key',
      MODEL: 'deepseek-v4.1-flash',
      MAX_TOKENS: 8192,
      GUARD_MAX_TOKENS: 512,
      GUARD_TIMEOUT_MS: 15000,
      TIMEOUT_MS: 55000,
      ADMIN_OPENIDS: [],
      DEFAULT_DAILY_LIMIT: -1,
      TEMPERATURE: 1.05,
      TOP_P: 0.98,
      PRESENCE_PENALTY: 0.6,
      FREQUENCY_PENALTY: 0.3
    }, opts.cfg)
  })
  return { fn, net, fakeDb: fake }
}

/** 装配 recipes 云函数（读真实数据包，只换掉 wx-server-sdk） */
function loadRecipes(opts = {}) {
  const fake = createFakeDb(opts.seed)
  const db = opts.db || fake.db
  const { sdk } = createFakeSdk({ db, callFunction: opts.callFunction })
  const fn = loadCloudFunction(fnsDir('recipes'), { sdk })
  return { fn, fakeDb: fake }
}

/** 装配 dishes 云函数（厨榜写入与聚合） */
function loadDishes(opts = {}) {
  const fake = createFakeDb(opts.seed)
  const db = opts.db || fake.db
  const { sdk } = createFakeSdk({ db, getOpenid: opts.getOpenid })
  const fn = loadCloudFunction(fnsDir('dishes'), { sdk })
  return { fn, fakeDb: fake }
}

module.exports = {
  loadCloudFunction, loadChat, loadRecipes, loadDishes, todayCN, fnsDir, silenceConsole
}
