'use strict'
// https 模块替身：把 chat 云函数里的 httpsJson 完全挡在本地，绝不发真实请求。
// 用法：
//   const net = createFakeHttps()
//   net.replyWith(text)              // 所有请求都回同一段 content
//   net.queue.push({ status, body }) // 按顺序回包
// 每个请求的 URL / 解析后的 JSON body 都记录在 net.requests，供断言提示词与参数。

const { EventEmitter } = require('events')

const chatBody = (content, finishReason = 'stop') => ({
  choices: [{ message: { role: 'assistant', content }, finish_reason: finishReason }]
})

function createFakeHttps() {
  const requests = []
  const queue = []
  let fallback = () => ({ status: 200, body: chatBody('') })

  function request(options, cb) {
    const req = new EventEmitter()
    let raw = ''
    req.write = chunk => { raw += chunk }
    req.end = () => {
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch { body = { __raw: raw } }
      const record = {
        host: options && options.hostname,
        path: options && options.path,
        headers: (options && options.headers) || {},
        body,
        timeout: options && options.timeout
      }
      requests.push(record)

      setImmediate(() => {
        const next = queue.length ? queue.shift() : fallback(record, requests.length - 1)
        const status = next && next.status ? next.status : 200
        const payload = next && next.body !== undefined ? next.body : ''
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
        const res = new EventEmitter()
        res.statusCode = status
        res.statusMessage = String(status)
        try { cb(res) } catch (e) { req.emit('error', e); return }
        res.emit('data', Buffer.from(text, 'utf8'))
        res.emit('end')
      })
    }
    req.destroy = err => { if (err) req.emit('error', err) }
    req.setTimeout = () => req
    return req
  }

  return {
    https: { request },
    requests,
    queue,
    /** 兜底回包：函数或固定文本 */
    replyWith(fnOrText) {
      if (typeof fnOrText === 'function') fallback = fnOrText
      else {
        const text = fnOrText
        fallback = () => ({ status: 200, body: chatBody(text) })
      }
    },
    /** 加入一条助手 content 回包 */
    pushText(text, finishReason = 'stop') {
      queue.push({ status: 200, body: chatBody(text, finishReason) })
    },
    /** 加入一个直接返回工具调用的回包（验证 tool 循环） */
    pushToolCalls(toolCalls, content = '') {
      queue.push({
        status: 200,
        body: { choices: [{ message: { role: 'assistant', content, tool_calls: toolCalls }, finish_reason: 'tool_calls' }] }
      })
    },
    pushStatus(status, body = 'boom') {
      queue.push({ status, body })
    }
  }
}

module.exports = { createFakeHttps, chatBody }
