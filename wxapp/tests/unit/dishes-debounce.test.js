'use strict'
// 计数类接口防抖：做这道菜 / 不爱吃 在窗口内重复提交不累加
const test = require('node:test')
const assert = require('node:assert')
const { loadDishes, silenceConsole } = require('../helpers/harness')

function quiet(fn) {
  let restore = () => {}
  return Promise.resolve()
    .then(() => { restore = silenceConsole(); return fn() })
    .finally(() => restore())
}

test('防抖：8 秒内连点「做这道菜」只 +1，厨榜也只记一次', () => quiet(async () => {
  const { fn, fakeDb } = loadDishes({ getOpenid: () => 'u_a' })

  const r1 = await fn.main({ action: 'feedback', name: '青椒肉丝', kind: 'adopt' })
  assert.equal(r1.adoptCount, 1)
  assert.ok(!r1.debounced)

  const r2 = await fn.main({ action: 'feedback', name: '青椒肉丝', kind: 'adopt' })
  assert.equal(r2.ok, true)
  assert.equal(r2.debounced, true, '第二次应被防抖拦截')
  assert.equal(r2.adoptCount, 1, '计数保持 1')

  const logs = fakeDb.docs('cook_logs')
  assert.equal(logs.length, 1)
  assert.equal(logs[0].times, 1, '厨榜次数也不应被连点抬高')
}))

test('防抖：窗口过后再次提交可以正常累加', () => quiet(async () => {
  const { fn } = loadDishes({
    getOpenid: () => 'u_a',
    seed: {
      dishes: [{
        openid: 'u_a', name: '青椒肉丝', adoptCount: 2, rejectCount: 0,
        coolUntil: 0, lastAdoptAt: Date.now() - 9000,
        lastActionKind: 'adopt', lastActionAt: Date.now() - 9000
      }]
    }
  })

  const r = await fn.main({ action: 'feedback', name: '青椒肉丝', kind: 'adopt' })
  assert.ok(!r.debounced)
  assert.equal(r.adoptCount, 3)
}))

test('防抖：adopt 之后立刻 reject 属于不同计数，不应被拦', () => quiet(async () => {
  const { fn } = loadDishes({ getOpenid: () => 'u_a' })

  await fn.main({ action: 'feedback', name: '红烧肉', kind: 'adopt' })
  const r = await fn.main({ action: 'feedback', name: '红烧肉', kind: 'reject' })
  assert.ok(!r.debounced)
  assert.equal(r.adoptCount, 1)
  assert.equal(r.rejectCount, 1)
}))

test('防抖：不同菜互不影响', () => quiet(async () => {
  const { fn } = loadDishes({ getOpenid: () => 'u_a' })

  await fn.main({ action: 'feedback', name: '红烧肉', kind: 'adopt' })
  const r = await fn.main({ action: 'feedback', name: '清蒸鲈鱼', kind: 'adopt' })
  assert.ok(!r.debounced)
  assert.equal(r.adoptCount, 1)
}))
