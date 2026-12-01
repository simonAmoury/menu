// cloudbase 初始化共享模块：所有业务模块通过本模块获取 db / openapi / storage 实例
// 
// 跨环境场景：如果云托管部署在环境 A，但数据库在环境 B（同账号），设置环境变量
//   TCB_DB_ENV=env-B 的 envId 即可让 database() / openapi() 跨环境访问。
//   此时 openapi（微信云调用 OCR）仍走运行时默认凭证，数据库操作会连到 TCB_DB_ENV 指定的环境。
// 
// 本地开发（无云环境）时调用会降级返回 null，业务侧按需 catch 或判空
let _app = null
let _db = null
let _openapi = null
let _storage = null

/** 初始化 cloudbase app：env 优先 TCB_DB_ENV，没有用运行时当前环境 */
function app() {
  if (_app) return _app
  try {
    const cloudbase = require('@cloudbase/node-sdk')
    const targetEnv = process.env.TCB_DB_ENV || cloudbase.SYMBOL_CURRENT_ENV
    _app = cloudbase.init({ env: targetEnv })
    if (typeof targetEnv === 'string') {
      console.log('[cloud] 初始化 env =', targetEnv, '(DB/OpenAPI 操作目标)')
    } else {
      console.log('[cloud] 初始化 env = SYMBOL_CURRENT_ENV')
    }
  } catch (e) {
    console.warn('[cloud] SDK 初始化失败（本地开发无云环境时可忽略）:', e.message || e)
  }
  return _app
}

/** 云数据库实例 */
function db() {
  if (_db) return _db
  const a = app()
  if (a) _db = a.database()
  return _db
}

/** 微信云调用 openapi 实例（ocr.printedText 等） */
function openapi() {
  if (_openapi) return _openapi
  const a = app()
  if (a) _openapi = a.openapi()
  return _openapi
}

/** 云存储实例（downloadFile / uploadFile / deleteFile） */
function storage() {
  if (_storage) return _storage
  const a = app()
  if (a) _storage = a.uploadFile
  return _storage
}

module.exports = { app, db, openapi, storage }
