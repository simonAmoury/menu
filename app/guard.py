"""话题前置分类：进入推荐流程前，用一次轻量 LLM 调用判断消息是否与饮食相关。

该层始终真实调用（不受 LLM_MOCK 影响），保证拦截行为在 mock 开发模式下同样可验证；
分类失败时放行（fail-open），由主流程 system prompt 中的话题约束兜底。
"""
import json

from . import config, llm

GUARD_SYSTEM = (
    "你是话题分类器。判断用户消息是否与饮食、菜谱、做饭、食材、外出就餐相关"
    "（例如：想吃什么、怎么做菜、买什么食材、推荐吃什么）。"
    '只输出 JSON：{"relevant": true} 或 {"relevant": false}，不要输出其他内容。'
)

GUARD_TIMEOUT_SECONDS = 15
# 推理模型会先输出思考再给答案，token 上限需留足思考+JSON 的空间
GUARD_MAX_TOKENS = 512


def is_food_related(message: str) -> bool:
    """与饮食相关返回 True；任何异常都放行，不影响主流程。"""
    try:
        resp = llm.get_client().chat.completions.create(
            model=config.MODEL,
            messages=[
                {"role": "system", "content": GUARD_SYSTEM},
                {"role": "user", "content": message},
            ],
            temperature=0,
            max_tokens=GUARD_MAX_TOKENS,
            timeout=GUARD_TIMEOUT_SECONDS,
            stream=False,
        )
        text = resp.choices[0].message.content or ""
        start, end = text.find("{"), text.rfind("}")
        if start < 0 or end <= start:
            return True
        data = json.loads(text[start:end + 1])
        return bool(data.get("relevant", True))
    except Exception:
        return True
