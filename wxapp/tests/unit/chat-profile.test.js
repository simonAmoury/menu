'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { loadChat } = require('../helpers/harness')
const { profilePrefsDoc, chatsDocs } = require('../fixtures/llm-samples')

const withPrefs = (seed = {}) => loadChat({
  cfg: { MAX_TOKENS: 8192, DEFAULT_DAILY_LIMIT: -1 },
  getOpenid: () => 'u1',
  seed: { prefs: [profilePrefsDoc], ...seed }
})

function block(text, name) {
  const m = new RegExp(`【${name}】\\n([\\s\\S]*?)(?=\\n【|$)`).exec(text)
  return m ? m[1] : ''
}

test('liveProfile：按人分块、通用条目、暂避与过期条目的渲染', async () => {
  const { fn } = withPrefs()
  const text = await fn._liveProfile('u1', [
    { id: 'p1', name: '爸爸' },
    { id: 'p2', name: '妈妈' }
  ])

  assert.match(text, /【爸爸】/)
  assert.match(block(text, '爸爸'), /海鲜过敏/)
  assert.match(block(text, '爸爸'), /\[近期暂避\] 最近胃不舒服，少油/)
  assert.match(block(text, '妈妈'), /爱吃辣/)
  // 区间已过的一次性条目不再注入
  assert.doesNotMatch(text, /入秋后常喝汤/)
  // 关闭的条目、未选中的人都不出现
  assert.doesNotMatch(text, /不吃香菜/)
  assert.doesNotMatch(text, /感冒三天/)
  assert.match(block(text, '通用'), /全家口味偏清淡/)
  assert.match(block(text, '通用'), /周末才做硬菜/)
})

test('liveProfile：画像按人隔离，不跨人串味', async () => {
  const { fn } = withPrefs()
  const text = await fn._liveProfile('u1', [
    { id: 'p1', name: '爸爸' },
    { id: 'p2', name: '妈妈' }
  ])
  assert.doesNotMatch(block(text, '爸爸'), /爱吃辣/)
  assert.doesNotMatch(block(text, '妈妈'), /海鲜过敏/)
})

test('liveProfile：只注入本次勾选的人', async () => {
  const { fn } = withPrefs()
  const text = await fn._liveProfile('u1', [{ id: 'p2', name: '妈妈' }])
  assert.match(text, /【妈妈】/)
  assert.doesNotMatch(text, /【爸爸】/)
})

test('liveProfile：没有勾选任何人时只注入通用画像', async () => {
  const { fn } = withPrefs()
  const text = await fn._liveProfile('u1', [])
  assert.doesNotMatch(text, /【爸爸】/)
  assert.match(text, /【通用】/)
})

test('liveProfile：加入家庭后按 familyId 读取共享画像', async () => {
  const { fn } = withPrefs({
    family_members: [{ openid: 'u1', familyId: 'f1' }],
    prefs: [
      {
        familyId: 'f1',
        profileItems: [{ text: '家庭共享：周三吃面', on: true, ts: 1 }],
        profileByPerson: {}
      }
    ]
  })
  const text = await fn._liveProfile('u1', [])
  assert.match(text, /家庭共享：周三吃面/)
  assert.doesNotMatch(text, /全家口味偏清淡/, '不应再读个人文档')
})

test('summarizeProfile：调用 LLM 时关闭 thinking，且只总结未归档会话', async () => {
  const { fn, net, fakeDb } = withPrefs({ chats: chatsDocs })
  net.pushText(JSON.stringify({
    archive: [
      { date: '2026-11-20', text: '推荐了清蒸鲈鱼、蒜蓉西兰花' },
      { date: '2026-11-19', text: '孩子想吃番茄炒蛋' }
    ],
    items: ['口味偏清淡', '孩子爱吃番茄炒蛋'],
    timed: [{
      text: '生理期：饮食温补、避寒凉', kind: 'cycle',
      from: '2026-11-05', to: '2026-11-11', cycleDays: 28, durationDays: 7
    }]
  }))

  const r = await fn.main({ action: 'summarizeProfile' })

  assert.equal(net.requests.length, 1, '只应发起一次 LLM 请求')
  const body = net.requests[0].body
  assert.deepEqual(body.thinking, { type: 'disabled' }, '推理 token 会吃满 max_tokens，必须关思考')
  assert.equal(body.max_tokens, 8192)
  assert.equal(body.temperature, 0.3)
  assert.equal(body.presence_penalty, 0)
  assert.match(body.messages[0].content, /【已有历史档案】/)

  assert.equal(r.summarizedCount, 2)
  assert.deepEqual(r.archive.map(a => a.date), ['2026-11-19', '2026-11-20'])
  assert.ok(r.profileItems.some(i => i.text === '口味偏清淡'))
  const timed = r.profileItems.find(i => i.text.includes('生理期'))
  assert.equal(timed.kind, 'cycle')
  assert.equal(timed.cycleDays, 28)

  const chats = fakeDb.docs('chats')
  assert.ok(chats.find(c => c._id === 'c1').summarizedAt > 0)
  assert.ok(chats.find(c => c._id === 'c2').summarizedAt > 0)
  assert.equal(chats.find(c => c._id === 'c3').summarizedAt, 3000)
})

test('summarizeProfile：空输出 + finish_reason=length 时明确报「被截断」', async () => {
  const { fn, net } = withPrefs({ chats: chatsDocs })
  net.pushText('', 'length')
  const r = await fn.main({ action: 'summarizeProfile' })
  assert.match(r.error, /LLM 输出被截断/)
})

test('summarizeProfile：没有未总结会话时不请求 LLM', async () => {
  const { fn, net } = withPrefs({ chats: [chatsDocs[2]] })
  const r = await fn.main({ action: 'summarizeProfile' })
  assert.equal(r.summarizedCount, 0)
  assert.equal(net.requests.length, 0)
})
