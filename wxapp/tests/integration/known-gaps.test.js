'use strict'
// 已知缺口回归：先于实现存在的产品问题，测试保持失败，等产品决策后修业务代码。
// 这两条不是测试脚手架写错——它们断言的是「历史 bug 不应复现」与「失败要退额度」。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { loadChat, todayCN } = require('../helpers/harness')

const OPENID = 'u1'

function setup({ seed, net } = {}) {
  return loadChat({
    cfg: { DEFAULT_DAILY_LIMIT: -1 },
    seed,
    getOpenid: () => OPENID,
    callFunction: async () => ({ result: { hit: true } }),
    net
  })
}

const baseEvent = {
  message: '来一桌',
  history: [],
  people: [{ id: 'p1', name: '爸爸', avoid: [], prefer: [] }],
  inventory: [],
  invMode: 'free',
  avoidRecent: [],
  note: '',
  mock: false
}

test('[回归缺口] 同桌同主料重复（糖醋排骨 + 冬瓜排骨汤）应被代码拦截，而不能只靠提示词', async () => {
  const { fn, net } = setup()
  net.pushText(JSON.stringify({
    intro: '一荤一素一汤',
    dishes: [
      { name: '糖醋排骨', kind: '荤', reason: '酸甜开胃', ingredients: [], steps: [] },
      { name: '冬瓜排骨汤', kind: '汤', reason: '暖身', ingredients: [], steps: [] },
      { name: '清炒时蔬', kind: '素', reason: '解腻', ingredients: [], steps: [] }
    ]
  }))
  const plan = { mode: 'table', count: 3, meat: 1, veg: 1, soup: 1, diners: 3 }

  const r = await fn.main({ ...baseEvent, plan })

  assert.equal(r.type, 'dishes')
  const names = r.dishes.map(d => d.name).join('、')
  assert.ok(
    (names.match(/排骨/g) || []).length <= 1,
    `同桌主料重复未被拦截：${names}。buildSystem 只有提示词约束，exports.main 没有主料去重/换菜逻辑。`
  )
})

test('[回归缺口] LLM 调用失败时应退还已预扣的额度', async () => {
  const { fn, net, fakeDb } = setup({
    seed: { usage: [{ openid: OPENID, used: 0, date: todayCN(), limit: 5 }] }
  })
  // llmCallRetry 最多重试 3 次（共 4 次请求），必须给够 4 条 500 才能让全部重试撞完、走最终失败分支
  for (let i = 0; i < 4; i++) net.pushStatus(500, 'upstream error')
  const plan = { mode: 'table', count: 3, meat: 2, veg: 1, soup: 0, diners: 2 }

  const r = await fn.main({ ...baseEvent, plan })

  assert.ok(r.tips, '失败时应返回友好文案（不再暴露原始错误）')
  const used = fakeDb.docs('usage')[0].used
  assert.equal(
    used, 0,
    `LLM 调用失败后预扣额度没有退还，用户白扣 1 次（当前 used=${used}）。consumeQuota 之后没有对应的 refund。`
  )
})
