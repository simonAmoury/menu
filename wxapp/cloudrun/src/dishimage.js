// dishimage：Commons 搜图 → 下载 → 转存云存储（云托管内经 @cloudbase/node-sdk 免密调用）
const https = require('https')
const crypto = require('crypto')

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php'
const UA = { 'User-Agent': 'personal-menu-agent/0.1 (cloudrun)' }
const memo = {}

// node-sdk 惰性加载：本地测试（无云环境）时不初始化，接口直接降级返回无图
let _sdkApp = null
function sdkApp() {
  if (_sdkApp) return _sdkApp
  const cloudbase = require('@cloudbase/node-sdk')
  _sdkApp = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV })
  return _sdkApp
}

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

module.exports = async body => {
  const name = String(body.name || '').trim()
  if (!name) return { fileID: null }
  if (memo[name]) return { fileID: memo[name] }

  try {
    const remote = await searchCommons(name)
    if (!remote) return { fileID: null }

    const hash = crypto.createHash('sha1').update(remote).digest('hex')
    const pathTail = new URL(remote).pathname
    const extMatch = pathTail.match(/\.(jpe?g|png|webp|gif)$/i)
    const ext = extMatch ? extMatch[0].toLowerCase() : '.jpg'
    const cloudPath = `commons/${hash}${ext}`

    const dl = await httpsGet(remote, 10000)
    if (dl.status !== 200 || !dl.body.length || dl.body.length > 5 * 1024 * 1024) {
      return { fileID: null }
    }
    const up = await sdkApp().uploadFile({ cloudPath, fileContent: dl.body })
    memo[name] = up.fileID
    return { fileID: up.fileID }
  } catch (e) {
    console.error('dishimage failed:', e.message || e)
    return { fileID: null }
  }
}
