const app = getApp()
const api = require('../../api')
let msgSeq = 0

Page({
  data: {
    messages: [],
    inputValue: '',
    busy: false,
    chips: [],      // 本次用餐人快捷勾选
    selChips: [],   // 已勾选的用餐人（首屏只显示这些）
    offChips: [],   // 未勾选的用餐人（收在「添加家人」里）
    landing: true,  // 首屏配置态：进入对话前不展示聊天气泡
    peopleModal: false, // 「添加家人」弹窗
    modalPeople: [],    // 弹窗内的人员勾选状态
    noteOpen: false,    // 补充要求折叠
    pickerShow: false,  // 通用选择弹层（人数/荤素汤）
    pickerTitle: '',
    pickerOptions: [],
    pickerKey: '',
    pickerActive: 0,
    dinersManual: false, // 人数是否被手动改过（改过就不再跟随勾选的家人）
    structManual: null,  // 手动指定的荤/素/汤数量 {meat,veg,soup}，null=按人数自动算
    scrollTop: 0,   // 聊天区滚到底部用
    mockMode: false, // 🧪 测试开关：true=Mock 不调 LLM，false=真实 LLM（存本机，请求级生效）
    city: '',        // 天气城市（存本机，随请求发给云端获取）
    weather: null,
    weatherText: '',
    invMode: 'free', // 库存用法：free=可额外购买（库存仅优先参考）；strict=只用现有食材
    loadingTip: '正在为你挑选合适的菜…',
    // 转盘推荐配置
    planMode: 'table',   // dish=只推一道菜；table=配一整桌
    soupOn: true,        // 一整桌是否含汤
    diners: 2,           // 用餐人数（勾选家人时自动同步）
    dishCount: 3,        // 当前模式下会推荐几道菜
    planSummary: '',     // 「2 人 · 2 荤 1 素 1 汤」这类结构说明
    structShown: { meat: 2, veg: 1, soup: 1 } // 首屏展示的荤/素/汤数量
  },
  history: [],      // 给 LLM 的原始历史 [{role, content}]
  digest: '',       // 压缩摘要：超过 10 轮后旧消息被 LLM 压缩成这段文字

  onShow() {
    this.renderChips()
    this.setData({ invCount: (app.globalData.inventory || []).length })
    // 家庭关系可能在偏好页变化（创建/加入/退出），回到聊天页时重新取回共享上下文
    this.loadFamilyContext()
  },

  onLoad() {
    // 自愈：确保给 LLM 的会话历史数组存在
    if (!Array.isArray(this.history)) this.history = []
    this.digest = ''
    // 每次进入小程序（冷启动）新开一个对话会话
    this.sessionId = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    // 菜品反馈统计：本地即时读，云端合并（次数取大者）
    this.dishStats = wx.getStorageSync('dishstats') || {}
    this.setData({ mockMode: wx.getStorageSync('mockMode') === true })
    // 库存用法记忆（本机）
    this.setData({ invMode: wx.getStorageSync('invMode') === 'strict' ? 'strict' : 'free' })
    this.refreshPlan()
    const city = wx.getStorageSync('weatherCity') || ''
    const lat = wx.getStorageSync('weatherLat')
    const lon = wx.getStorageSync('weatherLon')
    if (city) {
      this.setData({ city, weatherText: city + ' · 获取中…' })
      this.refreshWeather()
    } else if (typeof lat === 'number' && typeof lon === 'number') {
      this.setData({ weatherText: '当前位置 · 获取中…' })
      this.refreshWeather()
    }
    this.loadFamilyContext()
    // 云端偏好拉取完成后刷新用餐人 chips（本地缓存先显示，云端覆盖后更新）
    app.onPrefsReady(() => this.renderChips())
    api.call('dishes', { action: 'list' }).then(r => {
      for (const it of (r && r.items) || []) {
        const s = this.dishStats[it.name] || {}
        s.adoptCount = Math.max(s.adoptCount || 0, it.adoptCount || 0)
        s.rejectCount = Math.max(s.rejectCount || 0, it.rejectCount || 0)
        s.coolUntil = Math.max(s.coolUntil || 0, it.coolUntil || 0)
        s.lastAdoptAt = Math.max(s.lastAdoptAt || 0, it.lastAdoptAt || 0)
        this.dishStats[it.name] = s
      }
      try { wx.setStorageSync('dishstats', this.dishStats) } catch { }
    }).catch(() => { })
  },

  onHide() { this.persistSession() },
  onUnload() { this.persistSession() },

  renderChips() {
    const sel = app.globalData.mealSelection
    const chips = app.globalData.people.map(p => ({ id: p.id, name: p.name, on: sel.includes(p.id) }))
    const on = chips.filter(c => c.on).length
    // 勾选家人 → 人数默认跟随；用户手动改过人数后不再覆盖
    const patch = { chips, selChips: chips.filter(c => c.on), offChips: chips.filter(c => !c.on) }
    if (on > 0 && !this.data.dinersManual) patch.diners = on
    this.setData(patch, () => this.refreshPlan())
  },

  /** 按人数/模式算出这一桌的结构（菜数、荤素汤），手动结构优先 */
  planCounts() {
    if (this.data.planMode === 'dish') return { count: 1, meat: 1, veg: 0, soup: 0 }
    const m = this.data.structManual
    if (m) {
      const meat = Math.max(0, +m.meat || 0)
      const veg = Math.max(0, +m.veg || 0)
      const soup = Math.max(0, +m.soup || 0)
      return { count: Math.max(1, meat + veg + soup), meat, veg, soup }
    }
    const n = Math.max(1, +this.data.diners || 1)
    let base = 2
    if (n <= 1) base = 2
    else if (n === 2) base = 3
    else if (n <= 4) base = 4
    else if (n <= 6) base = 5
    else base = 6
    const soup = this.data.soupOn ? 1 : 0
    const solid = Math.max(1, base - soup)
    const meat = Math.max(1, Math.ceil(solid / 2))
    const veg = Math.max(0, solid - meat)
    return { count: meat + veg + soup, meat, veg, soup }
  },

  refreshPlan() {
    const p = this.planCounts()
    const dish = this.data.planMode === 'dish'
    const summary = dish
      ? '只推一道'
      : `${this.data.diners} 人 · ${p.meat} 荤 ${p.veg} 素 ${p.soup} 汤`
    // 首屏/底栏统一显示的「已选摘要」：勾选的人 + 结构
    const names = (this.data.selChips || []).map(c => c.name).join('、')
    const selSummary = (names ? names + ' · ' : '') + (dish
      ? '一道菜'
      : `${this.data.diners} 人 · ${p.count} 道（${p.meat}荤${p.veg}素${p.soup}汤）`)
    this.setData({
      dishCount: p.count,
      planSummary: summary,
      selSummary,
      structShown: { meat: p.meat, veg: p.veg, soup: p.soup }
    })
  },

  setPlanMode(e) {
    const v = e.currentTarget.dataset.v === 'dish' ? 'dish' : 'table'
    this.setData({ planMode: v }, () => this.refreshPlan())
  },

  /** 人数与用餐人解耦：可手动改（请朋友时人多于勾选的家人） */
  adjustDiners() {
    const opts = []
    const follow = this.data.selChips.length
    if (follow) opts.push({ label: `跟随家人（${follow} 人）`, value: 0 })
    for (let i = 1; i <= 8; i++) opts.push({ label: `${i} 人`, value: i })
    this.openPicker('用餐人数', opts, 'diners', this.data.diners)
  },

  /** 荤/素/汤数量可单独调整，默认按人数算 */
  adjustStruct(e) {
    const kind = e.currentTarget.dataset.kind
    const p = this.planCounts()
    const max = kind === 'soup' ? 3 : 6
    const opts = []
    for (let i = 0; i <= max; i++) opts.push({ label: `${i} 道`, value: i })
    const title = kind === 'meat' ? '几个荤菜' : kind === 'veg' ? '几个素菜' : '几个汤'
    this.openPicker(title, opts, `struct:${kind}`, p[kind] || 0)
  },

  /** 通用选择弹层（不受 showActionSheet 6 项限制） */
  openPicker(title, options, key, active) {
    this.setData({ pickerShow: true, pickerTitle: title, pickerOptions: options, pickerKey: key, pickerActive: active })
  },

  closePicker() { this.setData({ pickerShow: false }) },

  pickOption(e) {
    const v = this.data.pickerOptions[e.currentTarget.dataset.i].value
    const key = this.data.pickerKey
    this.setData({ pickerShow: false })
    if (key === 'diners') {
      if (v === 0) {
        this.setData({ diners: this.data.selChips.length, dinersManual: false }, () => this.refreshPlan())
      } else {
        this.setData({ diners: v, dinersManual: true }, () => this.refreshPlan())
      }
      return
    }
    const kind = key.split(':')[1]
    const p = this.planCounts()
    const next = {
      meat: this.data.structManual ? this.data.structManual.meat : p.meat,
      veg: this.data.structManual ? this.data.structManual.veg : p.veg,
      soup: this.data.structManual ? this.data.structManual.soup : p.soup
    }
    next[kind] = v
    if (next.meat + next.veg + next.soup < 1) next.veg = 1
    this.setData({ structManual: next }, () => this.refreshPlan())
  },

  /** 结构恢复为按人数自动计算 */
  resetStruct() {
    this.setData({ structManual: null }, () => this.refreshPlan())
  },

  toggleChip(e) {
    app.toggleMeal(e.currentTarget.dataset.id)
    this.renderChips()
  },

  /** 添加家人：弹窗勾选 */
  openPeopleModal() {
    this.setData({
      peopleModal: true,
      modalPeople: this.data.chips.map(c => ({ id: c.id, name: c.name, on: c.on }))
    })
  },

  toggleModalPerson(e) {
    const id = e.currentTarget.dataset.id
    const list = this.data.modalPeople.map(c => (c.id === id ? { ...c, on: !c.on } : c))
    this.setData({ modalPeople: list })
  },

  closePeopleModal() { this.setData({ peopleModal: false }) },

  confirmPeopleModal() {
    app.globalData.mealSelection = this.data.modalPeople.filter(c => c.on).map(c => c.id)
    this.setData({ peopleModal: false }, () => this.renderChips())
  },

  toggleNote() { this.setData({ noteOpen: !this.data.noteOpen }) },

  noop() { },

  /** 首屏「开始推荐」：开启一个全新对话并立即推荐 */
  startRecommend() {
    if (this.data.busy) return
    this.resetConversation()
    this.setData({ landing: false, peopleModal: false }, () => this.recommend())
  },

  onInput(e) { this.setData({ inputValue: e.detail.value }) },

  /** Mock / 真实 LLM 切换（请求级参数，无需重新部署云函数） */
  toggleMock() {
    const v = !this.data.mockMode
    this.setData({ mockMode: v })
    try { wx.setStorageSync('mockMode', v) } catch { }
    wx.showToast({ title: v ? '🧪 已切 Mock：不调 LLM、秒回' : '⚡ 已切真实 LLM：约 10~40 秒', icon: 'none' })
  },

  /** 选择库存用法：只做现有食材 / 允许额外购买（库存仅优先参考） */
  pickInvMode() {
    wx.showActionSheet({
      itemList: [
        '库存优先，可额外购买食材',
        '只用库存食材，不额外购买'
      ],
      success: res => {
        const v = res.tapIndex === 1 ? 'strict' : 'free'
        this.setData({ invMode: v })
        try { wx.setStorageSync('invMode', v) } catch { }
        wx.showToast({
          title: v === 'strict' ? '🧊 只用现有食材' : '🛒 库存优先，可加购',
          icon: 'none'
        })
      }
    })
  },

  push(msg) {
    this.setData({ [`messages[${this.data.messages.length}]`]: msg })
    this.scrollToBottom()
  },

  replace(id, msg) {
    const idx = this.data.messages.findIndex(m => m.id === id)
    if (idx < 0) return
    this.setData({ [`messages[${idx}]`]: msg })
    this.scrollToBottom()
  },

  /** 滚到聊天底部：用递增的 scroll-top 触发，避免把长回答对齐到视口顶部导致整页上移 */
  scrollToBottom() {
    this._scrollTick = (this._scrollTick || 0) + 1
    this.setData({ scrollTop: 100000 + this._scrollTick })
  },

  remember(userText, assistantText) {
    if (!Array.isArray(this.history)) this.history = []
    this.history.push({ role: 'user', content: userText })
    this.history.push({ role: 'assistant', content: assistantText })
  },

  /** 记录本次推荐过的菜名 + 时间；重复推荐会累加次数，用于「推了没做 → 降低优先级」 */
  recordOffered(names) {
    if (!Array.isArray(names) || !names.length) return
    let list = []
    try { list = wx.getStorageSync('dishHistory') || [] } catch { }
    if (!Array.isArray(list)) list = []
    const map = {}
    for (const x of list) if (x && x.name) map[x.name] = x
    const now = Date.now()
    const D30 = 30 * 86400000
    for (const n of names) {
      const old = map[n] || {}
      const recent = old.ts && now - old.ts < D30
      map[n] = {
        name: n,
        ts: now,
        times: (recent ? (old.times || 1) : 0) + 1,
        adoptedAt: old.adoptedAt && now - old.adoptedAt < D30 ? old.adoptedAt : 0
      }
    }
    const kept = Object.values(map)
      .filter(x => x && x.name && now - (x.ts || 0) < 60 * 86400000)
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 80)
    try { wx.setStorageSync('dishHistory', kept) } catch { }
  },

  /** 用户点了「做这道菜」→ 标记这条推荐被采用，后续不再降权 */
  markAdopted(name) {
    if (!name) return
    let list = []
    try { list = wx.getStorageSync('dishHistory') || [] } catch { }
    if (!Array.isArray(list)) return
    let hit = false
    for (const x of list) {
      if (x && x.name === name) { x.adoptedAt = Date.now(); hit = true }
    }
    if (hit) { try { wx.setStorageSync('dishHistory', list) } catch { } }
  },

  /** 汇总「最近吃/推过的菜」，带上几天前和推荐次数，交给模型做排除/降权 */
  buildAvoidRecent(now) {
    const out = {}
    try {
      const list = wx.getStorageSync('dishHistory') || []
      if (Array.isArray(list)) {
        for (const it of list) {
          if (!it || !it.name) continue
          const days = Math.floor((now - (it.ts || 0)) / 86400000)
          if (days > 30) continue
          // 采用过的（做过/吃过）走硬排除
          if (it.adoptedAt && now - it.adoptedAt <= 7 * 86400000) {
            const d = Math.floor((now - it.adoptedAt) / 86400000)
            out[it.name] = { name: it.name, days: d, kind: 'eaten' }
            continue
          }
          // 推荐过但没采用：记录推荐次数，用于降权（不禁止）
          const cur = out[it.name]
          const times = it.times || 1
          if (!cur || days <= cur.days) out[it.name] = { name: it.name, days, kind: 'offered', times }
        }
      }
    } catch { }
    // 云端统计里点过「做这道菜」的，同样视为吃过
    for (const n of Object.keys(this.dishStats || {})) {
      const ts = (this.dishStats[n] || {}).lastAdoptAt
      if (!ts) continue
      const days = Math.floor((now - ts) / 86400000)
      if (days > 7) continue
      out[n] = { name: n, days, kind: 'eaten' }
    }
    return Object.values(out).sort((a, b) => a.days - b.days).slice(0, 40)
  },

  normalizeDish(d) {
    let ing = d.ingredients || []
    // LLM 平铺 [{name,amount}]，本地库分组 [{kind,items}]，统一成分组结构
    if (ing.length && !ing[0].items) ing = [{ kind: '食材', items: ing }]
    const steps = (d.steps || []).map(s => (typeof s === 'string' ? { text: s } : s))
    const missing = (Array.isArray(d.missing) ? d.missing : []).filter(Boolean)
    return {
      name: d.name, reason: d.reason || '',
      ingredients: ing, steps,
      missing, missingText: missing.join('、'),
      image: '', imageKind: '', refName: '', source: ''
    }
  },

  /** 回到首屏改条件；每次从首屏开始推荐都是一个全新对话 */
  backHome() {
    if (this.data.busy) return
    this.resetConversation()
    this.setData({ landing: true })
  },

  /** 清空当前对话（消息、给 LLM 的历史、摘要），菜品记忆不受影响 */
  resetConversation() {
    this.history = []
    this.digest = ''
    this.sessionId = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    this.setData({ messages: [], scrollTop: 0 })
  },

  /** 换一批：参数不变，重新推荐 */
  onAgain() {
    if (this.data.busy) return
    this.recommend({ ignoreInput: true })
  },

  /** 发送按钮：同样走推荐，输入框作为额外要求 */
  onSendTap() {
    if (this.data.busy) return
    this.recommend()
  },

  async recommend(opts = {}) {
    // 请求防抖：1.2 秒内只发一次，避免「发送/换一批」连点打出两次计费调用
    if (!api.once('chat:req', 1200)) return
    const note = opts.ignoreInput ? '' : this.data.inputValue.trim()
    const p = this.planCounts()
    const parts = []
    if (this.data.planMode === 'dish') parts.push('推荐一道菜')
    else parts.push(`${this.data.diners}人的一整桌（${p.meat}荤${p.veg}素${p.soup ? ` ${p.soup}汤` : ''}，共${p.count}道）`)
    const text = note || parts.join('，') + '，按家人口味和忌口来'
    const msgText = opts.ignoreInput ? '换一批' : (note || (this.data.planMode === 'dish' ? '推荐一道菜' : `配一桌 ${p.count} 道菜`))
    await this.send({
      note,
      message: text,
      displayText: msgText,
      plan: {
        mode: this.data.planMode,
        count: p.count,
        meat: p.meat,
        veg: p.veg,
        soup: p.soup,
        diners: this.data.diners
      }
    })
  },

  async send(opts = {}) {
    const text = (opts.message !== undefined ? opts.message : this.data.inputValue).trim()
    if (!text || this.data.busy) return
    this.setData({ busy: true, inputValue: '' })

    const aid = 'm' + (msgSeq++)
    this.push({ id: 'm' + (msgSeq++), role: 'user', kind: 'text', text: opts.displayText || text })
    this.push({ id: aid, role: 'assistant', kind: 'loading' })

    const sel = app.globalData.mealSelection
    const people = app.globalData.people
      .filter(p => sel.includes(p.id))
      .map(p => ({ id: p.id, name: p.name, avoid: p.avoid || [], prefer: p.prefer || [] }))
    this.lastPeople = people

    try {
      this.startTipRotation()
      // 只带最近 2 轮做上下文：历史越长，模型越容易复述之前的推荐，随机性越差
      const hist = Array.isArray(this.history) ? this.history.slice(-4) : []
      // 从反馈统计组装注入：会做的菜(按次数) / 暂避中 / 拒绝过
      const now = Date.now()
      const names = Object.keys(this.dishStats || {})
      const repertoires = names.filter(n => (this.dishStats[n].adoptCount || 0) > 0)
        .sort((a, b) => (this.dishStats[b].adoptCount - this.dishStats[a].adoptCount) || ((this.dishStats[b].lastAdoptAt || 0) - (this.dishStats[a].lastAdoptAt || 0)))
        .slice(0, 12)
      const avoidNow = names.filter(n => (this.dishStats[n].coolUntil || 0) > now)
        .map(n => ({ name: n, until: this.dishStats[n].coolUntil })).slice(0, 10)
      const less = names.filter(n => (this.dishStats[n].rejectCount || 0) > 0 && !((this.dishStats[n].coolUntil || 0) > now))
        .sort((a, b) => this.dishStats[b].rejectCount - this.dishStats[a].rejectCount)
        .map(n => ({ name: n, count: this.dishStats[n].rejectCount })).slice(0, 10)
      // 最近吃/推过的菜：带天数一起下发，让模型知道「昨天的菜今天别再出现」
      const avoidRecent = this.buildAvoidRecent(now)
      // 历史只保留「用户说过的话」作为偏好线索，不带助手推荐内容，避免模型复述自己的旧答案
      const historyNotes = (Array.isArray(this.history) ? this.history : [])
        .filter(m => m.role === 'user')
        .map(m => String(m.content || ''))
        .filter(t => t && !/按家人口味和忌口来$/.test(t))
        .slice(-6)
        .join('\n')
      const res = await api.call('chat', {
        message: text, history: hist, people,
        digest: this.digest || '', profile: app.globalData.profile || '',
        repertoires, avoidNow, less,
        plan: opts.plan || null,
        note: opts.note || '',
        avoidRecent,
        historyNotes,
        mock: this.data.mockMode,
        city: this.data.city,
        lat: this.weatherLat(),
        lon: this.weatherLon(),
        inventory: app.globalData.inventory || [],
        invMode: this.data.invMode
      })
      const r = res || {}
      // 云端超阈值压缩后返回摘要+保留段：替换内存，防止历史无限增长
      if (typeof r.digest === 'string') this.digest = r.digest
      if (Array.isArray(r.kept)) this.history = r.kept
      // 后端统一返回 status + tips，不再回传原始 error 字符串
      if (r.tips) {
        // quota_exhausted / rate_limited / upstream_error / degraded 都带 tips
        if (r.status === 'degraded') {
          // 降级仍有结果（走了 mockReply），在 intro 前加一行降级提示
          this.stopTipRotation()
          if (Array.isArray(r.dishes) && r.dishes.length) {
            const nd = r.dishes.map(d => {
              const norm = this.normalizeDish(d)
              const s = this.dishStats && this.dishStats[norm.name]
              if (s) norm.fb = this.fbOf(s)
              norm.known = !!(s && (s.adoptCount || 0) > 0)
              norm.unverified = (r.unverified || []).indexOf(d.name) >= 0
              return norm
            })
            const tipBanner = `[${r.tips}] `
            this.replace(aid, { id: aid, role: 'assistant', kind: 'dishes', intro: tipBanner + (r.intro || ''), dishes: nd })
            nd.forEach((d, i) => this.enhance(aid, i, d.name))
          } else {
            this.replace(aid, { id: aid, role: 'assistant', kind: 'text', text: r.tips })
          }
          return
        }
        // quota_exhausted / rate_limited / upstream_error：直接给友好提示
        this.replace(aid, { id: aid, role: 'assistant', kind: 'text', text: r.tips })
        return
      }
      if (r.type === 'text') {
        this.replace(aid, { id: aid, role: 'assistant', kind: 'text', text: r.text || '' })
        this.remember(text, r.text || '')
        this.persistSession()
        return
      }
      const dishes = (r.dishes || []).map(d => {
        const nd = this.normalizeDish(d)
        const s = this.dishStats && this.dishStats[nd.name]
        if (s) nd.fb = this.fbOf(s)
        nd.known = !!(s && (s.adoptCount || 0) > 0)
        // 菜名未在本地菜谱库命中 → 标记，提示可能是 AI 自造菜名
        nd.unverified = (r.unverified || []).indexOf(d.name) >= 0
        return nd
      })
      this.replace(aid, { id: aid, role: 'assistant', kind: 'dishes', intro: r.intro || '', dishes })
      // 记录这次推荐过的菜（带时间），下次按「几天前」决定哪些不能重复出现
      this.recordOffered(dishes.map(d => d.name))
      this.remember(text, (r.intro || '') + ' ' + dishes.map(d => d.name).join('、'))
      // 图片增强不阻塞渲染，逐道菜异步补
      dishes.forEach((d, i) => this.enhance(aid, i, d.name))
      this.persistSession()
      this.schedulePersist()   // 10s 后再存一次，带上补到的图
    } catch (e) {
      console.error('[chat] send 失败：', e && (e.errMsg || e.message) || e)
      // 网络/云函数层错误（非业务层）：统一固定友好文案，原始错误只打日志
      this.stopTipRotation()
      this.replace(aid, {
        id: aid, role: 'assistant', kind: 'text',
        text: '出了点小问题，请稍后再试（如果频繁出现请检查云函数是否已重新上传部署）'
      })
    } finally {
      this.stopTipRotation()
      this.setData({ busy: false })
    }
  },

  /* 加载文案轮播，让等待不那么枯燥 */
  startTipRotation() {
    const tips = [
      '正在为你挑选合适的菜…',
      '结合家人口味与忌口…',
      '参考近期天气与季节…',
      '看看冰箱里有什么能用的…',
      '马上就好，再等一下下～'
    ]
    let i = 0
    this.setData({ loadingTip: tips[0] })
    if (this._tipTimer) clearInterval(this._tipTimer)
    this._tipTimer = setInterval(() => {
      i = (i + 1) % tips.length
      this.setData({ loadingTip: tips[i] })
    }, 3500)
  },
  stopTipRotation() {
    if (this._tipTimer) { clearInterval(this._tipTimer); this._tipTimer = null }
  },

  /** 图片链：本地库精确命中(封面+步骤图) -> Commons 云存储 -> 本地库参考图
   *  注意：本地库命中但无封面时不能断链，食材/步骤照常增强，图片继续往下找 */
  async enhance(msgId, di, name) {
    const apply = patch => {
      const idx = this.data.messages.findIndex(m => m.id === msgId)
      if (idx < 0) return
      const obj = {}
      for (const k in patch) obj[`messages[${idx}].dishes[${di}].${k}`] = patch[k]
      this.setData(obj)
    }
    try {
      const r1 = await api.call('recipes', { name, mode: 'exact' })
      if (r1 && r1.hit) {
        const rec = r1.recipe
        apply({
          ingredients: rec.ingredients, steps: rec.steps, source: rec.source,
          image: rec.coverRemote || '', imageKind: rec.coverRemote ? 'local' : ''
        })
        if (rec.coverRemote) return  // 命中且带封面，链路结束
      }
    } catch (e) { console.warn('recipes exact 失败:', e) }
    try {
      const r3 = await api.call('recipes', { name, mode: 'ref' })
      if (r3 && r3.hit && r3.ref && r3.ref.coverRemote) {
        return apply({ image: r3.ref.coverRemote, imageKind: 'ref', refName: r3.ref.name })
      }
    } catch (e) { console.warn('recipes ref 失败:', e) }
  },

  /** 封面加载失败：直接隐藏图片区，不留空白破图 */
  onDishImgError(e) {
    const { mi, di } = e.currentTarget.dataset
    this.setData({ [`messages[${mi}].dishes[${di}].imageBroken`]: true })
  },

  /** 菜品反馈状态 → 卡片展示文案 */
  fbOf(s) {
    if (!s) return null
    const now = Date.now()
    if (s.coolUntil > now) {
      const d = new Date(s.coolUntil)
      return { kind: 'cool', text: `⏸ 暂避至 ${d.getMonth() + 1}月${d.getDate()}日` }
    }
    if (s.adoptCount) return { kind: 'adopt', text: `✓ 已进我的菜谱 · 做过 ${s.adoptCount} 次` }
    if (s.rejectCount) return { kind: 'reject', text: `↓ 已降低推荐（拒绝 ${s.rejectCount} 次）` }
    return null
  },

  /** 菜卡三个反馈按钮 */
  onDishFeedback(e) {
    const { mid, di, action } = e.currentTarget.dataset
    const mi = this.data.messages.findIndex(m => m.id === mid)
    if (mi < 0) return
    const dish = this.data.messages[mi].dishes && this.data.messages[mi].dishes[di]
    if (!dish) return
    const name = dish.name

    if (action === 'temp') {
      const endOfToday = new Date(); endOfToday.setHours(24, 0, 0, 0)
      wx.showActionSheet({
        itemList: ['今天先别推', '这周少推', '这个月少推'],
        success: res => {
          const until = [endOfToday.getTime(), Date.now() + 7 * 86400000, Date.now() + 30 * 86400000][res.tapIndex]
          this.applyFeedback(name, 'cool', until, mi, di)
        }
      })
      return
    }
    this.applyFeedback(name, action, 0, mi, di)
  },

  applyFeedback(name, kind, coolUntil, mi, di) {
    // 计数类操作防抖：1.5 秒内同一道菜的同一种反馈只处理一次，挡住连点
    if (!api.once(`fb:${name}:${kind}`, 1500)) return
    const s = this.dishStats[name] || { adoptCount: 0, rejectCount: 0, coolUntil: 0, lastAdoptAt: 0 }
    if (kind === 'adopt') { s.adoptCount = (s.adoptCount || 0) + 1; s.lastAdoptAt = Date.now(); s.coolUntil = 0; this.markAdopted(name) }
    else if (kind === 'reject') { s.rejectCount = (s.rejectCount || 0) + 1 }
    else if (kind === 'cool') { s.coolUntil = coolUntil }
    this.dishStats[name] = s
    try { wx.setStorageSync('dishstats', this.dishStats) } catch { }
    api.call('dishes', { action: 'feedback', name, kind, coolUntil })
      .then(r => {
        if (r && r.ok && typeof r.adoptCount === 'number') {
          // 以云端计数为准回写（多端一致）
          Object.assign(s, { adoptCount: r.adoptCount, rejectCount: r.rejectCount, coolUntil: r.coolUntil, lastAdoptAt: r.lastAdoptAt || s.lastAdoptAt })
          try { wx.setStorageSync('dishstats', this.dishStats) } catch { }
        }
      }).catch(() => { })
    if (mi >= 0) this.setData({ [`messages[${mi}].dishes[${di}].fb`]: this.fbOf(s) })
    if (kind === 'adopt') wx.showToast({
      title: s.adoptCount > 1 ? `又记一次 · 共 ${s.adoptCount} 次` : '已进我的菜谱',
      icon: s.adoptCount > 1 ? 'none' : 'success'
    })
    else if (kind === 'reject') wx.showToast({ title: '以后会少推', icon: 'none' })
  },

  /* ---------- 天气城市：授权模糊定位 / 手动输入 ---------- */
  pickCity() {
    const has = !!(this.data.city || this.weatherLat() !== null)
    wx.showActionSheet({
      itemList: has
        ? ['📍 重新定位', '✏️ 手动输入城市', '关闭天气推荐']
        : ['📍 使用当前位置', '✏️ 手动输入城市'],
      success: res => {
        const i = res.tapIndex
        if (!has) {
          if (i === 0) this.locateCity()
          else this.askCity()
          return
        }
        if (i === 0) this.locateCity()
        else if (i === 1) this.askCity()
        else this.disableWeather()
      }
    })
  },

  locateCity() {
    if (!wx.getFuzzyLocation) {
      wx.showToast({ title: '当前微信版本不支持定位，请手动输入城市', icon: 'none' })
      return this.askCity()
    }
    this.setData({ weatherText: '定位中…' })
    this.ensurePrivacyThenLocate()
  },

  /** 调用隐私接口前必须先取得《用户隐私保护指引》授权，否则 getFuzzyLocation 直接 fail no permission */
  ensurePrivacyThenLocate() {
    if (typeof wx.getPrivacySetting !== 'function') { this.doLocate(); return }
    wx.getPrivacySetting({
      success: res => {
        if (res.needAuthorization) {
          wx.requirePrivacyAuthorize({
            success: () => this.doLocate(),
            fail: () => this.onLocateFail({ errMsg: 'getFuzzyLocation:fail privacy not authorized' })
          })
        } else {
          this.doLocate()
        }
      },
      fail: () => this.doLocate()
    })
  },

  doLocate() {
    wx.getFuzzyLocation({
      type: 'wgs84',
      success: res => this.useLocation(res.latitude, res.longitude),
      fail: err => this.onLocateFail(err)
    })
  },

  onLocateFail(err) {
    const raw = String((err && err.errMsg) || err)
    console.warn('定位失败', raw)
    const denied = /deny|auth|privacy|authorize|no permission/i.test(raw)
    wx.showModal({
      title: denied ? '需要位置授权' : '定位失败',
      content: denied
        ? '请在弹窗中允许位置与隐私协议。若仍失败，请确认：1) 小程序后台已开通 wx.getFuzzyLocation 接口；2)《用户隐私保护指引》已声明「位置信息」并发布；3) 重新编译/上传代码。也可以先手动输入城市。'
        : '暂时无法定位（' + raw + '），可以手动输入城市。',
      confirmText: '手动输入',
      cancelText: '取消',
      confirmColor: '#e8734a',
      success: r => { if (r.confirm) this.askCity() }
    })
  },

  async useLocation(lat, lon) {
    this.setData({ weatherText: '获取天气中…' })
    try {
      const r = await api.call('chat', { action: 'weather', lat, lon })
      const w = r && r.weather
      if (!w) throw new Error((r && r.error) || '天气获取失败')
      this.setData({ city: w.city || '当前位置', weather: w, weatherText: `${w.city} ${w.desc} ${w.temp}°C` })
      this.cacheWeather(w.city || '当前位置', lat, lon)
    } catch (e) {
      const msg = String((e && e.message) || e || '天气获取失败')
      this.setData({ weatherText: '当前位置 · 获取失败' })
      console.warn('定位天气失败', msg)
      wx.showModal({
        title: '天气获取失败',
        content: msg + '\n\n请确认：1) chat 云函数已重新上传部署（右键 cloudfunctions/chat → 上传并部署：云端安装依赖）；2) 云函数可访问外网。',
        showCancel: false,
        confirmColor: '#e8734a'
      })
    }
  },

  cacheWeather(city, lat, lon) {
    try {
      wx.setStorageSync('weatherCity', city)
      if (typeof lat === 'number') wx.setStorageSync('weatherLat', lat)
      if (typeof lon === 'number') wx.setStorageSync('weatherLon', lon)
    } catch { }
  },

  weatherLat() {
    try { const v = wx.getStorageSync('weatherLat'); return typeof v === 'number' ? v : null } catch { return null }
  },

  weatherLon() {
    try { const v = wx.getStorageSync('weatherLon'); return typeof v === 'number' ? v : null } catch { return null }
  },

  askCity() {
    wx.showModal({
      title: '设置天气城市',
      editable: true,
      placeholderText: '输入城市名，如：北京 / 成都 / 杭州',
      confirmColor: '#e8734a',
      success: res => {
        if (!res.confirm) return
        const c = (res.content || '').trim()
        if (!c) return
        try { wx.removeStorageSync('weatherLat'); wx.removeStorageSync('weatherLon') } catch { }
        this.setData({ city: c, weatherText: c + ' · 获取中…' })
        this.refreshWeather()
      }
    })
  },

  disableWeather() {
    try {
      wx.removeStorageSync('weatherCity')
      wx.removeStorageSync('weatherLat')
      wx.removeStorageSync('weatherLon')
    } catch { }
    this.setData({ city: '', weather: null, weatherText: '' })
  },

  refreshWeather() {
    const lat = this.weatherLat()
    const lon = this.weatherLon()
    api.call('chat', { action: 'weather', city: this.data.city, lat, lon })
      .then(r => {
        if (r && r.weather) {
          const w = r.weather
          this.cacheWeather(w.city || this.data.city, lat, lon)
          this.setData({ city: w.city || this.data.city, weather: w, weatherText: `${w.city} ${w.desc} ${w.temp}°C` })
        } else {
          this.setData({ weather: null, weatherText: (this.data.city || '当前位置') + ' · 获取失败' })
        }
      })
      .catch(() => this.setData({ weather: null, weatherText: (this.data.city || '当前位置') + ' · 获取失败' }))
  },

  /* ---------- 家庭共享上下文：新会话开始时取回，对话后写回 ---------- */
  loadFamilyContext() {
    if (!app.globalData.prefsLoaded) {
      if (this._familyCtxPending) return
      this._familyCtxPending = true
      app.onPrefsReady(() => { this._familyCtxPending = false; this.loadFamilyContext() })
      return
    }
    const fid = app.globalData.familyId
    if (!fid) {
      // 退出家庭后不再沿用家庭共享上下文
      if (this._familyCtxFor) {
        this._familyCtxFor = ''
        this.history = []
        this.digest = ''
      }
      return
    }
    if (this._familyCtxFor === fid) return
    this._familyCtxFor = fid
    api.call('chat', { action: 'contextGet' })
      .then(r => {
        if (!r || r.error) return
        if (typeof r.digest === 'string' && r.digest) this.digest = r.digest
        if (Array.isArray(r.kept) && r.kept.length) {
          this.history = r.kept
            .filter(m => m && typeof m.content === 'string' && m.content)
            .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }))
        }
      })
      .catch(() => { })
  },

  saveFamilyContext() {
    if (!app.globalData.familyId) return
    const kept = (Array.isArray(this.history) ? this.history : [])
      .slice(-12)
      .map(m => ({ role: m.role, content: String(m.content || '').slice(0, 500) }))
      .filter(m => m.content)
    api.call('chat', { action: 'contextSave', digest: this.digest || '', kept })
      .catch(() => { })
  },

  previewImg(e) {
    const url = e.currentTarget.dataset.url
    if (url) wx.previewImage({ urls: [url] })
  },

  /* ---------- 会话存档：本地镜像 + 云端 chats 集合 ---------- */
  snapshotMessages() {
    return this.data.messages
      .filter(m => m.kind !== 'loading')
      .map(m => {
        const item = { role: m.role, kind: m.kind, text: m.text || '', intro: m.intro || '' }
        if (m.kind === 'dishes') {
          item.dishes = (m.dishes || []).map(d => ({
            name: d.name, reason: d.reason || '', source: d.source || '',
            image: d.image || '', imageKind: d.imageKind || '', refName: d.refName || '',
            ingredients: d.ingredients || [],
            steps: (d.steps || []).map(s => ({ text: s.text, imgRemote: s.imgRemote || '' }))
          }))
        }
        return item
      })
  },

  /** 有至少一轮完整问答才落库；fire-and-forget，失败不影响聊天 */
  persistSession() {
    if (!this.sessionId) return
    const messages = this.snapshotMessages()
    const hasUser = messages.some(m => m.role === 'user')
    const hasReply = messages.some(m => m.role === 'assistant' && m.kind !== 'loading')
    if (!hasUser || !hasReply) return
    const firstUser = messages.find(m => m.role === 'user')
    const payload = {
      id: this.sessionId, title: (firstUser && firstUser.text) || '未命名对话',
      updatedAt: Date.now(), count: messages.length, messages
    }

    // 本地镜像（云端不可用时历史页仍有数据；只保留最近 20 个会话）
    try {
      wx.setStorageSync('chatlog:' + this.sessionId, payload)
      const info = wx.getStorageInfoSync()
      const keys = info.keys.filter(k => k.indexOf('chatlog:') === 0)
      if (keys.length > 20) {
        const items = keys.map(k => wx.getStorageSync(k)).filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt)
        items.slice(20).forEach(it => wx.removeStorageSync('chatlog:' + it.id))
      }
    } catch (e) { console.warn('本地镜像失败', e) }

    // 云端存档（跨设备可看）
    api.call('chats', { action: 'save', id: payload.id, title: payload.title, messages })
      .then(r => { if (r && r.error) console.warn('云端存档失败', r.error) })
      .catch(e => console.warn('云端存档失败（已存本地）', e))

    // 家庭共享上下文（个人用户自动跳过）
    this.saveFamilyContext()

    // 顺路触发个人档案提取（节流：10 分钟最多一次，失败静默）
    this.maybeExtractProfile(messages)
  },

  maybeExtractProfile(messages) {
    const rounds = messages.filter(m => m.role === 'user').length
    if (!rounds) return
    if (this.data.mockMode) return   // Mock 模式不调 LLM，跳过画像提取
    const now = Date.now()
    let last = 0
    try { last = wx.getStorageSync('lastExtractAt') || 0 } catch { }
    if (now - last < 10 * 60 * 1000) return
    try { wx.setStorageSync('lastExtractAt', now) } catch { }
    api.call('chat', {
      action: 'extractProfile', messages,
      currentProfile: app.globalData.profile || '',
      people: this.lastPeople || [],
      mock: false
    })
      .then(r => {
        if (r && r.profile) {
          app.globalData.profile = r.profile
          if (Array.isArray(r.profileItems)) app.globalData.profileItems = r.profileItems
          if (r.profileByPerson && typeof r.profileByPerson === 'object') app.globalData.profileByPerson = r.profileByPerson
          try { wx.setStorageSync('prefs_profile', r.profile) } catch { }
          console.log('[profile] 个人画像已更新')
        }
      })
      .catch(() => { })
  },

  /** 图片增强是异步的：延迟再存一次，把补到的图也带上 */
  schedulePersist() {
    if (this._persistTimer) clearTimeout(this._persistTimer)
    this._persistTimer = setTimeout(() => this.persistSession(), 10000)
  }
})
