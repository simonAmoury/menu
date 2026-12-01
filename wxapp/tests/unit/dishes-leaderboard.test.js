'use strict'
// 社区「今日厨榜」：写入去重、跨用户聚合、日期隔离
const test = require('node:test')
const assert = require('node:assert')
const { loadDishes, todayCN, silenceConsole } = require('../helpers/harness')
const { createFakeDb } = require('../helpers/fake-db')

function quiet(fn) {
  let restore = () => {}
  return Promise.resolve()
    .then(() => { restore = silenceConsole(); return fn() })
    .finally(() => restore())
}

test('厨榜：同一人同一天同一道菜只占一条，重复做只加次数', () => quiet(async () => {
  const { fn, fakeDb } = loadDishes({ getOpenid: () => 'u_a' })

  await fn.main({ action: 'feedback', name: '青椒肉丝', kind: 'adopt' })
  // 越过防抖窗口（8 秒）后再做一次：计数应继续累加
  const dishDoc = fakeDb.docs('dishes')[0]
  await fakeDb.db.collection('dishes').doc(dishDoc._id).update({ data: { lastActionAt: 0 } })
  await fn.main({ action: 'feedback', name: '青椒肉丝', kind: 'adopt' })

  const logs = fakeDb.docs('cook_logs')
  assert.equal(logs.length, 1, '同人同日同菜不应产生第二条流水')
  assert.equal(logs[0].times, 2)

  const lb = await fn.main({ action: 'leaderboard' })
  assert.equal(lb.day, todayCN())
  assert.equal(lb.items.length, 1)
  assert.deepEqual(lb.items[0], { name: '青椒肉丝', users: 1, times: 2 })
  assert.equal(lb.totalDishes, 1)
  assert.equal(lb.totalCookers, 1)
}))

test('厨榜：不同用户做同一道菜按人数累加', () => quiet(async () => {
  const fake = createFakeDb()
  const a = loadDishes({ db: fake.db, getOpenid: () => 'u_a' })
  const b = loadDishes({ db: fake.db, getOpenid: () => 'u_b' })
  const c = loadDishes({ db: fake.db, getOpenid: () => 'u_c' })

  await a.fn.main({ action: 'feedback', name: '红烧肉', kind: 'adopt' })
  await b.fn.main({ action: 'feedback', name: '红烧肉', kind: 'adopt' })
  await c.fn.main({ action: 'feedback', name: '清蒸鲈鱼', kind: 'adopt' })

  const lb = await a.fn.main({ action: 'leaderboard' })
  assert.equal(lb.items[0].name, '红烧肉')
  assert.equal(lb.items[0].users, 2)
  assert.equal(lb.items[1].name, '清蒸鲈鱼')
  assert.equal(lb.items[1].users, 1)
  assert.equal(lb.totalDishes, 2)
  assert.equal(lb.totalCookers, 3)
}))

test('厨榜：拒绝/暂避不写入流水，只有采纳才算做过', () => quiet(async () => {
  const { fn, fakeDb } = loadDishes({ getOpenid: () => 'u_a' })

  await fn.main({ action: 'feedback', name: '鱼香肉丝', kind: 'reject' })
  await fn.main({ action: 'feedback', name: '麻婆豆腐', kind: 'cool', coolUntil: Date.now() + 86400000 })

  assert.equal(fakeDb.docs('cook_logs').length, 0)
  const lb = await fn.main({ action: 'leaderboard' })
  assert.deepEqual(lb.items, [])
}))

test('厨榜：近 7 天按人数去重合并，同一人多次做同一道菜只算 1 人', () => quiet(async () => {
  const day = todayCN()
  const back = n => {
    const [y, m, d] = day.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d) + n * 86400e3).toISOString().slice(0, 10)
  }

  const { fn } = loadDishes({
    getOpenid: () => 'u_a',
    seed: {
      cook_logs: [
        { openid: 'u_a', day: back(-1), name: '红烧肉', times: 1 },
        { openid: 'u_a', day: back(-3), name: '红烧肉', times: 2 },
        { openid: 'u_b', day: back(-2), name: '红烧肉', times: 1 },
        { openid: 'u_c', day: back(0), name: '清蒸鲈鱼', times: 1 },
        { openid: 'u_d', day: back(-8), name: '昨天的菜', times: 1 }
      ]
    }
  })

  const week = await fn.main({ action: 'leaderboard', days: 7 })
  assert.equal(week.days, 7)
  assert.equal(week.from, back(-6))
  assert.equal(week.totalDishes, 2, '7 天窗口外的记录不应计入')
  assert.equal(week.totalCookers, 3)
  assert.deepEqual(week.items[0], { name: '红烧肉', users: 2, times: 4 })
  assert.deepEqual(week.items[1], { name: '清蒸鲈鱼', users: 1, times: 1 })

  const today = await fn.main({ action: 'leaderboard', days: 1 })
  assert.deepEqual(today.items.map(i => i.name), ['清蒸鲈鱼'])
}))

test('厨榜：只统计指定日期，历史日期不串到今天', () => quiet(async () => {
  const { fn, fakeDb } = loadDishes({
    getOpenid: () => 'u_a',
    seed: {
      cook_logs: [
        { openid: 'u_a', day: '2026-01-01', name: '昨天的菜', times: 1 },
        { openid: 'u_b', day: todayCN(), name: '今天的菜', times: 1 }
      ]
    }
  })

  const today = await fn.main({ action: 'leaderboard' })
  assert.deepEqual(today.items.map(i => i.name), ['今天的菜'])

  const past = await fn.main({ action: 'leaderboard', day: '2026-01-01' })
  assert.deepEqual(past.items.map(i => i.name), ['昨天的菜'])

  assert.equal(fakeDb.docs('cook_logs').length, 2, '查询不应写入任何数据')
}))
