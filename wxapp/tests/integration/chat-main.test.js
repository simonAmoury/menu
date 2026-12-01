'use strict'
// 集成测试：mock 掉 https（LLM）与 cloud.callFunction（recipes），跑通 exports.main 主流程。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { loadChat, todayCN } = require('../helpers/harness')
const { fiveDishes, truncatedJson } = require('../fixtures/llm-samples')

const OPENID = 'u1'

function setup({ seed, cfg, callFunction } = {}) {
  const recipesCalls = []
  const handler = callFunction || (async ({ name, data }) => {
    recipesCalls.push({ name, data })
    if (data && data.mode === 'tool') {
      const kw = {}
      for (const k of (data.keywords || [])) kw[k] = [{ name: k, cat: '测试', hasCover: false }]
      return { result: { keywordResult: kw } }
    }
    return { result: { hit: true } }
  })
  const ctx = loadChat({
    cfg: Object.assign({ DEFAULT_DAILY_LIMIT: -1 }, cfg),
    seed,
    getOpenid: () => OPENID,
    callFunction: handler
  })
  return { ...ctx, recipesCalls }
}

const FIVE_PLAN = { mode: 'table', count: 5, meat: 3, veg: 1, soup: 1, diners: 5 }
const people = [{ id: 'p1', name: '爸爸', avoid: ['海鲜'], prefer: ['清淡'] }]

const event = (over = {}) => ({
  message: '5人的一整桌（3荤1素1汤，共5道），按家人口味和忌口来',
  history: [],
  people,
  plan: FIVE_PLAN,
  inventory: [],
  invMode: 'free',
  avoidRecent: [{ name: '红烧肉', days: 0, kind: 'eaten' }],
  note: '',
  mock: false,
  ...over
})

test('主流程：正常返回 5 道，结构/提示词/参数都对', async () => {
  const { fn, net } = setup()
  net.pushText(JSON.stringify(fiveDishes))

  const r = await fn.main(event())

  assert.equal(r.type, 'dishes')
  assert.equal(r.dishes.length, 5)
  assert.deepEqual(r.dishes.map(d => d.kind), ['荤', '荤', '荤', '素', '汤'])
  assert.equal(r.unverified, undefined, '菜名校验全部命中时不应带 unverified')

  assert.equal(net.requests.length, 1)
  const body = net.requests[0].body
  assert.equal(body.model, 'deepseek-v4.1-flash')
  assert.equal(body.max_tokens, 8192)
  assert.equal(body.stream, false)
  assert.deepEqual(body.thinking, { type: 'disabled' }, '主推荐也要关闭思考，避免 token 被吃满')
  assert.equal(body.tool_choice, 'auto')
  assert.equal(body.tools[0].function.name, 'search_recipes')

  const sys = body.messages[0].content
  assert.match(sys, /汇总忌口[^）]*）：海鲜/)
  assert.match(sys, /共 5 道菜：荤菜 3 道、素菜 1 道、汤 1 道/)
  assert.match(sys, /本次严禁出现的菜[^：]*：红烧肉（今天吃过）/)
  assert.equal(body.messages[body.messages.length - 1].content, event().message)
})

test('主流程：模型先调 search_recipes 再出 JSON（工具轮次可用）', async () => {
  const { fn, net, recipesCalls } = setup()
  net.pushToolCalls([{
    id: 'call_1',
    type: 'function',
    function: { name: 'search_recipes', arguments: JSON.stringify({ keywords: ['红烧鸡翅'] }) }
  }])
  net.pushText(JSON.stringify(fiveDishes))

  const r = await fn.main(event())

  assert.equal(r.type, 'dishes')
  assert.equal(r.dishes.length, 5)
  assert.equal(net.requests.length, 2)
  const second = net.requests[1].body.messages
  assert.ok(second.some(m => m.role === 'tool' && m.tool_call_id === 'call_1'))
  assert.ok(recipesCalls.some(c => c.name === 'recipes' && c.data.mode === 'tool'))
})

test('截断后精简重试成功：第一次 2 道 → 补全请求 → 返回完整 5 道', async () => {
  const { fn, net } = setup()
  net.pushText(truncatedJson, 'length')
  net.pushText(JSON.stringify(fiveDishes))

  const r = await fn.main(event())

  assert.equal(r.type, 'dishes')
  assert.equal(r.dishes.length, 5)
  assert.equal(net.requests.length, 2, '应正好重试一次')

  const retry = net.requests[1].body
  const last = retry.messages[retry.messages.length - 1].content
  assert.match(last, /上面的结果不完整（2\/5 道）/)
  assert.match(last, /必须正好 5 道菜，荤 3 道、素 1 道、汤 1 道/)
  assert.match(last, /ingredients 不超过 6 项、steps 不超过 4 步/)
  assert.equal(retry.tools, undefined, '补全请求不再给工具，省 token')
  assert.equal(retry.temperature, 0.8)
  // 截断的原始 JSON 不回灌给模型，避免照抄半截
  assert.equal(retry.messages.some(m => m.role === 'assistant'), false)
})

test('重试仍不足：保留已生成的菜，并如实提示还差几道', async () => {
  const { fn, net } = setup()
  net.pushText(truncatedJson, 'length')
  net.pushText(JSON.stringify({
    intro: '先给你两道',
    dishes: fiveDishes.dishes.slice(0, 2)
  }))

  const r = await fn.main(event())

  assert.equal(r.type, 'dishes')
  assert.equal(r.dishes.length, 2)
  assert.match(r.intro, /还差 3 道没生成完/)
  assert.match(r.intro, /点「换一批」继续/)
})

test('完全解析失败 + finish_reason=length：给出可操作文案而非空菜卡', async () => {
  const { fn, net } = setup()
  net.pushText('这不是 JSON，只是一段说了一半的话', 'length')
  net.pushText('')   // 重试也空

  const r = await fn.main(event())

  assert.equal(r.type, 'text')
  assert.match(r.text, /推荐内容太长被截断了/)
})

test('额度耗尽：不发起任何 LLM 请求，直接返回额度提示', async () => {
  const { fn, net } = setup({
    seed: { usage: [{ openid: OPENID, used: 5, date: todayCN(), limit: 5 }] }
  })

  const r = await fn.main(event())

  assert.match(r.error, /今日真实 LLM 额度已用完（5 次\/天，已用 5 次）/)
  assert.equal(net.requests.length, 0)
})

test('Mock 模式：不发 LLM，返回菜卡且数量跟随 plan', async () => {
  const { fn, net } = setup()
  const r = await fn.main(event({ mock: true }))

  assert.equal(net.requests.length, 0)
  assert.equal(r.type, 'dishes')
  assert.equal(r.dishes.length, 5)
  assert.match(r.intro, /【Mock 模式】/)
})

test('空消息直接报错，不触发画像/额度', async () => {
  const { fn, net } = setup()
  const r = await fn.main(event({ message: '   ' }))
  assert.deepEqual(r, { error: '请输入内容' })
  assert.equal(net.requests.length, 0)
})
