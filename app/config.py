import os

from dotenv import load_dotenv

load_dotenv()

BASE_URL = os.getenv("LLM_BASE_URL", "https://api.deepseek.com").rstrip("/")
API_KEY = os.getenv("LLM_API_KEY", "")
MODEL = os.getenv("LLM_MODEL", "deepseek-chat")

# Mock 模式：不请求真实 LLM，流式返回完整请求上下文 + 模拟回复（功能开发阶段用）
MOCK = os.getenv("LLM_MOCK", "false").strip().lower() in ("1", "true", "yes")

# 话题前置分类：每次消息先用一次轻量真实 LLM 调用判断是否与饮食相关，无关则直接拦截
# （该层不受 LLM_MOCK 影响，始终真实调用；分类失败自动放行）
TOPIC_GUARD = os.getenv("TOPIC_GUARD", "true").strip().lower() in ("1", "true", "yes")

DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data")
PREFS_PATH = os.path.join(DATA_DIR, "preferences.json")


def has_api_key() -> bool:
    return bool(API_KEY) and "在这里填入" not in API_KEY
