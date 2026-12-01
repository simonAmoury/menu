import json
import os
import uuid

from . import config


def _clean_person(p: dict) -> dict:
    return {
        "id": str(p.get("id") or "").strip() or uuid.uuid4().hex[:8],
        "name": str(p.get("name", "")).strip() or "未命名",
        "avoid": [str(x).strip() for x in p.get("avoid", []) if str(x).strip()],
        "prefer": [str(x).strip() for x in p.get("prefer", []) if str(x).strip()],
    }


def _migrate(prefs: dict) -> dict:
    """旧格式 {avoid, prefer}（单一档案）→ 新格式 {people: [...]}，归到默认成员「我」。"""
    if "people" not in prefs and ("avoid" in prefs or "prefer" in prefs):
        return {"people": [{"id": "p1", "name": "我",
                            "avoid": prefs.get("avoid", []),
                            "prefer": prefs.get("prefer", [])}]}
    return prefs


def load_prefs() -> dict:
    try:
        with open(config.PREFS_PATH, encoding="utf-8") as f:
            prefs = _migrate(json.load(f))
        return {"people": [_clean_person(p) for p in prefs.get("people", [])]}
    except (FileNotFoundError, json.JSONDecodeError):
        return {"people": []}


def save_prefs(prefs: dict) -> dict:
    clean = {"people": [_clean_person(p) for p in prefs.get("people", [])]}
    os.makedirs(config.DATA_DIR, exist_ok=True)
    tmp = config.PREFS_PATH + ".tmp"  # 原子写，防止写入中途崩溃损坏
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(clean, f, ensure_ascii=False, indent=2)
    os.replace(tmp, config.PREFS_PATH)
    return clean
