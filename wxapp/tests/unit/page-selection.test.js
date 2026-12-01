'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { loadPage, createAppStub, wxStub } = require('../helpers/load-page')
const { loadChat } = require('../helpers/harness')

const PAGE = path.join(__dirname, '..', '..', 'miniprogram', 'pages', 'index', 'index.js')

const people = [
  { id: 'p1', name: '爸爸' },
  { id: 'p2', name: '妈妈' },
  { id: 'p3', name: '孩子' }
]

function setup() {
  const app = createAppStub(people)
  const page = loadPage(PAGE, { app, wxStub })
  return { app, page }
}

const counts = page => page.planCounts()

test('planCounts：按人数算出菜数与荤素汤结构（含汤）', () => {
  const { page } = setup()
  const cases = [
    [1, { count: 2, meat: 1, veg: 0, soup: 1 }],
    [2, { count: 3, meat: 1, veg: 1, soup: 1 }],
    [3, { count: 4, meat: 2, veg: 1, soup: 1 }],
    [4, { count: 4, meat: 2, veg: 1, soup: 1 }],
    [5, { count: 5, meat: 2, veg: 2, soup: 1 }],
    [6, { count: 5, meat: 2, veg: 2, soup: 1 }],
    [7, { count: 6, meat: 3, veg: 2, soup: 1 }],
    [8, { count: 6, meat: 3, veg: 2, soup: 1 }]
  ]
  for (const [diners, expect] of cases) {
    page.data.diners = diners
    page.data.soupOn = true
    page.data.structManual = null
    assert.deepEqual(counts(page), expect, `${diners} 人`)
  }
})

test('planCounts：关掉汤后菜数不变、汤位让给素菜', () => {
  const { page } = setup()
  page.data.diners = 2
  page.data.soupOn = false
  page.data.structManual = null
  assert.deepEqual(counts(page), { count: 3, meat: 2, veg: 1, soup: 0 })
})

test('planCounts：手动结构优先，至少保留 1 道', () => {
  const { page } = setup()
  page.data.structManual = { meat: 0, veg: 1, soup: 0 }
  assert.deepEqual(counts(page), { count: 1, meat: 0, veg: 1, soup: 0 })
  page.data.structManual = { meat: 2, veg: 0, soup: 2 }
  assert.deepEqual(counts(page), { count: 4, meat: 2, veg: 0, soup: 2 })
})

test('planCounts：dish 模式固定一道', () => {
  const { page } = setup()
  page.data.planMode = 'dish'
  page.data.diners = 8
  assert.deepEqual(counts(page), { count: 1, meat: 1, veg: 0, soup: 0 })
})

test('前后端结构口径一致（planCounts 传给 planExpect 不漂移）', () => {
  const { fn } = loadChat()
  const { page } = setup()
  for (const soupOn of [true, false]) {
    for (let diners = 1; diners <= 8; diners++) {
      page.data.planMode = 'table'
      page.data.structManual = null
      page.data.diners = diners
      page.data.soupOn = soupOn
      const front = page.planCounts()
      const server = fn._planExpect({ mode: 'table', ...front, diners })
      assert.deepEqual(server, front, `${diners} 人 / 汤 ${soupOn}`)
    }
  }
})

test('refreshPlan：摘要文案与所选家人同步', () => {
  const { app, page } = setup()
  app.globalData.mealSelection = ['p1', 'p2']
  page.data.selChips = [{ id: 'p1', name: '爸爸' }, { id: 'p2', name: '妈妈' }]
  page.data.diners = 2
  page.data.soupOn = true
  page.refreshPlan()
  assert.equal(page.data.dishCount, 3)
  assert.equal(page.data.planSummary, '2 人 · 1 荤 1 素 1 汤')
  assert.equal(page.data.selSummary, '爸爸、妈妈 · 2 人 · 3 道（1荤1素1汤）')
  assert.deepEqual(page.data.structShown, { meat: 1, veg: 1, soup: 1 })
})

test('人数选择走自定义弹层，选项超过 6 项也不受 showActionSheet 限制', () => {
  const { page } = setup()
  page.data.selChips = [{ id: 'p1', name: '爸爸' }, { id: 'p2', name: '妈妈' }]
  page.adjustDiners()
  assert.equal(page.data.pickerShow, true)
  assert.equal(page.data.pickerKey, 'diners')
  assert.equal(page.data.pickerOptions.length, 9, '跟随家人 + 8 个人数档位')
  assert.equal(page.data.pickerOptions[0].label, '跟随家人（2 人）')
  assert.ok(page.data.pickerOptions.length > 6)
})

test('pickOption：选「跟随家人」自动同步人数，手选人数后不再被覆盖', () => {
  const { app, page } = setup()
  app.globalData.mealSelection = ['p1', 'p2']
  page.data.selChips = [{ id: 'p1', name: '爸爸' }, { id: 'p2', name: '妈妈' }]
  page.adjustDiners()
  page.pickOption({ currentTarget: { dataset: { i: 0 } } })
  assert.equal(page.data.diners, 2)
  assert.equal(page.data.dinersManual, false)

  page.adjustDiners()
  page.pickOption({ currentTarget: { dataset: { i: 4 } } })  // 「4 人」
  assert.equal(page.data.diners, 4)
  assert.equal(page.data.dinersManual, true)

  // 之后勾选家人不再覆盖手改的人数
  app.globalData.mealSelection = ['p1']
  page.renderChips()
  assert.equal(page.data.diners, 4)
})

test('pickOption：荤素汤全调成 0 时兜底 1 道素菜', () => {
  const { page } = setup()
  page.data.diners = 2
  page.data.structManual = null
  const pick = (kind, value) => {
    page.adjustStruct({ currentTarget: { dataset: { kind } } })
    const i = page.data.pickerOptions.findIndex(o => o.value === value)
    page.pickOption({ currentTarget: { dataset: { i } } })
  }
  pick('soup', 0)
  pick('meat', 0)
  pick('veg', 0)
  const p = page.planCounts()
  assert.equal(p.count, 1)
  assert.equal(p.veg, 1)
  assert.deepEqual(page.data.structManual, { meat: 0, veg: 1, soup: 0 })
})

test('renderChips：未勾选的人收进 offChips，人数跟随勾选数', () => {
  const { app, page } = setup()
  app.globalData.mealSelection = ['p1', 'p3']
  page.renderChips()
  assert.equal(page.data.selChips.length, 2)
  assert.equal(page.data.offChips.length, 1)
  assert.equal(page.data.offChips[0].name, '妈妈')
  assert.equal(page.data.diners, 2)
  assert.equal(page.data.chips.length, 3)
})

test('renderChips：手改过人数后不再跟随勾选数', () => {
  const { app, page } = setup()
  app.globalData.mealSelection = ['p1']
  page.data.dinersManual = true
  page.data.diners = 5
  page.renderChips()
  assert.equal(page.data.diners, 5)
})

test('confirmPeopleModal：弹窗勾选结果写回全局并收起弹层', () => {
  const { app, page } = setup()
  page.data.chips = people.map(p => ({ ...p, on: false }))
  page.openPeopleModal()
  assert.equal(page.data.modalPeople.length, 3)
  page.toggleModalPerson({ currentTarget: { dataset: { id: 'p2' } } })
  page.confirmPeopleModal()
  assert.deepEqual(app.globalData.mealSelection, ['p2'])
  assert.equal(page.data.peopleModal, false)
  assert.equal(page.data.selChips.length, 1)
  assert.equal(page.data.selChips[0].name, '妈妈')
})

test('toggleChip：点选家人即切换全局选择', () => {
  const { app, page } = setup()
  page.data.chips = people.map(p => ({ ...p, on: false }))
  page.toggleChip({ currentTarget: { dataset: { id: 'p2' } } })
  assert.deepEqual(app.globalData.mealSelection, ['p2'])
  assert.equal(page.data.selChips.length, 1)
})
