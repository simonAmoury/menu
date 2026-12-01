// chat 云函数压缩/档案路由自测（桩掉 wx-server-sdk；LLM 无 key 走降级路径）
const Module = require('module')
const orig = Module._load
Module._load = function (request, ...a) {
  if (request === 'wx-server-sdk') {
    return {
      init() { }, DYNAMIC_CURRENT_ENV: 1,
      getWXContext: () => ({ OPENID: 'u1' }),
      database: () => ({
        collection: () => ({
          where: () => ({ limit: () => ({ get: async () => ({ data: [] }) }) })
        })
      })
    }
  }
  return orig.apply(this, arguments)
}
process.env.LLM_API_KEY = ''
const chat = require('../cloudfunctions/chat/index.js')
const ok = (n, c) => console.log((c ? '✓ ' : '✗ FAIL ') + n)

;(async () => {
  const r1 = await chat.main({ message: '今晚吃什么', history: [{ role: 'user', content: 'a' }], people: [] })
  ok('1 未超阈值不压缩', r1.type === 'dishes' && r1.digest === undefined)

  const big = []
  for (let i = 0; i < 21; i++) big.push({ role: i % 2 ? 'assistant' : 'user', content: '消息' + i })
  const r2 = await chat.main({ message: '今晚吃什么', history: big, people: [] })
  ok('2 超20条触发压缩(digest+kept=4)',
    typeof r2.digest === 'string' && r2.digest.length > 0 && Array.isArray(r2.kept) && r2.kept.length === 4)
  console.log('   digest 样例:', r2.digest.slice(0, 40) + '...')

  const r3 = await chat.main({ action: 'extractProfile', messages: [] })
  ok('3 extractProfile 空消息', r3.profile === '')

  const r4 = await chat.main({ action: 'extractProfile', messages: [{ role: 'user', kind: 'text', text: '我家有小孩不吃辣' }] })
  ok('4 extractProfile 返回画像(有key真调/无key兜底均为字符串)',
    typeof r4.profile === 'string')
  console.log('   profile 样例:', (r4.profile || '(空)').slice(0, 40))

  const r5 = await chat.main({ message: 'x', history: big, people: [], mock: true })
  ok('5 mock 模式也返回 kept', r5.type === 'dishes' && Array.isArray(r5.kept))
})().catch(e => { console.error('崩溃:', e); process.exit(1) })
