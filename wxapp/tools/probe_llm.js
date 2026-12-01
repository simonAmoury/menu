// 诊断脚本：用与 chat 云函数完全相同的请求探测 LLM 真实返回结构
// 用法：node wxapp/tools/probe_llm.js  [仅本地诊断用，不会上传云端]
const fs = require('fs')
const path = require('path')
const https = require('https')

// 读项目根 .env（web 端同款 key）
const env = {}
for (const line of fs.readFileSync(path.join(__dirname, '..', '..', '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z_]+)\s*=\s*(.*)$/)
  if (m) env[m[1]] = m[2].trim()
}
const BASE = (env.LLM_BASE_URL || '').replace(/\/+$/, '')
const KEY = env.LLM_API_KEY || ''
const MODEL = env.LLM_MODEL || 'deepseek-v4.1-flash'
if (!BASE || !KEY) { console.error('缺 LLM_BASE_URL / LLM_API_KEY'); process.exit(1) }

const SYSTEM = `你是一位贴心的家常菜推荐助手。根据用餐人的忌口和口味偏好，推荐 2-4 道今晚可以做的菜。

本次用餐人：未指定

要求：
1. 推荐家常可做的菜，步骤按家庭灶台写
2. 每道菜给出食材清单和用量（默认 2 人份并标注），步骤 4-8 步
3. 只讨论饮食菜谱相关话题，其他话题礼貌拒答

只输出如下格式的 JSON，不要任何其他文字、不要 markdown 代码块：
{"intro":"一两句总览","dishes":[{"name":"菜名","reason":"为什么推荐","ingredients":[{"name":"食材","amount":"用量"}],"steps":["步骤1","步骤2"]}]}`

const body = JSON.stringify({
  model: MODEL,
  messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: '今晚吃什么' }],
  max_tokens: 4096,
  stream: false
})

const t0 = Date.now()
const req = https.request(BASE.replace(/^https:\/\//, '').split('/')[0] ?
  { hostname: new URL(BASE).hostname, path: new URL(BASE).pathname + '/chat/completions', method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY, 'Content-Length': Buffer.byteLength(body) }, timeout: 60000 } : {},
  res => {
    const chunks = []
    res.on('data', c => chunks.push(c))
    res.on('end', () => {
      const cost = ((Date.now() - t0) / 1000).toFixed(1)
      const raw = Buffer.concat(chunks).toString('utf8')
      console.log(`HTTP ${res.statusCode}  耗时 ${cost}s  长度 ${raw.length}`)
      try {
        const data = JSON.parse(raw)
        const ch = data.choices && data.choices[0]
        console.log('finish_reason:', ch && ch.finish_reason)
        console.log('usage:', JSON.stringify(data.usage || {}))
        const msg = (ch && ch.message) || {}
        console.log('message keys:', Object.keys(msg).join(', '))
        const c = msg.content || ''
        console.log('content 长度:', c.length)
        console.log('content 前300:', JSON.stringify(c.slice(0, 300)))
        console.log('content 后200:', JSON.stringify(c.slice(-200)))
        if (msg.reasoning_content) {
          console.log('reasoning_content 长度:', msg.reasoning_content.length)
          console.log('reasoning 前200:', JSON.stringify(msg.reasoning_content.slice(0, 200)))
        }
        // 用云函数同款 parseDishes 逻辑试解析
        const s0 = c.replace(/```(json)?/g, '').trim()
        const i = s0.indexOf('{'), j = s0.lastIndexOf('}')
        let ok = false
        if (i >= 0 && j > i) { try { JSON.parse(s0.slice(i, j + 1)); ok = true } catch {} }
        console.log('云函数 parseDishes 同款逻辑解析:', ok ? '成功' : '失败')
      } catch (e) { console.log('响应不是 JSON:', raw.slice(0, 300)) }
    })
  })
req.on('timeout', () => req.destroy(new Error('timeout')))
req.on('error', e => console.error('ERR', e.message))
req.write(body)
req.end()
