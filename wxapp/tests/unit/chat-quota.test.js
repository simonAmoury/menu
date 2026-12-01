'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { loadChat, todayCN } = require('../helpers/harness')

const fresh = () => loadChat({ cfg: { DEFAULT_DAILY_LIMIT: 3 } })

test('getUsageDoc：openid 为空时直接返回，不查也不建 usage 集合', async () => {
  const { fn, fakeDb } = fresh()
  for (const empty of ['', undefined, null]) {
    const doc = await fn._getUsageDoc(empty)
    assert.equal(doc.openid, '')
    assert.equal(doc.used, 0)
  }
  assert.equal(fakeDb.store.has('usage'), false, '不应触发 where({openid: undefined}) 或建集合')
})

test('getUsageDoc：首次调用自动建文档，日期为北京时间今天', async () => {
  const { fn, fakeDb } = fresh()
  await fn._getUsageDoc('u1')
  const rows = fakeDb.docs('usage')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].openid, 'u1')
  assert.equal(rows[0].used, 0)
  assert.equal(rows[0].date, todayCN())
})

test('getUsageDoc：跨天自动重置 used', async () => {
  const { fn, fakeDb } = loadChat({
    cfg: { DEFAULT_DAILY_LIMIT: 3 },
    seed: { usage: [{ openid: 'u1', used: 2, date: '2000-01-01' }] }
  })
  const doc = await fn._getUsageDoc('u1')
  assert.equal(doc.used, 0)
  assert.equal(fakeDb.docs('usage')[0].used, 0)
  assert.equal(fakeDb.docs('usage')[0].date, todayCN())
})

test('consumeQuota：不限额度（-1）直接放行，不写库', async () => {
  const { fn, fakeDb } = loadChat({ cfg: { DEFAULT_DAILY_LIMIT: -1 } })
  const r = await fn._consumeQuota('u1')
  assert.deepEqual(r, { ok: true, unlimited: true, limit: -1, vip: true })
  assert.equal(fakeDb.docs('usage').length, 1, '仍会建当天额度文档，但计数不变')
  assert.equal(fakeDb.docs('usage')[0].used, 0)
})

test('consumeQuota：管理员不受额度限制，也不写 usage', async () => {
  const { fn, fakeDb } = loadChat({
    cfg: { DEFAULT_DAILY_LIMIT: 1, ADMIN_OPENIDS: ['admin1'] }
  })
  const r = await fn._consumeQuota('admin1')
  assert.deepEqual(r, { ok: true, unlimited: true, vip: true })
  assert.equal(fakeDb.docs('usage').length, 0)
})

test('consumeQuota：按次预扣，达到上限后拒绝（普通用户 seed 显式 vip:false）', async () => {
  const { fn } = loadChat({
    cfg: { DEFAULT_DAILY_LIMIT: -1 },
    seed: { usage: [{ openid: 'u1', used: 0, date: todayCN(), vip: false, limit: 2 }] }
  })
  assert.deepEqual(await fn._consumeQuota('u1'), { ok: true, used: 1, limit: 2, vip: false })
  assert.deepEqual(await fn._consumeQuota('u1'), { ok: true, used: 2, limit: 2, vip: false })
  const third = await fn._consumeQuota('u1')
  assert.equal(third.ok, false)
  assert.equal(third.used, 2)
  assert.equal(third.limit, 2)
})

test('consumeQuota：limit=0 时一次都不放行', async () => {
  const { fn } = loadChat({
    cfg: { DEFAULT_DAILY_LIMIT: -1 },
    seed: { usage: [{ openid: 'u1', used: 0, date: todayCN(), vip: false, limit: 0 }] }
  })
  const r = await fn._consumeQuota('u1')
  assert.equal(r.ok, false)
  assert.equal(r.limit, 0)
})
