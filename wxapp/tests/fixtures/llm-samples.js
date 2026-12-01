'use strict'
// 共享 fixture：真实格式的 LLM 返回 / 截断样本 / 画像数据样本。
// 菜名选常见家常菜，方便与 recipes 数据包做精确校验时对照。

const dish = (name, kind, reason, ingredients, steps, missing = []) => ({
  name, kind, reason, ingredients, steps, missing
})

const fiveDishes = {
  intro: '降温了，来一桌热乎又不重样的。',
  dishes: [
    dish('红烧鸡翅', '荤', '爸爸不吃海鲜，鸡翅稳当，孩子也抢着吃',
      [{ name: '鸡中翅', amount: '10只' }, { name: '生抽', amount: '2勺' }],
      ['鸡翅两面划刀，冷水下锅焯水', '冰糖炒糖色，下鸡翅裹匀', '加生抽和热水没过，小火焖 20 分钟', '大火收汁']),
    dish('青椒肉丝', '荤', '经典下饭菜，十分钟出锅',
      [{ name: '猪里脊', amount: '200克' }, { name: '青椒', amount: '2个' }],
      ['肉丝加淀粉生抽腌 10 分钟', '热油滑散肉丝盛出', '炒青椒断生，回锅肉丝调味']),
    dish('番茄牛腩', '荤', '炖一锅，第二天还能拌面',
      [{ name: '牛腩', amount: '500克' }, { name: '番茄', amount: '3个' }],
      ['牛腩焯水后煸炒', '加番茄炒出沙', '加热水炖 60 分钟', '调味收汁']),
    dish('蒜蓉西兰花', '素', '清口解腻，配色也好看',
      [{ name: '西兰花', amount: '1颗' }, { name: '蒜', amount: '4瓣' }],
      ['西兰花掰小朵焯水 1 分钟', '蒜末爆香', '下西兰花大火翻炒调味']),
    dish('玉米排骨汤', '汤', '一锅汤把整顿饭的温度提起来',
      [{ name: '排骨', amount: '400克' }, { name: '玉米', amount: '1根' }],
      ['排骨焯水洗净', '加玉米和姜片炖 50 分钟', '出锅前加盐'])
  ]
}

// 被 max_tokens 截断：前两道完整，第三道在字符串中间断掉（无收尾引号/括号）
const truncatedJson = `{"intro":"今天降温，来一桌热乎的。","dishes":[
  {"name":"红烧鸡翅","kind":"荤","reason":"孩子爱吃，做法稳","ingredients":[{"name":"鸡中翅","amount":"10只"}],"steps":["焯水","炒糖色","焖 20 分钟"]},
  {"name":"蒜蓉西兰花","kind":"素","reason":"解腻","ingredients":[{"name":"西兰花","amount":"1颗"}],"steps":["焯水","蒜末爆香","快炒"]},
  {"name":"冬瓜排骨汤","kind":"汤","reason":"暖身","ingredients":[{"name":"排骨","amount":"400克"},{"name":"冬瓜","amount":"30`

// 模型不听话、返回散文/Markdown（keketoken 代理会忽略 response_format）
const proseAnswer = `今天这几道菜都比较下饭，做法也不复杂。

**菜名：番茄炒蛋**
酸甜开胃，孩子最爱。
食材：番茄2个、鸡蛋3个、小葱1根
步骤：
1. 鸡蛋打散炒至凝固盛出
2. 番茄切块炒出汁
3. 倒回鸡蛋翻匀，撒葱花出锅

**菜名：青椒肉丝**
经典下饭。
食材：猪里脊200克、青椒2个
做法：
1. 肉丝腌制 10 分钟
2. 热油滑散肉丝盛出
3. 炒青椒后回锅调味`

// 只有做法没有「菜名：」小标题，需要靠首行标题兜底
const headingProse = `## 香煎豆腐
食材：老豆腐1块、小葱2根
做法：
1. 豆腐切厚片，厨房纸吸干水分
2. 平底锅少油，两面煎至金黄
3. 淋生抽撒葱花出锅`

// 画像数据：全局条目 + 按人条目（含关闭、暂避、过期区间）
const profilePrefsDoc = {
  openid: 'u1',
  profileItems: [
    { text: '全家口味偏清淡', on: true, src: '10月20日总结', ts: 1 },
    { text: '周末才做硬菜', on: true, src: '10月20日总结', ts: 1 },
    { text: '不吃香菜', on: false, src: '手动添加', ts: 1 }
  ],
  profileByPerson: {
    p1: {
      updatedAt: 1,
      items: [
        { text: '海鲜过敏', on: true, src: '10月20日对话', ts: 1 },
        { text: '最近胃不舒服，少油', on: true, coolUntil: Date.now() + 86400000, src: '9月1日总结', ts: 1 }
      ]
    },
    p2: {
      updatedAt: 1,
      items: [
        { text: '爱吃辣', on: true, src: '10月20日对话', ts: 1 },
        { text: '入秋后常喝汤', on: true, from: '2026-09-01', to: '2026-11-01', src: '9月1日总结', ts: 1 }
      ]
    },
    p3: {
      updatedAt: 1,
      items: [
        { text: '感冒三天，忌生冷', on: true, from: '2026-01-01', to: '2026-01-03', src: '1月1日总结', ts: 1 }
      ]
    }
  },
  profile: '全家口味偏清淡\n周末才做硬菜'
}

const chatsDocs = [
  {
    _id: 'c1', openid: 'u1', updatedAt: 1000, summarizedAt: 0,
    messages: [
      { role: 'user', kind: 'text', text: '昨天吃了红烧肉，今天想吃清淡点' },
      { role: 'assistant', kind: 'dishes', intro: '来点清爽的', dishes: [{ name: '清蒸鲈鱼' }, { name: '蒜蓉西兰花' }] }
    ]
  },
  {
    _id: 'c2', openid: 'u1', updatedAt: 2000, summarizedAt: 0,
    messages: [
      { role: 'user', kind: 'text', text: '孩子想吃番茄炒蛋' },
      { role: 'assistant', kind: 'text', text: '番茄炒蛋要先炒蛋再炒番茄' }
    ]
  },
  {
    _id: 'c3', openid: 'u1', updatedAt: 3000, summarizedAt: 3000,
    messages: [{ role: 'user', kind: 'text', text: '已经总结过的会话' }]
  }
]

module.exports = {
  dish, fiveDishes, truncatedJson, proseAnswer, headingProse,
  profilePrefsDoc, chatsDocs
}
