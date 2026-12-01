// 云函数 ocr：购物小票/订单图片 → 文字
// 只用腾讯云 OCR GeneralBasicOCR（无额度焦虑，每月 1000 次免费，超出 0.003 元/次）
// 凭证：云函数环境变量 TENCENT_SECRET_ID / TENCENT_SECRET_KEY（或 ocr-config.json）
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const fs = require('fs')
const path = require('path')

function loadCfg() {
  const base = {
    SecretId: process.env.TENCENT_SECRET_ID || '',
    SecretKey: process.env.TENCENT_SECRET_KEY || '',
    Region: 'ap-guangzhou'
  }
  try {
    return Object.assign(base, JSON.parse(fs.readFileSync(path.join(__dirname, 'ocr-config.json'), 'utf8')))
  } catch { return base }
}

/** 腾讯云 OCR —— 延迟 require 避免冷启动加载几 MB SDK */
async function ocrByTencent(fileID) {
  const cfg = loadCfg()
  if (!cfg.SecretId || !cfg.SecretKey) {
    throw new Error('未配置腾讯云 OCR 密钥：请在云函数环境变量里设置 TENCENT_SECRET_ID / TENCENT_SECRET_KEY，或在 ocr-config.json 中写入')
  }
  const tencentcloud = require('tencentcloud-sdk-nodejs-ocr')
  const client = new tencentcloud.ocr.v20181119.Client({
    credential: { secretId: cfg.SecretId, secretKey: cfg.SecretKey },
    region: cfg.Region,
    profile: { httpProfile: { endpoint: 'ocr.tencentcloudapi.com' } }
  })
  const dl = await cloud.downloadFile({ fileID })
  const res = await client.GeneralBasicOCR({ ImageBase64: dl.fileContent.toString('base64') })
  const items = res.TextDetections || []
  if (!items.length) throw new Error('OCR 未识别出文字，请拍清楚一点')
  return items.map(d => d.DetectedText).join('\n')
}

exports.main = async event => {
  const fileID = String(event.fileID || '')
  if (!fileID) return { error: '缺少 fileID' }
  try {
    const text = await ocrByTencent(fileID)
    return { text }
  } catch (e) {
    const msg = e.message || String(e)
    return { error: 'OCR 失败：' + msg }
  } finally {
    try { await cloud.deleteFile({ fileList: [fileID] }) } catch { }
  }
}
