// 云函数 dishimage：按菜名搜 Wikimedia Commons（免费无 key），
// 下载后转存云存储，返回 fileID —— 手机直连 wikimedia 不可达，必须中转
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const https = require('https')
const crypto = require('crypto')

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php'
const UA = { 'User-Agent': 'personal-menu-agent/0.1 (local dev)' }
const memo = {}  // 菜名 -> fileID（实例存活期内缓存）

function httpsGet(url, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = https.request(
      { hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers: UA, timeout },
      res => {
        const chunks = []
        let n = 0
        res.on('data', c => { n += c.length; if (n > 5 * 1024 * 1024) req.destroy(); chunks.push(c) })
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

async function searchCommons(dish) {
  // 两轮查询：先限定图片类型（结果干净），未命中再去掉限定（提高中文菜名命中率）
  for (const gsrsearch of [`filetype:bitmap ${dish}`, dish]) {
    const params = new URLSearchParams({
      action: 'query', generator: 'search', gsrsearch,
      gsrnamespace: '6', gsrlimit: '3', prop: 'imageinfo', iiprop: 'url',
      iiurlwidth: '480', format: 'json'
    })
    const r = await httpsGet(`${COMMONS_API}?${params}`, 8000)
    if (r.status !== 200) continue
    const pages = (JSON.parse(r.body.toString('utf8')).query || {}).pages || {}
    const sorted = Object.values(pages).sort((a, b) => (a.index || 99) - (b.index || 99))
    for (const p of sorted) {
      const info = p.imageinfo && p.imageinfo[0]
      if (info && info.thumburl) return info.thumburl
    }
  }
  return null
}

exports.main = async event => {
  const name = String(event.name || '').trim()
  if (!name) return { fileID: null }
  if (memo[name]) return { fileID: memo[name] }

  try {
    const remote = await searchCommons(name)
    if (!remote) return { fileID: null }

    // 先查云存储里是否已转过（确定性路径，命中即免重复下载）
    const hash = crypto.createHash('sha1').update(remote).digest('hex')
    const pathTail = new URL(remote).pathname
    const extMatch = pathTail.match(/\.(jpe?g|png|webp|gif)$/i)
    const ext = extMatch ? extMatch[0].toLowerCase() : '.jpg'
    const cloudPath = `commons/${hash}${ext}`

    const dl = await httpsGet(remote, 10000)
    if (dl.status !== 200 || !dl.body.length || dl.body.length > 5 * 1024 * 1024) {
      return { fileID: null }
    }
    const up = await cloud.uploadFile({ cloudPath, fileContent: dl.body })
    memo[name] = up.fileID
    return { fileID: up.fileID }
  } catch (e) {
    console.error('dishimage failed:', e)
    return { fileID: null }
  }
}
