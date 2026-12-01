import json
import time
from typing import Iterator

MOCK_TEMPLATE = """> ⚙️ **Mock 模式**：未发起任何真实 LLM 请求（话题分类已跳过，本条消息直接放行）。

**📦 请求上下文（model: {model}）**

```json
{context}
```

**🤖 Mock 回复**

已收到你的需求：「{message}」。这是开发阶段的模拟回复，用于验证前端渲染与流式链路。真实调用时，LLM 将基于上方上下文按「### 菜名」分块返回推荐，前端会为每道菜渲染图片卡片：

### 荷包蛋焖面

- **推荐理由**：有汤有面、热乎顶饱，家常好做；避开忌口食材
- **所需食材**：
  - 主料：面条 200g、鸡蛋 2 个、青菜 100g
  - 调料：生抽 1 勺、蚝油 0.5 勺、食用油适量、葱 1 段、姜 2 片
- **简要做法**：
  1. 煎两个荷包蛋盛出
  2. 锅内爆香葱姜，加热水煮开
  3. 下面条与荷包蛋同焖至入味
  4. 放青菜，调味出锅

> 切换方式：`.env` 中 `LLM_MOCK=false` 后重启服务即恢复真实调用。
"""


def build_mock_reply(model: str, messages: list[dict], message: str) -> str:
    context = json.dumps(messages, ensure_ascii=False, indent=2)
    return MOCK_TEMPLATE.format(model=model, context=context, message=message)


def stream_mock_reply(text: str, chunk_size: int = 24, delay: float = 0.03) -> Iterator[str]:
    """按小块流式产出 mock 回复，模拟真实 SSE 节奏以覆盖前端流式渲染路径。"""
    for i in range(0, len(text), chunk_size):
        yield text[i:i + chunk_size]
        time.sleep(delay)
