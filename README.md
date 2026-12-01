# 私人菜谱助手（最简版）

根据个人忌口和口味偏好，结合你当下的想法，调用 LLM 推荐菜谱。

长期规划见 [内容.txt](内容.txt)，本版本只实现其中第 1 点（忌口）+ 话题限制（第 4 点）的最小闭环。

## 功能

- **偏好设置（按人建档，卡片式）**：每位成员一张卡片（勾选是否本次用餐、姓名可改、忌口/偏好标签直接编辑）；标签录入支持**常用选项下拉 + 自定义输入**，已填标签点击即可二次编辑（清空保存即删除）；`data/preferences.json` 存 `people` 列表，旧单档案数据自动迁移到成员「我」。多位用餐人的忌口取并集（任一人忌口全桌避开）、偏好合并兼顾，不选人则按大众口味推荐
- **话题限制（双层）**：前置分类 + 提示词兜底。`LLM_MOCK=false` 时每条消息先由一次轻量 LLM 调用判断是否与饮食相关（`app/guard.py`），无关话题直接拦截；放行后 system prompt 中的话题约束再兜底一层
- **对话推荐**：输入当下想法（如"今晚想吃点热乎的"），组装偏好 + 想法作为上下文调用 LLM，流式返回菜谱推荐；LLM 按约定用 `### 菜名` 分块输出，前端把每道菜渲染成**图片卡片**——自动从 [Wikimedia Commons](https://commons.wikimedia.org) 按菜名搜真实菜品照片（免费无 key，`GET /api/dish-image`，结果有缓存），并在卡片底部附 B 站视频教程 / 下厨房 / 豆果美食的搜索直达链接；查不到图自动降级为纯文字卡片
- **本地菜谱库（步骤级图文）**：`scraper.py` 从美食天下（meishichina.com）限速爬取菜谱（菜名/食材及用量/步骤文字+步骤图/成品图），数据存 `data/recipes.json`、图片落盘 `data/images/`。推荐渲染时优先查本地库（`GET /api/recipe?name=`，菜名双向包含匹配），命中则展示**每个步骤配图 + 带用量食材清单**的卡片，图片可点击放大；未命中降级 Commons 成品图。支持断点续爬：`python scraper.py --pages 5 --cats menu,recai`（每页约 10 道，礼貌限速 2.5~5.5 秒/请求，图片下载需带 Referer）
- **会话内追问**：历史由前端持有，刷新页面后清空

## 快速开始

```bash
# 1. 安装依赖（Python 3.10+）
pip install -r requirements.txt

# 2. 配置 LLM（默认 DeepSeek，任何 OpenAI 兼容接口均可）
copy .env.example .env
# 编辑 .env，填入你的 API Key

# 3. 启动
uvicorn app.main:app --port 8000

# 4. 浏览器打开
# http://127.0.0.1:8000
```

## 配置说明（.env）

| 变量 | 说明 | 默认 |
|---|---|---|
| `LLM_BASE_URL` | OpenAI 兼容接口地址 | `https://api.deepseek.com` |
| `LLM_API_KEY` | API 密钥 | 无，必填 |
| `LLM_MODEL` | 模型名 | `deepseek-chat` |
| `LLM_MOCK` | **LLM 总开关**：`true` 时所有 LLM 请求都不发起——推荐返回「完整请求上下文 + 模拟回复」（上下文同时打印到服务端控制台），话题分类跳过直接放行。功能开发阶段用 | `false` |
| `TOPIC_GUARD` | 话题前置分类功能开关（仅 `LLM_MOCK=false` 时生效）：无关话题直接拦截，分类失败自动放行 | `true` |

> Mock 模式下无需配置 API Key；切换模式后需重启服务。顶栏会显示「⚙️ Mock 模式」标识。

## 项目结构

```
app/
  main.py     # FastAPI 入口：静态页 + API 路由
  config.py   # 读取 .env 配置
  storage.py  # 偏好读写（data/preferences.json）
  prompt.py   # 组装系统提示词（忌口 + 偏好 + 话题限制）
  llm.py      # LLM 客户端封装（流式）
static/
  index.html  # 单页 UI（原生 HTML/CSS/JS）
data/         # 运行时生成，存放偏好数据
```

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/preferences` | 读取忌口 + 偏好 |
| PUT | `/api/preferences` | 保存忌口 + 偏好 |
| POST | `/api/chat` | 对话推荐，SSE 流式返回 |
| GET | `/api/mode` | 当前模式（mock / 真实） |
| GET | `/api/dish-image?name=菜名` | 按菜名查菜品图片（Commons），无图返回 404 |

## 后续迭代方向（对应 内容.txt）

天气、存量食材、外出新品检索、记忆冲突检测、新旧菜谱区分、知识库与权限隔离、聊天记录转知识库。
