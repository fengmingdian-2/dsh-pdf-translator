#!/usr/bin/env python3
"""Render translated Markdown and a faithful-layout Chinese PDF.

Usage:
  python pdf_render.py render --doc output/.work/document.json \
      --translations output/.work/translation.json --outdir output
"""
from __future__ import annotations

import argparse
import html
import json
import math
import os
import re
import sys
from collections import Counter, defaultdict
from typing import Any

import pymupdf as fitz
from PIL import Image

from common import collapse_spaces, join_lines, md_table, read_json, rect_intersects, rect_list, union_rects, write_json


def pick_font_path(kind: str) -> str | None:
    windir = os.environ.get("WINDIR", r"C:\Windows")
    fonts = os.path.join(windir, "Fonts")
    candidates = {
        "serif": ["simsun.ttc", "NotoSerifSC-VF.ttf", "NotoSansSC-VF.ttf", "msyh.ttc"],
        "sans": ["simhei.ttf", "msyh.ttc", "NotoSansSC-VF.ttf", "simsun.ttc"],
        "fig": ["Deng.ttf", "msyh.ttc", "simhei.ttf", "NotoSansSC-VF.ttf", "simsun.ttc"],
        "bold": ["msyhbd.ttc", "simhei.ttf", "msyh.ttc", "Dengb.ttf", "simsun.ttc"],
        "figbold": ["Dengb.ttf", "msyhbd.ttc", "simhei.ttf", "msyh.ttc", "simsun.ttc"],
        "italic": ["simkai.ttf", "simsun.ttc", "msyh.ttc"],
        "figitalic": ["Deng.ttf", "msyh.ttc", "simsun.ttc"],
    }[kind]
    for name in candidates:
        p = os.path.join(fonts, name)
        if os.path.exists(p):
            return p
    return None


class Fonts:
    def __init__(self) -> None:
        keys = ("serif", "sans", "fig", "bold", "figbold", "italic", "figitalic")
        self.paths = {k: pick_font_path(k) for k in keys}
        self.fonts: dict[str, fitz.Font] = {}
        self.names: dict[str, str] = {}
        self.warnings: list[str] = []
        for key, path in self.paths.items():
            try:
                if path:
                    self.fonts[key] = fitz.Font(fontfile=path)
                else:
                    self.fonts[key] = fitz.Font("china-s")
                self.names[key] = path or "china-s"
            except Exception as exc:  # noqa: BLE001
                try:
                    self.fonts[key] = fitz.Font("china-s")
                    self.names[key] = "china-s"
                    self.paths[key] = None
                except Exception as exc2:  # noqa: BLE001
                    raise RuntimeError(f"无法加载中文字体：{exc2}") from exc

    def get(self, key: str) -> fitz.Font:
        return self.fonts[key]

    def label(self, key: str) -> str:
        return os.path.basename(self.paths[key]) if self.paths.get(key) else "builtin-china-s"


def translate_map(translations: Any) -> dict[str, str]:
    if isinstance(translations, dict):
        raw = translations.get("translations", translations)
        if isinstance(raw, dict):
            return {str(k): str(v) for k, v in raw.items() if isinstance(v, (str, int, float))}
    return {}


def translated_figure_lines(doc: dict[str, Any], fig: dict[str, Any], trans: dict[str, str]) -> list[str]:
    out: list[str] = []
    for uid in fig.get("innerUnitIds", []):
        u = next((x for x in doc["textUnits"] if x["id"] == uid), None)
        if not u:
            continue
        zh = trans.get(uid, "").strip()
        if zh and zh.replace(" ", "") != u["text"].replace(" ", "").replace("\n", ""):
            out.append(re.sub(r"\s*\n\s*", " / ", zh))
    for ln in fig.get("ocrLines", []):
        zh = trans.get(ln["id"], "").strip()
        if zh and zh != ln["text"].strip():
            out.append(zh)
    return out


def heading_level(el: dict[str, Any]) -> int:
    if el.get("level"):
        return int(el["level"])
    return 2 if float(el.get("size", 10)) >= 11.5 else 3


def write_translated_md(doc: dict[str, Any], trans: dict[str, str], outdir: str) -> str:
    title_unit = next((u for u in doc["textUnits"] if u.get("kind") == "title"), None)
    title = trans.get(title_unit["id"], title_unit["text"]) if title_unit else doc["title"]
    # Index keeps original figure/table numbering; translated MD only holds placeholders.
    figs, tabs = doc.get("figures", []), doc.get("tables", [])
    index_lines = ["| 编号 | 类型 | 所在页 | 翻译稿占位 | 文件 / 位置 |", "| --- | --- | --- | --- | --- |"]
    rows: list[tuple[float, str, Any]] = []
    for f in figs:
        rows.append((f["page"] + f["bbox"][1] / 10000.0, "fig", f))
    for t in tabs:
        rows.append((t["page"] + t["bbox"][1] / 10000.0, "tbl", t))
    rows.sort(key=lambda z: z[0])
    for _, kind, obj in rows:
        if kind == "fig":
            tok = (obj.get("label") or obj["id"]).split()[-1]
            index_lines.append(f"| 图 {tok} | 图 | {obj['page']} | [图 {tok} 占位] | `{obj['image']}` |")
        else:
            tok = str(obj.get("number") or obj["id"])
            index_lines.append(f"| 表 {tok} | 表 | {obj['page']} | [表 {tok} 占位] | 同页翻译表中的 Markdown 表格 |")
    out: list[str] = [
        f"# {collapse_spaces(title)}",
        "",
        "> 文献翻译稿：图片不嵌入正文，仅保留图表占位与索引；正文、图注、表注及表格已译。",
        "",
        "## 图表索引",
        "",
        "\n".join(index_lines),
        "",
    ]
    for el in doc["elements"]:
        role = el.get("role")
        kind = el.get("kind") or role
        if role == "title":
            continue
        if kind == "figure":
            fig = next((f for f in figs if f["id"] == el.get("figId")), None)
            if fig:
                tok = (fig.get("label") or fig["id"]).split()[-1]
                out.extend([f"> **[图 {tok} 占位]** 图片文件：`{fig['image']}`", ""])
            continue
        if kind == "table":
            tb = next((t for t in tabs if t["id"] == el.get("tableId")), None)
            if not tb:
                continue
            rows_out: list[list[str]] = []
            for ri, row in enumerate(tb["rows"]):
                cells = []
                for ci, cell in enumerate(row):
                    cells.append(trans.get(f"{tb['id']}:{ri}:{ci}", cell))
                rows_out.append(cells)
            out.extend([md_table(rows_out), ""])
            continue
        if role in ("heading", "paragraph", "caption", "reference", "frontmatter", "static"):
            source = str(el.get("text", ""))
            if el.get("translate") and role not in ("reference", "frontmatter", "static"):
                txt = trans.get(el.get("id"), source).strip()
            else:
                txt = source.strip()
            if role == "heading":
                out.append("#" * max(2, min(5, heading_level(el))) + " " + collapse_spaces(txt))
            elif role == "paragraph":
                if txt.startswith("•"):
                    txt = "- " + txt.lstrip("•").strip()
                out.append(txt)
            elif role == "caption":
                out.append(txt)
                fig = next((f for f in figs if f["id"] == el.get("figId")), None)
                if fig:
                    inner = translated_figure_lines(doc, fig, trans)
                    if inner:
                        out.extend(["", "**图内文字译文**", ""])
                        for item in inner:
                            one = re.sub(r"\s+", " ", item).strip()
                            out.append("- " + one)
            else:
                out.append(txt)
            out.append("")
    content = "\n".join(out).rstrip() + "\n"
    path = os.path.join(outdir, f"{doc['safeTitle']}-文献解析-文献翻译.md")
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    return path


def _mode_color(pixels: list[tuple[int, int, int]]) -> tuple[float, float, float]:
    if not pixels:
        return (1.0, 1.0, 1.0)
    buckets: Counter[tuple[int, int, int]] = Counter()
    sums: dict[tuple[int, int, int], list[int]] = {}
    for r, g, b in pixels:
        key = (r // 4 * 4, g // 4 * 4, b // 4 * 4)
        buckets[key] += 1
        s = sums.setdefault(key, [0, 0, 0, 0])
        s[0] += r
        s[1] += g
        s[2] += b
        s[3] += 1
    key, _ = buckets.most_common(1)[0]
    r, g, b, n = sums[key]
    return (r / n / 255.0, g / n / 255.0, b / n / 255.0)


def _fit_region(img: Image.Image, px_box: list[float], pad: int = 2) -> list[tuple[int, int, int]]:
    w, h = img.size
    x0 = max(0, int(math.floor(px_box[0])) - pad)
    y0 = max(0, int(math.floor(px_box[1])) - pad)
    x1 = min(w, int(math.ceil(px_box[2])) + pad)
    y1 = min(h, int(math.ceil(px_box[3])) + pad)
    if x1 <= x0 or y1 <= y0:
        return []
    crop = img.crop((x0, y0, x1, y1)).convert("RGB")
    getter = getattr(crop, "get_flattened_data", None) or crop.getdata
    return list(getter())


def _fit_ring_page(pix: fitz.Pixmap, zoom: float, rect: list[float], margin: float = 2.0) -> list[tuple[int, int, int]]:
    W, H = pix.width, pix.height
    rx0, ry0, rx1, ry1 = rect
    ex0 = max(0, int(math.floor((rx0 - margin) * zoom)))
    ey0 = max(0, int(math.floor((ry0 - margin) * zoom)))
    ex1 = min(W - 1, int(math.ceil((rx1 + margin) * zoom)))
    ey1 = min(H - 1, int(math.ceil((ry1 + margin) * zoom)))
    ix0 = max(0, int(math.ceil((rx0 + margin) * zoom)))
    iy0 = max(0, int(math.ceil((ry0 + margin) * zoom)))
    ix1 = min(W - 1, int(math.floor((rx1 - margin) * zoom)))
    iy1 = min(H - 1, int(math.floor((ry1 - margin) * zoom)))
    samples = pix.samples
    ncomp = pix.n
    pixels: list[tuple[int, int, int]] = []
    for y in range(ey0, ey1 + 1):
        for x in range(ex0, ex1 + 1):
            inside = ix0 <= x <= ix1 and iy0 <= y <= iy1
            if inside:
                continue
            off = (y * pix.stride) + x * ncomp
            pixels.append((samples[off], samples[off + 1], samples[off + 2]))
    return pixels[:12000]


_NO_LINE_START = set("，。！？；：、）》】」』”’…％,.!?;:)]}")
_NO_LINE_END = set("（《【「『“‘([{")


def _is_cjk(ch: str) -> bool:
    o = ord(ch)
    return (
        0x3400 <= o <= 0x4DBF
        or 0x4E00 <= o <= 0x9FFF
        or 0xF900 <= o <= 0xFAFF
        or 0x3000 <= o <= 0x303F
        or 0xFF00 <= o <= 0xFFEF
    )


def _wrap_tokens(text: str) -> list[str]:
    """Small CJK-aware tokenizer: CJK glyphs break individually; Latin runs
    (including internal hyphens, identifiers, URLs) stay together."""
    out: list[str] = []
    i = 0
    n = len(text)
    extra_punct = "—–…·"
    while i < n:
        ch = text[i]
        if ch in "\r\n":
            if ch == "\r" and i + 1 < n and text[i + 1] == "\n":
                i += 1
            out.append("\n")
            i += 1
        elif ch.isspace():
            while i < n and text[i].isspace() and text[i] not in "\r\n":
                i += 1
            out.append(" ")
        elif _is_cjk(ch) or ch in extra_punct:
            out.append(ch)
            i += 1
        else:
            j = i
            while j < n and not text[j].isspace() and not _is_cjk(text[j]) and text[j] not in extra_punct:
                j += 1
            out.append(text[i:j])
            i = j
    return out


def _wrap_lines(text: str, font: fitz.Font, size: float, max_width: float) -> list[str]:
    """Greedy line breaker with basic Chinese kinsoku rules.

    TextWriter.fill_textbox treats Latin-inside-CJK runs inconsistently at line
    ends (for example it can isolate “图1：UKB” on its own centered line), so we
    wrap explicitly.  The rules are deliberately conservative: never split a
    Latin word unless it alone exceeds the column, keep closing punctuation off
    the line start, and never leave an opening bracket at line end.
    """
    def width(s: str) -> float:
        return font.text_length(s, fontsize=size)

    lines: list[str] = []
    cur = ""
    pending_space = False

    def flush() -> None:
        nonlocal cur
        if cur.strip():
            lines.append(cur.rstrip())
        cur = ""

    for tok in _wrap_tokens(text):
        if tok == "\n":
            flush()
            pending_space = False
            continue
        if tok == " ":
            if cur:
                pending_space = True
            continue
        parts = [tok]
        if width(tok) > max_width:
            parts = []
            buf = ""
            for ch in tok:
                if buf and width(buf + ch) > max_width:
                    parts.append(buf)
                    buf = ch
                else:
                    buf += ch
            if buf:
                parts.append(buf)
        for part in parts:
            sep = " " if pending_space and cur else ""
            cand = cur + sep + part
            if width(cand) <= max_width:
                cur = cand
                pending_space = False
                continue
            if part and part[0] in _NO_LINE_START:
                # Move trailing CJK glyphs down with the punctuation so it never
                # starts a line and the current line stays within the column.
                carry = ""
                while cur and len(cur) > 0:
                    carry = cur[-1] + carry
                    cur = cur[:-1]
                    cand = cur + carry + part
                    if width(cand) <= max_width:
                        cur = cand
                        break
                else:
                    cur = carry + part
                pending_space = False
                if width(cur) >= max_width * 0.98:
                    flush()
                continue
            carry = ""
            while cur and cur[-1] in _NO_LINE_END:
                carry = cur[-1] + carry
                cur = cur[:-1]
            flush()
            cur = carry + part
            pending_space = False
    flush()
    return lines


def _layout_text(page: fitz.Page, rect: fitz.Rect, text: str, font: fitz.Font, size: float, lineheight: float, align: int):
    """Return a ready TextWriter or None if it does not fit at this exact size."""
    if not text.strip():
        return None
    lines = _wrap_lines(text, font, size, rect.width)
    if not lines:
        return None
    step = size * lineheight
    # Approximate glyph height from font metrics; allow tiny tolerance for the
    # tight leading of figure labels.
    asc = float(getattr(font, "ascender", 1.0) or 1.0)
    desc = float(getattr(font, "descender", -0.25) or -0.25)
    glyph_height = size * (asc - desc)
    total = (len(lines) - 1) * step + glyph_height
    if total > rect.height + max(0.6, size * 0.12):
        return None
    tw = fitz.TextWriter(page.rect)
    baseline = rect.y0 + size * asc
    try:
        for i, line in enumerate(lines):
            w = font.text_length(line, fontsize=size)
            if align == 1:
                x = rect.x0 + max(0.0, (rect.width - w) / 2.0)
            elif align == 2:
                x = rect.x1 - w
            else:
                x = rect.x0
            tw.append((x, baseline + i * step), line, font=font, fontsize=size)
    except Exception:
        return None
    return tw


def find_text_layout(page: fitz.Page, rect: fitz.Rect, text: str, font: fitz.Font, start: float, minimum: float, lineheight: float, align: int):
    size = start
    best = None
    for _ in range(36):
        if size < minimum:
            break
        tw = _layout_text(page, rect, text, font, size, lineheight, align)
        if tw is not None:
            best = (tw, size)
            break
        size *= 0.94
    return best


# ---------------------------------------------------------------------------
# Rich inline text: bold / italic / colour / hyperlinks
# ---------------------------------------------------------------------------

def _hex_to_rgb(value: str) -> tuple[float, float, float]:
    s = str(value or "").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) < 6:
        return (0.04, 0.04, 0.04)
    try:
        r, g, b = int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)
        return (r / 255.0, g / 255.0, b / 255.0)
    except ValueError:
        return (0.04, 0.04, 0.04)


def _rich_attr_style(attrs: str) -> dict[str, Any]:
    def get(name: str) -> str | None:
        m = re.search(rf'\b{name}\s*=\s*["\']([^"\']*)["\']', attrs)
        return html.unescape(m.group(1)) if m else None

    style: dict[str, Any] = {
        "bold": get("b") == "1",
        "italic": get("i") == "1",
        "color": get("c") or "#000000",
        "link": None,
    }
    url = get("u")
    page = get("g")
    if url:
        style["link"] = {"kind": "url", "url": html.unescape(url)}
    elif page is not None and re.fullmatch(r"\d+", page):
        link: dict[str, Any] = {"kind": "goto", "page": int(page)}
        to = get("t")
        if to:
            try:
                xy = [float(x.strip()) for x in to.split(",")[:2]]
                if len(xy) == 2:
                    link["to"] = xy
            except ValueError:
                pass
        style["link"] = link
    return style


def parse_rich_markup(markup: str) -> list[dict[str, Any]]:
    """Turn <f b="1" c="#.." u/g=...>…</f> into styled runs.

    Nested tags are combined; unknown non-<f> angle brackets (such as literal
    <think> tokens) remain ordinary text.
    """
    base = {"bold": False, "italic": False, "color": "#000000", "link": None}
    parts = re.split(r"(<f\b[^>]*>|</f>)", str(markup or ""), flags=re.I)
    stack: list[dict[str, Any]] = []
    runs: list[dict[str, Any]] = []

    def current() -> dict[str, Any]:
        if not stack:
            return dict(base)
        b = any(s.get("bold") for s in stack)
        i = any(s.get("italic") for s in stack)
        color = next((s.get("color") for s in reversed(stack) if s.get("color") and s.get("color") != "#000000"), "#000000")
        link = next((s.get("link") for s in reversed(stack) if s.get("link")), None)
        return {"bold": b, "italic": i, "color": color, "link": link}

    for part in parts:
        if not part:
            continue
        low = part.lower()
        if low.startswith("<f") and low.endswith(">"):
            stack.append(_rich_attr_style(part[2:-1]))
        elif low == "</f>":
            if stack:
                stack.pop()
        else:
            text = html.unescape(part)
            if not text:
                continue
            st = current()
            if runs and runs[-1]["style"] == st:
                runs[-1]["text"] += text
            else:
                runs.append({"text": text, "style": st})
    return runs


def _rich_font_key(style: dict[str, Any], base_kind: str) -> str:
    is_fig = base_kind.startswith("fig")
    if style.get("bold"):
        return "figbold" if is_fig else "bold"
    if style.get("italic"):
        return "figitalic" if is_fig else "italic"
    return base_kind


def _rich_font_size(style: dict[str, Any], base_size: float, base_kind: str) -> float:
    is_fig = base_kind.startswith("fig")
    if style.get("bold"):
        return base_size * (0.95 if is_fig else 0.93)
    if style.get("italic"):
        return base_size * 0.98
    return base_size


def _wrap_styled_runs(runs: list[dict[str, Any]], fonts: Fonts, size: float, max_width: float, base_kind: str) -> list[list[dict[str, Any]]]:
    tokens: list[dict[str, Any]] = []
    for run in runs:
        st = run["style"]
        for tok in _wrap_tokens(run.get("text", "")):
            tokens.append({"t": tok, "style": st})

    def tok_width(tok: dict[str, Any]) -> float:
        if tok["t"] == " ":
            return fonts.get(base_kind).text_length(" ", fontsize=size)
        fk = _rich_font_key(tok["style"], base_kind)
        fs = _rich_font_size(tok["style"], size, base_kind)
        return fonts.get(fk).text_length(tok["t"], fontsize=fs)

    def line_width(line: list[dict[str, Any]]) -> float:
        return sum(tok_width(t) for t in line)

    def to_segments(line: list[dict[str, Any]]) -> list[dict[str, Any]]:
        segs: list[dict[str, Any]] = []
        for tok in line:
            if not tok["t"]:
                continue
            st = tok["style"]
            fk = _rich_font_key(st, base_kind)
            fs = _rich_font_size(st, size, base_kind)
            key = (fk, round(fs, 4), st.get("bold"), st.get("italic"), st.get("color"), json.dumps(st.get("link"), sort_keys=True))
            if segs and segs[-1]["_key"] == key:
                segs[-1]["text"] += tok["t"]
                segs[-1]["width"] += tok_width(tok)
            else:
                segs.append({
                    "text": tok["t"], "width": tok_width(tok), "font_key": fk, "font_size": fs,
                    "style": st, "_key": key,
                })
        return segs

    lines_raw: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    pending: dict[str, Any] | None = None

    def flush() -> None:
        nonlocal cur
        while cur and cur[-1]["t"] == " ":
            cur.pop()
        if cur:
            lines_raw.append(cur)
        cur = []

    for tok in tokens:
        t = tok["t"]
        if t == "\n":
            flush()
            pending = None
            continue
        if t == " ":
            if cur:
                pending = tok
            continue
        parts = [tok]
        if tok_width(tok) > max_width:
            parts = []
            buf = ""
            for ch in t:
                if buf and fonts.get(_rich_font_key(tok["style"], base_kind)).text_length(buf + ch, fontsize=_rich_font_size(tok["style"], size, base_kind)) > max_width:
                    parts.append({"t": buf, "style": tok["style"]})
                    buf = ch
                else:
                    buf += ch
            if buf:
                parts.append({"t": buf, "style": tok["style"]})
        for part in parts:
            sep = pending if (pending is not None and cur) else None
            cand = cur + ([sep] if sep else []) + [part]
            if line_width(cand) <= max_width:
                cur = cand
                pending = None
                continue
            first = part["t"][0] if part["t"] else ""
            if first in _NO_LINE_START:
                carry: list[dict[str, Any]] = []
                while cur:
                    carry.insert(0, cur.pop())
                    cand = cur + carry + [part]
                    if line_width(cand) <= max_width:
                        cur = cand
                        carry = []
                        break
                if carry:
                    flush()
                    cur = carry + [part]
                pending = None
                if line_width(cur) >= max_width * 0.98:
                    flush()
                continue
            carry = []
            while cur and len(cur[-1]["t"]) == 1 and cur[-1]["t"] in _NO_LINE_END:
                carry.insert(0, cur.pop())
            flush()
            cur = carry + [part]
            pending = None
    flush()
    return [to_segments(ln) for ln in lines_raw]


def _layout_rich(rect: fitz.Rect, runs: list[dict[str, Any]], fonts: Fonts, base_kind: str, size: float, lineheight: float, align: int) -> dict[str, Any] | None:
    lines = _wrap_styled_runs(runs, fonts, size, rect.width, base_kind)
    if not lines:
        return None
    step = size * lineheight
    base_font = fonts.get(base_kind)
    asc = float(getattr(base_font, "ascender", 1.0) or 1.0)
    desc = float(getattr(base_font, "descender", -0.25) or -0.25)
    total = (len(lines) - 1) * step + size * (asc - desc)
    if total > rect.height + max(0.6, size * 0.14):
        return None
    baseline0 = rect.y0 + size * asc
    placed: list[dict[str, Any]] = []
    low_rects: list[dict[str, Any]] = []
    for li, segs in enumerate(lines):
        lw = sum(s["width"] for s in segs)
        if lw > rect.width + 0.8:
            return None
        if align == 1:
            x = rect.x0 + max(0.0, (rect.width - lw) / 2.0)
        elif align == 2:
            x = rect.x1 - lw
        else:
            x = rect.x0
        baseline = baseline0 + li * step
        for seg in segs:
            color = seg["style"].get("color") or "#000000"
            placed.append({
                "text": seg["text"], "x": x, "baseline": baseline, "width": seg["width"],
                "font_key": seg["font_key"], "font_size": seg["font_size"], "color_rgb": (0.04, 0.04, 0.04) if color.lower() == "#000000" else _hex_to_rgb(color),
                "link": seg["style"].get("link"),
            })
            x += seg["width"]
        low_rects.append({"baseline": baseline, "segments": segs})
    return {"size": size, "lines": len(lines), "total_height": total, "segments": placed}


def find_rich_layout(rect: fitz.Rect, runs: list[dict[str, Any]], fonts: Fonts, base_kind: str, start: float, minimum: float, lineheight: float, align: int):
    size = start
    for _ in range(40):
        if size < minimum:
            break
        layout = _layout_rich(rect, runs, fonts, base_kind, size, lineheight, align)
        if layout is not None:
            return layout
        size *= 0.94
    return None


def write_rich_layout(page: fitz.Page, layout: dict[str, Any], fonts: Fonts) -> None:
    writers: dict[tuple[Any, ...], fitz.TextWriter] = {}
    for seg in layout["segments"]:
        key = (seg["font_key"], round(seg["font_size"], 4), tuple(round(c, 5) for c in seg["color_rgb"]))
        tw = writers.get(key)
        if tw is None:
            tw = fitz.TextWriter(page.rect)
            writers[key] = tw
        tw.append((seg["x"], seg["baseline"]), seg["text"], font=fonts.get(seg["font_key"]), fontsize=seg["font_size"])
    for key, tw in writers.items():
        color = key[2]
        tw.write_text(page, color=color, overlay=True)
    for seg in layout["segments"]:
        link = seg.get("link")
        if not isinstance(link, dict):
            continue
        fs = seg["font_size"]
        lr = fitz.Rect(seg["x"], seg["baseline"] - fs * 1.05, seg["x"] + seg["width"], seg["baseline"] + fs * 0.28)
        if lr.width <= 0.2 or lr.height <= 0.2:
            continue
        try:
            if link.get("kind") == "url" and link.get("url"):
                page.insert_link({"kind": fitz.LINK_URI, "from": lr, "uri": str(link["url"])})
            elif link.get("kind") == "goto" and link.get("page") is not None:
                info: dict[str, Any] = {"kind": fitz.LINK_GOTO, "from": lr, "page": int(link["page"])}
                to = link.get("to")
                if isinstance(to, (list, tuple)) and len(to) == 2:
                    info["to"] = fitz.Point(float(to[0]), float(to[1]))
                page.insert_link(info)
        except Exception:
            # A malformed model-produced link attribute must never break the PDF.
            continue


def _delete_overlapping_links(page: fitz.Page, planned: list[dict[str, Any]]) -> None:
    """Remove original link annotations whose text block is being re-typeset."""
    rects: list[list[float]] = []
    for p in planned:
        if not p.get("rich_layout"):
            continue
        for r in p["unit"].get("origRects") or [p["unit"]["bbox"]]:
            rects.append(list(r))
    if not rects:
        return
    for annot in list(page.annots() or []):
        try:
            if annot.type[0] != fitz.PDF_ANNOT_LINK:
                continue
            ar = [float(annot.rect.x0), float(annot.rect.y0), float(annot.rect.x1), float(annot.rect.y1)]
            if any(rect_intersects(ar, r, pad=0.8) for r in rects):
                page.delete_annot(annot)
        except Exception:
            continue


def render_pdf(doc: dict[str, Any], trans: dict[str, str], rich_trans: dict[str, str], outdir: str, warnings: list[str]) -> str:
    fonts = Fonts()
    pdf = fitz.open(doc["sourcePdf"])
    units_by_page: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for u in doc["textUnits"]:
        units_by_page[int(u["page"])].append(u)
    tables_by_page: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for tb in doc.get("tables", []):
        tables_by_page[int(tb["page"])].append(tb)
    figs_by_page: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for f in doc.get("figures", []):
        figs_by_page[int(f["page"])].append(f)

    total_units = 0
    for pi in range(len(pdf)):
        page = pdf[pi]
        pno = pi + 1
        units = units_by_page.get(pno, [])
        tables = tables_by_page.get(pno, [])
        figs = figs_by_page.get(pno, [])
        if not units and not tables:
            continue
        # Original page pixels are sampled before any redaction.
        zoom = 2.0
        orig_pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        raster_cache: dict[str, Image.Image] = {}
        # ---- plan regular/vector text ----
        planned: list[dict[str, Any]] = []
        for u in units:
            total_units += 1
            zh = trans.get(u["id"], "").strip()
            if not zh:
                warnings.append(f"缺少译文，保留原文：第 {pno} 页 {u['id']} {u.get('role')}")
                continue
            role = u.get("role", "paragraph")
            bbox = list(u.get("renderBBox") or u["bbox"]) if role == "figure-text" else list(u["bbox"])
            rect = fitz.Rect(bbox[0] - 0.4, bbox[1] - 0.3, bbox[2] + 0.6, bbox[3] + 0.5)
            # Keep the rectangle on the page.
            if rect.x1 > page.rect.x1:
                rect.x1 = page.rect.x1
            if rect.y1 > page.rect.y1:
                rect.y1 = page.rect.y1
            if rect.width < 2 or rect.height < 2:
                continue
            if role in ("title",):
                font_key, start, min_size, lh, align = "sans", max(12.0, float(u.get("size", 14)) * 1.03), 7.0, 1.16, 1
            elif role == "heading":
                font_key, start, min_size, lh, align = ("sans", max(6.0, float(u.get("size", 10)) * 0.99), 5.2, 1.16, 0)
                # Centered running headers are rare; headings here are left aligned.
            elif role == "caption":
                font_key, start, min_size, lh, align = "serif", max(6.0, float(u.get("size", 10)) * 0.96), 5.6, 1.17, 1 if u.get("align") == "center" else 0
            elif role == "figure-text":
                orig_size = float(u.get("size", 4.5))
                font_key, start, min_size, lh, align = "fig", max(2.4, min(8.0, orig_size * 0.86)), max(1.3, orig_size * 0.55), 1.12, 0
            else:
                font_key, start, min_size, lh, align = "serif", max(7.2, float(u.get("size", 10)) * 0.96), 5.8, 1.18, 0
            rich_layout = None
            rich_markup = (rich_trans or {}).get(u["id"], "")
            if rich_markup and "<f" in rich_markup:
                runs = parse_rich_markup(rich_markup)
                if runs:
                    rich_layout = find_rich_layout(rect, runs, fonts, font_key, start, min_size, lh, align)
            fit = None
            if rich_layout is None:
                fit = find_text_layout(page, rect, zh, fonts.get(font_key), start, min_size, lh, align)
                if not fit:
                    warnings.append(f"无法在区块内排下译文，保留原图/原文：第 {pno} 页 {u['id']}（{role}）")
                    continue
                tw, fs = fit
            else:
                tw, fs = None, float(rich_layout["size"])
            # Background fill rectangles: use sampled background for vector
            # figure text; body and headings sit on white.
            fills: list[tuple[list[float], tuple[float, float, float]]] = []
            if role == "figure-text":
                # Text-only redaction preserves vector artwork and small icons.
                # Painting a solid patch here would erase those icons.
                fills = []
            else:
                for r in u.get("origRects") or [bbox]:
                    fills.append((r, (1.0, 1.0, 1.0)))
            planned.append({"unit": u, "writer": tw, "rich_layout": rich_layout, "size": fs, "rect": list(rect), "fills": fills, "font_key": font_key, "role": role})
        # ---- raster OCR lines inside saved figures ----
        raster_planned: list[dict[str, Any]] = []
        for fig in figs:
            if not fig.get("ocrLines"):
                continue
            iw, ih = int(fig["imageWidth"]), int(fig["imageHeight"])
            if not raster_cache.get(fig["id"]):
                raster_cache[fig["id"]] = Image.open(os.path.join(outdir, fig["image"])).convert("RGB")
            img = raster_cache[fig["id"]]
            for ln in fig["ocrLines"]:
                total_units += 1
                zh = trans.get(ln["id"], "").strip()
                if not zh or zh == ln["text"].strip():
                    continue
                bbox = list(ln["bbox"])
                # Pad slightly to cover antialiasing of the English words.
                rect = fitz.Rect(bbox[0] - 0.15, bbox[1] - 0.15, bbox[2] + 0.5, bbox[3] + 0.2)
                px_h = float(ln.get("pixelHeight") or 8.0)
                sy = (fig["clipBBox"][3] - fig["clipBBox"][1]) / max(1.0, ih)
                start = max(1.7, min(8.0, px_h * sy * 1.0))
                # Single-line fit first; allow wrapping only if box is tall enough.
                fit = find_text_layout(page, rect, zh, fonts.get("fig"), start, 1.05, 1.0, 0)
                if not fit:
                    warnings.append(f"图内 OCR 行无法原位容纳，保留英文：{ln['id']}“{ln['text'][:40]}”")
                    continue
                tw, fs = fit
                px_box = ln.get("pxBox") or [0, 0, 1, 1]
                bg = _mode_color(_fit_region(img, px_box, pad=1))
                raster_planned.append({"unit": ln, "writer": tw, "size": fs, "fills": [(bbox, bg)], "role": "figure-line"})
        # ---- plan tables ----
        table_planned: list[dict[str, Any]] = []
        for tb in tables:
            rows = tb["rows"]
            tid = tb["id"]
            # Only redraw when at least one cell has a translation.
            any_trans = any(trans.get(f"{tid}:{r}:{c}", "").strip() for r in range(len(rows)) for c in range(len(rows[r])))
            if not any_trans:
                continue
            x0, y0, x1, y1 = tb["bbox"]
            cols = tb["columns"]
            heights = tb["rowHeights"]
            base = float(tb.get("fontSize", 8.0))
            pad_x = max(0.8, base * 0.20)
            pad_y = max(0.5, base * 0.12)
            yy = y0
            cell_plan: list[dict[str, Any]] = []
            failed = False
            for ri, row in enumerate(rows):
                rh = float(heights[ri]) if ri < len(heights) else (y1 - y0) / max(1, len(rows))
                for ci, cell in enumerate(row):
                    zh = trans.get(f"{tid}:{ri}:{ci}", cell).strip()
                    if not zh:
                        continue
                    cx0, cx1 = cols[ci]
                    crect = fitz.Rect(cx0 + pad_x, yy + pad_y, cx1 - pad_x, yy + rh - pad_y)
                    if crect.width < 2 or crect.height < 2:
                        failed = True
                        break
                    font_key = "sans" if ri < int(tb.get("headerRows", 1)) else ("serif" if base >= 7 else "fig")
                    fit = find_text_layout(page, crect, zh, fonts.get(font_key), base, max(1.5, base * 0.38), 1.06, 0)
                    if not fit:
                        failed = True
                        warnings.append(f"表格单元格放不下，保留原表：{tid} 行 {ri + 1} 列 {ci + 1}")
                        break
                    tw, fs = fit
                    cell_plan.append({"writer": tw, "size": fs, "font_key": font_key})
                if failed:
                    break
                yy += rh
            if failed:
                continue
            table_planned.append({"table": tb, "cells": cell_plan})
        # ---- phase 1: text redaction (graphics preserved) ----
        if planned or table_planned:
            _delete_overlapping_links(page, planned)
            for p in planned:
                for r in p["unit"].get("origRects") or [p["unit"]["bbox"]]:
                    page.add_redact_annot(fitz.Rect(*r), fill=False)
            for tp in table_planned:
                page.add_redact_annot(fitz.Rect(*tp["table"]["bbox"]), fill=False)
            try:
                page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_NONE, graphics=fitz.PDF_REDACT_LINE_ART_NONE, text=fitz.PDF_REDACT_TEXT_REMOVE)
            except Exception as exc:  # noqa: BLE001
                warnings.append(f"第 {pno} 页文本覆盖失败：{exc}")
        # ---- phase 2: background fills and translated text ----
        for p in planned:
            for r, color in p["fills"]:
                page.draw_rect(fitz.Rect(r), color=None, fill=color, overlay=True)
            if p.get("rich_layout"):
                write_rich_layout(page, p["rich_layout"], fonts)
            else:
                p["writer"].write_text(page, color=(0.04, 0.04, 0.04), overlay=True)
        for p in raster_planned:
            for r, color in p["fills"]:
                page.draw_rect(fitz.Rect(r), color=None, fill=color, overlay=True)
        # Write all OCR-line translations only after every background patch is
        # painted, so a neighbouring patch can never hide an earlier line.
        for p in raster_planned:
            p["writer"].write_text(page, color=(0.04, 0.04, 0.04), overlay=True)
        # ---- phase 3: redraw tables ----
        for tp in table_planned:
            tb = tp["table"]
            x0, y0, x1, y1 = tb["bbox"]
            page.draw_rect(fitz.Rect(x0, y0, x1, y1), color=None, fill=(1.0, 1.0, 1.0), overlay=True)
            # Borders: top/bottom/header separator strong, other row separators light.
            page.draw_line((x0, y0), (x1, y0), color=(0.1, 0.1, 0.1), width=0.7, overlay=True)
            yy = y0
            for ri, rh in enumerate(tb["rowHeights"]):
                yy += float(rh)
                strong = ri == 0 or ri == len(tb["rowHeights"]) - 1
                page.draw_line((x0, yy), (x1, yy), color=(0.1, 0.1, 0.1) if strong else (0.72, 0.72, 0.72), width=0.55 if ri == 0 else (0.7 if strong else 0.25), overlay=True)
            idx = 0
            for ci in range(1, len(tb["columns"]) - 1):
                bx = float(tb["columns"][ci][1])
                page.draw_line((bx, y0), (bx, y1), color=(0.82, 0.82, 0.82), width=0.22, overlay=True)
            for cell in tp["cells"]:
                cell["writer"].write_text(page, color=(0.04, 0.04, 0.04), overlay=True)
    outpath = os.path.join(outdir, f"{doc['safeTitle']}-文献翻译.pdf")
    pdf.set_metadata({**(pdf.metadata or {}), "title": f"{doc['title']}（中文翻译）", "subject": "faithful-layout Chinese translation", "producer": "dsh-pdf-translator / PyMuPDF"})
    try:
        pdf.subset_fonts(verbose=False)
    except Exception as exc:  # noqa: BLE001 - subsetting is an optimisation only
        warnings.append(f"字体子集化未完成（不影响 PDF 使用）：{exc}")
    # Use garbage/deflate to pack fonts and edits.
    pdf.save(outpath, garbage=3, deflate=True, clean=False)
    pdf.close()
    return outpath


def render(doc_path: str, trans_path: str, outdir: str) -> dict[str, Any]:
    doc = read_json(doc_path)
    raw_trans = read_json(trans_path, {})
    if doc is None:
        raise RuntimeError("document.json 不存在或损坏")
    trans = translate_map(raw_trans)
    rich_trans = {}
    if isinstance(raw_trans, dict) and isinstance(raw_trans.get("richTranslations"), dict):
        rich_trans = {str(k): str(v) for k, v in raw_trans["richTranslations"].items() if isinstance(v, str)}
    os.makedirs(outdir, exist_ok=True)
    warnings: list[str] = []
    md_path = write_translated_md(doc, trans, outdir)
    pdf_path = render_pdf(doc, trans, rich_trans, outdir, warnings)
    # Store final QA metrics next to work data.
    summary = {
        "ok": True,
        "title": doc["title"],
        "safeTitle": doc["safeTitle"],
        "analysisMarkdown": doc.get("analysisMarkdown"),
        "translatedMarkdown": md_path,
        "translatedPdf": pdf_path,
        "translatedUnitCount": sum(1 for u in doc["textUnits"] if trans.get(u["id"], "").strip()),
        "richTranslatedUnitCount": sum(1 for u in doc["textUnits"] if rich_trans.get(u["id"], "").strip()),
        "totalTextUnits": len(doc["textUnits"]),
        "warnings": warnings,
    }
    # Re-open for structural verification.
    chk = fitz.open(pdf_path)
    summary["pdfPageCount"] = len(chk)
    summary["pdfBytes"] = os.path.getsize(pdf_path)
    summary["fonts"] = f"正文/图注 {Fonts().label('serif')}，粗体 {Fonts().label('bold')}，斜体 {Fonts().label('italic')}，标题 {Fonts().label('sans')}，图内文字 {Fonts().label('fig')}/{Fonts().label('figbold')}"
    chk.close()
    write_json(os.path.join(os.path.dirname(doc_path), "render-report.json"), summary)
    return summary


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("render")
    r.add_argument("--doc", required=True)
    r.add_argument("--translations", required=True)
    r.add_argument("--outdir", required=True)
    args = ap.parse_args()
    try:
        summary = render(os.path.abspath(args.doc), os.path.abspath(args.translations), os.path.abspath(args.outdir))
        sys.stdout.buffer.write(json.dumps(summary, ensure_ascii=False).encode("utf-8"))
        return 0
    except Exception as exc:  # noqa: BLE001
        import traceback
        sys.stdout.buffer.write(json.dumps({"ok": False, "error": str(exc), "trace": traceback.format_exc()[-2000:]}, ensure_ascii=False).encode("utf-8"))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
