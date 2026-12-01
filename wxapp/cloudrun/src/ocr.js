// ocr：购物小票/订单图片 → 文字
// 只使用微信云调用 openapi.ocr.printedText（无第三方密钥），文件操作走 cloudbase node-sdk
const { app: cloudApp } = require('./lib/cloud')

module.exports = async (body, openid) => {
  const fileID = String(body.fileID || '')
  if (!fileID) return { error: '缺少 fileID' }

  let text = ''
  try {
    const app = cloudApp()
    if (!app) return { error: '云环境未初始化，OCR 不可用（需部署到云托管）' }

    // 微信云调用 openapi.ocr.printedText
    const r = await app.callWxOpenApi({
      apiName: 'ocr.printedText',
      requestData: { type: 'fileID', fileID }
    })
    // 返回结构：{ result: { items: [{text, pos}, ...], angle, ... } }
    const items = (r && r.result && r.result.items) || []
    if (!items.length) return { error: 'OCR 未识别出文字，请拍清楚一点' }
    text = items.map(it => it.text || it.DetectedText || '').filter(Boolean).join('\n')
    if (!text.trim()) return { error: 'OCR 未识别出文字，请拍清楚一点' }
  } catch (e) {
    const msg = e.message || String(e)
    console.error('[ocr] 失败:', msg)
    // 本地开发无云环境时返回空结果而非报错，方便联调
    return { error: 'OCR 失败：' + msg }
  } finally {
    // 识别完即删云存储里的临时图片
    try {
      const app = cloudApp()
      if (app) await app.deleteFile({ fileList: [fileID] })
    } catch { }
  }

  return { text }
}
