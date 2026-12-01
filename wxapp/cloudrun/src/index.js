// 菜谱助手云托管服务：单容器承载原 7 个云函数的全部接口
// 小程序端经 wx.cloud.callContainer 调用；OPENID 由微信侧注入请求头 x-wx-openid
//
// 路由策略：
//   - 业务主链路保持单一入口兼容：/chat 根据 body.action 分发（旧前端零改动）
//   - 同时为每个 action 注册独立路由 /weather /whoami 等，新前端可逐步迁移
//   - 其余模块（recipes/chats/dishes/prefs/dishimage/ocr）各自独立路由
const express = require('express')
const chat = require('./chat')
const recipes = require('./recipes')
const dishimage = require('./dishimage')
const prefs = require('./prefs')
const chats = require('./chats')
const dishes = require('./dishes')
const ocr = require('./ocr')

const app = express()
app.use(express.json({ limit: '1mb' }))

app.get('/', (req, res) => res.json({ ok: true, service: 'menu-api', time: Date.now() }))

/** 统一包装：从请求头取 x-wx-openid，捕获异常 */
const wrap = fn => async (req, res) => {
  const openid = req.header('x-wx-openid') || 'local-dev'
  try {
    res.json(await fn(req.body || {}, openid))
  } catch (e) {
    console.error(`[${req.path}]`, e)
    res.status(500).json({ error: '服务内部错误：' + (e.message || e) })
  }
}

/** /chat 统一入口：按 body.action 分发（兼容旧前端；body.action 为 chat 函数名） */
app.post('/chat', wrap(async (body, openid) => {
  const a = String(body.action || '').trim()
  if (!a) return chat.mainChat(body, openid)
  if (a === 'whoami') return chat.whoami(body, openid)
  if (a === 'admin') return chat.admin(body, openid)
  if (a === 'weather') return chat.weather(body, openid)
  if (a === 'extractIngredients') return chat.extractIngredients(body, openid)
  if (a === 'extractProfile') return chat.extractProfile(body, openid)
  if (a === 'summarizeProfile') return chat.summarizeProfile(body, openid)
  if (a === 'contextGet') return chat.contextGet(body, openid)
  if (a === 'contextSave') return chat.contextSave(body, openid)
  return chat.mainChat(body, openid)   // 未知 action 按主聊天处理
}))

/** 独立路由（新前端可逐步迁移至此，去掉 action 旁路模式） */
app.post('/whoami', wrap(chat.whoami))
app.post('/admin', wrap(chat.admin))
app.post('/weather', wrap(chat.weather))
app.post('/extractIngredients', wrap(chat.extractIngredients))
app.post('/extractProfile', wrap(chat.extractProfile))
app.post('/summarizeProfile', wrap(chat.summarizeProfile))
app.post('/contextGet', wrap(chat.contextGet))
app.post('/contextSave', wrap(chat.contextSave))

/** 其他业务模块（recipes/chats/dishes/prefs/dishimage）已经是 Express handler 签名 async(body, openid) */
app.post('/recipes', wrap(recipes))
app.post('/chats', wrap(chats))
app.post('/dishes', wrap(dishes))
app.post('/prefs', wrap(prefs))
app.post('/dishimage', wrap(dishimage))
app.post('/ocr', wrap(ocr))

const PORT = process.env.PORT || 80
app.listen(PORT, () => console.log('menu-api listening on', PORT))
