'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { loadChat } = require('../helpers/harness')

const { fn } = loadChat()
const planExpect = p => fn._planExpect(p)
const fillKinds = (d, e) => fn._fillKinds(d, e)

test('planExpect：dish 模式固定 1 道荤菜，忽略下发的 count', () => {
  assert.deepEqual(planExpect({ mode: 'dish', count: 5, meat: 2, veg: 2, soup: 1 }),
    { count: 1, meat: 1, veg: 0, soup: 0 })
  assert.deepEqual(planExpect({ mode: 'dish' }), { count: 1, meat: 1, veg: 0, soup: 0 })
})

test('planExpect：未传 plan 时按默认 3 道、无汤、荤略多于素', () => {
  assert.deepEqual(planExpect(undefined), { count: 3, meat: 2, veg: 1, soup: 0 })
  assert.deepEqual(planExpect(null), { count: 3, meat: 2, veg: 1, soup: 0 })
})

test('planExpect：数量 0 / 1 / 5 / 8 的边界与夹取', () => {
  // 0 是假值，被当作「未下发」回落到默认 3 道（前端最低只会下发 1）
  assert.deepEqual(planExpect({ count: 0 }), { count: 3, meat: 2, veg: 1, soup: 0 })
  assert.deepEqual(planExpect({ count: 1 }), { count: 1, meat: 1, veg: 0, soup: 0 })
  assert.deepEqual(planExpect({ count: 5 }), { count: 5, meat: 3, veg: 2, soup: 0 })
  assert.deepEqual(planExpect({ count: 8 }), { count: 8, meat: 4, veg: 4, soup: 0 })
  assert.equal(planExpect({ count: 99 }).count, 8)
  assert.equal(planExpect({ count: -3 }).count, 1)
})

test('planExpect：汤为 0 时不占菜数，荤素按剩余数量分配', () => {
  assert.deepEqual(planExpect({ count: 6, soup: 0, meat: 3 }), { count: 6, meat: 3, veg: 3, soup: 0 })
  assert.deepEqual(planExpect({ count: 6, meat: 3 }), { count: 6, meat: 3, veg: 3, soup: 0 })
})

test('planExpect：汤数夹到 0~2，字符串数字也能识别', () => {
  assert.deepEqual(planExpect({ count: '5', meat: '2', soup: '1' }), { count: 5, meat: 2, veg: 2, soup: 1 })
  assert.equal(planExpect({ count: 5, soup: 9 }).soup, 2)
  assert.equal(planExpect({ count: 5, soup: -1 }).soup, 0)
})

test('planExpect：荤数按「去掉汤」后的剩余菜数夹取，结构总数不超标', () => {
  const e = planExpect({ count: 5, meat: 5, soup: 1 })
  assert.equal(e.meat, 4)
  assert.equal(e.veg, 0)
  assert.equal(e.meat + e.veg + e.soup, e.count)
})

test('fillKinds：按 荤 → 素 → 汤 顺序补齐缺失的 kind', () => {
  const out = fillKinds([{ name: 'A' }, { name: 'B' }, { name: 'C' }],
    { count: 3, meat: 1, veg: 1, soup: 1 })
  assert.deepEqual(out.map(d => d.kind), ['荤', '素', '汤'])
})

test('fillKinds：模型已给出的 kind 不被覆盖', () => {
  const out = fillKinds([{ name: '汤', kind: '汤' }, { name: '素', kind: '素' }, { name: '荤' }],
    { count: 3, meat: 1, veg: 1, soup: 1 })
  assert.deepEqual(out.map(d => d.kind), ['汤', '素', '荤'])
})

test('fillKinds：超出结构的菜默认归为荤', () => {
  const out = fillKinds([{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }],
    { count: 3, meat: 1, veg: 1, soup: 1 })
  assert.deepEqual(out.map(d => d.kind), ['荤', '素', '汤', '荤'])
})

test('fillKinds：非法 kind 视为缺失并重新分配', () => {
  const out = fillKinds([{ name: 'A', kind: '肉' }], { count: 1, meat: 0, veg: 1, soup: 0 })
  assert.equal(out[0].kind, '素')
})

test('fillKinds：汤配额为 0 时不会凭空补出汤', () => {
  const out = fillKinds([{ name: 'A' }, { name: 'B' }], { count: 2, meat: 2, veg: 0, soup: 0 })
  assert.deepEqual(out.map(d => d.kind), ['荤', '荤'])
})

test('fillKinds：不修改入参对象', () => {
  const input = [{ name: 'A' }]
  fillKinds(input, { count: 1, meat: 1, veg: 0, soup: 0 })
  assert.equal(input[0].kind, undefined)
})
