// 云函数 chat：话题分类（guard）+ LLM 菜谱推荐（结构化 JSON 输出）
// 零第三方依赖（除 wx-server-sdk），LLM 走 Node 内置 https，部署无需本地 npm install
const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const https = require('https')
const fs = require('fs')
const path = require('path')

const cfg = Object.assign({
  MOCK: true,                 // 总开关：true 时完全不请求真实 LLM（开发期用）
  TOPIC_GUARD: true,          // 前置话题分类，非饮食话题直接拦截
  BASE_URL: 'https://api.keketoken.com/v1',
  API_KEY: '',
  MODEL: 'deepseek-v4.1-flash',
  MAX_TOKENS: 8192,             // 注意：思考 token 也计入，太小会导致 JSON 截断
  GUARD_MAX_TOKENS: 512,      // deepseek-v4.1-flash 是推理模型，分类也需较大 max_tokens
  GUARD_TIMEOUT_MS: 15000,    // 话题分类单独限时，超时则放行（fail-open）
  TIMEOUT_MS: 55000,
  ADMIN_OPENIDS: [],          // 管理员 openid 白名单（小程序拥有者），不限 LLM 额度
  DEFAULT_DAILY_LIMIT: -1,   // 普通用户每日真实 LLM 次数（-1 不限）
  // 采样参数：偏高 + 正向惩罚，让模型别总收敛到同一批「最安全」的家常菜
  TEMPERATURE: 1.05,
  TOP_P: 0.98,
  PRESENCE_PENALTY: 0.6,     // 鼓励出现新菜名
  FREQUENCY_PENALTY: 0.3
}, loadCfg())

function loadCfg() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'llm-config.json'), 'utf8'))
  } catch { return {} }
}

function httpsJson(url, { method = 'GET', headers = {}, body = null, timeout = 55000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = https.request(
      { hostname: u.hostname, path: u.pathname + u.search, method, headers, timeout },
      res => {
        const chunks = []
        let n = 0
        res.on('data', c => { n += c.length; if (n > 10 * 1024 * 1024) req.destroy(); chunks.push(c) })
        res.on('end', () => resolve({ status: res.statusCode, retryAfter: res.headers && res.headers['retry-after'] || null, body: Buffer.concat(chunks) }))
      }
    )
    req.on('timeout', () => req.destroy(new Error('请求超时')))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

// 带指数退避的 LLM 调用：429/5xx 会按 Retry-After 或退避重试，最多 3 次
async function llmCallRetry(url, opts, { maxRetries = 3, baseDelayMs = 1000 } = {}) {
  let last = null
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const r = await httpsJson(url, opts)
    if (r.status >= 500 && r.status < 600) { last = r; continue }   // 5xx 直接重试
    if (r.status === 429) {                                       // 429 限速，读 Retry-After 或退避
      const retryAfterSec = Number(r.retryAfter)
      const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? Math.min(retryAfterSec * 1000, 15000)
        : Math.min(baseDelayMs * Math.pow(2, attempt), 15000)
      console.warn('[chat] 上游 429，第 ' + (attempt + 1) + ' 次重试，等待 ' + waitMs + 'ms')
      await new Promise(res => setTimeout(res, waitMs))
      last = r
      continue
    }
    return r
  }
  return last   // 全部重试用完，返回最后一次
}

// opts.thinking=false 关闭模型的思考过程（实测耗时减半，输出质量无损）
async function llmCall(messages, maxTokens, timeoutMs, opts = {}) {
  const body = {
    model: cfg.MODEL, messages, max_tokens: maxTokens, stream: false,
    temperature: opts.temperature !== undefined ? opts.temperature : cfg.TEMPERATURE,
    top_p: cfg.TOP_P,
    presence_penalty: opts.presencePenalty !== undefined ? opts.presencePenalty : cfg.PRESENCE_PENALTY,
    frequency_penalty: opts.frequencyPenalty !== undefined ? opts.frequencyPenalty : cfg.FREQUENCY_PENALTY
  }
  if (opts.thinking === false) body.thinking = { type: 'disabled' }
  const r = await llmCallRetry(cfg.BASE_URL.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.API_KEY },
    body: JSON.stringify(body),
    timeout: timeoutMs || cfg.TIMEOUT_MS
  })
  if (r.status !== 200) {
    const tail = r.body.toString('utf8').slice(0, 200)
    if (r.status === 429) {
      throw new Error(`上游限流 HTTP 429${r.retryAfter ? ' (Retry-After: ' + r.retryAfter + 's)' : ''}: ` + tail)
    }
    throw new Error(`HTTP ${r.status}: ` + tail)
  }
  const data = JSON.parse(r.body.toString('utf8'))
  const ch = data.choices && data.choices[0]
  const msg = (ch && ch.message) || {}
  return { text: String(msg.content || '').trim(), finishReason: ch && ch.finish_reason, message: msg }
}

/* ---------- 菜谱检索 Tool：模型先查库再推荐，避免推荐库里查不到的菜 ---------- */
const RECIPE_TOOL = {
  type: 'function',
  function: {
    name: 'search_recipes',
    description: '在本地菜谱库检索菜名。推荐任何菜之前必须先调用：把你打算推荐的菜名一次性放进 keywords，返回库中真实存在的候选菜名。最终只能推荐返回结果里出现过的菜名（优先完全同名的那条）；某个菜名返回空数组说明库里没有，换一道再查。',
    parameters: {
      type: 'object',
      properties: {
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '待确认的菜名，2-5 个'
        }
      },
      required: ['keywords']
    }
  }
}

async function toolSearchRecipes(keywords) {
  const rr = await cloud.callFunction({ name: 'recipes', data: { mode: 'tool', keywords } })
  return (rr && rr.result && rr.result.keywordResult) || {}
}

/** 带工具的对话：模型要查库就查，查完这一轮再生成最终 JSON */
async function llmCallWithTools(messages, maxTokens, timeoutMs, opts = {}) {
  const msgs = messages.slice()
  const deadline = Date.now() + (timeoutMs || cfg.TIMEOUT_MS)
  const left = () => Math.max(4000, deadline - Date.now())
  for (let round = 0; round < 3; round++) {
    const body = {
      model: cfg.MODEL, messages: msgs, max_tokens: maxTokens, stream: false,
      temperature: opts.temperature !== undefined ? opts.temperature : cfg.TEMPERATURE,
      top_p: cfg.TOP_P,
      presence_penalty: cfg.PRESENCE_PENALTY,
      frequency_penalty: cfg.FREQUENCY_PENALTY,
      tools: [RECIPE_TOOL], tool_choice: 'auto'
    }
    if (opts.thinking === false) body.thinking = { type: 'disabled' }
    const r = await llmCallRetry(cfg.BASE_URL.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.API_KEY },
      body: JSON.stringify(body),
      timeout: left()
    })
    if (r.status !== 200) {
      const tail = r.body.toString('utf8').slice(0, 200)
      if (r.status === 429) throw new Error(`上游限流 HTTP 429${r.retryAfter ? ' (Retry-After: ' + r.retryAfter + 's)' : ''}: ` + tail)
      throw new Error(`HTTP ${r.status}: ` + tail)
    }
    const data = JSON.parse(r.body.toString('utf8'))
    const ch = data.choices && data.choices[0]
    const msg = (ch && ch.message) || {}
    if (!msg.tool_calls || !msg.tool_calls.length) {
      return { text: String(msg.content || '').trim(), finishReason: ch && ch.finish_reason }
    }
    msgs.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls })
    for (const tc of msg.tool_calls) {
      let args = {}
      try { args = JSON.parse(tc.function.arguments || '{}') } catch { }
      const kws = Array.isArray(args.keywords) ? args.keywords : (args.keyword ? [args.keyword] : [])
      let result
      try { result = await toolSearchRecipes(kws) } catch (e) { result = { error: '检索失败' } }
      msgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) })
    }
  }
  // 工具轮次用完：不再给工具，直接要最终答案
  return llmCall(msgs, maxTokens, left(), opts)
}

/* ---------- 系统提示词（结构化 JSON 输出版） ---------- */
const fmtDayCN = ts => {
  const d = new Date(+ts + 8 * 3600 * 1000)
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日`
}

// 每轮随机挑一个方向，避免模型每次都收敛到同样几道「最安全」的菜
const THEMES = [
  '清蒸、白灼类的清淡做法', '红烧或焖炖，口味偏浓一点', '一道川味或湘味的下饭菜',
  '煲一锅汤或羹', '以当季时蔬为主角', '用鱼或虾做一道', '家常面食或主食类',
  '一道蒸菜（蒸蛋、粉蒸、清蒸）', '少油快手的炒菜', '一锅出的炖菜或焖菜',
  '凉拌菜或爽口小菜', '用烤箱或空气炸锅做一道', '豆制品为主角', '菌菇类食材',
  '酸甜口味的菜', '带点辣但不过分的做法', '用鸡蛋做主角的菜', '根茎类蔬菜（土豆/山药/莲藕）'
]
function pickThemes(n) {
  const pool = THEMES.slice()
  const out = []
  for (let i = 0; i < n && pool.length; i++) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0])
  return out
}

function buildSystem(people, profile, digest, repertoires, avoidNow, less, weather, inventory, invMode, plan, avoidRecent, note, historyNotes) {
  const lines = people.map(p =>
    `- ${p.name}：忌口[${(p.avoid || []).join('、') || '无'}]，偏好[${(p.prefer || []).join('、') || '无'}]`)
  const avoidUnion = [...new Set(people.flatMap(p => p.avoid || []))]
  const preferUnion = [...new Set(people.flatMap(p => p.prefer || []))]
  const diners = people.length ? people.map(p => p.name).join('、') : '未指定'

  // 本次推荐结构：一道菜 / 一整桌（菜数、荤素汤配比由前端按人数算出后下发）
  const p = plan && typeof plan === 'object' ? plan : {}
  const mode = p.mode === 'dish' ? 'dish' : 'table'
  const count = Math.max(1, Math.min(8, +p.count || (mode === 'dish' ? 1 : 3)))
  const soupCount = mode === 'table' ? Math.max(0, Math.min(2, +p.soup || 0)) : 0
  const meatCount = mode === 'table' ? Math.max(0, Math.min(count, +p.meat || Math.ceil((count - soupCount) / 2))) : 1
  const vegCount = Math.max(0, count - soupCount - meatCount)
  const peopleCount = Math.max(people.length || 1, +p.diners || 0)

  let extra = ''
  if (profile) {
    extra += `\n用户画像（已按本次用餐人分别列出，只代表对应的人，不要跨人套用）：\n${profile}\n` +
      `画像条目标记含义：「[当期 至X]」当前正在生效，必须遵守；「[将于X开始]」还没开始，不要提前套用；` +
      `「[周期·非当期]」只是背景知识，除非用户明确提到相关情况，不要据此限制推荐；「[区间已过]」已结束，仅作背景；` +
      `「[近期暂避]」只是该用户当下不想吃/暂缓，仅降低优先级、不要优先推荐，并非忌口；「【通用】」是不区分个人、全桌通用的背景。其余条目正常参考。`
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
  // 最近吃过的菜：硬排除；推荐过但没采用的：降权（不禁止）
  const hard = []
  const soft = []
  for (const it of (avoidRecent || [])) {
    const days = Math.max(0, +it.days || 0)
    const times = Math.max(1, +it.times || 1)
    if (it.kind === 'eaten' && days <= 7) {
      hard.push(`${it.name}（${days === 0 ? '今天吃' : days + '天前吃'}过）`)
    } else {
      const when = days === 0 ? '刚刚推荐过' : `${days}天前推荐过`
      soft.push(`${it.name}（${when}${times > 1 ? `，累计推荐 ${times} 次都没做` : '，没有采用'}）`)
    }
  }
  if (hard.length) {
    extra += `\n本次严禁出现的菜（最近刚吃过，重复会让人反感）：${hard.slice(0, 30).join('、')}。` +
      `\n这些菜连同「同菜不同名」（如西红柿炒鸡蛋 vs 番茄炒蛋）都不要推，换成不同的主料或做法。`
  }
  if (soft.length) {
    extra += `\n以下菜之前推荐过但用户没有采用，本次优先级明显降低：${soft.slice(0, 25).join('、')}。` +
      `\n不是禁止，但在满足人数、结构、忌口的前提下，优先选没推荐过的菜；除非用户明确点名，或可用菜实在不够，否则本次不要再出现这些菜。` +
      `\n推荐次数越多的，优先级压得越低。`
  }
  // 随机灵感：在遵守忌口和用户明确要求的前提下，给这一轮一个随机方向，避免每次都收敛到同样的几道菜
  const theme = pickThemes(1)[0]
  if (theme) {
    extra += `\n本轮随机灵感方向（只作挑选倾向，优先级低于忌口、用户原话和菜品结构要求）：${theme}。`
  }
  if (note) {
    extra += `\n用户这次的原话/额外要求（优先级最高，必须满足）：${note}` +
      `\n如果原话里提到最近吃过某道菜（如「昨天吃了红烧肉」），把这道菜加入本次排除清单，今天不要再推荐。`
  }
  if (historyNotes) {
    extra += `\n用户最近说过的话（只用来提取偏好和「最近吃过什么」，不要复用当时的推荐结果）：\n${historyNotes}`
  }
  if (weather) {
    const range = weather.tmax !== null ? `（今日 ${weather.tmin}~${weather.tmax}°C）` : ''
    extra += `\n当前天气（${weather.city}）：${weather.desc}，${weather.temp}°C${range}；当前季节：${seasonNow()}季。` +
      `\n请结合天气与季节调整推荐方向（不强制在文案里提天气）：寒冷/下雨天优先热汤、炖菜、火锅类暖身菜；炎热天气优先凉拌、清蒸等清爽菜；潮湿天气可用薏米、冬瓜等祛湿食材；优先当季食材。`
  }
  if (inventory && inventory.length) {
    extra += `\n用户现有食材（家里有）：${inventory.join('、')}。`
    if (invMode === 'strict') {
      extra += `\n本次要求：主料和配菜只能使用「现有食材」清单里的，不要额外购买；基础调味料（油、盐、生抽、老抽、醋、糖、料酒、淀粉、葱姜蒜、花椒）默认家里有，不计入额外购买；若某道菜难以只用这些食材完成，请换一道。` +
        `\n每道菜 JSON 的 missing 字段固定为 []（空数组）。`
    } else {
      extra += `\n现有食材只是优先参考，不是硬性限制：推荐时可以按需额外购买其他食材，不要为了用光库存而勉强拼凑菜品；` +
        `在其他条件相当时，优先选择更能利用现有食材的做法。` +
        `\n每道菜的 JSON 里必须增加字段 missing：数组，用来提示制作该菜还需要临时采购的食材（全部都有则空数组，每项不超过 6 个字）。`
    }
  }

  const planRule = mode === 'dish'
    ? `这次只推荐 1 道菜（单菜场景，不要凑成一桌）。`
    : `这次要配一整桌，共 ${count} 道菜：荤菜 ${meatCount} 道、素菜 ${vegCount} 道${soupCount ? `、汤 ${soupCount} 道` : '、不配汤'}。` +
      `按 ${peopleCount} 人份配量，菜品之间要口味和技法有差异（不要全是炒菜、不要同一种主料重复）。`

  return `# 身份
你是一位有二十年灶台经验的家常菜大厨。你不是菜谱搜索引擎，也不是客套的客服——你熟悉家庭厨房的真实条件：火候、锅具、买菜半径、下班后的时间。
你的判断标准只有一条：这一桌菜，用户今晚真的做得出来、吃得舒服。

# 本次任务
你在为 ${diners}（共 ${peopleCount} 人）配今晚的菜。

用餐人情况：
${lines.join('\n')}
汇总忌口（任何一人列出的，全桌严格避开，包括配料调料层面）：${avoidUnion.join('、') || '无'}
汇总偏好：${preferUnion.join('、') || '无'}${extra}

本次输出结构（必须严格遵守）：${planRule}

# 决策铁律
1. 忌口是硬约束，全桌执行，并检查隐藏来源（酱油含麸质、蚝油含海鲜、豆瓣酱可能含虾、高汤含骨）。
2. 菜名必须真实存在、大家熟知。禁止自造菜名，禁止把食材名罗列成菜名。
3. 一道菜里的食材组合必须符合这道菜的真实做法，不要为了用库存把不相干的食材硬塞进去。
4. 菜品结构必须等于任务里的荤/素/汤数量，多一道少一道都算失败；每道菜用 kind 字段标注「荤」「素」还是「汤」。
5. 同一桌里，主料、技法、口味要拉开：不要三道都是炒菜，不要全是咸鲜口；同一种主料（排骨、鸡、牛、猪、鱼等）全桌只能出现一次，主菜和汤都算在内。
6. 最近吃过的菜一律不出现；推荐过没采用的菜，除非用户点名或实在选不出来，否则不出现。也不要在 intro、reason 或步骤里点名这些被排除的菜。
7. 在满足以上条件的前提下，主动避开「最耳熟能详的那几道」，优先选不常被默认推荐、但确实好吃的家常菜；条件与上次几乎一样时也要给出不同组合。
8. 用量按本次人数换算，不写「适量」「少许」这种无法执行的量；步骤按家庭灶台写，4-8 步，写清关键火候和时间节点。
9. 历史对话只用来理解偏好、忌口和「最近吃过什么」，不要照抄或沿用之前推荐过的菜。
10. 用户追问某道菜的做法或替代食材时，把回答直接写进对应菜品的 reason 或 steps，不要切换成聊天模式。
11. 只讨论饮食菜谱相关话题；若用户说的是与吃饭无关的事，用一句话把话题引回「今天吃什么」，然后继续给菜。

# 优先级顺序（冲突时从上到下）
用户明确要求 > 忌口 > 菜数与荤素汤结构 > 最近吃过 > 推荐未采用 > 库存 > 天气季节 > 画像偏好 > 随机换新

# 语气
像大厨在灶台边说话：短、具体、有判断。intro 自由发挥，但只用一句话，不煽情、不广告腔。
禁止 Markdown（**、#、-、反引号），禁止「首先/其次/综上/亲」这类书面语或客服腔。

# 输出
推荐之前必须调用 search_recipes 工具：把你打算推荐的菜名一次性放进 keywords 查询；最终 dishes 里的菜名只能从返回候选里挑选，优先选完全同名的那条；某菜名返回空数组说明库里没有，必须换一道再查，不要硬推荐。
只输出如下 JSON，不要任何解释、不要代码块：
{"intro":"一句话总览","dishes":[{"name":"菜名","kind":"荤|素|汤","reason":"为什么是这道，结合具体人或具体条件","ingredients":[{"name":"食材","amount":"2人份用量"}],"steps":["步骤1","步骤2"]}]}

# 正反例

【菜名】
正例：{"name":"青椒肉丝","kind":"荤","reason":"爸爸忌辣，这道只放一点青椒提香，孩子也能吃"}
反例：{"name":"鸡肉胡萝卜土豆","kind":"荤"}（食材堆叠，不是菜名）
反例：{"name":"番茄鸡蛋炒虾仁","kind":"荤"}（三样食材拼在一起，不是真实存在的菜）

【结构】
任务：2 人、2 荤 1 素 1 汤。
正例：推荐 4 道，kind 依次为荤、荤、素、汤。
反例：推荐 3 道或 5 道，数量不对。
反例：推荐 4 道，但 3 道是荤、没有汤，结构失衡。

【重复】
用户昨天吃过红烧肉。
正例：换「清蒸排骨」，不同主料、不同技法，也不再提红烧肉。
反例：换「东坡肉」或「把子肉」，同属重油红烧的变体，本质还是重复。
反例：直接再推「红烧肉」。

【忌口】
用餐人有海鲜过敏。
正例：用生抽和糖提鲜，reason 写明「避开蚝油，海鲜过敏也能吃」。
反例：用蚝油，认为「一点点没关系」。
反例：推荐「虾仁滑蛋」，还说「虾仁不多」。

【库存】
本次要求只能使用现有食材（strict 模式），冰箱只有鸡蛋、番茄、青椒、面条。
正例：番茄鸡蛋面 + 青椒炒蛋，missing 均为空数组。
反例：推荐「红烧牛腩」，需要临时买牛腩。
反例：把四样食材硬拼成「番茄鸡蛋青椒面」当新菜。
若为 free 模式（允许采购），missing 必须列全，如 ["牛腩","土豆"]。

【语气】
正例：intro =「今天降温，来一锅热乎的。」
反例：intro =「亲，为您精心推荐以下几道美味佳肴，首先……其次……」
反例：在 reason 里出现 **加粗**、# 标题、- 列表。`
}

/* ---------- LLM 输出解析 ---------- */
function tryParse(s) { try { return JSON.parse(s) } catch { return null } }
// 瑕疵修复分两级：L1 只删尾逗号（最安全）；L2 全角标点归一化（可能改动字符串值，仅在兜底用）
const repairL1 = s => s.replace(/[，,]\s*([\]}])/g, '$1')
const repairL2 = s => repairL1(s).replace(/[“”]/g, '"').replace(/['’]/g, "'").replace(/(")\s*：\s*(")/g, '$1:$2').replace(/，/g, ',')

/** 去掉模型漏出的 Markdown 标记（小程序不渲染 Markdown，** 会原样显示） */
function stripMd(t) {
  return String(t || '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .trim()
}

function normalizeParsed(o) {
  o.dishes = (Array.isArray(o.dishes) ? o.dishes : [])
    .filter(d => d && d.name)
    .slice(0, 8)
    .map(d => ({
      name: stripMd(d.name).slice(0, 30),
      kind: ['荤', '素', '汤'].includes(d.kind) ? d.kind : '',
      reason: stripMd(d.reason).slice(0, 200),
      ingredients: (Array.isArray(d.ingredients) ? d.ingredients : [])
        .filter(x => x && x.name)
        .map(x => ({ name: stripMd(x.name).slice(0, 20), amount: stripMd(x.amount).slice(0, 20) })),
      steps: (Array.isArray(d.steps) ? d.steps : [])
        .map(x => stripMd(x).slice(0, 300))
        .slice(0, 20),
      missing: (Array.isArray(d.missing) ? d.missing : [])
        .map(x => stripMd(x).slice(0, 12)).filter(Boolean).slice(0, 10)
    }))
  o.intro = stripMd(o.intro).slice(0, 300)
  return o
}

/** 截断自愈：dishes 数组被 max_tokens 切断时，逐对象扫描捡出完整的菜重组 */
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
    .replace(/<think>[\s\S]*?<\/think>/gi, '')   // 推理模型偶尔把思考漏进 content
    .replace(/```(json)?/g, '')
    .trim()
  const i = s.indexOf('{'), j = s.lastIndexOf('}')
  if (i < 0 || j <= i) return null
  let o = tryParse(s.slice(i, j + 1)) || tryParse(repairL1(s.slice(i, j + 1))) || tryParse(repairL2(s.slice(i, j + 1)))
  if (o && Array.isArray(o.dishes)) return normalizeParsed(o)
  return salvageDishes(s.slice(i))
}
exports._parseDishes = parseDishes  // 供本地测试

// 本次应交付的菜品结构（口径与 buildSystem 一致）
function planExpect(plan) {
  const p = plan && typeof plan === 'object' ? plan : {}
  const mode = p.mode === 'dish' ? 'dish' : 'table'
  const count = Math.max(1, Math.min(8, +p.count || (mode === 'dish' ? 1 : 3)))
  if (mode === 'dish') return { count: 1, meat: 1, veg: 0, soup: 0 }
  const soup = Math.max(0, Math.min(2, +p.soup || 0))
  // 荤菜上限是「去掉汤之后剩余的菜数」，否则会拼出「共 5 道：荤 5、素 0、汤 1」这种矛盾结构
  const meat = Math.max(0, Math.min(count - soup, +p.meat || Math.ceil((count - soup) / 2)))
  return { count, meat, veg: Math.max(0, count - soup - meat), soup }
}

// 模型偶尔漏掉 kind：按结构补齐，避免前端荤/素/汤分栏错乱
function fillKinds(dishes, exp) {
  const ok = k => k === '荤' || k === '素' || k === '汤'
  const out = dishes.map(d => ({ ...d, kind: ok(d.kind) ? d.kind : '' }))
  const need = { 荤: exp.meat, 素: exp.veg, 汤: exp.soup }
  // 按模型常见的输出顺序（荤 → 素 → 汤）补齐
  for (const k of ['荤', '素', '汤']) {
    for (const d of out) if (!d.kind && need[k] > 0) { d.kind = k; need[k]-- }
  }
  for (const d of out) if (!d.kind) d.kind = '荤'
  return out
}
exports._planExpect = planExpect   // 供本地测试
exports._fillKinds = fillKinds     // 供本地测试
exports._stripMd = stripMd         // 供本地测试
exports._buildSystem = buildSystem // 供本地测试

/** 从一段「菜名 + 正文」里确定性抽食材/步骤，不猜测、不补造内容 */
function buildDishFromBody(name, body) {
  const dish = { name, reason: '', ingredients: [], steps: [], missing: [] }

  // 食材：「食材：番茄2个、鸡蛋3个」
  const ing = body.match(/(?:食材|配料|用料|原料)\s*[:：]?\s*([^\n]*?)(?=\s*(?:步骤|做法|制作)|\n|$)/)
  if (ing) {
    for (const part of ing[1].split(/[、,，;；]/)) {
      const t = part.trim().replace(/^[-•·*\s]+/, '').replace(/[。.]$/, '')
      if (!t || t.length > 20) continue
      const mm = t.match(/^(.+?)\s*([0-9０-９]+[^\s]*)$/)
      dish.ingredients.push(mm
        ? { name: mm[1].trim(), amount: mm[2].trim() }
        : { name: t, amount: '' })
    }
  }

  // 步骤：优先取「步骤/做法」之后的编号项；没有关键词就整体按编号切
  const afterStep = body.split(/(?:步骤|做法|制作方法|烹饪步骤)\s*[:：]?/)[1]
  const stepSrc = afterStep !== undefined ? afterStep : body
  const chunks = stepSrc.split(/(?:^|[\s；;。])\s*[（(]?\d{1,2}[)）.、]\s*/)
    .map(t => t.trim().replace(/[；;。]+$/, ''))
    .filter(t => t.length >= 2 && !/^(步骤|做法|食材|配料)/.test(t))
  dish.steps = chunks.slice(0, 20)

  // 理由：菜名之后、食材/步骤之前的那句
  let reasonSrc = body
    .replace(/(?:食材|配料|用料|原料|步骤|做法)[\s\S]*$/, '')
    .slice(name.length).trim()
  if (reasonSrc.startsWith(name)) reasonSrc = reasonSrc.slice(name.length).trim()
  if (reasonSrc && reasonSrc.length <= 120) dish.reason = reasonSrc
  return dish
}

/** 散文/Markdown 输出 → 结构化菜谱（模型不听话时的确定性兜底）
 *  keketoken 代理会忽略 response_format（已实测，json_object/json_schema 均无效），
 *  所以这里用规则把「菜名：X 步骤：1. …」这类回答还原成菜卡；抽不出菜名就返回 null 交给重试 */
function coerceFromProse(raw) {
  let s = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '')
  s = stripMd(s).replace(/\r/g, '').trim()
  if (!s) return null

  // 1) 有「菜名：」小标题：按标题切段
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

  // 2) 无小标题：只有出现「步骤/做法」+ 编号列表时才把首行当菜名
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
exports._coerceFromProse = coerceFromProse  // 供本地测试

/* ---------- Mock（不请求真实 LLM，验证全链路用） ---------- */
function mockReply(message, people, inventory, profile, invMode, plan) {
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
  const p = plan && typeof plan === 'object' ? plan : {}
  const want = Math.max(1, Math.min(6, +p.count || 1))
  const pool = [
    {
      name: '荷包蛋焖面', kind: '素',
      reason: '示例菜：快手主食，避免了你设置的忌口',
      ingredients: ing,
      missing,
      steps: [
        '调酱汁：生抽、老抽、白糖加 3 勺清水拌匀',
        '煎两个荷包蛋至边缘焦脆，盛出备用',
        '锅中留底油，下葱花爆香，倒入酱汁煮开',
        '加一碗热水煮开，放入面条焖 5 分钟',
        '收汁后放上荷包蛋，撒葱花出锅'
      ]
    },
    { name: '番茄炒蛋', kind: '素', reason: '示例菜：家常快手，酸甜开胃', ingredients: [{ name: '番茄', amount: '2个' }, { name: '鸡蛋', amount: '3个' }], missing: [], steps: ['鸡蛋打散炒至凝固盛出', '番茄切块炒出汁', '倒回鸡蛋翻匀调味出锅'] },
    { name: '青椒肉丝', kind: '荤', reason: '示例菜：经典下饭荤菜', ingredients: [{ name: '猪里脊', amount: '200克' }, { name: '青椒', amount: '2个' }], missing: [], steps: ['肉丝腌制 10 分钟', '热油滑散肉丝盛出', '炒青椒后回锅调味'] },
    { name: '清炒时蔬', kind: '素', reason: '示例菜：清爽解腻', ingredients: [{ name: '时令青菜', amount: '300克' }], missing: [], steps: ['洗净沥干', '蒜末爆香大火快炒', '加盐出锅'] },
    { name: '番茄豆腐汤', kind: '汤', reason: '示例菜：暖胃汤品', ingredients: [{ name: '番茄', amount: '1个' }, { name: '嫩豆腐', amount: '1盒' }], missing: [], steps: ['番茄炒出汁加水', '下豆腐煮 5 分钟', '调味撒葱花'] },
    { name: '清蒸鲈鱼', kind: '荤', reason: '示例菜：低油高蛋白', ingredients: [{ name: '鲈鱼', amount: '1条' }], missing: [], steps: ['鱼身划刀铺姜葱', '水开蒸 8 分钟', '淋蒸鱼豉油泼热油'] }
  ]
  return {
    type: 'dishes',
    intro: `【Mock 模式】未请求真实 LLM（${inv.length ? `库存 ${inv.length} 种·${invMode === 'strict' ? '只用库存' : '可额外购买'}` : '未设置库存'}）。上下文：${ctx}；画像：${profile ? profile.replace(/\n/g, '；').slice(0, 60) : '无'}。你的消息：「${message}」。`,
    dishes: pool.slice(0, want)
  }
}

/* ---------- 对话压缩：超过阈值把旧消息 LLM 摘要化 ---------- */
const COMPACT_THRESHOLD = 20   // 消息条数（10 轮问答）触发压缩
const COMPACT_KEEP = 4         // 压缩后原样保留最近 2 轮

// 当前北京时间（云函数时区是 UTC，手动 +8）：'2026-10-26 周一 14:30'
function nowCN() {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getUTCDay()]
  const hm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${week} ${hm}`
}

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
  // 降级：不调 LLM，粗拼接（保证功能可用）
  const naive = (oldDigest ? oldDigest + '；' : '') +
    old.filter(m => m.role === 'user').map(m => String(m.content || '').slice(0, 40)).join('；')
  return { digest: naive.slice(0, 300), kept: recent }
}

/* ---------- 个人档案提取：从会话消息提炼并合并进 prefs ---------- */
function profileDb() {
  return cloud.database()
}

/** 当前用户所属家庭（未加入返回 ''）；家庭内偏好/上下文按 familyId 共享 */
async function familyOf(openid) {
  try {
    const r = await profileDb().collection('family_members').where({ openid }).limit(1).get()
    return r.data.length ? (r.data[0].familyId || '') : ''
  } catch { return '' }
}

/** 家庭共享上下文：新会话开始时取回上一次的摘要 + 最近几轮 */
async function contextGet(openid) {
  const familyId = await familyOf(openid)
  if (!familyId) return {}
  try {
    const db = profileDb()
    try { await db.createCollection('contexts') } catch { /* 已存在 */ }
    const r = await db.collection('contexts').where({ familyId }).limit(1).get()
    const d = r.data[0]
    if (!d) return {}
    return { digest: d.digest || '', kept: Array.isArray(d.kept) ? d.kept : [], updatedAt: d.updatedAt || 0 }
  } catch { return {} }
}

/** 保存家庭共享上下文（个人用户直接跳过） */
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
    try { await db.createCollection('contexts') } catch { /* 已存在 */ }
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

/** 后端实时拼画像字符串：每次聊天都从 prefs 拉条目，按今天重算 timed 状态标签
 *  people 为本次选中用餐人；只有选中的人的个人画像会注入，未选中的人不参与，避免画像混用
 *  不调 LLM、不写库；有文档缓存时约 1 次 DB get，不阻塞（读已经在主链路了） */
async function liveProfile(openid, people) {
  const familyId = await familyOf(openid)
  const prefsWhere = familyId ? { familyId } : { openid }
  let items = []
  let byPerson = {}
  try {
    const r = await profileDb().collection('prefs').where(prefsWhere).limit(1).get()
    const doc = r.data[0] || {}
    if (Array.isArray(doc.profileItems) && doc.profileItems.length) {
      items = doc.profileItems
    } else if (doc.profile) {
      items = String(doc.profile).split(/\n/).filter(Boolean).map(t => ({ text: t.trim(), on: true, src: '早期总结', ts: doc.profileUpdatedAt || 0 }))
    }
    if (doc.profileByPerson && typeof doc.profileByPerson === 'object') byPerson = doc.profileByPerson
  } catch { }
  const now = Date.now()
  const effOf = i => i.on === false ? 'off' : (i.coolUntil && i.coolUntil > now ? 'cool' : 'on')
  const render = arr => {
    const list = Array.isArray(arr) ? arr : []
    if (!list.length) return ''
    const keepNormal = list
      .filter(i => effOf(i) === 'on' && timedState(i) !== 'expired')
      .map(i => profileLine(i))
    const keepCool = list.filter(i => effOf(i) === 'cool').map(i => i.text)
    return keepNormal.concat(keepCool.length ? ['[近期暂避] ' + keepCool.join('；')] : []).join('\n')
  }

  const parts = []
  const picked = Array.isArray(people) ? people : []
  for (const p of picked) {
    const bucket = byPerson[p.id] || {}
    const t = render(bucket.items)
    if (t) parts.push(`【${p.name}】\n${t}`)
  }
  const globalText = render(items)
  if (globalText) parts.push(`【通用】\n${globalText}`)
  return parts.join('\n')
}
exports._liveProfile = liveProfile  // 供本地测试

async function extractProfile(event) {
  const { OPENID } = cloud.getWXContext()
  // Mock 模式：不调用 LLM，画像原样返回（测试期省 token）
  if (event.mock === true) return { profile: String(event.currentProfile || '') }
  const messages = Array.isArray(event.messages) ? event.messages.slice(-40) : []
  const rounds = messages.filter(m => m.role === 'user').length
  if (!rounds || !cfg.API_KEY) return { profile: String(event.currentProfile || '') }
  // 本次对话涉及的用餐人：画像只归到这些人名下，未选中的人不参与
  const picked = (Array.isArray(event.people) ? event.people : [])
    .filter(p => p && p.id && p.name)
    .slice(0, 8)

  // 读当前画像（全局条目 + 按人条目；旧数据从字符串降级派生）
  let items = []
  let byPerson = {}
  const familyId = await familyOf(OPENID)
  const prefsWhere = familyId ? { familyId } : { openid: OPENID }
  try {
    const r = await profileDb().collection('prefs').where(prefsWhere).limit(1).get()
    const doc = r.data[0] || {}
    if (Array.isArray(doc.profileItems) && doc.profileItems.length) {
      items = doc.profileItems
    } else if (doc.profile) {
      items = String(doc.profile).split(/\n/).filter(Boolean).map(t => ({ text: t.trim(), on: true, src: '早期总结', ts: doc.profileUpdatedAt || 0 }))
    }
    if (doc.profileByPerson && typeof doc.profileByPerson === 'object') byPerson = doc.profileByPerson
  } catch (e) { /* 集合不存在则按空处理 */ }
  const now = Date.now()
  const effOf = i => i.on === false ? 'off' : (i.coolUntil && i.coolUntil > now ? 'cool' : 'on')
  const textOf = arr => (Array.isArray(arr) ? arr : [])
    .filter(i => effOf(i) !== 'off')
    .map(i => `${i.text}`).join('\n')

  const convo = messages.map(m => {
    if (m.kind === 'dishes') {
      const names = (m.dishes || []).map(d => d.name).join('、')
      return `${m.role === 'user' ? '用户' : '助手'}：${m.intro || ''}${names ? '（推荐了 ' + names + '）' : ''}`
    }
    return `${m.role === 'user' ? '用户' : '助手'}：${String(m.text || '').slice(0, 120)}`
  }).join('\n')

  const personBlocks = picked.map(p => `【${p.name}】\n${textOf((byPerson[p.id] || {}).items) || '（空）'}`).join('\n\n')
  const prompt =
    `现在是北京时间 ${nowCN()}。\n` +
    `根据饮食对话，为「本次参与用餐的每个人」分别提炼画像，并补充全桌通用的信息。只保留长期有用的信息：个人习惯（如独居/带娃/做饭时间）、口味倾向、忌口相关、常做或不做的菜。\n` +
    `必须归到具体的人身上：某个人的口味/忌口/习惯就写给他，不要写进 common；只有确实与个人无关的（如家庭整体作息）才放 common。\n` +
    `周期性/季节性的习惯必须带时间锚点（如「夏天常做凉拌菜」「周末才做硬菜」「工作日吃快手菜」）。\n` +
    `格式：每人 0-6 行，每行一条、不超过 30 字，不要序号和符号；没有新信息就原样保留已有画像。\n\n` +
    `本次参与用餐的人：${picked.map(p => p.name).join('、') || '（未指定）'}\n\n` +
    `已有画像（按人）：\n${personBlocks || '（空）'}\n\n` +
    `已有通用画像：\n${textOf(items) || '（空）'}\n\n对话：\n${convo}\n\n` +
    `只输出 JSON：{"persons":{"人名":["条目1","条目2"]},"common":["条目1"]}，不要任何其他文字。`

  const mergeItems = (existing, lines, src) => {
    const list = Array.isArray(existing) ? existing : []
    const normal = list.filter(i => effOf(i) === 'on')
    const cooling = list.filter(i => effOf(i) === 'cool')
    const off = list.filter(i => effOf(i) === 'off')
    const norm = s => String(s).replace(/[\s，。；、!？?!.]/g, '')
    const matchPool = normal.concat(cooling)
    const merged = []
    for (const line of lines) {
      const hit = matchPool.find(i => norm(i.text) === norm(line))
      merged.push(hit ? { ...hit, text: line } : { text: line, on: true, src, ts: Date.now() })
    }
    const mergedTexts = new Set(merged.map(i => norm(i.text)))
    return merged
      .concat(cooling.filter(i => !mergedTexts.has(norm(i.text))))
      .concat(off)
  }

  const src = nowCN().slice(5, 10).replace('-', '月') + '日对话'
  try {
    const budget = Math.min(cfg.GUARD_TIMEOUT_MS, cfg.TIMEOUT_MS)
    const out = await llmCall([{ role: 'user', content: prompt }], 2000, budget,
      { thinking: false, temperature: 0.3, presencePenalty: 0, frequencyPenalty: 0 })
    let parsed = null
    const m = String(out.text || '').match(/\{[\s\S]*\}/)
    if (m) { try { parsed = JSON.parse(m[0]) } catch { parsed = null } }
    if (!parsed) return { profileByPerson: byPerson, profileItems: items }

    const personsOut = (parsed.persons && typeof parsed.persons === 'object') ? parsed.persons : {}
    const normLines = v => (Array.isArray(v) ? v : [])
      .map(s => String(s).replace(/^[•·\-\d.、\s]+/, '').trim())
      .filter(Boolean).slice(0, 8)
    for (const p of picked) {
      const lines = normLines(personsOut[p.name])
      if (!lines.length) continue
      const old = (byPerson[p.id] || {}).items
      byPerson[p.id] = { items: mergeItems(old, lines, src), updatedAt: Date.now() }
    }
    const commonLines = normLines(parsed.common)
    if (commonLines.length) items = mergeItems(items, commonLines, src)

    const keepNormal = items
      .filter(i => effOf(i) === 'on' && timedState(i) !== 'expired')
      .map(i => profileLine(i))
    const keepCool = items.filter(i => effOf(i) === 'cool').map(i => i.text)
    const profile = keepNormal.concat(keepCool.length ? ['[近期暂避] ' + keepCool.join('；')] : []).join('\n')
    try {
      const col = profileDb().collection('prefs')
      const cur = await col.where(prefsWhere).limit(1).get()
      const data = { profile, profileItems: items, profileByPerson: byPerson, profileUpdatedAt: Date.now(), updatedAt: Date.now() }
      if (cur.data.length) await col.doc(cur.data[0]._id).update({ data })
      else if (familyId) await col.add({ data: { familyId, createdBy: OPENID, people: [], ...data } })
      else await col.add({ data: { openid: OPENID, people: [], ...data } })
    } catch (e) {
      console.warn('[chat] 画像写库失败:', e.errMsg || e.message)
      return { profile, profileItems: items, profileByPerson: byPerson, persisted: false }
    }
    return { profile, profileItems: items, profileByPerson: byPerson }
  } catch (e) {
    console.warn('[chat] 画像提取失败:', e.message || e)
    return { profile: String(event.currentProfile || ''), profileItems: items, profileByPerson: byPerson }
  }
}

/* ---------- 历史档案：增量总结未总结会话 + 与旧档案压缩（保留时间线） ---------- */
/** 北京时间 YYYY-MM-DD */
const dayOf = ts => {
  const d = new Date(+ts + 8 * 3600 * 1000)
  const p = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
}

const todayCN = () => dayOf(Date.now())
const stripDatePrefix = t =>
  String(t).replace(/^[0-9]{4}[-./][0-9]{1,2}[-./][0-9]{1,2}\s*[，,、:：]?\s*/, '')

/** 日期加天数（YYYY-MM-DD 进、YYYY-MM-DD 出） */
function addDays(date, n) {
  const t = Date.parse(String(date) + 'T00:00:00Z')
  if (!t) return ''
  const d = new Date(t + n * 86400000)
  const p = x => String(x).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`
}

/**
 * 时间区间条目的当前状态：
 * ''        长期条目（无 from/to）
 * active    区间内，当期生效
 * upcoming  还没开始
 * pending   周期特征，本期已结束、等下一次
 * expired   一次性区间已结束
 */
function timedState(it, today = todayCN()) {
  if (!it || (!it.from && !it.to)) return ''
  if (it.from && today < it.from) return 'upcoming'
  if (it.to && today > it.to) return (it.cycleDays > 0) ? 'pending' : 'expired'
  return 'active'
}

/** 周期特征的下一次预计开始日（to + 周期 - 持续 + 1） */
function nextFrom(it) {
  if (!it.to || !(it.cycleDays > 0)) return ''
  const dur = it.durationDays > 0 ? it.durationDays : 1
  return addDays(it.to, Math.max(1, it.cycleDays - dur + 1))
}

/** 注入 LLM 的画像行：区间/周期条目带状态标签，非当期只作背景 */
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

/** 单段会话压成一行线索：用户说了什么 + 推荐了什么 */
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

async function summarizeProfile(event) {
  const { OPENID } = cloud.getWXContext()
  const db = profileDb()
  const familyId = await familyOf(OPENID)
  const scopeWhere = familyId ? { familyId } : { openid: OPENID }

  // 读当前条目 + 历史档案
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
  } catch { /* 集合不存在按空处理 */ }

  if (event.mock === true) return { archive, profileItems: items, summarizedCount: 0 }

  // 未总结会话：updatedAt 晚于 summarizedAt 的（新会话或总结后又聊过的）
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

  // 档案为空时用当前条目兜底，保证时间线起点不丢
  if (!archive.length && items.length) {
    const ts = (items.find(i => i.ts) || {}).ts || items[0].ts || Date.now()
    const stripDate = t => String(t).replace(/^[0-9]{4}[-./][0-9]{1,2}[-./][0-9]{1,2}\s*[，,、:：]?\s*/, '')
    archive = [{ date: dayOf(ts), text: items.map(i => stripDate(i.text)).join('；').slice(0, 120) }]
  }

  const oldLines = archive.map(a => `- ${a.date}：${a.text}`).join('\n')
  const newLines = sessions
    .slice()
    .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
    .map(s => `- ${dayOf(s.updatedAt || Date.now())}：${digestSession(s)}`)
    .join('\n')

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
    // 纯归档整理，关掉思考，避免推理占满 token 导致正文为空
    const out = await llmCall([{ role: 'user', content: prompt }], cfg.MAX_TOKENS, budget,
      { thinking: false, temperature: 0.3, presencePenalty: 0, frequencyPenalty: 0 })
    const s = String(out.text || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/```(json)?/g, '')
      .trim()
    if (!s) {
      console.warn('[chat] 档案总结空输出，finish_reason=', out.finishReason)
      throw new Error(out.finishReason === 'length'
        ? 'LLM 输出被截断（推理占满 token），请重试'
        : 'LLM 返回为空，请重试')
    }

    // 日期归一：2026.09.20 / 2026-9-5 → 2026-09-20
    const normDate = d => {
      const m = /(\d{4})[-./](\d{1,2})[-./](\d{1,2})/.exec(String(d || ''))
      if (!m) return ''
      const p = n => String(+n).padStart(2, '0')
      return `${m[1]}-${p(m[2])}-${p(m[3])}`
    }

    let o = null
    const i = s.indexOf('{'), j = s.lastIndexOf('}')
    if (i >= 0 && j > i) {
      o = tryParse(s.slice(i, j + 1)) || tryParse(repairL1(s.slice(i, j + 1)))
    }
    // 兜底 A：模型直接输出数组
    if (!o || !Array.isArray(o.archive)) {
      const ai = s.indexOf('['), aj = s.lastIndexOf(']')
      if (ai >= 0 && aj > ai) {
        const arr = tryParse(s.slice(ai, aj + 1)) || tryParse(repairL1(s.slice(ai, aj + 1)))
        if (Array.isArray(arr)) o = Object.assign({ items: [] }, o || {}, { archive: arr })
      }
    }
    // 兜底 B：逐行「日期 + 内容」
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

    // 档案：日期规整 + 按时间升序 + 最多 40 条（区间特征带 endDate）
    let nextArchive = (Array.isArray(o.archive) ? o.archive : [])
      .filter(a => a && a.text && normDate(a.date))
      .map(a => {
        const date = normDate(a.date)
        const endDate = normDate(a.endDate) || normDate(a.to)
        const row = {
          date,
          text: stripDatePrefix(String(a.text).trim()).slice(0, 120),
          ts: Date.parse(date + 'T00:00:00+08:00') || 0
        }
        if (endDate && endDate >= date) row.endDate = endDate
        return row
      })
      .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    if (!nextArchive.length) nextArchive = archive
    if (nextArchive.length > 40) nextArchive = nextArchive.slice(-40)

    // 条目：保留原有启停/暂避状态，按 LLM 结果压缩
    const now = Date.now()
    const norm = t => String(t).replace(/[\s，。；、!？?!.]/g, '')
    const effOf = it => it.on === false ? 'off' : (it.coolUntil && it.coolUntil > now ? 'cool' : 'on')
    const normal = items.filter(it => effOf(it) === 'on')
    const cooling = items.filter(it => effOf(it) === 'cool')
    const off = items.filter(it => effOf(it) === 'off')
    const src = nowCN().slice(5, 10).replace('-', '月') + '日总结'

    // 1) 长效条目（纯文本）：同文保留原启停状态/来源
    let merged = (Array.isArray(o.items) ? o.items : [])
      .map(x => String(x).trim())
      .filter(Boolean)
      .slice(0, 10)
      .map(line => {
        const hit = normal.concat(cooling).find(it => norm(it.text) === norm(line))
        return hit ? { ...hit, text: line } : { text: line, on: true, src, ts: now }
      })
    if (!merged.length) merged = normal.filter(it => !timedState(it))

    // 2) 区间/周期特征：同文以最新一次为准（只更新 from/to/周期），历史发生留在 archive
    const timedIn = (Array.isArray(o.timed) ? o.timed : [])
      .filter(t => t && t.text && (t.from || t.to))
      .slice(0, 5)
    const timedMerged = timedIn.map(t => {
      const text = stripDatePrefix(String(t.text).trim()).slice(0, 60)
      const prev = normal.concat(cooling).find(it => norm(it.text) === norm(text))
      const cycleDays = Math.max(0, Math.min(90, +t.cycleDays || 0))
      const durationDays = Math.max(0, Math.min(30, +t.durationDays || 0))
      const base = prev ? { ...prev, text } : { text, on: true, coolUntil: 0, src, ts: now }
      return {
        ...base,
        kind: t.kind === 'event' ? 'event' : 'cycle',
        from: normDate(t.from) || base.from || '',
        to: normDate(t.to) || base.to || '',
        cycleDays: cycleDays || base.cycleDays || 0,
        durationDays: durationDays || base.durationDays || 0,
        updatedAt: now
      }
    })

    // 3) 原有区间条目没被本次结果覆盖的保留（模型漏输出不丢失）；一次性区间过期的自动清理
    const timedTexts = new Set(timedMerged.map(it => norm(it.text)))
    const keptTimed = items.filter(it => (it.from || it.to) && !timedTexts.has(norm(it.text)))
    const keptTimedClean = keptTimed.filter(it => !(timedState(it) === 'expired' && it.on !== false))

    // 4) 文本条目与区间条目按文本去重
    const mergedClean = merged.filter(it => !timedTexts.has(norm(it.text)))
    const mergedTexts = new Set(mergedClean.map(it => norm(it.text)))
    items = mergedClean
      .concat(timedMerged)
      .concat(keptTimedClean.filter(it => !mergedTexts.has(norm(it.text))))
      .concat(cooling.filter(it => !mergedTexts.has(norm(it.text)) && !timedTexts.has(norm(it.text))))
      .concat(off)
    if (items.length > 20) items = items.slice(0, 20)

    // 注入串：区间/周期带状态标签；过期的一次性区间不注入
    const keepNormal = items
      .filter(it => effOf(it) === 'on' && timedState(it) !== 'expired')
      .map(it => profileLine(it))
    const keepCool = items.filter(it => effOf(it) === 'cool').map(it => it.text)
    const profile = keepNormal.concat(keepCool.length ? ['[近期暂避] ' + keepCool.join('；')] : []).join('\n')

    const data = { profile, profileItems: items, profileArchive: nextArchive, profileUpdatedAt: now, updatedAt: now }
    try {
      const col = db.collection('prefs')
      const cur = await col.where(scopeWhere).limit(1).get()
      if (cur.data.length) await col.doc(cur.data[0]._id).update({ data })
      else if (familyId) await col.add({ data: { familyId, createdBy: OPENID, people: [], ...data } })
      else await col.add({ data: { openid: OPENID, people: [], ...data } })
    } catch (e) {
      console.warn('[chat] 档案写库失败:', e.errMsg || e.message)
      return { profile, profileItems: items, archive: nextArchive, summarizedCount: sessions.length, persisted: false }
    }

    // 标记已总结（总结后再聊过会因 updatedAt 更新而再次进入待总结）
    await Promise.all(sessions.map(s =>
      db.collection('chats').doc(s._id).update({ data: { summarizedAt: now } }).catch(() => { })
    ))

    return { profile, profileItems: items, archive: nextArchive, summarizedCount: sessions.length, profileUpdatedAt: now }
  } catch (e) {
    console.warn('[chat] 档案总结失败:', e.message || e)
    return { error: '总结失败：' + (e.message || e), profileItems: items, archive, summarizedCount: 0 }
  }
}

/* ---------- 天气（Open-Meteo 免费无 key，服务端调用避开小程序域名白名单） ---------- */
const WEATHER_CODE = {
  0: '晴', 1: '基本晴', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '毛毛雨', 53: '毛毛雨', 55: '浓毛毛雨', 61: '小雨', 63: '中雨', 65: '大雨',
  66: '冻雨', 67: '强冻雨', 71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '阵雨', 82: '强阵雨', 85: '阵雪', 86: '阵雪',
  95: '雷阵雨', 96: '雷阵雨伴冰雹', 99: '雷阵雨伴冰雹'
}
const weatherMemo = {}   // 城市/经纬度 -> {ts, data}，缓存 30 分钟

function seasonNow() {
  const m = new Date(Date.now() + 8 * 3600 * 1000).getUTCMonth() + 1
  return m >= 3 && m <= 5 ? '春' : m >= 6 && m <= 8 ? '夏' : m >= 9 && m <= 11 ? '秋' : '冬'
}

/** 经纬度 → 城市名（BigDataCloud 免费逆地理，无 key；失败时由调用方兜底） */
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
    latitude = lat
    longitude = lon
    name = (await reverseCity(lat, lon)) || '当前位置'
  } else {
    if (!city) return null
    const g = await httpsJson('https://geocoding-api.open-meteo.com/v1/search?name=' +
      encodeURIComponent(city) + '&count=1&language=zh&format=json', { timeout: 8000 })
    const loc = (JSON.parse(g.body.toString('utf8')).results || [])[0]
    if (!loc) return null
    latitude = loc.latitude
    longitude = loc.longitude
    name = loc.name || city
  }

  const w = await httpsJson('https://api.open-meteo.com/v1/forecast?latitude=' + latitude +
    '&longitude=' + longitude +
    '&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1',
    { timeout: 8000 })
  const wdata = JSON.parse(w.body.toString('utf8'))
  const cur = wdata.current || {}
  const d = wdata.daily || {}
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

/** 小票文本预处理：先砍掉明显非食材行，给 LLM/朴素解析降噪 */
function filterReceiptLines(text) {
  const lineBlacklist = [
    /^$/, /合计|应收|实收|收款|找零|应付|金额|小计|总计/i,
    /会员|积分|储值|卡|卡号|优惠|折扣|促销|满减|赠品|活动|礼券|券|抵用/i,
    /收银员|销售|导购|机号|台号|编号|工号|柜号/i,
    /电话|地址|门店|店铺|商城|超市|广场|大厦|中心/i,
    /欢迎|谢谢|光临|再见|请慢用/i,
    /\d{4}[./-]\d{1,2}[./-]\d{1,2}|月\d+日|\d{1,2}:\d{2}/,  // 日期时间
    /发票|税|税率|增值税/i,
    /备注|说明|操作|打印|录单|修改/i
  ]
  const out = []
  for (const line of String(text).split(/\n+/)) {
    const s = line.trim()
    if (!s) continue
    if (lineBlacklist.some(r => r.test(s))) continue
    // 整行都是数字/价格/符号，也丢
    if (/^[\d０-９.．,，:：*xX×#\-()（）¥￥\s]+$/.test(s)) continue
    out.push(s)
  }
  return out.join('\n')
}

/** 小票文本的朴素食材提取（Mock/LLM 失败兜底）：
 *  只留「1~10 字中文段」，丢价格/单位/噪声前缀 */
function naiveIngredients(text) {
  const cleaned = filterReceiptLines(text)
  const out = new Set()
  for (const line of cleaned.split(/\n+/)) {
    if (!line.trim()) continue
    // 去掉数字、价格、符号，留中文段
    const s = line
      .replace(/[0-9０-９.．,，:：*xX×#\-()（）%\/\\]+/g, ' ')
      .replace(/(kg|KG|g|G|ml|ML|mL|l|L|斤|两|克|升|盒|袋|瓶|罐|包|片|根|个|颗|把|段|块|只|头|份|付|对|副|双)/gi, ' ')
      .replace(/元|￥|¥|人民币|rmb/i, ' ')
    const seen = new Set()
    for (const seg of s.split(/\s+/)) {
      const t = seg.replace(/^[^\u4e00-\u9fa5]+|[^\u4e00-\u9fa5]+$/g, '')
      if (t.length >= 2 && t.length <= 10 && /[\u4e00-\u9fa5]/.test(t) && !seen.has(t)) {
        seen.add(t)
        out.add(t)
      }
    }
  }
  // 二次过滤：含日期/数量数字的、纯常见噪声词的，再丢一遍
  const noiseWords = new Set(['商品', '规格', '单位', '数量', '单价', '金额', '名称', '编码', '条码', '货号', '产品'])
  return [...out].filter(t => !noiseWords.has(t)).slice(0, 40)
}

/** LLM 返回的食材名二次清洗：去掉明显不是食材的条目 */
function sanitizeIngredients(arr) {
  const noise = /^(小计|合计|总计|金额|单价|数量|单位|规格|优惠|折扣|会员|积分|促销|赠品|活动|满减|应收|实收|找零|发票|税率|电话|地址|门店|店铺|商城|超市|广场|欢迎|谢谢|光临|日期|时间|备注|收银员|机号|编号)$/
  const tplike = /[0-9０-９]{2,}|kg|ml|元|￥|¥|元|rmb/i
  return [...new Set(arr.map(x => String(x).trim())
    .filter(t => t.length >= 2 && t.length <= 12 && /[\u4e00-\u9fa5]/.test(t))
    .filter(t => !noise.test(t))
    .filter(t => !tplike.test(t)))]
}

/* ---------- 小票食材提取：LLM 归一化（Mock/失败走朴素解析） ---------- */
async function extractIngredients(event) {
  const raw = String(event.text || '').slice(0, 3000)
  if (!raw.trim()) return { items: [] }
  // 先过滤掉明显不是食材的行，让 LLM 只看有意义的内容
  const cleaned = filterReceiptLines(raw)
  if (!cleaned.trim()) return { items: [] }
  if (event.mock === true || !cfg.API_KEY) return { items: naiveIngredients(raw) }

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
    if (Array.isArray(arr)) {
      items = sanitizeIngredients(arr.map(x => String(x).trim().slice(0, 12)))
    }
    if (!items.length) items = naiveIngredients(raw)
    return { items, cleanedLines: cleaned.split('\n').length }
  } catch (e) {
    console.warn('[chat] 食材提取失败，用朴素解析:', e.message || e)
    return { items: naiveIngredients(raw) }
  }
}

/* ---------- LLM 额度：usage 集合按 openid 记 {used, date, limit, vip} ---------- */
async function usageCol() {
  const db = profileDb()
  try { await db.createCollection('usage') } catch (e) { /* 已存在 */ }
  return db.collection('usage')
}

const isAdminOpenid = openid => (cfg.ADMIN_OPENIDS || []).includes(openid)

// 普通用户日限额（VIP 无限）
const NORMAL_DAILY_LIMIT = 10

// 全局 5min 滑窗：跨所有用户的并发上限，超限则 VIP 继续 / 普通用户自动降级
const GLOBAL_WINDOW_BUCKETS = 5   // 5 个 1min 桶 = 5min
const GLOBAL_WINDOW_LIMIT = 10   // 5min 内总调用数 > 10 触发降级

/** 当前分钟桶 key，形如 2026-12-01-17-45（北京时间） */
function minuteBucket() {
  const d = new Date(Date.now() + 8 * 3600e3)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCHours()).padStart(2, '0')}-${String(d.getUTCMinutes()).padStart(2, '0')}`
}

/** 取最近 N 个分钟桶 key（按北京时间） */
function recentBuckets(n) {
  const out = []
  for (let i = n - 1; i >= 0; i--) {
    const t = Date.now() - i * 60000 + 8 * 3600e3
    const d = new Date(t)
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}-${String(d.getUTCHours()).padStart(2, '0')}-${String(d.getUTCMinutes()).padStart(2, '0')}`)
  }
  return out
}

/** 读 usage 文档；vip 默认 true（当前用户全是 VIP），历史数据自动补齐 vip 字段 */
async function getUsageDoc(openid) {
  if (!openid) return { openid: '', used: 0, date: nowCN().slice(0, 10), limit: cfg.DEFAULT_DAILY_LIMIT, vip: true }
  const col = await usageCol()
  const r = await col.where({ openid }).limit(1).get()
  const today = nowCN().slice(0, 10)
  let doc = r.data[0]
  const needsVipPatch = !doc || doc.vip === undefined
  if (!doc) {
    await col.add({ data: { openid, used: 0, date: today, updatedAt: Date.now(), vip: true } })
    doc = { openid, used: 0, date: today, vip: true }
  } else if (doc.date !== today || needsVipPatch) {
    const patch = { updatedAt: Date.now() }
    if (doc.date !== today) { patch.used = 0; patch.date = today }
    if (needsVipPatch) patch.vip = true
    await col.doc(doc._id).update({ data: patch })
    Object.assign(doc, patch)
  }
  return doc
}

function limitOf(doc) {
  if (!doc) return cfg.DEFAULT_DAILY_LIMIT
  if (doc.vip === true) {
    // VIP：文档级 limit（管理员可手动收紧）或全局默认
    return doc.limit !== undefined && doc.limit !== null ? doc.limit : cfg.DEFAULT_DAILY_LIMIT
  }
  // 普通用户：文档级 limit 或默认 10 次/天
  return doc.limit !== undefined && doc.limit !== null ? doc.limit : NORMAL_DAILY_LIMIT
}

/** 真实 LLM 调用前扣减；VIP / 管理员无限；普通用户 10 次/天 */
async function consumeQuota(openid) {
  if (isAdminOpenid(openid)) return { ok: true, unlimited: true, vip: true }
  const doc = await getUsageDoc(openid)
  const limit = limitOf(doc)
  const vip = doc.vip === true
  if (vip || limit === -1) return { ok: true, unlimited: true, limit, vip }
  if ((doc.used || 0) >= limit) return { ok: false, used: doc.used || 0, limit, vip }
  const col = await usageCol()
  const r = await col.where({ openid }).limit(1).get()
  await col.doc(r.data[0]._id).update({ data: { used: (doc.used || 0) + 1, date: nowCN().slice(0, 10), updatedAt: Date.now() } })
  return { ok: true, used: (doc.used || 0) + 1, limit, vip }
}
/** LLM 调用失败时退还预扣的额度 */
async function refundQuota(openid, q) {
  if (!openid || !q || !q.ok || q.unlimited || isAdminOpenid(openid)) return
  const col = await usageCol()
  const r = await col.where({ openid }).limit(1).get()
  if (!r.data || !r.data[0]) return
  const used = Math.max(0, (r.data[0].used || 0) - 1)
  await col.doc(r.data[0]._id).update({ data: { used, updatedAt: Date.now() } })
}

/* ---------- 全局 5min 滑窗：跨所有用户的并发上限 ---------- */
// 用 profileDb() 里的 global_slots 集合，按分钟存桶：{bucket, count, updatedAt}
async function acquireGlobalSlot() {
  try {
    const db = profileDb()
    const col = db.collection('global_slots')
    const bucket = minuteBucket()
    // 当前桶 +1（原子操作失败时就当是第一次创建，重新 add）
    try {
      await col.where({ bucket }).update({ data: { count: db.command.inc(1), updatedAt: Date.now() } })
    } catch {
      await col.add({ data: { bucket, count: 1, updatedAt: Date.now() } })
    }
    // 累加最近 5 个桶
    const buckets = recentBuckets(GLOBAL_WINDOW_BUCKETS)
    const r = await col.where({ bucket: db.command.in(buckets) }).limit(50).get()
    const total = (r.data || []).reduce((s, d) => s + (d.count || 0), 0)
    return { ok: true, total, bucket }
  } catch (e) {
    // 滑窗检查失败（集合不存在等）：不阻塞，放行
    console.warn('[chat] 全局滑窗检查失败，放行:', e.message || e)
    return { ok: true, total: 0, bucket: 'unknown' }
  }
}

/** 友好文案：给前端直接展示的 tips，内部错误 detail 只打日志 */
const FRIENDLY = {
  quota: '今日额度已用完，明天再来试试，或联系管理员调整。',
  degraded: '当前请求较多，暂以精简模式为你生成结果，稍后再试可获得完整推荐。',
  rateLimit: '当前请求较多，请稍等片刻再试（通常几十秒后恢复）。',
  upstream: '服务繁忙，请稍后再试。',
  generic: '出了点小问题，请稍后再试。'
}

/** 把上游错误映射为固定友好文案；detail 仅打日志不回传 */
function sanitize(e) {
  const msg = String(e && (e.message || e) || '')
  if (/HTTP 429|上游限流|Rate limit|Too Many Requests/i.test(msg)) return { status: 'rate_limited', tips: FRIENDLY.rateLimit }
  if (/HTTP [45]\d\d|上游.*失败|upstream|timeout|ETIMEDOUT|ECONN/i.test(msg)) return { status: 'upstream_error', tips: FRIENDLY.upstream }
  return { status: 'error', tips: FRIENDLY.generic }
}

exports._getUsageDoc = getUsageDoc     // 供本地测试
exports._consumeQuota = consumeQuota   // 供本地测试
exports._refundQuota = refundQuota     // 供本地测试
exports._acquireGlobalSlot = acquireGlobalSlot
exports._FRIENDLY = FRIENDLY
exports._sanitize = sanitize

exports.main = async event => {
  const t0 = Date.now()
  const { OPENID } = cloud.getWXContext()

  // 旁路：身份（管理员配置用）
  if (event.action === 'whoami') {
    const { OPENID } = cloud.getWXContext()
    return { openid: OPENID, isAdmin: isAdminOpenid(OPENID) }
  }

  // 旁路：管理员额度管理（list / set / reset）
  if (event.action === 'admin') {
    const { OPENID } = cloud.getWXContext()
    if (!isAdminOpenid(OPENID)) return { error: '无权限：仅小程序管理员可操作' }
    const today = nowCN().slice(0, 10)
    if (event.op === 'list') {
      const col = await usageCol()
      const r = await col.limit(200).get()
      return {
        items: r.data.map(d => ({
          openid: d.openid,
          used: d.used || 0,
          date: d.date,
          limit: limitOf(d),
          isAdmin: isAdminOpenid(d.openid)
        }))
      }
    }
    if (event.op === 'set') {
      const target = String(event.openid || '')
      const limit = parseInt(event.limit, 10)
      if (!target || isNaN(limit)) return { error: '参数缺失：openid / limit' }
      await getUsageDoc(target)
      const col = await usageCol()
      const r = await col.where({ openid: target }).limit(1).get()
      if (!r.data.length) return { error: '用户不存在' }
      await col.doc(r.data[0]._id).update({ data: { limit, updatedAt: Date.now() } })
      return { ok: true, limit }
    }
    if (event.op === 'reset') {
      const target = String(event.openid || '')
      if (!target) return { error: '参数缺失：openid' }
      await getUsageDoc(target)
      const col = await usageCol()
      const r = await col.where({ openid: target }).limit(1).get()
      if (!r.data.length) return { error: '用户不存在' }
      await col.doc(r.data[0]._id).update({ data: { used: 0, date: today, updatedAt: Date.now() } })
      return { ok: true }
    }
    return { error: '未知 op：' + event.op }
  }

  // 旁路：小票食材提取
  if (event.action === 'extractIngredients') return extractIngredients(event)

  // 旁路：天气查询（聊天页顶部小徽章用；支持城市名或用户授权的经纬度）
  if (event.action === 'weather') {
    const c = String(event.city || '').trim()
    const lat = Number(event.lat)
    const lon = Number(event.lon)
    const hasCoord = Number.isFinite(lat) && Number.isFinite(lon) && lat > -90 && lat < 90 && lon > -180 && lon < 180
    if (!c && !hasCoord) return { error: '缺少城市或经纬度' }
    try {
      const w = await getWeather(c, hasCoord ? lat : null, hasCoord ? lon : null)
      return w ? { weather: w } : { error: '未找到该城市' }
    } catch (e) {
      return { error: '天气获取失败：' + (e.message || e) }
    }
  }

  // 旁路：档案提取（由前端在会话存档后节流触发）
  if (event.action === 'extractProfile') return extractProfile(event)
  if (event.action === 'summarizeProfile') return summarizeProfile(event)

  // 旁路：家庭共享上下文（个人用户自动跳过）
  if (event.action === 'contextGet') return contextGet(OPENID)
  if (event.action === 'contextSave') return contextSave(event, OPENID)

  const message = String(event.message || '').trim()
  if (!message) return { error: '请输入内容' }
  const fullHistory = Array.isArray(event.history) ? event.history.slice(-40) : []
  const people = Array.isArray(event.people) ? event.people : []
  let digest = String(event.digest || '')
  // 后端实时拉画像：按本次选中的用餐人分别取，未选中的人不参与，避免画像混用
  const profile = await liveProfile(OPENID, people)
  const repertoires = Array.isArray(event.repertoires)
    ? event.repertoires.filter(x => typeof x === 'string' && x.trim()).slice(0, 12) : []
  const avoidNow = Array.isArray(event.avoidNow)
    ? event.avoidNow.filter(a => a && a.name).slice(0, 10) : []
  const less = Array.isArray(event.less)
    ? event.less.filter(l => l && l.name).slice(0, 10) : []
  // 本次推荐结构（前端转盘下发）与最近吃/推过的菜（带天数，用于排除重复）
  const plan = event.plan && typeof event.plan === 'object' ? event.plan : null
  const avoidRecent = Array.isArray(event.avoidRecent)
    ? event.avoidRecent.filter(x => x && x.name).slice(0, 40) : []
  // 兼容旧客户端：只有菜名没有天数的，按「刚推荐过」处理
  if (!avoidRecent.length && Array.isArray(event.recent)) {
    event.recent.filter(x => typeof x === 'string' && x.trim()).slice(0, 16)
      .forEach(name => avoidRecent.push({ name, days: 0, kind: 'offered' }))
  }
  const note = event.note ? String(event.note).slice(0, 200) : ''
  const historyNotes = event.historyNotes ? String(event.historyNotes).slice(0, 600) : ''
  // Mock 开关（页面可切）：显式 true/false 优先，未传则按云端配置
  const useMock = event.mock === true || (event.mock !== false && (cfg.MOCK || !cfg.API_KEY))

  // 天气（非 LLM 调用，Mock 模式也获取，便于整链路测试；失败不阻塞）
  const city = String(event.city || '').trim()
  const lat = Number(event.lat)
  const lon = Number(event.lon)
  const hasCoord = Number.isFinite(lat) && Number.isFinite(lon) && lat > -90 && lat < 90 && lon > -180 && lon < 180
  let weather = null
  if (city || hasCoord) {
    try { weather = await getWeather(city, hasCoord ? lat : null, hasCoord ? lon : null) } catch (e) { console.warn('[chat] 天气获取失败:', e.message || e) }
  }
  const inventory = Array.isArray(event.inventory)
    ? event.inventory.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().slice(0, 12)).slice(0, 40) : []
  // 库存使用方式：strict=只用现有食材；free=可额外采购（默认）
  const invMode = event.invMode === 'strict' && inventory.length ? 'strict' : 'free'

  if (!useMock && !cfg.API_KEY) {
    return { status: 'degraded', tips: FRIENDLY.upstream, ...mockReply(message, people, inventory, profile, invMode, plan) }
  }

  // 先查滑窗超限：VIP 继续用真 LLM；普通用户自动降级切 Mock
  let globalSlot = { ok: true, total: 0 }
  let globalTooHigh = false
  if (!useMock) {
    globalSlot = await acquireGlobalSlot()
    globalTooHigh = globalSlot.total > GLOBAL_WINDOW_LIMIT
  }

  // 历史超过阈值：压缩旧消息为摘要，本轮用「摘要 + 最近 2 轮」作上下文
  let kept
  if (fullHistory.length > COMPACT_THRESHOLD) {
    const c = await compactHistory(digest, fullHistory)
    digest = c.digest
    kept = c.kept
  }

  // 用户显式 Mock / 滑窗超限自动降级 / 无 API_KEY：都走 mockReply
  const autoDegraded = !useMock && globalTooHigh && globalSlot.ok
  const doMock = useMock || autoDegraded || (event.mock !== false && !cfg.API_KEY)
  if (doMock) {
    const m = mockReply(message, people, inventory, profile, invMode, plan)
    if (weather) m.intro = `（当前 ${weather.city} ${weather.desc} ${weather.temp}°C · ${seasonNow()}季）` + m.intro
    if (kept) { m.digest = digest; m.kept = kept }
    const out = autoDegraded
      ? { status: 'degraded', tips: FRIENDLY.degraded, ...m }
      : m
    return out
  }

  let q = null
  try {
    // 额度：真实 LLM 主调用按次预扣（管理员/VIP 不限；普通用户 10 次/天）
    q = await consumeQuota(OPENID)
    if (!q.ok) {
      console.warn('[chat] 日额度用完 openid=' + OPENID + ' used=' + q.used + ' limit=' + q.limit)
      return { status: 'quota_exhausted', tips: FRIENDLY.quota, quota: q }
    }
    // 总预算钉在函数 60s 超时内：剩余多少用多少，至少留 10s
    const budget = Math.max(10000, Math.min(cfg.TIMEOUT_MS, 58000 - (Date.now() - t0)))
    const msgs = [{ role: 'system', content: buildSystem(people, profile, digest, repertoires, avoidNow, less, weather, inventory, invMode, plan, avoidRecent, note, historyNotes) },
                  ...(kept || fullHistory), { role: 'user', content: message }]
    const out = await llmCallWithTools(msgs, cfg.MAX_TOKENS, budget, { thinking: false })
    // 三重解析：严格 JSON → 容错/自愈 → 散文确定性还原
    const exp = planExpect(plan)
    let parsed = parseDishes(out.text) || coerceFromProse(out.text)
    if (parsed && parsed.dishes) parsed.dishes = fillKinds(parsed.dishes, exp)
    const base = kept ? { digest, kept } : {}
    // 校对菜名：必须是本地菜谱库里真实存在的菜；未命中的回传前端标记，避免自造菜名被当成真菜
    const toReply = async p => {
      let unverified = []
      try {
        const chk = await Promise.all(p.dishes.map(async d => {
          try {
            const rr = await cloud.callFunction({ name: 'recipes', data: { mode: 'exact', name: d.name } })
            return { name: d.name, hit: !!(rr && rr.result && rr.result.hit) }
          } catch { return { name: d.name, hit: true } }   // 校验失败不误伤
        }))
        unverified = chk.filter(x => !x.hit).map(x => x.name)
      } catch { }
      return { type: 'dishes', intro: p.intro, dishes: p.dishes, ...base, ...(unverified.length ? { unverified } : {}) }
    }
    // 数量必须对上本次结构，少于要求在旧逻辑里会被当成成功返回（前端只看到 1 道）
    const enough = p => !!p && Array.isArray(p.dishes) && p.dishes.length >= exp.count
    if (enough(parsed)) {
      parsed.dishes = parsed.dishes.slice(0, exp.count)
      return await toReply(parsed)
    }

    // 空返回 / 截断 / 数量不足：统一走一次「精简补全」，步骤与食材压短，保证能塞进 max_tokens
    let best = parsed && Array.isArray(parsed.dishes) && parsed.dishes.length ? parsed : null
    const left = 58000 - (Date.now() - t0)
    if (left > 15000) {
      try {
        const retryMsgs = [
          msgs[0],
          ...(kept || fullHistory),
          { role: 'user', content: message }
        ]
        // 截断的 JSON 不要回灌给模型，否则它容易照抄半截内容
        const raw = String(out.text || '')
        if (raw && !/^\s*[{`\[]/.test(raw)) retryMsgs.push({ role: 'assistant', content: raw.slice(0, 3000) })
        retryMsgs.push({
          role: 'user',
          content: `上面的结果不完整（${best ? best.dishes.length : 0}/${exp.count} 道）或格式不合格。请重新输出 JSON：必须正好 ${exp.count} 道菜，荤 ${exp.meat} 道、素 ${exp.veg} 道、汤 ${exp.soup} 道；每道菜 ingredients 不超过 6 项、steps 不超过 4 步，文字尽量短，只输出 JSON。`
        })
        const fix = await llmCall(retryMsgs, cfg.MAX_TOKENS, Math.min(left - 3000, 45000), { thinking: false, temperature: 0.8 })
        let p2 = parseDishes(fix.text) || coerceFromProse(fix.text)
        if (p2 && p2.dishes) p2.dishes = fillKinds(p2.dishes, exp)
        if (enough(p2)) {
          p2.dishes = p2.dishes.slice(0, exp.count)
          return await toReply(p2)
        }
        if (p2 && Array.isArray(p2.dishes) && (!best || p2.dishes.length > best.dishes.length)) best = p2
      } catch (e) { console.log('[chat] 补全重试失败', e.message || e) }
    }

    // 仍不足：如实告知还差几道，不假装已经配好一桌
    if (best && best.dishes.length) {
      const got = best.dishes.length
      const mark = `（还差 ${exp.count - got} 道没生成完，可以点「换一批」继续）`
      const intro = (best.intro ? `${best.intro} ` : '') + mark
      return await toReply({ ...best, intro })
    }

    console.log(`[chat] 解析失败 finish_reason=${out.finishReason} 原文前500: ${String(out.text || '').slice(0, 500)}`)
    if (out.finishReason === 'length') {
      return { type: 'text', text: '生成内容较长，已返回当前能给出的部分，点「换一批」可重新生成。', ...base }
    }
    if (/^\s*[{`\[]/.test(String(out.text || ''))) {
      return { type: 'text', text: '本次生成格式异常，请点「换一批」再试。', ...base }
    }
    return { type: 'text', text: stripMd(out.text || '') || '（本次未生成内容，请重试）', ...base }
  } catch (e) {
    console.warn('[chat] main catch:', e.message || e)
    await refundQuota(OPENID, q).catch(err => console.warn('[chat] 退还额度失败:', err.message || err))
    const s = sanitize(e)
    return { status: s.status, tips: s.tips }
  }
}
