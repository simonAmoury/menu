# 饭点儿 · E2E 手工冒烟清单

> 本地环境探测结论：**未安装微信开发者工具 CLI，也未安装 `miniprogram-automator`**，因此本次不提供 automator 脚本，改为可重复执行的手工清单。
> 可用 `npm run test:e2e:probe` 随时复查（输出 JSON：`devtoolsCli` / `automator` / `automated`）。

## 0. 前置条件

| 项 | 要求 |
| --- | --- |
| 微信开发者工具 | 安装后打开「设置 → 安全设置 → 服务端口」 |
| 项目目录 | `wxapp/`（`project.config.json` 的 `miniprogramRoot=miniprogram/`） |
| 云环境 | 你在 `config.local.js` 填的云环境 ID，或本地 Mock（见下）|
| 数据 | 测试账号至少 2 位家人、1 条忌口、1 份冰箱库存 |

> ⚠️ 冒烟时优先打开页面右上角 **🧪 Mock**，避免消耗真实 LLM 额度、避免污染线上 `usage`/`chats` 数据。
> 真实 LLM 分支只在下文「真实链路」小节验证一次。

## 1. 启动与首屏

1. 开发者工具导入项目，编译模式选普通编译，启动。
2. 断言首屏出现：`今晚吃点什么？`、`已选`、`谁在吃`、`怎么吃`、`开始推荐`。
3. 断言无控制台报错（Console 面板无红色 error）。

## 2. 勾选家人（回归：itemList 上限 6 项）

1. 点 `+ 添加家人`，弹出自定义弹层（不是系统 ActionSheet）。
2. 弹层里家人数 **≥ 7** 时仍可正常滚动/勾选并「确定」——历史 bug 是 `wx.showActionSheet` 超过 6 项静默失败。
3. 确定后 `谁在吃` 区域出现对应 chip，`已选` 行的人数与勾选数一致。
4. 点 `N 人` 打开人数弹层，断言选项为「跟随家人（X 人）」+ 1~8 人，共 9 项。
5. 选「跟随家人」→ 人数回到勾选数；手选 6 人后回首页再勾选家人，人数保持 6（不被覆盖）。

## 3. 结构选择

1. 切到 `一整桌`，摘要有 `N 人 · X 荤 Y 素 Z 汤`。
2. 点 `汤 1` 选 0 → 摘要变为不配汤，菜数不变。
3. 点 `荤` / `素` / `汤` 全部选 0 → 自动兜底 1 道素菜（不会出现 0 道）。
4. 点 `恢复默认` → 回到按人数推导的结构。
5. 切到 `一道菜` → 摘要显示 1 道，荤素汤 chip 隐藏。

## 4. 推荐主链路（Mock）

1. 点 `开始推荐`，进入对话模式，出现 loading 气泡。
2. 断言出现菜卡：菜名、`荤/素/汤` 标签、理由、`🛒 还需`（若有库存且有缺料）、`📖 本地库`。
3. 断言菜卡数量 = 首屏 `已选` 里承诺的道数。
4. 底部继续点「换一批」→ 出现新一组菜卡，页面不白屏。

## 5. 真实链路（只跑一次）

1. 关闭 Mock（按钮显示 `⚡ 真实LLM`），选 5 道/一整桌，点推荐。
2. 断言 5 道菜全部返回；若模型输出被截断，应看到「还差 N 道没生成完，可以点「换一批」继续」而不是只返回 1 道。
3. 断言同桌没有同主料重复（如糖醋排骨 + 冬瓜排骨汤）。**已知缺口：当前只靠提示词，需人工重点盯。**
4. 点某道菜进详情，断言食材/步骤/封面正常；返回不丢对话。

## 6. 其它页面回归

| 页面 | 步骤 | 断言 |
| --- | --- | --- |
| 我的 | 打开 `pages/mine` | 家人列表、冰箱食材、额度/统计正常展示 |
| 画像 | 打开 `pages/profile` | 按人分块的画像条目可开关，关闭后不再注入 |
| 菜谱库 | 打开 `pages/recipes` | 分类/关键词搜索可用，精确菜名排第一 |

## 7. 数据与安全

1. 冒烟结束检查 `usage` 集合：真实链路只增加 1 次；失败调用不应白扣（**已知缺口：当前失败不退额度**）。
2. 检查 `chats` 集合：Mock 会话不应写入真实统计。
3. 不要在生产库手动改数据；如需清理，用测试专用 openid。

## 8. 升级为自动化（具备条件后）

1. 安装：`npm i -D miniprogram-automator`（本仓库当前零测试依赖，安装前请评审）。
2. 开发者工具开启服务端口，`npm run test:e2e:probe` 输出 `automated: true`。
3. 最小用例骨架：
   ```js
   const automator = require('miniprogram-automator')
   const mini = await automator.launch({
     cliPath: '<微信开发者工具>/cli.bat',
     projectPath: 'd:/hub/menu/wxapp'
   })
   const page = await mini.reLaunch('/pages/index/index')
   await page.waitFor('.landing-title')
   await page.callMethod('toggleChip', { currentTarget: { dataset: { id: 'p1' } } })
   await page.callMethod('startRecommend')
   await page.waitFor('.dish')
   ```
4. 建议在 Mock 模式下跑，避免真实 LLM 费用与线上数据写入。
