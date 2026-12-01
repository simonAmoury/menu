// 云端配置
// 真实 AppID / 云环境 ID 写在同目录的 config.local.js（已加入 .gitignore，不入库），
// 此文件只保留结构与默认值，避免公开仓库泄露环境标识。
//   ENV_ID：全局云开发环境（数据库/云存储/云函数走这里）
//   CLOUDRUN_ENV_ID：云托管独立环境（可与 ENV_ID 不同；callContainer 走这里）
//   USE_CONTAINER：true 走云托管容器；false 走云函数（兜底）
//   SERVICE：云托管服务名
let local = {}
try { local = require('./config.local') || {} } catch (e) { local = {} }

module.exports = Object.assign({
  ENV_ID: '',              // 数据库/云存储/云函数
  CLOUDRUN_ENV_ID: '',    // callContainer 走这里，可与上面不同
  USE_CONTAINER: false,   // true 走云托管容器；false 走云函数兜底
  SERVICE: 'menu-api'
}, local)
