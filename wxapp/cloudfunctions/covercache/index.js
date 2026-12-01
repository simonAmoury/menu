// 云函数 covercache：把 GitHub 上的成品图转存到云存储
// 小程序 image 无法稳定加载 raw.githubusercontent.com（域名白名单 + 国内网络），
// 转存后用 cloud:// fileID 展示；映射写入 covermap 集合供 recipes 查询。
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const https = require('https')
const crypto = require('crypto')
const covers = require('./covers.json')

const db = cloud.database()
const COL = 'covermap'

function httpsGet(url, timeout = 12000, redirects = 3) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout, headers: { 'User-Agent': 'Mozilla/5.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume()
        const next = new URL(res.headers.location, url).toString()
        return httpsGet(next, timeout, redirects - 1).then(resolve, reject)
      }
      const chunks = []
      let n = 0
      res.on('data', c => {
        n += c.length
        if (n > 6 * 1024 * 1024) { req.destroy(); return }
        chunks.push(c)
      })
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
  })
}

exports.main = async event => {
  const cursor = Math.max(0, parseInt(event.cursor) || 0)
  const limit = Math.min(20, Math.max(1, parseInt(event.limit) || 10))
  const batch = covers.slice(cursor, cursor + limit)
  const out = { total: covers.length, cursor, nextCursor: cursor + batch.length, done: 0, failed: 0, skipped: 0 }

  // 并发下载+上传：单张约 1s，串行会顶到云函数超时
  await Promise.all(batch.map(async item => {
    const hash = crypto.createHash('sha1').update(item.url).digest('hex')
    try {
      const exists = await db.collection(COL).doc(hash).get().catch(() => null)
      if (exists && exists.data && exists.data.fileID) { out.skipped++; return }
    } catch (e) { /* 集合不存在时继续 */ }

    try {
      const dl = await httpsGet(item.url)
      if (dl.status !== 200 || !dl.body.length) { out.failed++; return }
      const up = await cloud.uploadFile({
        cloudPath: `covers/${hash}.jpg`,
        fileContent: dl.body
      })
      const data = { name: item.name, url: item.url, fileID: up.fileID, at: Date.now() }
      await db.collection(COL).doc(hash).set({ data }).catch(async () => {
        // 集合可能尚未创建
        try { await db.createCollection(COL) } catch (e) {}
        await db.collection(COL).doc(hash).set({ data })
      })
      out.done++
    } catch (e) {
      out.failed++
      console.error('covercache failed:', item.name, e.message)
    }
  }))
  return out
}
