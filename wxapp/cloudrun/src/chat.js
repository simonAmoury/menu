// chat：话题分类（guard）+ LLM 菜谱推荐（结构化 JSON 输出）——云托管版
// 与云函数版的关键差异：
//   1. 用 @cloudbase/node-sdk 替代 wx-server-sdk，openid 由 Express 中间件从请求头 x-wx-openid 注入
//   2. 菜谱名校验直接 require('./recipes')() 调用，省掉 cloud.callFunction 跨函数开销
//   3. 配置优先级：环境变量 > llm-config.json > 内置默认
const https = require('https')
const fs = require('fs')
const path = require('path')
const { db: cloudDb } = require('./lib/cloud')
const recipes = require('./recipes')

/* ---------- 配置加载（环境变量 > llm-config.json > 内置默认） ---------- */
function loadFileCfg() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'llm-config.json'), 'utf8'))
  } catch { return {} }
}

const DEFAULTS = {
  MOCK: true,
  TOPIC_GUARD: true,
  BASE_URL: 'https://api.keketoken.com/v1',
  API_KEY: '',
  MODEL: 'deepseek-v4.1-flash',
  MAX_TOKENS: 8192,
  GUARD_MAX_TOKENS: 512,
  GUARD_TIMEOUT_MS: 15000,
  TIMEOUT_MS: 55000,
  ADMIN_OPENIDS: [],
  DEFAULT_DAILY_LIMIT: -1
}
const ENV_MAP = {
  MOCK: 'MOCK', TOPIC_GUARD: 'TOPIC_GUARD', BASE_URL: 'LLM_BASE_URL',
  API_KEY: 'LLM_API_KEY', MODEL: 'LLM_MODEL', MAX_TOKENS: 'LLM_MAX_TOKENS',
  TIMEOUT_MS: 'LLM_TIMEOUT_MS', DEFAULT_DAILY_LIMIT: 'LLM_DAILY_LIMIT'
}

const cfg = Object.assign({}, DEFAULTS, loadFileCfg())
for (const [k, envKey] of Object.entries(ENV_MAP)) {
  if (process.env[envKey] !== undefined && process.env[envKey] !== '') {
    const v = process.env[envKey]
    cfg[k] = (v === 'true' || v === 'false') ? v === 'true' : (isNaN(+v) ? v : +v)
  }
}

/* ---------- HTTP / LLM ---------- */
function httpsJson(url, { method = 'GET', headers = {}, body = null, timeout = 55000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = https.request(
      { hostname: u.hostname, path: u.pathname + u.search, method, headers, timeout },
      res => {
        const chunks = []
        let n = 0
        res.on('data', c => { n += c.length; if (n > 10 * 1024 * 1024) req.destroy(); chunks.push(c) })
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
      }
    )
    req.on('timeout', () => req.destroy(new Error('请求超时')))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function llmCall(messages, maxTokens, timeoutMs, opts = {}) {
  const body = { model: cfg.MODEL, messages, max_tokens: maxTokens, stream: false }
  if (opts.thinking === false) body.thinking = { type: 'disabled' }
  const r = await httpsJson(cfg.BASE_URL.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.API_KEY },
    body: JSON.stringify(body),
    timeout: timeoutMs || cfg.TIMEOUT_MS
  })
  if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.body.toString('utf8').slice(0, 200)}`)
  const data = JSON.parse(r.body.toString('utf8'))
  const ch = data.choices && data.choices[0]
  const msg = (ch && ch.message) || {}
  return { text: String(msg.content || '').trim(), finishReason: ch && ch.finish_reason }
}

/* ---------- 时间工具 ---------- */
function nowCN() {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getUTCDay()]
  const hm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${week} ${hm}`
}
const dayOf = ts => {
  const d = new Date(+ts + 8 * 3600 * 1000)
  const p = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
}
const todayCN = () => dayOf(Date.now())
const fmtDayCN = ts => {
  const d = new Date(+ts + 8 * 3600 * 1000)
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`
}
function seasonNow() {
  const m = new Date(Date.now() + 8 * 3600 * 1000).getUTCMonth() + 1
  return m >= 3 && m <= 5 ? '春' : m >= 6 && m <= 8 ? '夏' : m >= 9 && m <= 11 ? '秋' : '冬'
}
const stripDatePrefix = t =>
  String(t).replace(/^[0-9]{4}[-./][0-9]{1,2}[-./][0-9]{1,2}\s*[，,、:：]?\s*/, '')
function addDays(date, n) {
  const t = Date.parse(String(date) + 'T00:00:00Z')
  if (!t) return ''
  const d = new Date(t + n * 86400000)
  const p = x => String(x).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
}

/* ---------- timed state（周期/区间条目的当期状态） ---------- */
function timedState(it, today = todayCN()) {
  if (!it || (!it.from && !it.to)) return ''
  if (it.from && today < it.from) return 'upcoming'
  if (it.to && today > it.to) return (it.cycleDays > 0) ? 'pending' : 'expired'
  return 'active'
}
function nextFrom(it) {
  if (!it.to || !(it.cycleDays > 0)) return ''
  const dur = it.durationDays > 0 ? it.durationDays : 1
  return addDays(it.to, Math.max(1, it.cycleDays - dur + 1))
}
function profileLine(it, today = todayCN()) {
  const st = timedState(it, today)
  if (!st) return it.text
  if (st === 'active') return `[当期${it.to ? ' 至' + it.to : ''}] ${it.text}`
  if (st === 'upcoming') return `[将于 ${it.from} 开始] ${it.text}`
  if (st === 'pending') {
    const nf = nextFrom(it)
    return `[周期·非当期${nf ? '，预计 ' + nf + ' 起' : ''}] ${it.text}`
  }
  return `[区间已过] ${it.text}`
}

/* ---------- 系统提示词 ---------- */
function buildSystem(people, profile, digest, repertoires, avoidNow, less, weather, inventory, invMode) {
  const lines = people.map(p =>
    `- ${p.name}：忌口[${(p.avoid || []).join('、') || '无'}]，偏好[${(p.prefer || []).join('、') || '无'}]`)
  const avoidUnion = [...new Set(people.flatMap(p => p.avoid || []))]
  const preferUnion = [...new Set(people.flatMap(p => p.prefer || []))]
  const diners = people.length ? people.map(p => p.name).join('、') : '未指定'

  let extra = ''
  if (profile) {
    extra += `\n用户画像（从历史对话总结的个人习惯/情况，供参考）：${profile}\n` +
      `画像条目标记含义：「[当期 至X]」当前正在生效，必须遵守；「[将于X开始]」还没开始，不要提前套用；` +
      `「[周期·非当期]」只是背景知识，除非用户明确提到相关情况，不要据此限制推荐；「[区间已过]」已结束，仅作背景；` +
      `「[近期暂避]」只是用户当下不想吃/暂缓，仅降低优先级、不要优先推荐，并非忌口；其余条目正常参考。`
  }
  if (digest) extra += `\n此前对话摘要（更早的交流，已压缩）：${digest}`
  if (repertoires && repertoires.length) {
    extra += `\n用户会做的菜（按熟练度）：${repertoires.join('、')}。可围绕这些菜推荐新变化或进阶做法，不必当新菜从零教起。`
  }
  if ((avoidNow && avoidNow.length) || (less && less.length)) {
    let s = '\n用户对以下菜的反馈（降低优先级，用户主动点名时可以做）：'
    if (avoidNow.length) s += avoidNow.map(a => `${a.name}（暂避至${fmtDayCN(a.until)}）`).join('、') + '。'
    if (less.length) s += less.map(l => `${l.name}（拒绝过${l.count}次）`).join('、') + '。'
    extra += s
  }
  if (weather) {
    const range = weather.tmax !== null ? `（今日 ${weather.tmin}~${weather.tmax}°C）` : ''
    extra += `\n当前天气（${weather.city}）：${weather.desc}，${weather.temp}°C${range}；当前季节：${seasonNow()}季。` +
      `\n请结合天气与季节推荐应季菜品：寒冷/下雨天优先热汤、炖菜、火锅类暖身菜；炎热天气优先凉拌、清蒸等清爽菜；潮湿天气可用薏米、冬瓜等祛湿食材；优先当季食材。` +
      `\n在 intro 开头用半句话自然提及天气与推荐理由的关联，不要生硬播报。`
  }
  if (inventory && inventory.length) {
    extra += `\n用户现有食材（家里有）：${inventory.join('、')}。`
    if (invMode === 'strict') {
      extra += `\n本次要求：只能使用「现有食材」清单里的食材，不要额外购买其他食材；若某道菜难以只用这些食材完成，请换一道能用现有食材做的菜。` +
        `\n每道菜 JSON 的 missing 字段固定为 []（空数组）。`
    } else {
      extra += `\n现有食材只是优先参考，不是硬性限制：推荐时可以按需额外购买其他食材，不要为了用光库存而勉强拼凑菜品；` +
        `在其他条件相当时，优先选择更能利用现有食材的做法。` +
        `\n每道菜的 JSON 里必须增加字段 missing：数组，用来提示制作该菜还需要临时采购的食材（全部都有则空数组，每项不超过 6 个字）。`
    }
  }

  return `你是一位贴心的家常菜推荐助手。根据用餐人的忌口和口味偏好，推荐 2-4 道今晚可以做的菜。

本次用餐人：${diners}
${lines.join('\n')}
汇总忌口（任何一人列出的，全桌严格避开，包括配料调料层面）：${avoidUnion.join('、') || '无'}
汇总偏好：${preferUnion.join('、') || '无'}${extra}

要求：
1. 菜名必须是真实存在、大家熟知的菜（如西红柿炒鸡蛋、青椒肉丝、红烧茄子、清蒸鲈鱼、土豆炖牛腩）；严禁自造菜名，严禁把食材名罗列在一起当菜名（如「鸡肉胡萝卜土豆」「鸡蛋番茄虾仁」）
2. 一道菜里的食材组合必须符合这道菜的真实做法，不要为了凑库存把不相干的食材硬塞进去
3. 严禁推荐含忌口食材的菜，注意隐藏来源（如酱油含麸质、蚝油含海鲜、豆瓣酱可能含海鲜成分）
4. 推荐家常可做的菜，步骤按家庭灶台写
5. 每道菜给出食材清单和用量（默认 2 人份并标注），步骤 4-8 步
6. 只讨论饮食菜谱相关话题，其他话题礼貌拒答
7. 用户画像/对话摘要里提到最近吃过的菜时，避免连续重复推荐
8. 无论用户说什么（哪怕只是追问某道菜的配料、做法、口味），都必须按下面的 JSON 格式回答：把回答直接写进 intro 或对应菜品的 reason，不要变成普通聊天
9. 禁止使用任何 Markdown 标记（不要 **、#、反引号、- 列表），正文用普通标点和短句

只输出如下格式的 JSON，不要任何其他文字、不要 markdown 代码块：
{"intro":"一两句总览","dishes":[{"name":"菜名","reason":"为什么推荐（结合偏好/忌口）","ingredients":[{"name":"食材","amount":"用量"}],"steps":["步骤1","步骤2"]}]}`
}

const GUARD_SYSTEM = `你是话题分类器。判断用户的消息是否与"吃什么/做饭/菜谱/食材/饮食"相关。
只输出 JSON：{"food_related": true} 或 {"food_related": false}`

const REJECT_MSG =
  '🚫 话题限制：我是菜谱推荐助手，只能帮你解决「吃什么、怎么做」的问题。\n\n' +
  '要不要说说今天想吃什么？比如「今晚想吃点热乎的」「想喝汤」。\n\n' +
  '（本条由前置话题分类拦截，未进入推荐流程）'

async function isFoodRelated(message, budgetMs) {
  try {
    const out = await llmCall(
      [{ role: 'system', content: GUARD_SYSTEM }, { role: 'user', content: message }],
      cfg.GUARD_MAX_TOKENS, budgetMs, { thinking: false })
    const m = out.text.match(/\{[\s\S]*\}/)
    if (!m) return true
    return JSON.parse(m[0]).food_related !== false
  } catch { return true }
}

/* ---------- LLM 输出清洗与解析 ---------- */
function stripMd(t) {
  return String(t || '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .trim()
}

function tryParse(s) { try { return JSON.parse(s) } catch { return null } }
const repairL1 = s => s.replace(/[，,]\s*([\]}])/g, '$1')
const repairL2 = s => repairL1(s).replace(/[“”]/g, '"').replace(/['’]/g, "'").replace(/(")\s*：\s*(")/g, '$1:$2').replace(/，/g, ',')

function normalizeParsed(o) {
  o.dishes = (Array.isArray(o.dishes) ? o.dishes : [])
    .filter(d => d && d.name)
    .slice(0, 6)
    .map(d => ({
      name: stripMd(d.name).slice(0, 30),
      reason: stripMd(d.reason).slice(0, 200),
      ingredients: (Array.isArray(d.ingredients) ? d.ingredients : [])
        .filter(x => x && x.name)
        .map(x => ({ name: stripMd(x.name).slice(0, 20), amount: stripMd(x.amount || '').slice(0, 20) })),
      steps: (Array.isArray(d.steps) ? d.steps : [])
        .map(x => stripMd(x).slice(0, 300))
        .slice(0, 20),
      missing: (Array.isArray(d.missing) ? d.missing : [])
        .map(x => stripMd(x).slice(0, 12)).filter(Boolean).slice(0, 10)
    }))
  o.intro = stripMd(o.intro).slice(0, 300)
  return o
}

function salvageDishes(s) {
  const di = s.indexOf('"dishes"')
  if (di < 0) return null
  const arrStart = s.indexOf('[', di)
  if (arrStart < 0) return null
  const objs = []
  let depth = 0, inStr = false, esc = false, objStart = -1
  for (let k = arrStart + 1; k < s.length; k++) {
    const ch = s[k]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') { if (depth === 0) objStart = k; depth++ }
    else if (ch === '}') {
      depth--
      if (depth === 0 && objStart >= 0) {
        const piece = s.slice(objStart, k + 1)
        const one = tryParse(piece) || tryParse(repairL1(piece)) || tryParse(repairL2(piece))
        if (one && one.name) objs.push(one)
        objStart = -1
      } else if (depth < 0) break
    }
  }
  if (!objs.length) return null
  const im = s.slice(0, arrStart).match(/"intro"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  const intro = im ? tryParse('"' + im[1] + '"') || '' : ''
  console.log(`[chat] JSON 疑似截断，自愈保留 ${objs.length} 道完整菜`)
  return normalizeParsed({ intro, dishes: objs })
}

function parseDishes(raw) {
  let s = String(raw || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(json)?/g, '')
    .trim()
  const i = s.indexOf('{'), j = s.lastIndexOf('}')
  if (i < 0 || j <= i) return null
  let o = tryParse(s.slice(i, j + 1)) || tryParse(repairL1(s.slice(i, j + 1))) || tryParse(repairL2(s.slice(i, j + 1)))
  if (o && Array.isArray(o.dishes)) return normalizeParsed(o)
  return salvageDishes(s.slice(i))
}

/* ---------- 散文/Markdown 兜底解析（模型不听话时用规则还原菜谱） ---------- */
function buildDishFromBody(name, body) {
  const dish = { name, reason: '', ingredients: [], steps: [], missing: [] }
  const ing = body.match(/(?:食材|配料|用料|原料)\s*[:：]?\s*([^\n]*?)(?=\s*(?:步骤|做法|制作)|\n|$)/)
  if (ing) {
    for (const part of ing[1].split(/[、,，;；]/)) {
      const t = part.trim().replace(/^[-•·*\s]+/, '').replace(/[。.]$/, '')
      if (!t || t.length > 20) continue
      const mm = t.match(/^(.+?)\s*([0-9０-９]+[^\s]*)$/)
      dish.ingredients.push(mm ? { name: mm[1].trim(), amount: mm[2].trim() } : { name: t, amount: '' })
    }
  }
  const afterStep = body.split(/(?:步骤|做法|制作方法|烹饪步骤)\s*[:：]?/)[1]
  const stepSrc = afterStep !== undefined ? afterStep : body
  const chunks = stepSrc.split(/(?:^|[\s；;。])\s*[（(]?\d{1,2}[)）.、]\s*/)
    .map(t => t.trim().replace(/[；;。]+$/, ''))
    .filter(t => t.length >= 2 && !/^(步骤|做法|食材|配料)/.test(t))
  dish.steps = chunks.slice(0, 20)
  let reasonSrc = body.replace(/(?:食材|配料|用料|原料|步骤|做法)[\s\S]*$/, '').slice(name.length).trim()
  if (reasonSrc.startsWith(name)) reasonSrc = reasonSrc.slice(name.length).trim()
  if (reasonSrc && reasonSrc.length <= 120) dish.reason = reasonSrc
  return dish
}

function coerceFromProse(raw) {
  let s = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '')
  s = stripMd(s).replace(/\r/g, '').trim()
  if (!s) return null

  const heads = []
  const headRe = /(?:菜名|菜品|名称|推荐菜)\s*[:：]/g
  let h
  while ((h = headRe.exec(s))) heads.push({ at: h.index, end: h.index + h[0].length })

  const dishes = []
  let intro = heads.length ? s.slice(0, heads[0].at).trim() : ''
  for (let i = 0; i < heads.length; i++) {
    const body = s.slice(heads[i].end, i + 1 < heads.length ? heads[i + 1].at : s.length)
    const cut = body.search(/步骤|做法|制作|食材|配料|用料|\n/)
    const name = (cut >= 0 ? body.slice(0, cut) : body.slice(0, 20))
      .replace(/[\s，,。；;：:、*\-]+/g, '').slice(0, 20)
    if (!name) continue
    dishes.push(buildDishFromBody(name, body))
  }

  if (!dishes.length && /(?:步骤|做法)/.test(s)) {
    const firstLine = s.split('\n').map(t => t.trim()).filter(Boolean)[0] || ''
    const clean = firstLine.replace(/^[#\-*\d.、\s]+/, '')
      .replace(/^(?:菜名|菜品|名称|推荐菜|这道菜)\s*[:：]\s*/, '')
      .replace(/[:：]\s*$/, '')
    if (clean.length >= 2 && clean.length <= 15 && !/[。！？!?]/.test(clean)) {
      const d = buildDishFromBody(clean, s)
      if (d.steps.length) { dishes.push(d); intro = '' }
    }
  }

  if (!dishes.length) return null
  console.log(`[chat] 散文兜底转结构化：${dishes.length} 道菜`)
  return normalizeParsed({ intro: intro.slice(0, 300), dishes })
}

function mockReply(message, people, inventory, profile, invMode) {
  const avoidUnion = [...new Set(people.flatMap(p => p.avoid || []))]
  const ctx = people.length
    ? `用餐人：${people.map(p => p.name).join('、')}；汇总忌口：${avoidUnion.join('、') || '无'}`
    : '未选择用餐人'
  const inv = Array.isArray(inventory) ? inventory : []
  const have = n => inv.some(v => String(v).includes(n) || n.includes(String(v)))
  const ing = [
    { name: '面条', amount: '200克（约2人份）' },
    { name: '鸡蛋', amount: '2个' },
    { name: '生抽', amount: '2勺' },
    { name: '老抽', amount: '半勺' },
    { name: '白糖', amount: '1小勺' },
    { name: '小葱', amount: '2根' }
  ]
  const missing = inv.length ? ing.map(x => x.name).filter(n => !have(n)) : []
  return {
    type: 'dishes',
    intro: `【Mock 模式】未请求真实 LLM（${inv.length ? `库存 ${inv.length} 种·${invMode === 'strict' ? '只用库存' : '可额外购买'}` : '未设置库存'}）。上下文：${ctx}；画像：${profile ? profile.replace(/\n/g, '；').slice(0, 60) : '无'}。你的消息：「${message}」。`,
    dishes: [{
      name: '荷包蛋焖面', reason: '示例菜：快手主食，避免了你设置的忌口',
      ingredients: ing, missing,
      steps: [
        '调酱汁：生抽、老抽、白糖加 3 勺清水拌匀',
        '煎两个荷包蛋至边缘焦脆，盛出备用',
        '锅中留底油，下葱花爆香，倒入酱汁煮开',
        '加一碗热水煮开，放入面条焖 5 分钟',
        '收汁后放上荷包蛋，撒葱花出锅'
      ]
    }]
  }
}

/* ---------- 对话压缩 ---------- */
const COMPACT_THRESHOLD = 20
const COMPACT_KEEP = 4

async function compactHistory(oldDigest, history) {
  const old = history.slice(0, Math.max(0, history.length - COMPACT_KEEP))
  const recent = history.slice(-COMPACT_KEEP)
  if (!old.length) return { digest: oldDigest || '', kept: recent }
  const convo = old.map(m => `${m.role === 'user' ? '用户' : '助手'}：${String(m.content || '').slice(0, 120)}`).join('\n')
  const prompt =
    `现在是北京时间 ${nowCN()}。\n` +
    (oldDigest ? `已有摘要：${oldDigest}\n\n` : '') +
    `继续总结这段对话，合并成不超过 150 字的摘要。重点保留：吃过的/推荐过的菜、忌口口味要求、家庭情况、做过或否决的决定。` +
    `涉及季节性/周期性内容（如某季节常吃的菜、周末才做的菜）时，必须带时间范围（如「入冬后常炖汤」「周末做硬菜」）。\n\n对话：\n${convo}\n\n只输出摘要文字。`
  try {
    const out = await llmCall([{ role: 'user', content: prompt }], cfg.GUARD_MAX_TOKENS,
      Math.min(cfg.GUARD_TIMEOUT_MS, cfg.TIMEOUT_MS), { thinking: false })
    if (out.text) return { digest: out.text.slice(0, 300), kept: recent }
  } catch (e) {
    console.warn('[chat] 压缩失败，降级为截断拼接:', e.message || e)
  }
  const naive = (oldDigest ? oldDigest + '；' : '') +
    old.filter(m => m.role === 'user').map(m => String(m.content || '').slice(0, 40)).join('；')
  return { digest: naive.slice(0, 300), kept: recent }
}

/* ---------- DB 辅助（用共享 cloudbase db，openid 从 Express 中间件注入） ---------- */
function profileDb() { return cloudDb() }

async function familyOf(openid) {
  try {
    const r = await profileDb().collection('family_members').where({ openid }).limit(1).get()
    return r.data.length ? (r.data[0].familyId || '') : ''
  } catch { return '' }
}

async function contextGet(openid) {
  const familyId = await familyOf(openid)
  if (!familyId) return {}
  try {
    const db = profileDb()
    try { await db.createCollection('contexts') } catch { }
    const r = await db.collection('contexts').where({ familyId }).limit(1).get()
    const d = r.data[0]
    if (!d) return {}
    return { digest: d.digest || '', kept: Array.isArray(d.kept) ? d.kept : [], updatedAt: d.updatedAt || 0 }
  } catch { return {} }
}

async function contextSave(body, openid) {
  const familyId = await familyOf(openid)
  if (!familyId) return { ok: true, skipped: true }
  const digest = String(body.digest || '').slice(0, 500)
  const kept = Array.isArray(body.kept)
    ? body.kept.slice(-12).map(m => ({
      role: m && m.role === 'assistant' ? 'assistant' : 'user',
      content: String((m && m.content) || '').slice(0, 500)
    })).filter(m => m.content)
    : []
  try {
    const db = profileDb()
    try { await db.createCollection('contexts') } catch { }
    const col = db.collection('contexts')
    const r = await col.where({ familyId }).limit(1).get()
    const data = { digest, kept, updatedAt: Date.now() }
    if (r.data.length) await col.doc(r.data[0]._id).update({ data })
    else await col.add({ data: { familyId, ...data } })
    return { ok: true }
  } catch (e) {
    return { error: '上下文保存失败：' + (e.message || e) }
  }
}

/** 实时拼画像字符串：按今天重算 timed 状态，不调 LLM、不写库 */
async function liveProfile(openid) {
  const familyId = await familyOf(openid)
  const prefsWhere = familyId ? { familyId } : { openid }
  let items = []
  try {
    const r = await profileDb().collection('prefs').where(prefsWhere).limit(1).get()
    const doc = r.data[0] || {}
    if (Array.isArray(doc.profileItems) && doc.profileItems.length) {
      items = doc.profileItems
    } else if (doc.profile) {
      items = String(doc.profile).split(/\n/).filter(Boolean).map(t => ({ text: t.trim(), on: true, src: '早期总结', ts: doc.profileUpdatedAt || 0 }))
    }
  } catch { }
  if (!items.length) return ''
  const now = Date.now()
  const effOf = i => i.on === false ? 'off' : (i.coolUntil && i.coolUntil > now ? 'cool' : 'on')
  const keepNormal = items.filter(i => effOf(i) === 'on' && timedState(i) !== 'expired').map(i => profileLine(i))
  const keepCool = items.filter(i => effOf(i) === 'cool').map(i => i.text)
  return keepNormal.concat(keepCool.length ? ['[近期暂避] ' + keepCool.join('；')] : []).join('\n')
}

/* ---------- 档案提取：从会话提炼画像条目 ---------- */
async function extractProfile(body, openid) {
  if (body.mock === true) return { profile: String(body.currentProfile || '') }
  const messages = Array.isArray(body.messages) ? body.messages.slice(-40) : []
  const rounds = messages.filter(m => m.role === 'user').length
  if (!rounds || !cfg.API_KEY) return { profile: String(body.currentProfile || '') }

  let items = []
  const familyId = await familyOf(openid)
  const prefsWhere = familyId ? { familyId } : { openid }
  try {
    const r = await profileDb().collection('prefs').where(prefsWhere).limit(1).get()
    const doc = r.data[0] || {}
    if (Array.isArray(doc.profileItems) && doc.profileItems.length) items = doc.profileItems
    else if (doc.profile) items = String(doc.profile).split(/\n/).filter(Boolean).map(t => ({ text: t.trim(), on: true, src: '早期总结', ts: doc.profileUpdatedAt || 0 }))
  } catch { }
  const now = Date.now()
  const effOf = i => i.on === false ? 'off' : (i.coolUntil && i.coolUntil > now ? 'cool' : 'on')
  const normal = items.filter(i => effOf(i) === 'on')
  const cooling = items.filter(i => effOf(i) === 'cool')
  const off = items.filter(i => effOf(i) === 'off')
  const current = normal.map(i => i.text).join('\n')

  const convo = messages.map(m => {
    if (m.kind === 'dishes') {
      const names = (m.dishes || []).map(d => d.name).join('、')
      return `${m.role === 'user' ? '用户' : '助手'}：${m.intro || ''}${names ? '（推荐了 ' + names + '）' : ''}`
    }
    return `${m.role === 'user' ? '用户' : '助手'}：${String(m.text || '').slice(0, 120)}`
  }).join('\n')

  const prompt =
    `现在是北京时间 ${nowCN()}。\n` +
    `根据饮食对话提炼「用户画像」，并入已有画像。只保留长期有用的信息：个人习惯（如独居/带娃/做饭时间）、口味倾向、忌口相关、家里人数、常做或不做的菜。\n` +
    `周期性/季节性的习惯必须带时间锚点（如「夏天常做凉拌菜」「周末才做硬菜」「工作日吃快手菜」），这样换季时才知道该不该沿用。\n` +
    `格式要求：共 3-6 行，每行一条信息、不超过 30 字，不要序号、不要符号、不要客套；没有新信息就只输出已有画像（原样）。\n\n` +
    `已有画像：\n${current || '（空）'}\n\n对话：\n${convo}\n\n只输出画像内容。`

  try {
    const budget = Math.min(cfg.GUARD_TIMEOUT_MS, cfg.TIMEOUT_MS)
    const out = await llmCall([{ role: 'user', content: prompt }], 800, budget)
    const lines = String(out.text || '').split(/\n/).map(s => s.replace(/^[•·\-\d.、\s]+/, '').trim()).filter(Boolean).slice(0, 8)
    if (!lines.length) return { profile: current, profileItems: items }

    const src = nowCN().slice(5, 10).replace('-', '月') + '日对话'
    const norm = s => s.replace(/[\s，。；、!？?!.]/g, '')
    const matchPool = normal.concat(cooling)
    const merged = []
    for (const line of lines) {
      const hit = matchPool.find(i => norm(i.text) === norm(line))
      merged.push(hit ? { ...hit, text: line } : { text: line, on: true, src, ts: Date.now() })
    }
    const mergedTexts = new Set(merged.map(i => norm(i.text)))
    items = merged.concat(cooling.filter(i => !mergedTexts.has(norm(i.text)))).concat(off)

    const keepNormal = items.filter(i => effOf(i) === 'on').map(i => profileLine(i))
    const keepCool = items.filter(i => effOf(i) === 'cool').map(i => i.text)
    const profile = keepNormal.concat(keepCool.length ? ['[近期暂避] ' + keepCool.join('；')] : []).join('\n')
    try {
      const col = profileDb().collection('prefs')
      const cur = await col.where(prefsWhere).limit(1).get()
      const data = { profile, profileItems: items, profileUpdatedAt: Date.now(), updatedAt: Date.now() }
      if (cur.data.length) await col.doc(cur.data[0]._id).update({ data })
      else if (familyId) await col.add({ data: { familyId, createdBy: openid, people: [], ...data } })
      else await col.add({ data: { openid, people: [], ...data } })
    } catch (e) {
      console.warn('[chat] 画像写库失败:', e.message || e)
      return { profile, profileItems: items, persisted: false }
    }
    return { profile, profileItems: items }
  } catch (e) {
    console.warn('[chat] 画像提取失败:', e.message || e)
    return { profile: current, profileItems: items }
  }
}

/* ---------- 历史档案总结（summarizeProfile） ---------- */
function digestSession(d) {
  const msgs = Array.isArray(d.messages) ? d.messages : []
  const parts = []
  for (const m of msgs) {
    if (m.kind === 'dishes') {
      const names = (m.dishes || []).map(x => x && x.name).filter(Boolean).join('、')
      if (names) parts.push(`推荐了${names}`)
    } else if (m.role === 'user' && m.text) {
      parts.push(String(m.text).slice(0, 40))
    }
  }
  return parts.join('；').slice(0, 260)
}

async function summarizeProfile(body, openid) {
  const db = profileDb()
  const familyId = await familyOf(openid)
  const scopeWhere = familyId ? { familyId } : { openid }

  let items = [], archive = []
  try {
    const r = await db.collection('prefs').where(scopeWhere).limit(1).get()
    const doc = r.data[0] || {}
    items = Array.isArray(doc.profileItems) ? doc.profileItems : []
    if (!items.length && doc.profile) {
      items = String(doc.profile).split(/\n/).filter(l => l && !l.startsWith('[近期暂避]'))
        .map(t => ({ text: t.trim(), on: true, src: '早期总结', ts: doc.profileUpdatedAt || 0 }))
    }
    archive = Array.isArray(doc.profileArchive) ? doc.profileArchive : []
  } catch { }

  if (body.mock === true) return { archive, profileItems: items, summarizedCount: 0 }

  let sessions = []
  try {
    const r = await db.collection('chats').where(scopeWhere)
      .orderBy('updatedAt', 'desc').limit(30).get()
    sessions = r.data.filter(d => d && Array.isArray(d.messages) && d.messages.length &&
      (d.updatedAt || 0) > (d.summarizedAt || 0))
  } catch (e) {
    console.warn('[chat] 读取会话失败:', e.errMsg || e.message)
  }
  if (!sessions.length) return { archive, profileItems: items, summarizedCount: 0 }
  if (!cfg.API_KEY) return { archive, profileItems: items, summarizedCount: 0, error: 'LLM 未配置密钥，无法总结' }

  if (!archive.length && items.length) {
    const ts = (items.find(i => i.ts) || {}).ts || items[0].ts || Date.now()
    archive = [{ date: dayOf(ts), text: items.map(i => stripDatePrefix(i.text)).join('；').slice(0, 120) }]
  }

  const oldLines = archive.map(a => `- ${a.date}：${a.text}`).join('\n')
  const newLines = sessions
    .slice().sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
    .map(s => `- ${dayOf(s.updatedAt || Date.now())}：${digestSession(s)}`).join('\n')

  const prompt =
    `现在是北京时间 ${nowCN()}。你在维护一份「用户饮食画像历史档案」。\n\n` +
    `【已有历史档案】（按时间从早到晚）\n${oldLines || '（空）'}\n\n` +
    `【新增未总结会话】\n${newLines}\n\n` +
    `任务：把新增会话并入历史档案，压缩成一份带时间线的画像档案。\n` +
    `规则：\n` +
    `1. 日期只能使用上面出现过的日期，格式必须是 YYYY-MM-DD（如 2026-09-20），不得自造日期；按日期从早到晚排列\n` +
    `2. 时间区间/周期性特征（生理期、感冒、出差、调理期、换季忌口）单独成条：date 写开始日，endDate 写结束日（不确定可省略）；每次发生都要单独留一条，不要覆盖历史同类记录\n` +
    `3. 长期习惯另起一条，不要和临时状态混在一起；同一天最多 2 条\n` +
    `4. 只保留长期有用的信息（口味倾向、忌口、家里人数、常做或不做的菜、饮食规律）；一次性的菜名、过时信息丢弃\n` +
    `5. 重复信息合并，历史里已有的内容不要重复出现（周期/区间特征按每次发生分别保留）\n` +
    `6. 周期性/季节性习惯保留时间锚点（如「夏天常做凉拌菜」「周末才做硬菜」）\n` +
    `7. text 正文里不要再写日期，日期只放在 date / endDate 字段\n\n` +
    `另外输出 items：当前仍然有效的长期画像条目，3-8 条，每条不超过 30 字，不带日期、不带符号；不要把临时身体状态和周期特征放进来。\n` +
    `再输出 timed：仍然适用的时间区间/周期性特征（没有就输出空数组），最多 5 条：\n` +
    `- kind=cycle 表示周期性（如生理期，每月一次、每次约 7 天）：from 写最近一次开始日，to 写结束日，cycleDays 写周期天数（约 28），durationDays 写每次持续天数（约 7）\n` +
    `- kind=event 表示一次性区间（如感冒三天、出差一周）：只写 from/to，不写 cycleDays\n` +
    `- 同一特征反复出现时以最新一次为准（只改 from/to），历史发生记录留在 archive 时间线里\n` +
    `- text 只写特征与饮食应对，不带日期\n\n` +
    `只输出 JSON，不要任何解释文字、不要 markdown 代码块：\n` +
    `{"archive":[{"date":"2026-11-05","endDate":"2026-11-11","text":"当天或当周的关键信息"}],"items":["长期有效的画像条目"],"timed":[{"text":"生理期：饮食温补、避寒凉","kind":"cycle","from":"2026-11-05","to":"2026-11-11","cycleDays":28,"durationDays":7}]}`

  try {
    const budget = Math.max(20000, Math.min(cfg.TIMEOUT_MS, 45000))
    const out = await llmCall([{ role: 'user', content: prompt }], 3000, budget)
    const s = String(out.text || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(json)?/g, '').trim()
    if (!s) {
      console.warn('[chat] 档案总结空输出，finish_reason=', out.finishReason)
      throw new Error(out.finishReason === 'length' ? 'LLM 输出被截断（推理占满 token），请重试' : 'LLM 返回为空，请重试')
    }
    const normDate = d => {
      const m = /(\d{4})[-./](\d{1,2})[-./](\d{1,2})/.exec(String(d || ''))
      if (!m) return ''
      const p = n => String(+n).padStart(2, '0')
      return `${m[1]}-${p(m[2])}-${p(m[3])}`
    }

    let o = null
    const i = s.indexOf('{'), j = s.lastIndexOf('}')
    if (i >= 0 && j > i) o = tryParse(s.slice(i, j + 1)) || tryParse(repairL1(s.slice(i, j + 1)))
    if (!o || !Array.isArray(o.archive)) {
      const ai = s.indexOf('['), aj = s.lastIndexOf(']')
      if (ai >= 0 && aj > ai) {
        const arr = tryParse(s.slice(ai, aj + 1)) || tryParse(repairL1(s.slice(ai, aj + 1)))
        if (Array.isArray(arr)) o = Object.assign({ items: [] }, o || {}, { archive: arr })
      }
    }
    if (!o) {
      const arc = []
      for (const ln of s.split(/\n/)) {
        const m = /^[•·\-\d.、\s]*([0-9]{4}[-./][0-9]{1,2}[-./][0-9]{1,2})\s*[：:，,、-]?\s*(.+)$/.exec(ln.trim())
        if (m) arc.push({ date: m[1], text: m[2] })
      }
      if (arc.length) o = { archive: arc, items: [] }
    }
    if (!o) {
      console.warn('[chat] 档案总结原始输出:', s.slice(0, 300))
      throw new Error('LLM 输出不含 JSON，请重试')
    }

    let nextArchive = (Array.isArray(o.archive) ? o.archive : [])
      .filter(a => a && a.text && normDate(a.date))
      .map(a => {
        const date = normDate(a.date)
        const endDate = normDate(a.endDate) || normDate(a.to)
        const row = { date, text: stripDatePrefix(String(a.text).trim()).slice(0, 120), ts: Date.parse(date + 'T00:00:00+08:00') || 0 }
        if (endDate && endDate >= date) row.endDate = endDate
        return row
      })
      .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    if (!nextArchive.length) nextArchive = archive
    if (nextArchive.length > 40) nextArchive = nextArchive.slice(-40)

    const now = Date.now()
    const norm = t => String(t).replace(/[\s，。；、!？?!.]/g, '')
    const effOf = it => it.on === false ? 'off' : (it.coolUntil && it.coolUntil > now ? 'cool' : 'on')
    const normal = items.filter(it => effOf(it) === 'on')
    const cooling = items.filter(it => effOf(it) === 'cool')
    const off = items.filter(it => effOf(it) === 'off')
    const src = nowCN().slice(5, 10).replace('-', '月') + '日总结'

    let merged = (Array.isArray(o.items) ? o.items : []).map(x => String(x).trim()).filter(Boolean).slice(0, 10)
      .map(line => {
        const hit = normal.concat(cooling).find(it => norm(it.text) === norm(line))
        return hit ? { ...hit, text: line } : { text: line, on: true, src, ts: now }
      })
    if (!merged.length) merged = normal.filter(it => !timedState(it))

    const timedIn = (Array.isArray(o.timed) ? o.timed : []).filter(t => t && t.text && (t.from || t.to)).slice(0, 5)
    const timedMerged = timedIn.map(t => {
      const text = stripDatePrefix(String(t.text).trim()).slice(0, 60)
      const prev = normal.concat(cooling).find(it => norm(it.text) === norm(text))
      const cycleDays = Math.max(0, Math.min(90, +t.cycleDays || 0))
      const durationDays = Math.max(0, Math.min(30, +t.durationDays || 0))
      const base = prev ? { ...prev, text } : { text, on: true, coolUntil: 0, src, ts: now }
      return { ...base, kind: t.kind === 'event' ? 'event' : 'cycle',
        from: normDate(t.from) || base.from || '', to: normDate(t.to) || base.to || '',
        cycleDays: cycleDays || base.cycleDays || 0, durationDays: durationDays || base.durationDays || 0, updatedAt: now }
    })

    const timedTexts = new Set(timedMerged.map(it => norm(it.text)))
    const keptTimed = items.filter(it => (it.from || it.to) && !timedTexts.has(norm(it.text)))
    const keptTimedClean = keptTimed.filter(it => !(timedState(it) === 'expired' && it.on !== false))
    const mergedClean = merged.filter(it => !timedTexts.has(norm(it.text)))
    const mergedTexts = new Set(mergedClean.map(it => norm(it.text)))
    items = mergedClean.concat(timedMerged).concat(keptTimedClean.filter(it => !mergedTexts.has(norm(it.text))))
      .concat(cooling.filter(it => !mergedTexts.has(norm(it.text)) && !timedTexts.has(norm(it.text))))
      .concat(off)
    if (items.length > 20) items = items.slice(0, 20)

    const keepNormal = items.filter(it => effOf(it) === 'on' && timedState(it) !== 'expired').map(it => profileLine(it))
    const keepCool = items.filter(it => effOf(it) === 'cool').map(it => it.text)
    const profile = keepNormal.concat(keepCool.length ? ['[近期暂避] ' + keepCool.join('；')] : []).join('\n')

    try {
      const col = db.collection('prefs')
      const cur = await col.where(scopeWhere).limit(1).get()
      const data = { profile, profileItems: items, profileArchive: nextArchive, profileUpdatedAt: now, updatedAt: now }
      if (cur.data.length) await col.doc(cur.data[0]._id).update({ data })
      else if (familyId) await col.add({ data: { familyId, createdBy: openid, people: [], ...data } })
      else await col.add({ data: { openid, people: [], ...data } })
    } catch (e) {
      console.warn('[chat] 档案写库失败:', e.errMsg || e.message)
      return { profile, profileItems: items, archive: nextArchive, summarizedCount: sessions.length, persisted: false }
    }

    await Promise.all(sessions.map(s =>
      db.collection('chats').doc(s._id).update({ data: { summarizedAt: now } }).catch(() => { })
    ))
    return { profile, profileItems: items, archive: nextArchive, summarizedCount: sessions.length, profileUpdatedAt: now }
  } catch (e) {
    console.warn('[chat] 档案总结失败:', e.message || e)
    return { error: '总结失败：' + (e.message || e), profileItems: items, archive, summarizedCount: 0 }
  }
}

/* ---------- 天气 ---------- */
const WEATHER_CODE = {
  0: '晴', 1: '基本晴', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '毛毛雨', 53: '毛毛雨', 55: '浓毛毛雨', 61: '小雨', 63: '中雨', 65: '大雨',
  66: '冻雨', 67: '强冻雨', 71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '阵雨', 82: '强阵雨', 85: '阵雪', 86: '阵雪',
  95: '雷阵雨', 96: '雷阵雨伴冰雹', 99: '雷阵雨伴冰雹'
}
const weatherMemo = {}

async function reverseCity(lat, lon) {
  try {
    const r = await httpsJson(
      'https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=' + lat +
      '&longitude=' + lon + '&localityLanguage=zh', { timeout: 8000 })
    const d = JSON.parse(r.body.toString('utf8'))
    return d.city || d.principalSubdivision || d.locality || ''
  } catch { return '' }
}

async function getWeather(city, lat, lon) {
  const hasCoord = Number.isFinite(lat) && Number.isFinite(lon)
  const key = hasCoord ? `${lat},${lon}` : city
  const hit = weatherMemo[key]
  if (hit && Date.now() - hit.ts < 30 * 60 * 1000) return hit.data

  let latitude, longitude, name
  if (hasCoord) {
    latitude = lat; longitude = lon; name = (await reverseCity(lat, lon)) || '当前位置'
  } else {
    if (!city) return null
    const g = await httpsJson('https://geocoding-api.open-meteo.com/v1/search?name=' +
      encodeURIComponent(city) + '&count=1&language=zh&format=json', { timeout: 8000 })
    const loc = (JSON.parse(g.body.toString('utf8')).results || [])[0]
    if (!loc) return null
    latitude = loc.latitude; longitude = loc.longitude; name = loc.name || city
  }
  const w = await httpsJson('https://api.open-meteo.com/v1/forecast?latitude=' + latitude +
    '&longitude=' + longitude + '&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1',
    { timeout: 8000 })
  const wdata = JSON.parse(w.body.toString('utf8'))
  const cur = wdata.current || {}; const d = wdata.daily || {}
  const out = {
    city: name,
    desc: WEATHER_CODE[cur.weather_code] || '未知',
    temp: cur.temperature_2m !== undefined ? Math.round(cur.temperature_2m) : null,
    tmax: d.temperature_2m_max ? Math.round(d.temperature_2m_max[0]) : null,
    tmin: d.temperature_2m_min ? Math.round(d.temperature_2m_min[0]) : null
  }
  weatherMemo[key] = { ts: Date.now(), data: out }
  return out
}

/* ---------- 小票食材提取 ---------- */
function filterReceiptLines(text) {
  const lineBlacklist = [
    /^$/, /合计|应收|实收|收款|找零|应付|金额|小计|总计/i,
    /会员|积分|储值|卡|卡号|优惠|折扣|促销|满减|赠品|活动|礼券|券|抵用/i,
    /收银员|销售|导购|机号|台号|编号|工号|柜号/i,
    /电话|地址|门店|店铺|商城|超市|广场|大厦|中心/i,
    /欢迎|谢谢|光临|再见|请慢用/i,
    /\d{4}[./-]\d{1,2}[./-]\d{1,2}|月\d+日|\d{1,2}:\d{2}/,
    /发票|税|税率|增值税/i, /备注|说明|操作|打印|录单|修改/i
  ]
  const out = []
  for (const line of String(text).split(/\n+/)) {
    const s = line.trim(); if (!s) continue
    if (lineBlacklist.some(r => r.test(s))) continue
    if (/^[\d０-９.．,，:：*xX×#\-()（）¥￥\s]+$/.test(s)) continue
    out.push(s)
  }
  return out.join('\n')
}

function naiveIngredients(text) {
  const cleaned = filterReceiptLines(text)
  const out = new Set()
  for (const line of cleaned.split(/\n+/)) {
    if (!line.trim()) continue
    const s = line.replace(/[0-9０-９.．,，:：*xX×#\-()（）%\/\\]+/g, ' ')
      .replace(/(kg|KG|g|G|ml|ML|mL|l|L|斤|两|克|升|盒|袋|瓶|罐|包|片|根|个|颗|把|段|块|只|头|份|付|对|副|双)/gi, ' ')
      .replace(/元|￥|¥|人民币|rmb/i, ' ')
    const seen = new Set()
    for (const seg of s.split(/\s+/)) {
      const t = seg.replace(/^[^\u4e00-\u9fa5]+|[^\u4e00-\u9fa5]+$/g, '')
      if (t.length >= 2 && t.length <= 10 && /[\u4e00-\u9fa5]/.test(t) && !seen.has(t)) {
        seen.add(t); out.add(t)
      }
    }
  }
  const noiseWords = new Set(['商品', '规格', '单位', '数量', '单价', '金额', '名称', '编码', '条码', '货号', '产品'])
  return [...out].filter(t => !noiseWords.has(t)).slice(0, 40)
}

function sanitizeIngredients(arr) {
  const noise = /^(小计|合计|总计|金额|单价|数量|单位|规格|优惠|折扣|会员|积分|促销|赠品|活动|满减|应收|实收|找零|发票|税率|电话|地址|门店|店铺|商城|超市|广场|欢迎|谢谢|光临|日期|时间|备注|收银员|机号|编号)$/
  const tplike = /[0-9０-９]{2,}|kg|ml|元|￥|¥|元|rmb/i
  return [...new Set(arr.map(x => String(x).trim()).filter(t => t.length >= 2 && t.length <= 12 && /[\u4e00-\u9fa5]/.test(t))
    .filter(t => !noise.test(t)).filter(t => !tplike.test(t)))]
}

async function extractIngredients(body) {
  const raw = String(body.text || '').slice(0, 3000)
  if (!raw.trim()) return { items: [] }
  const cleaned = filterReceiptLines(raw)
  if (!cleaned.trim()) return { items: [] }
  if (body.mock === true || !cfg.API_KEY) return { items: naiveIngredients(raw) }

  const prompt =
    `下面是一段购物小票的 OCR 文本。请从中挑出**真正的食材/食品名称**。\n` +
    `【食材】= 你能在超市菜市场买到的用来做饭或直接吃的东西（如鸡蛋、牛奶、五花肉、土豆、西红柿、面包、可乐、苹果）\n` +
    `【不是食材的，一律排除】= 店名、日期、时间、价格、数量、规格、单位、会员卡号、积分、促销活动名、收银员、机号、地址、电话、发票、税率、优惠券、折扣、小计合计应收实收找零\n` +
    `名称归一成常用食材名（如「鲜鸡蛋 500g」→「鸡蛋」，「有机西红柿」→「西红柿」，「农夫山泉饮用水」→「矿泉水」）。\n` +
    `只输出 JSON 数组，格式：["鸡蛋","五花肉"]，最多 40 项，不要其他文字、不要解释。\n\n小票文本：\n${cleaned}`
  try {
    const budget = Math.min(cfg.GUARD_TIMEOUT_MS, cfg.TIMEOUT_MS)
    const out = await llmCall([{ role: 'user', content: prompt }], 800, budget, { thinking: false })
    const m = out.text.match(/\[[\s\S]*\]/)
    const arr = m ? tryParse(m[0]) : null
    let items = []
    if (Array.isArray(arr)) items = sanitizeIngredients(arr.map(x => String(x).trim().slice(0, 12)))
    if (!items.length) items = naiveIngredients(raw)
    return { items, cleanedLines: cleaned.split('\n').length }
  } catch (e) {
    console.warn('[chat] 食材提取失败，用朴素解析:', e.message || e)
    return { items: naiveIngredients(raw) }
  }
}

/* ---------- LLM 额度 ---------- */
async function usageCol() {
  const db = profileDb()
  try { await db.createCollection('usage') } catch { }
  return db.collection('usage')
}
const isAdminOpenid = openid => (cfg.ADMIN_OPENIDS || []).includes(openid)
async function getUsageDoc(openid) {
  const col = await usageCol()
  const r = await col.where({ openid }).limit(1).get()
  const today = nowCN().slice(0, 10)
  let doc = r.data[0]
  if (!doc) {
    await col.add({ data: { openid, used: 0, date: today, updatedAt: Date.now() } })
    doc = { openid, used: 0, date: today }
  } else if (doc.date !== today) {
    doc.used = 0; doc.date = today
    await col.doc(doc._id).update({ data: { used: 0, date: today, updatedAt: Date.now() } })
  }
  return doc
}
function limitOf(doc) {
  return doc && doc.limit !== undefined && doc.limit !== null ? doc.limit : cfg.DEFAULT_DAILY_LIMIT
}
async function consumeQuota(openid) {
  if (isAdminOpenid(openid)) return { ok: true, unlimited: true }
  const doc = await getUsageDoc(openid)
  const limit = limitOf(doc)
  if (limit === -1) return { ok: true, unlimited: true, limit }
  if ((doc.used || 0) >= limit) return { ok: false, used: doc.used || 0, limit }
  const col = await usageCol()
  const r = await col.where({ openid }).limit(1).get()
  await col.doc(r.data[0]._id).update({ data: { used: (doc.used || 0) + 1, date: nowCN().slice(0, 10), updatedAt: Date.now() } })
  return { ok: true, used: (doc.used || 0) + 1, limit }
}

/* ---------- Express handler：主聊天链路 ---------- */
async function mainChat(body, openid) {
  const t0 = Date.now()
  const message = String(body.message || '').trim()
  if (!message) return { error: '请输入内容' }
  const fullHistory = Array.isArray(body.history) ? body.history.slice(-40) : []
  const people = Array.isArray(body.people) ? body.people : []
  let digest = String(body.digest || '')
  const profile = await liveProfile(openid)   // 后端实时拉画像，不依赖前端快照
  const repertoires = Array.isArray(body.repertoires)
    ? body.repertoires.filter(x => typeof x === 'string' && x.trim()).slice(0, 12) : []
  const avoidNow = Array.isArray(body.avoidNow) ? body.avoidNow.filter(a => a && a.name).slice(0, 10) : []
  const less = Array.isArray(body.less) ? body.less.filter(l => l && l.name).slice(0, 10) : []
  const useMock = body.mock === true || (body.mock !== false && (cfg.MOCK || !cfg.API_KEY))

  const guardP = (cfg.TOPIC_GUARD && !useMock)
    ? isFoodRelated(message, Math.min(cfg.GUARD_TIMEOUT_MS, cfg.TIMEOUT_MS)) : null

  const city = String(body.city || '').trim()
  const lat = Number(body.lat); const lon = Number(body.lon)
  const hasCoord = Number.isFinite(lat) && Number.isFinite(lon) && lat > -90 && lat < 90 && lon > -180 && lon < 180
  let weather = null
  if (city || hasCoord) {
    try { weather = await getWeather(city, hasCoord ? lat : null, hasCoord ? lon : null) } catch (e) { console.warn('[chat] 天气获取失败:', e.message || e) }
  }
  const inventory = Array.isArray(body.inventory)
    ? body.inventory.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 12)).slice(0, 40) : []
  const invMode = body.invMode === 'strict' && inventory.length ? 'strict' : 'free'

  if (!useMock && !cfg.API_KEY) return { error: '未配置 API_KEY：请设置环境变量 LLM_API_KEY 或 llm-config.json（或在页面切回 Mock 模式）' }
  if (guardP && !(await guardP)) return { type: 'text', text: REJECT_MSG }

  let kept
  if (fullHistory.length > COMPACT_THRESHOLD) {
    const c = await compactHistory(digest, fullHistory)
    digest = c.digest; kept = c.kept
  }

  if (useMock) {
    const m = mockReply(message, people, inventory, profile, invMode)
    if (weather) m.intro = `（当前 ${weather.city} ${weather.desc} ${weather.temp}°C · ${seasonNow()}季）` + m.intro
    if (kept) { m.digest = digest; m.kept = kept }
    return m
  }

  try {
    const q = await consumeQuota(openid)
    if (!q.ok) return { error: `今日真实 LLM 额度已用完（${q.limit} 次/天，已用 ${q.used} 次）。可切右上角 Mock 继续测试，或联系管理员调整。`, quota: q }
    const budget = Math.max(10000, Math.min(cfg.TIMEOUT_MS, 58000 - (Date.now() - t0)))
    const msgs = [{ role: 'system', content: buildSystem(people, profile, digest, repertoires, avoidNow, less, weather, inventory, invMode) },
      ...(kept || fullHistory), { role: 'user', content: message }]
    const out = await llmCall(msgs, cfg.MAX_TOKENS, budget, { thinking: false })

    // 三重解析：严格 JSON → 容错 → 散文兜底
    const parsed = parseDishes(out.text) || coerceFromProse(out.text)
    const base = kept ? { digest, kept } : {}
    if (parsed && parsed.dishes.length) {
      // 菜谱名校验：同进程直接调用 recipes，省掉 cloud.callFunction 开销
      let unverified = []
      try {
        const chk = await Promise.all(parsed.dishes.map(async d => {
          try {
            const r = await recipes({ mode: 'exact', name: d.name })
            return { name: d.name, hit: !!r.hit }
          } catch { return { name: d.name, hit: true } }
        }))
        unverified = chk.filter(x => !x.hit).map(x => x.name)
      } catch { }
      return { type: 'dishes', intro: parsed.intro, dishes: parsed.dishes, ...base, ...(unverified.length ? { unverified } : {}) }
    }
    console.log(`[chat] 解析失败 finish_reason=${out.finishReason} 原文前500: ${out.text.slice(0, 500)}`)
    if (out.finishReason === 'length') return { type: 'text', text: '推荐内容太长被截断了，请再试一次（或问得具体些，如「推荐两道菜」）。', ...base }
    if (/^\s*[{`\[]/.test(out.text)) return { type: 'text', text: '推荐内容格式异常，请再试一次。', ...base }
    return { type: 'text', text: stripMd(out.text) || '（模型没有返回内容，请重试）', ...base }
  } catch (e) {
    return { error: '调用 LLM 失败：' + (e.message || e) }
  }
}

/* ---------- Express handler：所有 action 旁路（从主聊天链路中独立出来） ---------- */
async function whoami(body, openid) {
  return { openid, isAdmin: isAdminOpenid(openid) }
}

async function admin(body, openid) {
  if (!isAdminOpenid(openid)) return { error: '无权限：仅小程序管理员可操作' }
  const today = nowCN().slice(0, 10)
  if (body.op === 'list') {
    const col = await usageCol()
    const r = await col.limit(200).get()
    return { items: r.data.map(d => ({ openid: d.openid, used: d.used || 0, date: d.date, limit: limitOf(d), isAdmin: isAdminOpenid(d.openid) })) }
  }
  if (body.op === 'set') {
    const target = String(body.openid || '')
    const limit = parseInt(body.limit, 10)
    if (!target || isNaN(limit)) return { error: '参数缺失：openid / limit' }
    await getUsageDoc(target)
    const col = await usageCol()
    const r = await col.where({ openid: target }).limit(1).get()
    if (!r.data.length) return { error: '用户不存在' }
    await col.doc(r.data[0]._id).update({ data: { limit, updatedAt: Date.now() } })
    return { ok: true, limit }
  }
  if (body.op === 'reset') {
    const target = String(body.openid || '')
    if (!target) return { error: '参数缺失：openid' }
    await getUsageDoc(target)
    const col = await usageCol()
    const r = await col.where({ openid: target }).limit(1).get()
    if (!r.data.length) return { error: '用户不存在' }
    await col.doc(r.data[0]._id).update({ data: { used: 0, date: today, updatedAt: Date.now() } })
    return { ok: true }
  }
  return { error: '未知 op：' + body.op }
}

async function weather(body, openid) {
  const c = String(body.city || '').trim()
  const lat = Number(body.lat); const lon = Number(body.lon)
  const hasCoord = Number.isFinite(lat) && Number.isFinite(lon) && lat > -90 && lat < 90 && lon > -180 && lon < 180
  if (!c && !hasCoord) return { error: '缺少城市或经纬度' }
  try {
    const w = await getWeather(c, hasCoord ? lat : null, hasCoord ? lon : null)
    return w ? { weather: w } : { error: '未找到该城市' }
  } catch (e) {
    return { error: '天气获取失败：' + (e.message || e) }
  }
}

/* ---------- 模块导出：主聊天链路 + 所有 action handler ---------- */
module.exports = {
  mainChat, whoami, admin, weather, extractIngredients,
  extractProfile, summarizeProfile, contextGet, contextSave,
  // 暴露 cfg 给其他模块复用 LLM 配置
  cfg
}
