"""Shared helpers for the PDF analysis and faithful-rendering engine.

The engine deliberately depends only on PyMuPDF, Pillow and the Python
standard library.  It is invoked by the DSH host plugin as a child process.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import unicodedata
from typing import Any, Iterable


def rect_list(r: Any) -> list[float]:
    return [round(float(r[0]), 3), round(float(r[1]), 3), round(float(r[2]), 3), round(float(r[3]), 3)]


def rect_tuple(r: Iterable[float]) -> tuple[float, float, float, float]:
    a, b, c, d = r
    return float(a), float(b), float(c), float(d)


def union_rects(rects: Iterable[Iterable[float]]) -> list[float]:
    rs = list(rects)
    if not rs:
        return [0.0, 0.0, 0.0, 0.0]
    return [min(r[0] for r in rs), min(r[1] for r in rs), max(r[2] for r in rs), max(r[3] for r in rs)]


def rect_intersects(a: Iterable[float], b: Iterable[float], pad: float = 0.0) -> bool:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    return ax0 < bx1 + pad and ax1 > bx0 - pad and ay0 < by1 + pad and ay1 > by0 - pad


def rect_contains(outer: Iterable[float], inner: Iterable[float], pad: float = 0.5) -> bool:
    ox0, oy0, ox1, oy1 = outer
    ix0, iy0, ix1, iy1 = inner
    return ix0 >= ox0 - pad and iy0 >= oy0 - pad and ix1 <= ox1 + pad and iy1 <= oy1 + pad


def rect_center(r: Iterable[float]) -> tuple[float, float]:
    x0, y0, x1, y1 = r
    return (x0 + x1) / 2.0, (y0 + y1) / 2.0


LIGATURES = {
    "\ufb00": "ff",
    "\ufb01": "fi",
    "\ufb02": "fl",
    "\ufb03": "ffi",
    "\ufb04": "ffl",
}


def clean_glyphs(text: str) -> str:
    for k, v in LIGATURES.items():
        text = text.replace(k, v)
    text = text.replace("\u00ad", "")
    text = text.replace("\u00a0", " ")
    return text


# Prefixes that commonly form a genuine hyphenated compound when a line wraps
# right after the hyphen.  For any other line-final hyphen we join the word.
HYPHEN_PREFIXES = {
    "high", "low", "long", "short", "large", "small", "real", "full", "half",
    "well", "ill", "good", "bad", "fast", "slow", "co", "non", "pre", "post",
    "anti", "multi", "cross", "self", "super", "inter", "intra", "bi", "tri",
    "semi", "micro", "macro", "mid", "mid-term", "state", "graph", "data", "user",
    "human", "machine", "open", "closed", "end", "step", "two", "three",
    "one", "single", "double", "first", "second", "third", "next", "last",
    "follow", "right", "left", "top", "bottom", "front", "back",
    "rule", "text", "name", "field", "value", "age", "sex", "risk", "code",
    "lab", "home", "work", "life", "world", "point", "time", "task", "goal",
    "zero", "few", "many", "more", "less", "most", "least", "same", "different",
    "case", "study", "based", "driven", "aware", "specific", "level", "order",
    "scale", "sample", "cost", "free", "open-source", "large-scale",
    "analysis", "problem", "decision", "evidence", "hypothesis", "knowledge",
    "language", "agent", "model",
}


def join_hyphenated(left: str, right: str) -> str:
    """Join two wrapped lines whose left side ends in an ASCII hyphen."""
    if not left.endswith("-") or not right:
        return left + " " + right if left and right else left + right
    m = re.search(r"([A-Za-z][A-Za-z\-]*)-$", left)
    prefix = m.group(1).lower() if m else ""
    # Keep real compounds such as high-level, state-of-the-art, company-wide.
    if prefix in HYPHEN_PREFIXES or prefix.endswith("-"):
        return left + right
    # Capitalised suffix after a hyphen (e.g. "non-" + "English") is usually a
    # genuine prefix; keep the hyphen there as well.
    if right[0].isupper():
        return left + right
    return left[:-1] + right


def join_lines(lines: list[str], preserve: bool = False) -> str:
    """Join visual lines into readable text.

    preserve=True keeps hard line breaks (figure text with code/checklists).
    Otherwise wrapped lines are joined, repairing soft hyphenation and
    respecting genuine hyphenated compounds.
    """
    cleaned: list[str] = []
    for line in lines:
        line = re.sub(r"[ \t]+", " ", clean_glyphs(line)).strip()
        if line:
            cleaned.append(line)
    if preserve:
        return "\n".join(cleaned)
    out = ""
    for line in cleaned:
        if not out:
            out = line
        elif out.endswith("-"):
            out = join_hyphenated(out, line)
        else:
            out = out + " " + line
    out = re.sub(r"[ \t]+", " ", out).strip()
    return out


def collapse_spaces(text: str) -> str:
    return re.sub(r"\s+", " ", clean_glyphs(str(text))).strip()


def file_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def text_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def safe_filename(name: str, max_len: int = 80) -> str:
    name = unicodedata.normalize("NFC", str(name)).strip()
    name = name.replace("\r", " ").replace("\n", " ")
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', " ", name)
    name = re.sub(r"\s+", " ", name).strip(" .")
    if not name:
        name = "document"
    if len(name) > max_len:
        # Keep enough room for the output folder name plus the longest
        # generated filename (and still stay under Windows MAX_PATH for
        # ordinary output roots). A short content hash avoids collisions
        # between papers whose titles share a long prefix.
        digest = hashlib.sha1(name.encode("utf-8")).hexdigest()[:8]
        name = name[: max_len - 9].rstrip(" .") + "-" + digest
    if name.upper() in {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}:
        name = "_" + name
    return name


def read_json(path: str, default: Any = None) -> Any:
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path: str, payload: Any) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def md_escape_cell(text: str) -> str:
    return str(text).replace("\\", "\\\\").replace("|", "\\|").replace("\n", "<br>")


def md_table(rows: list[list[str]]) -> str:
    if not rows:
        return ""
    ncol = max(len(r) for r in rows)
    norm = [list(r) + [""] * (ncol - len(r)) for r in rows]
    header = norm[0]
    lines = [
        "| " + " | ".join(md_escape_cell(c) for c in header) + " |",
        "| " + " | ".join("---" for _ in range(ncol)) + " |",
    ]
    for row in norm[1:]:
        lines.append("| " + " | ".join(md_escape_cell(c) for c in row) + " |")
    return "\n".join(lines)
