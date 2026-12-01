from . import storage

SYSTEM_TEMPLATE = """你是一个私人菜谱推荐助手。请根据本次用餐人的饮食信息和当次需求推荐菜谱。

本次用餐人的饮食信息：
{diet_info}

要求：
1. 推荐中严格避开忌口食材（多位用餐人时任一人的忌口都要避开），包括以配料、调料、配菜形式出现的情况；如用户需求与忌口直接冲突，说明冲突并给出替代方案。
2. 推荐尽量同时贴合各位用餐人的口味偏好；偏好冲突时以忌口为硬约束、偏好做平衡。
3. 每道菜独立成块：第一行必须是三级标题格式的菜名（如：### 番茄鸡蛋面），随后给出「所需食材」清单——每样食材都要标注用量（如：番茄 2 个、面条 200g、盐 3g），最后给出简要做法步骤。
4. 只回答与饮食、菜谱相关的话题，其他话题请礼貌拒绝并引导回菜谱。"""


def build_system_prompt(selected_people: list[dict]) -> str:
    parts = []
    if not selected_people:
        parts.append("- 本次未指定用餐人：无忌口记录，口味偏好未知，可按大众家常口味推荐。")
    else:
        avoid_union, prefer_union = [], []
        for person in selected_people:
            parts.append(f"- {person['name']}："
                         + (f"忌口 {('、'.join(person['avoid']))}" if person["avoid"] else "无忌口")
                         + ("；" if person["prefer"] else "")
                         + (f"偏好 {('、'.join(person['prefer']))}" if person["prefer"] else ""))
            avoid_union.extend(a for a in person["avoid"] if a not in avoid_union)
            prefer_union.extend(p for p in person["prefer"] if p not in prefer_union)
        if avoid_union:
            parts.append(f"- 汇总忌口（任一人列出即全桌避开）：{'、'.join(avoid_union)}")
        if prefer_union:
            parts.append(f"- 汇总偏好（尽量兼顾）：{'、'.join(prefer_union)}")
    return SYSTEM_TEMPLATE.format(diet_info="\n".join(parts))


def build_messages(history: list[dict], message: str, people_ids: list[str] = None) -> list[dict]:
    """组装完整请求上下文：系统提示（本次选中人的忌口+偏好并集）+ 会话历史 + 本次消息。"""
    people_ids = people_ids or []
    all_people = storage.load_prefs()["people"]
    selected = [p for p in all_people if p["id"] in people_ids]
    messages = [{"role": "system", "content": build_system_prompt(selected)}]
    messages.extend(history)
    messages.append({"role": "user", "content": message})
    return messages
