# 微信小程序版（云开发）

网页版（FastAPI + `static/index.html`）之外的第二个前端，共用同一套逻辑：
多人偏好 → 前置话题分类 → LLM 结构化推荐 → 菜谱卡片（本地库/Commons 图）。

## 与网页版的差异（都是云开发架构带来的）

| 能力 | 网页版 | 小程序版 |
|---|---|---|
| 后端 | 本机 FastAPI | 云托管容器 menu-api（主）/ 5 个云函数（兜底） |
| 偏好存储 | data/preferences.json（全局一份） | 云数据库 prefs 集合（**每个微信用户一份**，`prefs` 云函数按 openid 隔离并自动建表） |
| LLM 输出 | Markdown 流式 | **结构化 JSON 整段返回**（云函数无法流式；原生组件渲染，无 markdown 依赖） |
| 本地菜谱图 | data/images 本地文件 | 无法访问本机文件：引用 meishichina 远程图床地址（需回填，见下） |
| 兜底图 | Commons 后端中转 | dishimage 云函数下载后转存云存储，返回 fileID |
| 聊天记录 | 刷新即清空 | 每轮自动存档（云端 chats 集合 + 本机镜像），聊天页右上角「🕐 历史」回看；每次进小程序仍新开对话 |
| 超时控制 | — | 云托管在服务设置配一次即可（容器不随部署重置）；云函数则每次重新部署都会被重置回 3 秒，必须回控制台复查 |

## 云托管部署（当前主链路，推荐）

小程序已切换为调用**云托管容器**（`wx.cloud.callContainer` → 服务 `menu-api`），云函数版本保留作为兜底
（`miniprogram/config.js` 里 `USE_CONTAINER: false` 即回退）。

1. **创建服务**：微信开发者工具 → 云开发控制台 →「云托管」→ 创建服务，**服务名必须填 `menu-api`**
   （与 `miniprogram/config.js` 的 `SERVICE` 一致；环境用你在 `config.local.js` 里填的云托管环境 ID）。
2. **上传代码**：服务详情 →「版本和配置」→ 发布新版本 → 上传代码包，选项目根下的 **`dist/menu-api.zip`**
   （由 `wxapp/cloudrun/` 打包，含 Dockerfile、src、菜谱数据包；改代码后重新打包上传即可）。
   构建方式选 Dockerfile，监听端口 80（Dockerfile 已 EXPOSE）。
3. **调超时（一次配好，不再像云函数那样被重置）**：服务设置 → 把「调用超时时间」调到 **120 秒**
   （LLM 推荐一次 10~40 秒，云托管默认超时较短）。
4. **环境变量（可选，推荐）**：服务设置 → 环境变量 → 加 `LLM_API_KEY=<你的key>`、`LLM_MODEL=deepseek-v4.1-flash`。
   不设也行：镜像内的 `llm-config.json`（已在 `.gitignore`）同样生效，优先级是环境变量 > llm-config.json。
5. **切流量**：在 `miniprogram/config.local.js`（已 gitignore）里设 `USE_CONTAINER: true` 并填入自己的 `ENV_ID`。
   开发者工具点「编译」，聊天/偏好/历史全部走容器；报「服务不存在」先核对服务名与 ENV_ID。
6. **验证**：浏览器/POST 访问服务的公网域名 `/`（部署完成页有），返回 `{"ok":true,"service":"menu-api"}` 即存活。

说明：容器内访问云数据库/云存储经 `@cloudbase/node-sdk` 免密调用（云托管内网自动注入）；
prefs/chats 集合与云函数版共用同一套库，切换链路数据不丢；容器缩容到 0 后首次调用有 10~30 秒冷启动
（含解压 1.4MB 菜谱数据包），介意可在服务设置里保留最小实例数 1（费用略增）。

## 云函数部署（旧链路，兜底）

1. **注册小程序**：[mp.weixin.qq.com](https://mp.weixin.qq.com) 注册（个人主体即可），拿到 AppID。
2. **导入项目**：微信开发者工具 → 导入 → 目录选 `wxapp/`，AppID 填你的。
   AppID 写在 `project.private.config.json`（已 gitignore，不入库）；或直接改 `project.config.json` 的 `"appid"`。
3. **开通云开发**：工具栏「云开发」→ 开通（注意：云开发已无免费额度，基础套餐约 19.9 元/月；
   需要一个环境，多个环境时把环境 ID 填进 `miniprogram/config.js`）。
4. ~~建数据库集合~~（已不需要：`prefs` 云函数首次调用会自动创建集合）。
5. **打包菜谱数据**：项目根目录运行
   ```bash
   python wxapp/tools/export_wx_data.py
   ```
6. **部署云函数**：开发者工具中，对 `cloudfunctions/` 下的 `chat`、`recipes`、`dishimage`、`prefs`、`chats`、`dishes`、`ocr`
   逐个右键 → **「上传并部署：云端安装依赖」**（无需本地装 npm）。
7. **改云函数超时（关键）**：工具栏「云开发」→「云函数」→ `chat` → 「配置」→
   **超时时间改为 60 秒**（dishimage/recipes/prefs/chats 可分别给 30/30/15/15 秒）。
   云函数默认超时只有 3 秒，真实 LLM 必超时（errCode -504003）；本地各函数目录的
   `config.json` 已写了超时值，但开发者工具上传时**不会**同步该配置——
   **因此每次重新上传部署任何云函数后，都要回控制台复查超时是否被重置回 3 秒**。
8. **试跑 Mock**：此时 `chat` 默认 `MOCK: true`，不请求真实 LLM，直接编译预览即可全链路验证
   （偏好保存、推荐卡片、图片）。
9. **接真实 LLM**：编辑 `wxapp/cloudfunctions/chat/llm-config.json` ——
   `"MOCK": false`、填入 `"API_KEY"` —— 保存后**重新上传部署 chat**。Key 只存在于云端，小程序端代码里没有。
10. **配置管理员与 LLM 额度（可选）**：`llm-config.json` 的 `ADMIN_OPENIDS` 填入小程序拥有者的
   openid（在「偏好」页底部"我的ID"可查到自己的），重新部署 chat 后即可在偏好页管理每个用户
   每日的 LLM 次数（`DEFAULT_DAILY_LIMIT` 默认 -1 不限；管理员本人不限；Mock 不计数）。

## OCR / 定位 / 家庭共享（新增能力）

- **小票 OCR**：`cloudfunctions/ocr` 走微信云调用 `ocr.printedText`，无需第三方密钥。
  首次使用前需重新上传部署 `ocr` 云函数，并确认 `ocr/config.json` 的
  `permissions.openapi` 包含 `ocr.printedText`（缺失会报无权限）。
  腾讯云 OCR 仍作为可选兜底（`ocr-config.json` 填 SecretId/SecretKey）。
- **城市与天气**：聊天页天气 chip 使用 `wx.getFuzzyLocation`（城市级模糊定位），
  `app.json` 已声明 `permission.scope.userFuzzyLocation` 与 `requiredPrivateInfos`。
  上线前需在小程序管理后台《用户隐私保护指引》声明「位置信息」用途并申请该接口；
  未授权时自动降级为手动输入城市。经纬度由后端 Open-Meteo + BigDataCloud 逆地理编码解析成城市名。
- **家庭共享**：偏好页「家庭共享」卡片支持创建家庭（6 位邀请码）、加入、改名、复制邀请码、退出。
  加入后 `prefs` / `chats` / `dishes` / `contexts` 按 `familyId` 共享：忌口偏好、冰箱库存、
  菜品反馈、聊天历史与 AI 上下文记忆。首次创建/加入且家庭还没有偏好时，会自动复制个人偏好。
  新增集合 `families`、`family_members`、`contexts` 由 `prefs` / `chat` 云函数首次调用自动创建。

## 常用维护

- **更新菜谱库**（爬虫有增量后）：重跑 `export_wx_data.py` → 重新部署 `recipes` 云函数。
- **存量菜谱补远程图**（4000+ 道旧数据没有远程图地址，导致小程序端本地库命中也无封面）：
  等 scraper 全量爬取停止后运行 `python wxapp/tools/backfill_remote_urls.py`（约 2 小时，
  2s/请求），完成后重跑导出 + 部署。新爬的菜谱已自动记录远程地址，无需回填。
- **云函数日志**：云开发控制台 → 云函数 → 日志，排查 LLM 调用错误最直接。

## 已知限制

- **无流式输出**：云函数响应是整段的，真实 LLM 模式一次推荐需等 10~30 秒（界面有 loading 提示）。
  chat 云函数超时需在控制台设为 60 秒（见部署步骤 7），函数内部已把分类+推荐的预算钉在 58 秒内。
- **Commons 对中文菜名命中率低**（约 1/4），命中即转存云存储、永久缓存。
- keketoken 中转站需可从腾讯云出网访问；若 `chat` 日志报连接错误，先在日志里确认错误内容。
- API Key 在 `llm-config.json` 里，该文件已加入 .gitignore，不会误提交。
