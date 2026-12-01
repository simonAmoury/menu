import json
import os

from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import config, guard, images, llm, mock, prompt, recipes, storage

REJECT_MSG = (
    "🚫 **话题限制**：我是菜谱推荐助手，只能帮你解决「吃什么、怎么做」的问题。\n\n"
    "要不要说说今天想吃什么？比如「今晚想吃点热乎的」「想喝汤」。\n\n"
    "_（本条由前置话题分类拦截，未进入推荐流程）_"
)

IMAGES_DIR = os.path.join(config.DATA_DIR, "images")

app = FastAPI(title="菜谱推荐 Agent")

STATIC_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static")


class PersonBody(BaseModel):
    id: str = ""
    name: str = ""
    avoid: list[str] = Field(default_factory=list)
    prefer: list[str] = Field(default_factory=list)


class PrefsBody(BaseModel):
    people: list[PersonBody] = Field(default_factory=list)


class ChatBody(BaseModel):
    message: str
    history: list[dict] = Field(default_factory=list)
    people: list[str] = Field(default_factory=list)  # 本次用餐人的 id 列表


@app.get("/api/preferences")
def get_prefs():
    return storage.load_prefs()


@app.put("/api/preferences")
def put_prefs(body: PrefsBody):
    return storage.save_prefs(body.model_dump())


@app.get("/api/mode")
def get_mode():
    return {"mock": config.MOCK, "model": config.MODEL}


@app.get("/api/dish-image")
def dish_image(name: str):
    """按菜名查菜品图片（Wikimedia Commons），查不到返回 404 由前端降级。"""
    return images.dish_image_or_404(name)


@app.get("/api/recipe")
def get_recipe(name: str):
    """按菜名查本地菜谱库（含步骤图），未命中返回 404 由前端降级到 Commons 图。"""
    return recipes.recipe_or_404(name)


@app.get("/api/recipe-ref")
def get_recipe_ref(name: str):
    """本地库没有这道菜时，按主食材找相近菜借成品图（仅参考图，不含步骤）。"""
    return recipes.recipe_ref_or_404(name)


@app.post("/api/chat")
def chat(body: ChatBody):
    message = body.message.strip()
    if not message:
        return _sse([{"error": "请输入内容"}])

    # 只保留最近 10 条历史，避免上下文过长
    trimmed_history = body.history[-10:]

    # 前置话题分类。LLM_MOCK 是所有 LLM 请求的总开关：mock 模式下分类同样不发请求，直接放行
    if config.TOPIC_GUARD and not config.MOCK and not guard.is_food_related(message):
        print(f"[Guard] 拦截无关话题: {message}", flush=True)
        return _sse([{"delta": REJECT_MSG}])

    if config.MOCK:
        messages = prompt.build_messages(trimmed_history, message, body.people)
        # 上下文同步打到服务端控制台，便于开发调试
        print(f"\n===== [Mock] 发送给 LLM 的完整上下文 =====\n"
              f"{json.dumps(messages, ensure_ascii=False, indent=2)}\n"
              f"=========================================\n", flush=True)
        reply = mock.build_mock_reply(config.MODEL, messages, message)

        def mock_stream():
            for piece in mock.stream_mock_reply(reply):
                yield _chunk({"delta": piece})
            yield _chunk(None)  # [DONE] 标记

        return StreamingResponse(mock_stream(), media_type="text/event-stream")

    if not config.has_api_key():
        return _sse([{"error": "尚未配置 API Key：请在 .env 中填入 LLM_API_KEY 后重启服务（首次使用请先复制 .env.example 为 .env；修改 .env 后也需重启才能生效）"}])

    def event_stream():
        try:
            for delta in llm.stream_chat(trimmed_history, message, body.people):
                yield _chunk({"delta": delta})
        except Exception as e:  # 网络/鉴权/额度等异常统一回传给前端展示
            yield _chunk({"error": f"调用 LLM 失败：{e}"})
        yield _chunk(None)  # [DONE] 标记

    return StreamingResponse(event_stream(), media_type="text/event-stream")


def _chunk(payload: dict | None) -> str:
    if payload is None:
        return "data: [DONE]\n\n"
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _sse(items: list[dict]):
    body = "".join(_chunk(item) for item in items) + _chunk(None)
    return StreamingResponse(iter([body]), media_type="text/event-stream")


os.makedirs(IMAGES_DIR, exist_ok=True)  # 爬虫落图目录，不存在时先建空目录
app.mount("/images", StaticFiles(directory=IMAGES_DIR), name="recipe-images")
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
