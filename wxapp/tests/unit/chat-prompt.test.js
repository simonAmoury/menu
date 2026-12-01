'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { loadChat } = require('../helpers/harness')

const { fn } = loadChat()
const build = (...args) => fn._buildSystem(...args)

const people = [
  { name: '爸爸', avoid: ['海鲜', '香菜'], prefer: ['清淡'] },
  { name: '妈妈', avoid: ['海鲜'], prefer: ['辣'] }
]
const base = (over = {}) => ({
  people: over.people !== undefined ? over.people : people,
  profile: over.profile || '',
  digest: over.digest || '',
  repertoires: over.repertoires || [],
  avoidNow: over.avoidNow || [],
  less: over.less || [],
  weather: over.weather || null,
  inventory: over.inventory || [],
  invMode: over.invMode || 'free',
  plan: over.plan !== undefined ? over.plan : { mode: 'table', count: 5, meat: 3, veg: 1, soup: 1, diners: 4 },
  avoidRecent: over.avoidRecent || [],
  note: over.note || '',
  historyNotes: over.historyNotes || ''
})

function render(o) {
  const k = base(o)
  return build(k.people, k.profile, k.digest, k.repertoires, k.avoidNow, k.less,
    k.weather, k.inventory, k.invMode, k.plan, k.avoidRecent, k.note, k.historyNotes)
}

test('buildSystem：用餐人、汇总忌口去重、汇总偏好都进提示词', () => {
  const s = render({})
  assert.match(s, /在为 爸爸、妈妈（共 4 人）配今晚的菜/)
  assert.match(s, /汇总忌口（任何一人列出的，全桌严格避开[^）]*）：海鲜、香菜/)
  assert.match(s, /汇总偏好：清淡、辣/)
  assert.match(s, /- 爸爸：忌口\[海鲜、香菜\]，偏好\[清淡\]/)
})

test('buildSystem：人数取勾选人数与 plan.diners 的较大值', () => {
  const s = render({ plan: { mode: 'table', count: 3, meat: 2, veg: 1, soup: 0, diners: 6 } })
  assert.match(s, /共 6 人/)
})

test('buildSystem：table 模式写清菜数与荤素汤结构', () => {
  const s = render({})
  assert.match(s, /这次要配一整桌，共 5 道菜：荤菜 3 道、素菜 1 道、汤 1 道/)
  assert.match(s, /按 4 人份配量/)
})

test('buildSystem：dish 模式只推一道，不出现整桌结构', () => {
  const s = render({ plan: { mode: 'dish', count: 4 } })
  assert.match(s, /这次只推荐 1 道菜（单菜场景，不要凑成一桌）/)
})

test('buildSystem：汤为 0 时明确写「不配汤」', () => {
  const s = render({ plan: { mode: 'table', count: 4, meat: 2, veg: 2, soup: 0, diners: 3 } })
  assert.match(s, /荤菜 2 道、素菜 2 道、不配汤/)
})

test('buildSystem：画像原文注入，保留按人分块', () => {
  const s = render({ profile: '【爸爸】\n海鲜过敏\n【通用】\n全家口味偏清淡' })
  assert.match(s, /用户画像（已按本次用餐人分别列出，只代表对应的人，不要跨人套用）/)
  assert.match(s, /【爸爸】\n海鲜过敏/)
  assert.match(s, /【通用】/)
})

test('buildSystem：最近吃过的菜（7 天内）进入严禁清单', () => {
  const s = render({
    avoidRecent: [
      { name: '红烧肉', days: 0, kind: 'eaten' },
      { name: '可乐鸡翅', days: 3, kind: 'eaten' }
    ]
  })
  assert.match(s, /本次严禁出现的菜（最近刚吃过，重复会让人反感）：红烧肉（今天吃过）、可乐鸡翅（3天前吃过）/)
  assert.match(s, /同菜不同名/)
})

test('buildSystem：推荐过没采用的菜只降权；超过 7 天的旧菜也降权', () => {
  const s = render({
    avoidRecent: [
      { name: '糖醋里脊', days: 1, kind: 'offered', times: 2 },
      { name: '酸菜鱼', days: 10, kind: 'eaten' }
    ]
  })
  assert.match(s, /糖醋里脊（1天前推荐过，累计推荐 2 次都没做）/)
  assert.match(s, /酸菜鱼（10天前推荐过，没有采用）/)
  assert.doesNotMatch(s, /本次严禁出现的菜/)
})

test('buildSystem：用户原话优先级最高，并要求把「昨天吃了X」加入排除', () => {
  const s = render({ note: '昨天吃了红烧肉，今天想吃鱼' })
  assert.match(s, /用户这次的原话\/额外要求（优先级最高，必须满足）：昨天吃了红烧肉，今天想吃鱼/)
  assert.match(s, /把这道菜加入本次排除清单/)
})

test('buildSystem：历史线索只用于提取偏好', () => {
  const s = render({ historyNotes: '用户：孩子不吃辣' })
  assert.match(s, /用户最近说过的话（只用来提取偏好和「最近吃过什么」[\s\S]*用户：孩子不吃辣/)
})

test('buildSystem：strict 库存要求 missing 固定空数组，free 要求列缺料', () => {
  const strict = render({ inventory: ['鸡蛋', '番茄'], invMode: 'strict' })
  assert.match(strict, /主料和配菜只能使用「现有食材」清单里的/)
  assert.match(strict, /missing 字段固定为 \[\]/)
  const free = render({ inventory: ['鸡蛋'], invMode: 'free' })
  assert.match(free, /必须增加字段 missing/)
})

test('buildSystem：天气与季节提示', () => {
  const s = render({ weather: { city: '杭州', desc: '小雨', temp: 12, tmin: 9, tmax: 15 } })
  assert.match(s, /当前天气（杭州）：小雨，12°C（今日 9~15°C）/)
  assert.match(s, /当前季节：[春夏秋冬]季/)
})

test('buildSystem：没有用餐人时写「未指定」，忌口写「无」', () => {
  const s = render({ people: [], plan: { mode: 'table', count: 3 } })
  assert.match(s, /在为 未指定（共 1 人）配今晚的菜/)
  assert.match(s, /汇总忌口[^）]*）：无/)
})

test('buildSystem：硬性要求同桌主料不重复（历史 bug 糖醋排骨+冬瓜排骨汤 的提示词约束）', () => {
  const s = render({})
  assert.match(s, /同一种主料（排骨、鸡、牛、猪、鱼等）全桌只能出现一次，主菜和汤都算在内/)
})

test('buildSystem：禁止 Markdown 与固定 JSON 输出结构', () => {
  const s = render({})
  assert.match(s, /禁止 Markdown/)
  assert.match(s, /\{"intro":"一句话总览","dishes":\[\{"name":"菜名","kind":"荤\|素\|汤"/)
})
