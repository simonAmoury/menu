// 复制本文件为 config.local.js，填入你自己的环境标识。
// config.local.js 已加入 .gitignore，不会被提交到公开仓库。
module.exports = {
  ENV_ID: '你的云开发环境ID',          // 数据库/云存储/云函数
  CLOUDRUN_ENV_ID: '你的云托管环境ID',  // callContainer 走这里，可与上面不同
  USE_CONTAINER: false,               // true 走云托管容器；false 走云函数兜底
  SERVICE: 'menu-api'                  // 云托管服务名
}
