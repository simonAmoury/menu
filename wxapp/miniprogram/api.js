// 云端调用统一入口：优先云托管容器（callContainer），USE_CONTAINER=false 时回落云函数
// 云托管与云函数的返回值结构一致（业务 JSON），包装层只负责「发请求 + 解包」
// callContainer 可配置独立环境（CLOUDRUN_ENV_ID），与全局 ENV_ID 解耦
const config = require('./config')

function call(name, data) {
  if (config.USE_CONTAINER) {
    const env = config.CLOUDRUN_ENV_ID || config.ENV_ID
    return wx.cloud.callContainer({
      config: { env },
      path: '/' + name,
      header: { 'X-WX-SERVICE': config.SERVICE },
      method: 'POST',
      data
    }).then(res => res.data)
  }
  return wx.cloud.callFunction({ name, data }).then(res => res.result)
}

// 计数类操作的防抖：同一 key 在 ms 内只放行一次，返回 false 表示已被拦截
// 用于「做这道菜 / 不爱吃 / 再做一次」这些会让云端计数 +1 的按钮，挡住连点
const lastAt = {}
function once(key, ms = 1500) {
  const now = Date.now()
  if (lastAt[key] && now - lastAt[key] < ms) return false
  lastAt[key] = now
  return true
}

module.exports = { call, once }
