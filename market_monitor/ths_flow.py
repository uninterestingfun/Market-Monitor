"""同花顺资金流页面抓取（个股 / 行业）。

数据来源：同花顺数据中心
    个股资金流  http://data.10jqka.com.cn/funds/ggzjl/
    行业资金流  http://data.10jqka.com.cn/funds/hyzjl/

只抓取静态页面的首屏表格（50 行），按「净额」升/降序取流入榜或流出榜。
带 `ajax/1` 的分页接口需要 hexin-v 签名，会返回 401，因此不做翻页。
"""
from __future__ import annotations

import re
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

from .net import http

BASE = "http://data.10jqka.com.cn/funds"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36",
    "Referer": f"{BASE}/ggzjl/",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9",
}

_LOCK = threading.Lock()
_CACHE: Dict[str, Tuple[Any, float]] = {}

_UNIT = {"亿": 1e8, "万": 1e4, "千": 1e3}


def _get(key: str, ttl: float) -> Optional[Any]:
    with _LOCK:
        hit = _CACHE.get(key)
        if hit and time.time() - hit[1] < ttl:
            return hit[0]
    return None


def _put(key: str, value: Any) -> None:
    with _LOCK:
        _CACHE[key] = (value, time.time())


def amount(text: str) -> Optional[float]:
    """把「1.90亿 / 5050.76万 / -2.49亿 / 1234」解析成元。"""
    s = (text or "").strip().replace(",", "")
    if not s or s in ("-", "--"):
        return None
    mul = 1.0
    if s and s[-1] in _UNIT:
        mul = _UNIT[s[-1]]
        s = s[:-1]
    try:
        return float(s) * mul
    except ValueError:
        return None


def pct(text: str) -> Optional[float]:
    s = (text or "").strip().rstrip("%")
    try:
        return float(s)
    except ValueError:
        return None


def _table(html: str) -> List[List[str]]:
    m = re.search(r"<table[^>]*class=\"[^\"]*m-table[^\"]*\"[^>]*>(.*?)</table>", html, re.S)
    seg = m.group(1) if m else html
    rows: List[List[str]] = []
    for row in re.findall(r"<tr[^>]*>(.*?)</tr>", seg, re.S):
        cells = [re.sub(r"<[^>]+>", "", c).strip() for c in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", row, re.S)]
        if cells:
            rows.append(cells)
    return rows


def _fetch(url: str) -> str:
    return http.get_text(url, headers=HEADERS, timeout=25, encoding="gbk", min_interval=0.5) or ""


def stock_flow(order: str = "desc", limit: int = 50) -> Dict[str, Any]:
    """个股资金流榜。order=desc 净流入榜，asc 净流出榜。"""
    order = "asc" if str(order).lower().startswith("a") else "desc"
    key = f"stock|{order}"
    cached = _get(key, 60)
    if cached is not None:
        return cached
    url = f"{BASE}/ggzjl/field/netamount/order/{order}/"
    rows: List[List[str]] = []
    last_error = ""
    for attempt in range(3):
        try:
            rows = _table(_fetch(url))
        except Exception as exc:
            last_error = str(exc)[:80]
            rows = []
        if len(rows) > 1:
            break
        time.sleep(0.6)
    if len(rows) <= 1:
        return {"ok": False, "error": f"抓取失败或返回空表{('：' + last_error) if last_error else ''}", "rows": []}
    out: List[Dict[str, Any]] = []
    for r in rows[1:limit + 1]:
        if len(r) < 10 or not r[1].isdigit():
            continue
        out.append({
            "rank": int(r[0]) if r[0].isdigit() else len(out) + 1,
            "code": r[1],
            "name": r[2],
            "price": float(r[3]) if re.match(r"^-?\d+(\.\d+)?$", r[3]) else None,
            "pct": pct(r[4]),
            "turnover": pct(r[5]),
            "inflow": amount(r[6]),
            "outflow": amount(r[7]),
            "net": amount(r[8]),
            "amount": amount(r[9]) if len(r) > 9 else None,
        })
    payload = {"ok": bool(out), "order": order, "rows": out,
               "source": "同花顺数据中心 · 个股资金流", "updated_at": time.strftime("%H:%M:%S")}
    if out:
        _put(key, payload)
    return payload



GROUP_PATHS = {
    "industry": "hyzjl",
    "concept": "gnzjl",
}


def group_flow(kind: str = "industry", order: str = "desc", limit: int = 60) -> Dict[str, Any]:
    """行业 / 概念资金流（结构相同，仅路径不同）。"""
    kind = kind if kind in GROUP_PATHS else "industry"
    order = "asc" if str(order).lower().startswith("a") else "desc"
    key = f"{kind}|{order}"
    cached = _get(key, 60)
    if cached is not None:
        return cached

    path = GROUP_PATHS[kind]
    rows: List[List[str]] = []
    try:
        for page in (1, 2, 3, 4):
            url = f"{BASE}/{path}/" if page == 1 else f"{BASE}/{path}/page/{page}/"
            chunk = _table(_fetch(url))
            if len(chunk) <= 1:
                break
            rows.extend(chunk[1:])
            if len(chunk) - 1 < 40:
                break
    except Exception as exc:
        return {"ok": False, "error": f"抓取失败：{str(exc)[:80]}", "rows": []}

    parsed: List[Dict[str, Any]] = []
    for r in rows:
        if len(r) < 8 or not r[0].isdigit():
            continue
        parsed.append({
            "rank": int(r[0]),
            "name": r[1],
            "index": r[2],
            "pct": pct(r[3]),
            "inflow": float(r[4]) if re.match(r"^-?\d+(\.\d+)?$", r[4]) else None,
            "outflow": float(r[5]) if re.match(r"^-?\d+(\.\d+)?$", r[5]) else None,
            "net": float(r[6]) if re.match(r"^-?\d+(\.\d+)?$", r[6]) else None,
            "companies": int(r[7]) if r[7].isdigit() else None,
            "leader": r[8] if len(r) > 8 else "",
            "leader_pct": pct(r[9]) if len(r) > 9 else None,
        })
    parsed.sort(key=lambda x: (x["net"] is None, -(x["net"] or 0) if order == "desc" else (x["net"] or 0)))
    out = parsed[:limit]
    for i, row in enumerate(out, 1):
        row["rank"] = i
    label = "行业" if kind == "industry" else "概念"
    payload = {"ok": bool(out), "kind": kind, "order": order, "rows": out,
               "count": len(parsed), "label": label,
               "source": f"同花顺数据中心 · {label}资金流（亿元）",
               "updated_at": time.strftime("%H:%M:%S")}
    if out:
        _put(key, payload)
    return payload


def industry_flow(order: str = "desc", limit: int = 50) -> Dict[str, Any]:
    """行业资金流榜（金额单位：亿元）。"""
    return group_flow("industry", order, limit)


def concept_flow(order: str = "desc", limit: int = 60) -> Dict[str, Any]:
    """概念资金流榜（金额单位：亿元）。"""
    return group_flow("concept", order, limit)
