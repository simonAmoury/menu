'use strict'
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const { loadRecipes } = require('../helpers/harness')

let fn
let sample = ''   // 数据包里真实存在的菜名（不带括号，便于验证归一化）

before(async () => {
  fn = loadRecipes().fn
  const r = await fn.main({ mode: 'browse', page: 0, size: 5 })
  assert.ok(r.items && r.items.length, '数据包应能正常加载（recipes.browse.json.gz）')
  sample = (r.items.find(x => !/[（(]/.test(x.name)) || r.items[0]).name
})

test('recipes：mode=exact 命中数据包里的真实菜名', async () => {
  const r = await fn.main({ mode: 'exact', name: sample })
  assert.equal(r.hit, true)
  assert.equal(r.recipe.name, sample)
  assert.ok(Array.isArray(r.recipe.ingredients))
  assert.ok(Array.isArray(r.recipe.steps))
})

test('recipes：exact 归一化能抹平括号注释（不做近义替换）', async () => {
  const r = await fn.main({ mode: 'exact', name: sample + '（家常）' })
  assert.equal(r.hit, true)
  assert.equal(r.recipe.name, sample)
})

test('recipes：exact 只认完全一致，近似菜名不命中', async () => {
  assert.equal((await fn.main({ mode: 'exact', name: sample + '阿猫阿狗' })).hit, false)
  assert.equal((await fn.main({ mode: 'exact', name: sample.slice(0, -1) })).hit, false)
  assert.deepEqual(await fn.main({ mode: 'exact', name: '' }), { hit: false })
})

test('recipes：mode=tool 按关键词返回候选，完全同名排第一', async () => {
  const r = await fn.main({ mode: 'tool', keywords: [sample, '红烧'] })
  const exact = r.keywordResult[sample]
  assert.ok(Array.isArray(exact) && exact.length, '真实菜名应有候选')
  assert.equal(exact[0].name, sample)
  assert.ok(exact.length <= 10)
  const hot = r.keywordResult['红烧']
  assert.ok(hot.length > 0)
  assert.ok(hot.every(x => x.name.includes('红烧')))
})

test('recipes：mode=tool 查不到时返回空数组（提示模型换菜）', async () => {
  const r = await fn.main({ mode: 'tool', keywords: ['绝不存在的菜名XYZ'] })
  assert.deepEqual(r.keywordResult['绝不存在的菜名XYZ'], [])
})

test('recipes：browse 关键词有完全一致时只返回它', async () => {
  const r = await fn.main({ mode: 'browse', kw: sample })
  assert.equal(r.items[0].name, sample)
  assert.equal(r.total, 1)
})

test('recipes：browse 支持关键词前缀搜索与分页', async () => {
  const p0 = await fn.main({ mode: 'browse', kw: '红烧', page: 0, size: 5 })
  assert.ok(p0.total > 0)
  assert.ok(p0.items.length <= 5)
  assert.ok(p0.items.every(x => x.name.includes('红烧')))
  if (p0.total > 5) {
    const p1 = await fn.main({ mode: 'browse', kw: '红烧', page: 1, size: 5 })
    assert.notEqual(p0.items[0].name, p1.items[0].name)
  }
})

test('recipes：browse 按大类/子分类严格过滤', async () => {
  const cats = await fn.main({ mode: 'cats' })
  assert.ok(cats.groups.length > 0)
  assert.ok(cats.leaves.length > 0)
  const g = cats.groups[0].name
  const r = await fn.main({ mode: 'browse', group: g, size: 10 })
  assert.ok(r.total > 0)
  assert.ok(r.items.every(x => x.group === g))
  const leaf = cats.leaves.find(x => x.group === g)
  const lr = await fn.main({ mode: 'browse', group: g, cat: leaf.name, size: 10 })
  assert.ok(lr.items.every(x => x.group === g && x.cat === leaf.name))
})

test('recipes：covers 只给精确命中的菜返回封面', async () => {
  const r = await fn.main({ mode: 'covers', names: [sample, '绝不存在的菜名XYZ'] })
  assert.equal(Object.keys(r.covers).includes('绝不存在的菜名XYZ'), false)
  if (r.covers[sample]) assert.match(r.covers[sample], /^https?:|^cloud:/)
})
