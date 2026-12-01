from typing import Iterator

from openai import OpenAI

from . import config, prompt

_client: OpenAI | None = None

# timeout=60 覆盖连接与读挂起（SDK 默认 600s），max_retries=1 避免长时间无反馈
REQUEST_TIMEOUT_SECONDS = 60
MAX_RETRIES = 1


def get_client() -> OpenAI:
    global _client
    if _client is None:
        _client = OpenAI(
            base_url=config.BASE_URL,
            api_key=config.API_KEY,
            timeout=REQUEST_TIMEOUT_SECONDS,
            max_retries=MAX_RETRIES,
        )
    return _client


def stream_chat(history: list[dict], message: str, people_ids: list[str] | None = None) -> Iterator[str]:
    """流式调用 LLM，逐段产出文本增量。"""
    messages = prompt.build_messages(history, message, people_ids)
    response = get_client().chat.completions.create(
        model=config.MODEL,
        messages=messages,
        stream=True,
        temperature=0.7,
    )
    for chunk in response:
        delta = chunk.choices[0].delta.content if chunk.choices else None
        if delta:
            yield delta
