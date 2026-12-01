'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { loadChat } = require('../helpers/harness')
const {
  fiveDishes, truncatedJson, proseAnswer, headingProse
} = require('../fixtures/llm-samples')

const { fn } = loadChat()

const parseDishes = raw => fn._parseDishes(raw)
const coerceFromProse = raw => fn._coerceFromProse(raw)

test('parseDishes：标准 JSON 正常解析并归一化', () => {
  const p = parseDishes(JSON.stringify(fiveDishes))
  assert.ok(p, '应解析成功')
  assert.equal(p.intro, fiveDishes.intro)
  assert.equal(p.dishes.length, 5)
  assert.equal(p.dishes[0].name, '红烧鸡翅')
  assert.deepEqual(p.dishes[0].ingredients[0], { name: '鸡中翅', amount: '10只' })
  assert.equal(p.dishes[0].steps.length, 4)
  assert.deepEqual(p.dishes[0].missing, [])
})

test('parseDishes：剥掉 ```json 代码块与 <think> 思考残留', () => {
  const raw = '<think>这里可能也有 { 括号 } </think>\n```json\n' + JSON.stringify(fiveDishes) + '\n```'
  const p = parseDishes(raw)
  assert.ok(p)
  assert.equal(p.dishes.length, 5)
})

test('parseDishes：缺 name 的菜被丢弃，多余字段被忽略', () => {
  const raw = JSON.stringify({
    intro: 'x',
    dishes: [
      { kind: '荤', reason: '没有名字' },
      { name: '青椒肉丝', kind: '荤', extra: 'ignore me' }
    ]
  })
  const p = parseDishes(raw)
  assert.equal(p.dishes.length, 1)
  assert.equal(p.dishes[0].name, '青椒肉丝')
  assert.equal(p.dishes[0].extra, undefined)
})

test('parseDishes：尾逗号与全角标点可修复', () => {
  const l1 = '{"intro":"热乎的","dishes":[{"name":"番茄炒蛋","kind":"素","steps":["炒蛋"],},]}'
  const p1 = parseDishes(l1)
  assert.ok(p1)
  assert.equal(p1.dishes[0].name, '番茄炒蛋')

  const l2 = '{"intro"："家常菜","dishes":[{"name"："番茄炒蛋","kind"："素","reason"："酸甜"}]}'
  const p2 = parseDishes(l2)
  assert.ok(p2, '全角冒号应被 L2 修复')
  assert.equal(p2.dishes[0].kind, '素')
})

test('parseDishes：空字符串 / null / 纯散文都返回 null', () => {
  assert.equal(parseDishes(''), null)
  assert.equal(parseDishes(null), null)
  assert.equal(parseDishes(undefined), null)
  assert.equal(parseDishes('今天想吃点清淡的，有什么推荐吗？'), null)
})

test('parseDishes：被 max_tokens 截断时自愈，只保留完整菜品', () => {
  const p = parseDishes(truncatedJson)
  assert.ok(p, '截断样本应被自愈')
  assert.equal(p.dishes.length, 2, '第三道在字符串中间断掉，不能算完整')
  assert.deepEqual(p.dishes.map(d => d.name), ['红烧鸡翅', '蒜蓉西兰花'])
  assert.equal(p.intro, '今天降温，来一桌热乎的。')
})

test('parseDishes：第一道菜都没闭合时返回 null（不造假数据）', () => {
  assert.equal(parseDishes('{"intro":"x","dishes":[{"name":"红烧肉","kind":"荤","reason":"香'), null)
})

test('parseDishes：超过 8 道只保留前 8 道', () => {
  const dishes = Array.from({ length: 11 }, (_, i) => ({ name: '菜' + i, kind: '荤' }))
  const p = parseDishes(JSON.stringify({ intro: '', dishes }))
  assert.equal(p.dishes.length, 8)
})

test('parseDishes：菜名里的 Markdown 标记被清除并截断', () => {
  const p = parseDishes(JSON.stringify({
    intro: '**总览**',
    dishes: [{ name: '**红烧肉**', kind: '荤' }]
  }))
  assert.equal(p.dishes[0].name, '红烧肉')
  assert.equal(p.intro, '总览')
})

test('coerceFromProse：带「菜名：」小标题的散文还原成菜卡', () => {
  const p = coerceFromProse(proseAnswer)
  assert.ok(p, '散文应被确定性还原')
  assert.deepEqual(p.dishes.map(d => d.name), ['番茄炒蛋', '青椒肉丝'])
  const first = p.dishes[0]
  assert.ok(first.ingredients.some(x => x.name === '番茄' && x.amount === '2个'))
  assert.equal(first.steps.length, 3)
  assert.ok(first.reason.includes('酸甜'))
  assert.ok(p.intro.length > 0)
})

test('coerceFromProse：Markdown 标题 + 「做法」编号列表也能还原', () => {
  const p = coerceFromProse(headingProse)
  assert.ok(p)
  assert.equal(p.dishes.length, 1)
  assert.equal(p.dishes[0].name, '香煎豆腐')
  assert.equal(p.dishes[0].steps.length, 3)
})

test('coerceFromProse：纯聊天 / 空串返回 null', () => {
  assert.equal(coerceFromProse(''), null)
  assert.equal(coerceFromProse('今天随便吃点吧，我不挑。'), null)
})

test('stripMd：清掉加粗/下划线/反引号/标题，保留正文', () => {
  const s = fn._stripMd('## 标题\n**加粗** 与 __下划线__ 和 `代码`')
  assert.equal(s, '标题\n加粗 与 下划线 和 代码')
  assert.equal(fn._stripMd(null), '')
})
