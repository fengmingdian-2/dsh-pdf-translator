#!/usr/bin/env python3
"""Analyze a born-digital PDF into layout-aware Markdown source material.

Usage:
  python pdf_analyze.py analyze --input paper.pdf --outdir output
  python pdf_analyze.py attach-ocr --doc output/.work/document.json --ocr ocr.json
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import os
import re
import sys
import time
from collections import Counter, defaultdict
from typing import Any

import pymupdf as fitz

from common import (
    clean_glyphs,
    collapse_spaces,
    join_hyphenated,
    join_lines,
    rect_center,
    rect_contains,
    rect_intersects,
    rect_list,
    safe_filename,
    union_rects,
    write_json,
)

SCHEMA_VERSION = 1
IMAGE_SCALE = 6.0

CAPTION_RE = re.compile(r"^\s*(Figure|Fig\.?|Table)\s+([A-Z]?\d+)\s*[:.]", re.I)
NUMBERED_HEADING_RE = re.compile(r"^\s*(?:\d+(?:\.\d+)*\.?|[A-Z]\.\d+\.?)\s+")
TOP_HEADING_WORDS_RE = re.compile(r"^(?:Abstract|Acknowledg(?:e)?ments?|References|Bibliography|Appendix\b)", re.I)


def is_bold_font(font: str) -> bool:
    f = font.lower()
    return "bx" in f or "bold" in f or "semibold" in f


def _style_for_span(span: dict[str, Any], links: list[dict[str, Any]]) -> dict[str, Any]:
    font = str(span.get("font", ""))
    color_int = int(span.get("color", 0) or 0)
    color = f"#{color_int & 0xFFFFFF:06x}"
    bold = is_bold_font(font)
    italic = "Italic" in font or font.startswith(("CMTI", "CMMI"))
    link = None
    if color_int != 0:
        sx0, sy0, sx1, sy1 = [float(v) for v in span.get("bbox", [0, 0, 0, 0])]
        sw = max(0.1, sx1 - sx0)
        sh = max(0.1, sy1 - sy0)
        best = None
        best_ix = 0.0
        for lk in links:
            lr = lk.get("from")
            if lr is None:
                continue
            lx0, ly0, lx1, ly1 = float(lr[0]), float(lr[1]), float(lr[2]), float(lr[3])
            ix = max(0.0, min(sx1, lx1) - max(sx0, lx0))
            iy = max(0.0, min(sy1, ly1) - max(sy0, ly0))
            if ix <= 0 or iy < 0.30 * min(sh, ly1 - ly0):
                continue
            if ix < max(1.2, 0.18 * sw):
                continue
            if ix > best_ix:
                best_ix = ix
                best = lk
        if best is not None:
            kind = int(best.get("kind", -1))
            uri = best.get("uri")
            target_page = best.get("page")
            if kind == fitz.LINK_URI and isinstance(uri, str) and uri:
                link = {"kind": "url", "url": uri}
            elif kind in (fitz.LINK_GOTO, fitz.LINK_NAMED) and target_page is not None:
                to = best.get("to")
                link = {
                    "kind": "goto",
                    "page": int(target_page),
                    "to": [round(float(to[0]), 3), round(float(to[1]), 3)] if to is not None else None,
                }
    return {"bold": bool(bold), "italic": bool(italic), "color": color, "link": link}


def _append_style_run(runs: list[dict[str, Any]], text: str, style: dict[str, Any]) -> None:
    if not text:
        return
    if runs and runs[-1]["style"] == style:
        runs[-1]["text"] += text
    else:
        runs.append({"text": text, "style": dict(style)})


def _xml_escape(text: str, attr: bool = False) -> str:
    text = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    if attr:
        text = text.replace('"', "&quot;")
    return text


def rich_markup_from_runs(runs: list[dict[str, Any]]) -> tuple[str, bool]:
    """Serialise styled runs as compact inline <f ...> markup for the editor model."""
    parts: list[str] = []
    has_rich = False
    for run in runs:
        st = run["style"]
        text = re.sub(r"[ \t]+", " ", run.get("text", "")).replace("\r", "")
        if not text:
            continue
        attrs: list[str] = []
        if st.get("bold"):
            attrs.append('b="1"')
        if st.get("italic"):
            attrs.append('i="1"')
        color = str(st.get("color", "#000000")).lower()
        link = st.get("link")
        if color not in ("#000000", ""):
            attrs.append(f'c="{color}"')
        if isinstance(link, dict):
            if link.get("kind") == "url":
                attrs.append(f'u="{_xml_escape(str(link.get("url", "")), attr=True)}"')
            elif link.get("kind") == "goto" and link.get("page") is not None:
                attrs.append(f'g="{int(link["page"])}"')
                if link.get("to") is not None:
                    attrs.append(f't="{link["to"][0]},{link["to"][1]}"')
        escaped = _xml_escape(text)
        if attrs:
            has_rich = True
            parts.append(f"<f {' '.join(attrs)}>{escaped}</f>")
        else:
            parts.append(escaped)
    return "".join(parts), has_rich


def extract_span_blocks(page: fitz.Page) -> list[dict[str, Any]]:
    """Extract text blocks from spans, dropping ML4H-style 5pt line numbers."""
    data = page.get_text("dict")
    links = page.get_links()
    result: list[dict[str, Any]] = []
    for bi, block in enumerate(data.get("blocks", [])):
        if block.get("type") != 0:
            continue
        lines: list[dict[str, Any]] = []
        all_spans: list[dict[str, Any]] = []
        for line in block.get("lines", []):
            kept: list[dict[str, Any]] = []
            for span in line.get("spans", []):
                txt = span.get("text", "")
                if not txt:
                    continue
                font = str(span.get("font", ""))
                size = float(span.get("size", 0.0))
                # ML4H / MLR line-number gutter uses CMSS8 at 5pt.
                if size <= 5.25 and "CMSS" in font and re.fullmatch(r"\d{1,4}", txt.strip()):
                    continue
                kept.append({
                    "text": txt,
                    "font": font,
                    "size": size,
                    "bbox": rect_list(span.get("bbox", [0, 0, 0, 0])),
                    "style": _style_for_span(span, links),
                })
                if txt.strip():
                    all_spans.append(kept[-1])
            if not kept:
                continue
            text = "".join(s["text"] for s in kept)
            if not text.strip():
                continue
            bbox = union_rects([s["bbox"] for s in kept])
            lines.append({"text": text, "bbox": bbox, "spans": kept})
        if not lines or not all_spans:
            continue
        total_chars = sum(len(s["text"].strip()) for s in all_spans) or 1
        size = sum(float(s["size"]) * max(1, len(s["text"].strip())) for s in all_spans) / total_chars
        bold_chars = sum(len(s["text"].strip()) for s in all_spans if is_bold_font(str(s["font"])))
        fonts = sorted({str(s["font"]) for s in all_spans})
        bbox = union_rects([ln["bbox"] for ln in lines])
        raw_lines = [ln["text"] for ln in lines]
        runs: list[dict[str, Any]] = []
        plain_style = {"bold": False, "italic": False, "color": "#000000", "link": None}
        for li, ln in enumerate(lines):
            if li > 0:
                _append_style_run(runs, "\n", plain_style)
            for sp in ln["spans"]:
                _append_style_run(runs, sp["text"], sp.get("style", plain_style))
        rich_markup, has_rich = rich_markup_from_runs(runs)
        result.append(
            {
                "blockIndex": bi,
                "page": int(page.number) + 1,
                "bbox": bbox,
                "text": join_lines(raw_lines, preserve=False),
                "rawLines": raw_lines,
                "size": round(size, 2),
                "fonts": fonts,
                "boldRatio": round(bold_chars / total_chars, 3),
                "lineBoxes": [ln["bbox"] for ln in lines],
                "richMarkup": rich_markup if has_rich else "",
            }
        )
    return result


def _connected_regions(elements: list[list[float]], pad: float = 8.0) -> list[tuple[list[float], list[int]]]:
    """Connected components of bounding boxes expanded by pad."""
    n = len(elements)
    if n == 0:
        return []
    parent = list(range(n))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    for i in range(n):
        for j in range(i + 1, n):
            if rect_intersects(elements[i], elements[j], pad=pad):
                union(i, j)
    groups: dict[int, list[int]] = defaultdict(list)
    for i in range(n):
        groups[find(i)].append(i)
    out = []
    for idxs in groups.values():
        out.append((union_rects([elements[i] for i in idxs]), idxs))
    return out


def clean_caption_text(text: str) -> str:
    return re.sub(r"\s+", " ", clean_glyphs(text)).strip()


def caption_label(text: str) -> tuple[str, str, str] | None:
    m = CAPTION_RE.match(clean_caption_text(text))
    if not m:
        return None
    kind = "table" if m.group(1).lower().startswith("table") else "figure"
    label = f"{'Table' if kind == 'table' else 'Figure'} {m.group(2).upper() if m.group(2)[0].isalpha() else m.group(2)}"
    num = m.group(2)
    if len(num) > 1 and num[0].isalpha() and num[1:].isdigit():
        num = num.upper()
    return kind, label, num


def point_in_rect(rect: Any, point: tuple[float, float], pad: float = 0.0) -> bool:
    x0, y0, x1, y1 = rect
    x, y = point
    return x0 - pad <= x <= x1 + pad and y0 - pad <= y <= y1 + pad


def horizontal_lines(page: fitz.Page) -> list[dict[str, float]]:
    lines = []
    for d in page.get_drawings():
        r = d.get("rect")
        if r is None:
            continue
        if float(r.height) < 1.5 and float(r.width) >= 40:
            lines.append({"x0": float(r.x0), "x1": float(r.x1), "y": (float(r.y0) + float(r.y1)) / 2.0})
    lines.sort(key=lambda z: z["y"])
    return lines


def cluster_table_lines(lines: list[dict[str, float]]) -> list[dict[str, Any]]:
    """Cluster consecutive horizontal rules that overlap horizontally."""
    clusters: list[list[dict[str, float]]] = []
    for ln in sorted(lines, key=lambda z: z["y"]):
        placed = False
        for group in reversed(clusters[-8:]):
            last = group[-1]
            overlap = min(ln["x1"], max(g["x1"] for g in group)) - max(ln["x0"], min(g["x0"] for g in group))
            min_width = min(ln["x1"] - ln["x0"], min(g["x1"] - g["x0"] for g in group))
            if overlap >= 0.5 * min_width and 0 < ln["y"] - last["y"] <= 80:
                group.append(ln)
                placed = True
                break
        if not placed:
            clusters.append([ln])
    out = []
    for g in clusters:
        if len(g) < 2:
            continue
        x0 = min(z["x0"] for z in g)
        x1 = max(z["x1"] for z in g)
        ys = sorted({round(z["y"], 1) for z in g})
        out.append({"bbox": [x0, ys[0], x1, ys[-1]], "ys": ys})
    return out


def group_words_into_lines(words: list[Any]) -> list[list[Any]]:
    """Group PyMuPDF words (x0,y0,x1,y1,text,...) into visual lines."""
    if not words:
        return []
    ordered = sorted(words, key=lambda w: (round(float(w[1]), 1), float(w[0])))
    lines: list[list[Any]] = []
    for w in ordered:
        if not lines:
            lines.append([w])
            continue
        base = lines[-1][0]
        if abs(float(w[1]) - float(base[1])) <= 1.15:
            lines[-1].append(w)
        else:
            lines.append([w])
    for ln in lines:
        ln.sort(key=lambda w: float(w[0]))
    return lines


def _word_join(words: list[Any]) -> str:
    """Join words belonging to one visual line, repairing word-internal spaces."""
    text = ""
    for w in words:
        token = clean_glyphs(str(w[4])).strip()
        if not token:
            continue
        if not text:
            text = token
        elif text.endswith("-") and token and not token[0].isupper():
            text = join_hyphenated(text, token)
        elif token in {",", ".", ";", ":", ")", "]", "}", "%", "’s", "'s", "”", "’"}:
            text = text + token
        elif text.endswith(("(", "[", "{", "“", "‘", "/")):
            text = text + token
        else:
            text = text + " " + token
    return re.sub(r"\s+", " ", text).strip()


def _cell_text(words: list[Any]) -> str:
    """Reconstruct a wrapped table cell from its words."""
    lines = group_words_into_lines(words)
    text = ""
    for i, ln in enumerate(lines):
        # Split a visual line at word gaps large enough to represent separate
        # phrases.  Inside a single table cell, gaps are usually < 1.6 x font.
        parts: list[list[Any]] = []
        for w in ln:
            if not parts:
                parts.append([w])
            else:
                prev = parts[-1][-1]
                gap = float(w[0]) - float(prev[2])
                h = max(1.0, float(w[3]) - float(w[1]))
                if gap > h * 1.55:
                    parts.append([w])
                else:
                    parts[-1].append(w)
        line_text = " ".join(_word_join(p) for p in parts)
        if not text:
            text = line_text
        elif text.endswith("-"):
            text = join_hyphenated(text, line_text)
        else:
            text = text + " " + line_text
    text = re.sub(r"\s+", " ", text).strip()
    # Clean common extraction artefacts in tiny table type.
    text = text.replace("( ", "(").replace(" )", ")")
    return text


def _column_bounds(header_words: list[Any], bbox: list[float]) -> list[tuple[float, float]]:
    """Infer column boundaries from horizontal gaps between header tokens."""
    groups: list[list[Any]] = []
    for w in sorted(header_words, key=lambda z: float(z[0])):
        if not groups:
            groups.append([w])
            continue
        prev = groups[-1][-1]
        gap = float(w[0]) - float(prev[2])
        h = max(1.0, float(w[3]) - float(w[1]))
        if gap > max(7.5, h * 0.98):
            groups.append([w])
        else:
            groups[-1].append(w)
    if len(groups) < 2:
        return []
    starts = [min(float(w[0]) for w in g) for g in groups]
    ends = [max(float(w[2]) for w in g) for g in groups]
    bounds: list[tuple[float, float]] = []
    left = bbox[0]
    for i, (st, en) in enumerate(zip(starts, ends)):
        if i == len(groups) - 1:
            right = bbox[2]
        else:
            right = (en + starts[i + 1]) / 2.0
        bounds.append((left, right))
        left = right
    return bounds


def extract_horizontal_table(page: fitz.Page, cluster: dict[str, Any]) -> dict[str, Any] | None:
    """Extract a ruled table into a real rectangular matrix.

    This handles the common academic style with horizontal rules only: header
    tokens define columns, middle columns define logical rows, and a merged
    first column is filled down across its group.  Tiny 5pt tables and regular
    8pt comparison tables from the sample paper are covered.
    """
    bbox = cluster["bbox"]
    words = page.get_text("words", clip=fitz.Rect(*bbox))
    if len(words) < 6:
        return None
    visual = group_words_into_lines(words)
    if not visual:
        return None
    header = visual[0]
    header_y = float(header[0][1])
    bounds = _column_bounds(header, bbox)
    if len(bounds) < 2:
        return None
    ncols = len(bounds)

    def col_of(w: Any) -> int:
        cx = (float(w[0]) + float(w[2])) / 2.0
        for i, (a, b) in enumerate(bounds):
            if a <= cx < b:
                return i
        return ncols - 1

    header_cells = [[] for _ in range(ncols)]
    for w in header:
        header_cells[col_of(w)].append(w)
    header_row = [_cell_text(c) for c in header_cells]
    if any(not c for c in header_row[:2]):
        return None

    body_lines = [ln for ln in visual if float(ln[0][1]) > header_y + 1.5]
    if not body_lines:
        return None

    # Middle columns (Model/Time/Count, Source/Estimate/…) start logical rows;
    # the first column can be vertically merged and the last column wraps.
    key_cols = list(range(1, ncols - 1)) if ncols >= 3 else [ncols - 1]
    row_starts = [ln for ln in body_lines if any(col_of(w) in key_cols for w in ln)]
    if not row_starts:
        row_starts = [ln for ln in body_lines if any(col_of(w) == ncols - 1 for w in ln)]
    if not row_starts:
        return None
    # De-duplicate row-start lines which share the same y.
    dedup: list[Any] = []
    for ln in row_starts:
        if not dedup or abs(float(ln[0][1]) - float(dedup[-1][0][1])) > 1.2:
            dedup.append(ln)
    row_starts = dedup
    starts_y = [float(ln[0][1]) for ln in row_starts]
    bottom = bbox[3] - 0.2
    row_bands: list[tuple[float, float]] = []
    for i, sy in enumerate(starts_y):
        ey = starts_y[i + 1] if i + 1 < len(starts_y) else bottom
        row_bands.append((sy - 1.0, ey))
    # Ignore numeric/punctuation rows that cannot contain a meaningful cell.
    rows: list[list[str]] = [header_row]
    for ridx, (sy, ey) in enumerate(row_bands):
        cells: list[list[Any]] = [[] for _ in range(ncols)]
        for ln in body_lines:
            wy = float(ln[0][1])
            if wy < sy or wy >= ey:
                continue
            for w in ln:
                cells[col_of(w)].append(w)
        texts = [_cell_text(c) for c in cells]
        if ridx > 0:
            for ci in range(ncols):
                if not texts[ci]:
                    # A merged first column is conventionally centred on its
                    # group; repeat the preceding label for a clean rectangle.
                    if ci == 0:
                        texts[ci] = rows[-1][0]
                    else:
                        texts[ci] = ""
        rows.append(texts)

    # Remove wholly empty trailing rows.
    while len(rows) > 1 and not any(c.strip() for c in rows[-1]):
        rows.pop()
    if len(rows) < 2:
        return None

    # Relative row heights from the visual row anchors, normalised to bbox.
    top = bbox[1] + 0.5
    row_heights_raw = []
    header_end = max(float(w[3]) for w in header) + 1.0
    row_heights_raw.append(max(4.0, header_end - top))
    for i, sy in enumerate(starts_y):
        if i + 1 < len(starts_y):
            ey = starts_y[i + 1]
        else:
            ey = bbox[3] - 0.4
        row_heights_raw.append(max(4.0, ey - sy + 0.4))
    raw_total = sum(row_heights_raw) or 1.0
    target_total = max(8.0, bbox[3] - bbox[1] - 1.0)
    row_heights = [h * target_total / raw_total for h in row_heights_raw]
    # If the extracted logical row count disagrees with row heights, fall back
    # to equal heights.
    if len(row_heights) != len(rows):
        row_heights = [target_total / len(rows)] * len(rows)

    return {
        "bbox": rect_list(bbox),
        "columns": [[round(a, 3), round(b, 3)] for a, b in bounds],
        "rows": rows,
        "rowHeights": [round(h, 3) for h in row_heights],
        "headerRows": 1,
        "fontSize": round(max(4.0, min(10.0, sorted(float(w[3]) - float(w[1]) for w in header)[len(header) // 2])), 2),
        "rules": [round(y, 2) for y in cluster["ys"]],
            "method": "horizontal-rules-v1",
    }


def detect_figures_and_tables(page: fitz.Page, raw_blocks: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    page_rect = page.rect
    W, H = float(page_rect.width), float(page_rect.height)
    # Visual elements: image blocks plus drawings with meaningful size. Tiny
    # math overbars are excluded; a large white backing rectangle for a
    # composite figure joins its sub-images into one region.
    visual: list[list[float]] = []
    for b in page.get_text("dict").get("blocks", []):
        if b.get("type") == 1:
            bb = b.get("bbox")
            if bb and bb[2] - bb[0] > 12 and bb[3] - bb[1] > 12:
                visual.append(rect_list(bb))
    for d in page.get_drawings():
        r = d.get("rect")
        if r is None:
            continue
        if float(r.width) >= 20 and float(r.height) >= 20:
            visual.append(rect_list(r))

    figures: list[dict[str, Any]] = []
    for bb, idxs in _connected_regions(visual, pad=8.0):
        if bb[2] - bb[0] < 50 or bb[3] - bb[1] < 40:
            continue
        # Reject regions that are mostly the ruled table already handled later.
        figures.append({"bbox": rect_list([max(0, bb[0]), max(0, bb[1]), min(W, bb[2]), min(H, bb[3])])})

    # Tables from horizontal rules.
    clusters = cluster_table_lines(horizontal_lines(page))
    tables: list[dict[str, Any]] = []
    for cl in clusters:
        tb = cl["bbox"]
        # A table must sit next to a Table caption (above in the sample; also
        # accept immediately below for other publishers).
        cap = None
        for b in raw_blocks:
            if "Table" not in b["text"]:
                continue
            info = caption_label(b["text"])
            if not info or info[0] != "table":
                continue
            bb = b["bbox"]
            gap_above = tb[1] - bb[3]
            gap_below = bb[1] - tb[3]
            if -2 <= gap_above <= 35 or -2 <= gap_below <= 25:
                if cap is None or abs(gap_above) < abs(tb[1] - cap["bbox"][3]):
                    cap = {"block": b, "info": info, "above": gap_above >= 0}
        if cap is None:
            continue
        extracted = extract_horizontal_table(page, cl)
        if not extracted:
            continue
        extracted["page"] = int(page.number) + 1
        extracted["label"] = cap["info"][1]
        extracted["number"] = cap["info"][2]
        extracted["captionText"] = clean_caption_text(cap["block"]["text"])
        extracted["captionAbove"] = cap["above"]
        tables.append(extracted)

    # Attach captions to figures by nearest Figure caption below or above.
    cap_blocks = []
    for b in raw_blocks:
        info = caption_label(b["text"])
        if info and info[0] == "figure":
            cap_blocks.append((b, info))
    for fig in figures:
        fb = fig["bbox"]
        best = None
        best_d = 1e9
        for b, info in cap_blocks:
            bb = b["bbox"]
            gap = bb[1] - fb[3]
            if gap < -8:
                gap = fb[1] - bb[3]
            if gap < 0 or gap > 60:
                continue
            overlap_x = min(fb[2], bb[2]) - max(fb[0], bb[0])
            if overlap_x < 0.3 * min(fb[2] - fb[0], bb[2] - bb[0]):
                continue
            if gap < best_d:
                best_d = gap
                best = info
        if best:
            fig["label"] = best[1]
            fig["number"] = best[2]
        else:
            fig.pop("label", None)
            fig.pop("number", None)
    return figures, tables


def order_page_items(items: list[dict[str, Any]], page_width: float) -> list[dict[str, Any]]:
    """Reading order: full-width items in y order, two columns between them."""
    def is_wide(it: dict[str, Any]) -> bool:
        x0, _, x1, _ = it["bbox"]
        return bool(it.get("wide")) or (x1 - x0) >= 0.55 * page_width

    for it in items:
        it["_wide"] = is_wide(it)
    wides = sorted([it for it in items if it["_wide"]], key=lambda it: (it["bbox"][1], it["bbox"][0]))
    rest = [it for it in items if not it["_wide"]]
    out: list[dict[str, Any]] = []

    def emit_band(top: float, bottom: float) -> None:
        band = [it for it in rest if top <= rect_center(it["bbox"])[1] < bottom]
        left = sorted([it for it in band if it["bbox"][0] < page_width / 2.0], key=lambda it: (it["bbox"][1], it["bbox"][0]))
        right = sorted([it for it in band if it["bbox"][0] >= page_width / 2.0], key=lambda it: (it["bbox"][1], it["bbox"][0]))
        out.extend(left)
        out.extend(right)

    cur = -1e9
    for w in wides:
        emit_band(cur, w["bbox"][1])
        out.append(w)
        cur = max(cur, w["bbox"][3])
    emit_band(cur, 1e9)
    for it in out:
        it.pop("_wide", None)
    return out


def looks_like_heading(block: dict[str, Any]) -> bool:
    txt = collapse_spaces(block["text"])
    if not txt or len(txt) > 220:
        return False
    size = float(block["size"])
    bold = float(block.get("boldRatio", 0))
    fonts = set(block.get("fonts", []))
    boldish = bold >= 0.5 or "CMCSC10" in fonts
    if not boldish:
        return False
    if size >= 11.5 and (bold >= 0.3 or "CMBX12" in fonts):
        return True
    if NUMBERED_HEADING_RE.match(txt) and (bold >= 0.45 or "CMCSC10" in fonts):
        return True
    if TOP_HEADING_WORDS_RE.match(txt) and (bold >= 0.35 or "CMCSC10" in fonts or size >= 11.0):
        return True
    return False


def should_preserve_figure_lines(raw_lines: list[str]) -> bool:
    lines = [re.sub(r"\s+", " ", l).strip() for l in raw_lines if l.strip()]
    if not lines:
        return False
    code_patterns = re.compile(r"^(?:import\s|from\s|def\s|class\s|for\s|if\s|elif\s|else\b|return\b|print\(|#|df\b|df_|fig\b|plt\.|model\b|[a-zA-Z_]\w*\s*=|[-*]\s|\[\s*\]|\[\s*[xX]\s*\]|\d+[.)]\s|>\s|\{|\}|</?\w+)")
    marked = sum(1 for l in lines if code_patterns.match(l))
    numeric = sum(1 for l in lines if re.search(r"\d", l))
    if marked >= max(1, int(len(lines) * 0.3)):
        return True
    if numeric >= max(2, int(len(lines) * 0.55)):
        return True
    return False


def figure_num_token(label: str | None, n: int) -> str:
    if label:
        m = re.search(r"([A-Z]?\d+)$", label)
        if m:
            return m.group(1).upper()
    return str(n)

def cluster_lines_by_column(line_boxes: list[list[float]], tolerance: float = 25.0) -> list[list[int]]:
    """Group line indexes by their left edge so mixed-column blocks can be split."""
    groups: list[list[Any]] = []
    for i in sorted(range(len(line_boxes)), key=lambda j: (line_boxes[j][0], line_boxes[j][1])):
        x0 = float(line_boxes[i][0])
        if groups and abs(x0 - float(groups[-1][0])) <= tolerance:
            groups[-1][1].append(i)
        else:
            groups.append([x0, [i]])
    return [sorted(indices, key=lambda j: (line_boxes[j][1], line_boxes[j][0])) for _, indices in groups]


def analyze(pdf_path: str, outdir: str) -> dict[str, Any]:
    os.makedirs(outdir, exist_ok=True)
    workdir = os.path.join(outdir, ".work")
    image_dir = os.path.join(outdir, "image")
    os.makedirs(image_dir, exist_ok=True)
    os.makedirs(workdir, exist_ok=True)
    doc = fitz.open(pdf_path)
    if doc.needs_pass:
        raise RuntimeError("PDF 受密码保护，无法解析")
    if len(doc) == 0:
        raise RuntimeError("PDF 没有页面")
    raw_pages: list[list[dict[str, Any]]] = [extract_span_blocks(pg) for pg in doc]
    page_dims = [(float(pg.rect.width), float(pg.rect.height)) for pg in doc]
    # Repeated running headers.
    header_counts: Counter[str] = Counter()
    for pi, blocks in enumerate(raw_pages):
        for b in blocks:
            if b["bbox"][3] < 62 and b["size"] <= 10.5:
                key = re.sub(r"\W+", "", collapse_spaces(b["text"])).lower()
                if key:
                    header_counts[key] += 1
    repeated_headers = {k for k, v in header_counts.items() if v >= 3}

    # Title = large-font blocks on page 1, joined as one logical unit.
    title_blocks: list[dict[str, Any]] = []
    if raw_pages:
        max_size = max((float(b["size"]) for b in raw_pages[0]), default=12.0)
        title_blocks = [b for b in raw_pages[0] if float(b["size"]) >= max(13.0, max_size * 0.9) and len(b["text"].strip()) > 3]
    title_text = join_lines([b["text"] for b in title_blocks], preserve=False) if title_blocks else ""
    title_text = collapse_spaces(title_text)
    if not title_text:
        title_text = collapse_spaces(str((doc.metadata or {}).get("title") or ""))
    if not title_text:
        title_text = os.path.splitext(os.path.basename(pdf_path))[0]
    title_rects = [b["bbox"] for b in title_blocks]
    title_bbox = union_rects(title_rects) if title_rects else None

    docout: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "sourcePdf": os.path.abspath(pdf_path),
        "createdAt": int(time.time()),
        "title": title_text,
        "safeTitle": safe_filename(title_text),
        "pageCount": len(doc),
        "pageSizes": [{"width": w, "height": h} for w, h in page_dims],
        "elements": [],
        "textUnits": [],
        "figures": [],
        "tables": [],
        "warnings": [],
        "stats": {},
    }

    all_figs: list[dict[str, Any]] = []
    all_tables: list[dict[str, Any]] = []
    fig_seq = 0
    used_fig_ids: set[str] = set()
    table_seq = 0

    for pi, page in enumerate(doc):
        W, H = page_dims[pi]
        raw_blocks = raw_pages[pi]
        figs, tables = detect_figures_and_tables(page, raw_blocks)

        # Register tables.
        for tb in tables:
            table_seq += 1
            token = str(tb.get("number") or table_seq)
            tb["id"] = f"tbl-{token}"
            tb["pid"] = f"T{table_seq}"
            tb["kind"] = "table"
            tb["page"] = pi + 1
            tb["_pageIndex"] = pi
            all_tables.append(tb)

        # Register figures and save crops.
        for f in sorted(figs, key=lambda z: (z["bbox"][1], z["bbox"][0])):
            fig_seq += 1
            token = figure_num_token(f.get("label"), fig_seq)
            fig_id = f"fig-{token}"
            # Label-derived ids are preferable, but a paper can contain
            # several unlabelled image regions on early pages with the same
            # sequence number as a later captioned "Figure 2". Keep every
            # region in the document and give collisions a unique suffix.
            if fig_id in used_fig_ids:
                fig_id = f"fig-{token}-{fig_seq}"
            while fig_id in used_fig_ids:
                fig_id = f"{fig_id}-{fig_seq}"
            used_fig_ids.add(fig_id)
            f["id"] = fig_id
            f["pid"] = f"F{fig_seq}"
            f["kind"] = "figure"
            f["page"] = pi + 1
            f["seq"] = fig_seq
            f["_pageIndex"] = pi
            # Keep 0.8pt padding to avoid clipping antialiased strokes.
            b = f["bbox"]
            clip = fitz.Rect(max(0, b[0] - 0.8), max(0, b[1] - 0.8), min(W, b[2] + 0.8), min(H, b[3] + 0.8))
            pix = page.get_pixmap(matrix=fitz.Matrix(IMAGE_SCALE, IMAGE_SCALE), clip=clip, alpha=False)
            rel = f"image/{f['id']}.png"
            pix.save(os.path.join(outdir, rel))
            f["image"] = rel
            f["clipBBox"] = rect_list(clip)
            f["imageWidth"] = int(pix.width)
            f["imageHeight"] = int(pix.height)
            f["innerUnitIds"] = []
            f["ocrLines"] = []
            f["captionId"] = None
            all_figs.append(f)

        # Classify page blocks into figure-internal, table-internal, and flow.
        figure_texts: list[dict[str, Any]] = []
        flow_raw: list[dict[str, Any]] = []
        for b in raw_blocks:
            if any(rect_contains(f["bbox"], b["bbox"], pad=0.8) or point_in_rect(f["bbox"], rect_center(b["bbox"]), pad=0.5) for f in figs):
                owner = next(f for f in figs if rect_contains(f["bbox"], b["bbox"], pad=0.8) or point_in_rect(f["bbox"], rect_center(b["bbox"]), pad=0.5))
                nb = copy.deepcopy(b)
                nb["figId"] = owner["id"]
                figure_texts.append(nb)
                continue
            if any(point_in_rect(tb["bbox"], rect_center(b["bbox"]), pad=1.0) for tb in tables):
                continue
            key = re.sub(r"\W+", "", collapse_spaces(b["text"])).lower()
            if b["bbox"][3] < 62 and key in repeated_headers:
                continue
            if b["bbox"][1] > H - 75 and re.fullmatch(r"[\dIVXLCivxlc]+", collapse_spaces(b["text"])):
                continue
            nb = copy.deepcopy(b)
            info = caption_label(nb["text"])
            if info and nb["size"] >= 8.0:
                nb["role"] = "caption"
                nb["captionKind"] = info[0]
                nb["captionLabel"] = info[1]
                nb["captionNum"] = info[2]
            elif looks_like_heading(nb):
                nb["role"] = "heading"
            elif nb["size"] < 8.0:
                nb["role"] = "static"
                nb["translate"] = False
            else:
                nb["role"] = "paragraph"
            flow_raw.append(nb)

        # Title and front matter on page 1.
        page_items: list[dict[str, Any]] = []
        abstract_y = None
        for b in flow_raw:
            if b["role"] == "heading" and collapse_spaces(b["text"]).lower().startswith("abstract"):
                abstract_y = b["bbox"][1]
                break
        if pi == 0 and title_blocks:
            page_items.append(
                {
                    "kind": "title",
                    "role": "title",
                    "text": title_text,
                    "bbox": title_bbox,
                    "page": 1,
                    "size": round(float(max(b["size"] for b in title_blocks)), 2),
                    "origRects": title_rects,
                    "wide": True,
                    "translate": True,
                    "_key": None,
                }
            )
            title_block_indexes = {id(b) for b in title_blocks}
            # raw_blocks and title_blocks are different objects after copying;
            # compare by geometry/text below instead.
            for b in flow_raw:
                is_title = any(
                    abs(b["bbox"][0] - t["bbox"][0]) < 0.3
                    and abs(b["bbox"][1] - t["bbox"][1]) < 0.3
                    and abs(b["bbox"][3] - t["bbox"][3]) < 0.3
                    for t in title_blocks
                )
                if is_title:
                    continue
                if abstract_y is not None and title_bbox and title_bbox[3] - 0.5 <= b["bbox"][1] < abstract_y and b["role"] not in ("heading", "static"):
                    b["role"] = "frontmatter"
                    b["translate"] = False
                page_items.append(b)
        else:
            page_items.extend(flow_raw)

        # Insert visual elements at their page location.
        for f in figs:
            page_items.append({"kind": "figure", "role": "figure", "bbox": f["bbox"], "wide": (f["bbox"][2] - f["bbox"][0]) >= 0.5 * W, "figId": f["id"]})
        for tb in tables:
            page_items.append({"kind": "table", "role": "table", "bbox": tb["bbox"], "wide": (tb["bbox"][2] - tb["bbox"][0]) >= 0.5 * W, "tableId": tb["id"]})
        ordered = order_page_items(page_items, W)
        for it in ordered:
            it["_page"] = pi

        # Merge adjacent caption continuation blocks (common with full-width
        # figure captions split by PyMuPDF at wide word spacing).
        merged: list[dict[str, Any]] = []
        for it in ordered:
            prev = merged[-1] if merged else None
            if (
                prev is not None
                and prev.get("role") == "caption"
                and it.get("role") == "caption"
                and not it.get("captionLabel")
                and prev.get("_page") == pi
                and abs(float(it["bbox"][1]) - float(prev["bbox"][3])) <= 4.0
            ):
                # Normally continuation blocks did not match CAPTION_RE and are
                # paragraphs; the condition above is handled below.
                pass
            if (
                prev is not None
                and prev.get("role") == "caption"
                and it.get("role") == "paragraph"
                and prev.get("_page") == pi
            ):
                gap = float(it["bbox"][1]) - float(prev["bbox"][3])
                overlap = min(prev["bbox"][2], it["bbox"][2]) - max(prev["bbox"][0], it["bbox"][0])
                same_size = abs(float(it.get("size", 0)) - float(prev.get("size", 0))) <= 0.8
                if -0.5 <= gap <= 4.0 and overlap >= 0.55 * min(prev["bbox"][2] - prev["bbox"][0], it["bbox"][2] - it["bbox"][0]) and same_size:
                    prev["text"] = join_lines([prev["text"], it["text"]], preserve=False)
                    prev["origRects"] = list(prev.get("origRects") or [prev["bbox"]]) + [it["bbox"]]
                    prev["bbox"] = union_rects([prev["bbox"], it["bbox"]])
                    prev["_mergedCount"] = int(prev.get("_mergedCount", 1)) + 1
                    continue
            merged.append(it)
        ordered = merged
        # Remove internal scratch keys before serialising in a later pass.
        for it in ordered:
            if it.get("kind") in ("figure", "table"):
                docout["elements"].append(it)
                continue
            nb = {k: v for k, v in it.items() if not k.startswith("_")}
            nb["page"] = pi + 1
            nb.pop("blockIndex", None)
            nb.pop("rawLines", None)
            nb.pop("lineBoxes", None)
            nb.pop("fonts", None)
            nb["kind"] = nb.get("role", "paragraph")
            docout["elements"].append(nb)

        # Attach figure-internal vector text units.
        icon_boxes: list[list[float]] = []
        for ib in page.get_text("dict").get("blocks", []):
            if ib.get("type") != 1:
                continue
            bb = ib.get("bbox")
            if bb and (bb[2] - bb[0]) < 26 and (bb[3] - bb[1]) < 26:
                icon_boxes.append(rect_list(bb))
        for f in figs:
            texts = [b for b in figure_texts if b["figId"] == f["id"]]
            texts.sort(key=lambda b: (round(b["bbox"][1] / 4.0), b["bbox"][0]))
            for b in texts:
                raw_lines = list(b["rawLines"])
                line_boxes = list(b["lineBoxes"])
                keep_as_figure_text = True
                # PyMuPDF can merge a right-column body paragraph with a
                # left-column figure caption into one block. If the dominant
                # line column lies outside the detected figure, keep that
                # dominant column as a normal paragraph in the same v-slot
                # (stable translation id), and leave the caption untouched.
                if (b["bbox"][2] - b["bbox"][0]) >= 0.55 * W and len(line_boxes) >= 4:
                    columns = cluster_lines_by_column(line_boxes)
                    if len(columns) >= 2:
                        main = max(columns, key=len)
                        if len(main) >= 3:
                            main_bbox = union_rects([line_boxes[i] for i in main])
                            if not rect_contains(f["bbox"], main_bbox, pad=0.8):
                                keep_as_figure_text = False
                                raw_lines = [raw_lines[i] for i in main]
                                line_boxes = [line_boxes[i] for i in main]
                                b = dict(b)
                                b["bbox"] = main_bbox
                preserve = should_preserve_figure_lines(raw_lines) if keep_as_figure_text else False
                txt = join_lines(raw_lines, preserve=preserve)
                txt = re.sub(r"[ \t]+", " ", txt).strip()
                if not txt:
                    continue
                render_bbox = list(b["bbox"])
                if keep_as_figure_text:
                    for ibox in icon_boxes:
                        y_ov = min(render_bbox[3], ibox[3]) - max(render_bbox[1], ibox[1])
                        if y_ov > 0.8 and ibox[0] >= render_bbox[0] - 10 and ibox[2] > render_bbox[0] and ibox[2] - render_bbox[0] < 25:
                            render_bbox[0] = max(render_bbox[0], ibox[2] + 0.8)
                uid = f"v{len(docout['textUnits']) + 1:04d}"
                unit = {
                    "id": uid,
                    "kind": "figure-text" if keep_as_figure_text else "paragraph",
                    "role": "figure-text" if keep_as_figure_text else "paragraph",
                    "text": txt,
                    "page": pi + 1,
                    "bbox": b["bbox"],
                    "renderBBox": rect_list(render_bbox),
                    "origRects": line_boxes if keep_as_figure_text and preserve else [b["bbox"]],
                    "bboxMode": "lines" if keep_as_figure_text and preserve else "block",
                    "size": b["size"],
                    "fonts": b["fonts"],
                    "translate": True,
                    "richMarkup": b.get("richMarkup", "") if keep_as_figure_text else "",
                }
                if keep_as_figure_text:
                    unit["figId"] = f["id"]
                    f["innerUnitIds"].append(uid)
                docout["textUnits"].append(unit)

        all_figs_figs = figs
        all_tables_tabs = tables

    # Attach captions to figures/tables.
    captions_by_page: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for el in docout["elements"]:
        if el.get("role") == "caption":
            info = caption_label(el["text"])
            if info:
                el["captionKind"] = info[0]
                el["captionLabel"] = info[1]
                el["captionNum"] = info[2]
                captions_by_page[el["page"]].append(el)
    # Assign element IDs.  Text elements and figure-text units share a single
    # translation id namespace; Node and renderer both use these ids.
    target_by_caption: dict[str, str] = {}
    for f in all_figs:
        if f.get("captionId"):
            target_by_caption[f["captionId"]] = f["id"]
    for tb in all_tables:
        if tb.get("captionId"):
            target_by_caption[tb["captionId"]] = tb["id"]
    next_uid = len(docout["textUnits"]) + 1
    for el in docout["elements"]:
        if el["kind"] in ("figure", "table"):
            continue
        if el.get("id"):
            continue
        if el.get("role") in ("heading", "paragraph", "caption", "title"):
            uid = f"u{next_uid:04d}"
            next_uid += 1
            el["id"] = uid
        else:
            el["id"] = f"s{len(docout['elements']) + 1:04d}"
    # Attach captions now that element ids exist.
    for f in all_figs:
        token = f["id"].split("-", 1)[1]
        candidates = [c for c in captions_by_page.get(f["page"], []) if c["captionKind"] == "figure" and c["captionNum"] == token]
        if candidates:
            cap = candidates[0]
            f["captionId"] = cap["id"]
            cap["figId"] = f["id"]
        else:
            docout["warnings"].append(f"图 {f.get('label', f['id'])} 未找到精确匹配的图注。")
    for tb in all_tables:
        token = str(tb.get("number") or "")
        candidates = [c for c in captions_by_page.get(tb["page"], []) if c["captionKind"] == "table" and c["captionNum"] == token]
        if candidates:
            cap = candidates[0]
            tb["captionId"] = cap["id"]
            cap["tableId"] = tb["id"]
        else:
            docout["warnings"].append(f"表 {tb.get('label', tb['id'])} 未找到精确匹配的表注。")

    # Mark references as untranslated once the References heading is reached.
    # Appendices often follow the bibliography (as in the sample paper).
    in_refs = False
    for el in docout["elements"]:
        if el["kind"] in ("figure", "table"):
            continue
        txt = collapse_spaces(el["text"])
        if el.get("role") == "heading":
            if re.fullmatch(r"(References|Bibliography)", txt, re.I):
                in_refs = True
            elif in_refs and (re.match(r"^Appendix\b", txt, re.I) or (NUMBERED_HEADING_RE.match(txt) and float(el.get("size", 0)) >= 11.5)):
                in_refs = False
        if in_refs and el.get("role") in ("paragraph", "caption"):
            el["role"] = "reference"
            el["translate"] = False

    # Finalise translatable text units in document order.
    for el in docout["elements"]:
        if el["kind"] in ("figure", "table"):
            continue
        if el.get("role") == "title":
            el["translate"] = True
        if el.get("role") in ("heading", "paragraph", "caption", "title"):
            if el.get("role") in ("reference", "frontmatter", "static"):
                el["translate"] = False
                continue
            el["translate"] = True
            align = "left"
            x0, _, x1, _ = el["bbox"]
            W = page_dims[el["page"] - 1][0]
            cx = (x0 + x1) / 2.0
            if el.get("role") in ("title",) or (
                el["role"] == "caption"
                and el.get("captionKind") == "table"
                and abs(cx - W / 2.0) < 16
            ):
                align = "center"
            # Headings are left aligned in this two-column template, but a
            # single-column appendix heading can still be left.
            unit = {
                "id": el["id"],
                "kind": "title" if el["role"] == "title" else ("caption" if el["role"] == "caption" else ("heading" if el["role"] == "heading" else "paragraph")),
                "role": el["role"],
                "text": el["text"],
                "page": el["page"],
                "bbox": el["bbox"],
                "origRects": el.get("origRects") or [el["bbox"]],
                "size": el.get("size", 10.0),
                "align": align,
                "translate": True,
                "richMarkup": el.get("richMarkup", ""),
            }
            if el.get("role") == "heading":
                first = collapse_spaces(el["text"]).split()[0] if collapse_spaces(el["text"]).split() else ""
                n = len(re.findall(r"\d+", first))
                unit["level"] = 2 if float(el.get("size", 10)) >= 11.5 or (n <= 1 and not re.match(r"^[A-Z]\.\d+", first)) else 3
                el["level"] = unit["level"]
            docout["textUnits"].append(unit)
    # Attach figId/tableId to caption elements after IDs exist.
    for cid, tid in target_by_caption.items():
        for el in docout["elements"]:
            if el.get("id") == cid:
                if tid.startswith("fig-"):
                    el["figId"] = tid
                else:
                    el["tableId"] = tid
                break
    # Normalise figures/tables for serialisation (drop private page index).
    final_figs = []
    for f in all_figs:
        f.pop("_pageIndex", None)
        final_figs.append(f)
    final_tables = []
    for tb in all_tables:
        tb.pop("_pageIndex", None)
        final_tables.append(tb)
    docout["figures"] = final_figs
    docout["tables"] = final_tables
    docout["stats"] = {
        "textUnits": len(docout["textUnits"]),
        "figures": len(final_figs),
        "tables": len(final_tables),
        "translatableCharacters": sum(len(u["text"]) for u in docout["textUnits"]),
        "tableCharacters": sum(len(c) for t in final_tables for row in t["rows"] for c in row),
    }
    # Store source text hash for checkpoint invalidation.
    write_json(os.path.join(workdir, "document.json"), docout)
    write_original_md(docout, outdir)
    return docout


def _heading_md(text: str, level: int) -> str:
    return "#" * max(2, min(5, level)) + " " + collapse_spaces(text)


def _figure_inner_original(doc: dict[str, Any], fig: dict[str, Any]) -> list[str]:
    blocks: list[str] = []
    for uid in fig.get("innerUnitIds", []):
        u = next((x for x in doc["textUnits"] if x["id"] == uid), None)
        if u and u["text"].strip():
            blocks.append(re.sub(r"\s*\n\s*", " / ", u["text"].strip()))
    for ln in fig.get("ocrLines", []):
        txt = re.sub(r"\s+", " ", str(ln.get("text", ""))).strip()
        if txt:
            blocks.append(txt)
    return blocks


def _index_markdown(doc: dict[str, Any]) -> str:
    figs = doc.get("figures", [])
    tables = doc.get("tables", [])
    if not figs and not tables:
        return "（本文档未检测到独立图表。）"
    lines = ["| 编号 | 类型 | 所在页 | 解析稿占位 | 文件 / 位置 |", "| --- | --- | --- | --- | --- |"]
    rows: list[tuple[float, Any]] = []
    for f in figs:
        rows.append((f["page"] + f["bbox"][1] / 10000.0, ("fig", f)))
    for tb in tables:
        rows.append((tb["page"] + tb["bbox"][1] / 10000.0, ("tbl", tb)))
    rows.sort(key=lambda z: z[0])
    for _, (kind, obj) in rows:
        if kind == "fig":
            token = figure_num_token(obj.get("label"), obj.get("seq", 0))
            lines.append(f"| 图 {token} | 图 | {obj['page']} | [图 {token} 占位] | `{obj['image']}` |")
        else:
            token = str(obj.get("number") or obj.get("id"))
            lines.append(f"| 表 {token} | 表 | {obj['page']} | [表 {token} 占位] | 同页原表中的 Markdown 表格 |")
    return "\n".join(lines)


def write_original_md(doc: dict[str, Any], outdir: str) -> str:
    title = doc["title"]
    out: list[str] = [f"# {title}", "", "> 文献解析稿：保留原文正文、真实 Markdown 表格与图表索引。图片位于 `image/` 文件夹。", "", "## 图表索引", "", _index_markdown(doc), ""]
    for el in doc["elements"]:
        kind = el.get("kind") or el.get("role")
        if el.get("role") == "title":
            continue
        if el["role"] in ("heading", "paragraph", "caption", "reference", "frontmatter", "static"):
            txt = el["text"].strip()
            if el["role"] == "heading":
                out.append(_heading_md(txt, int(el.get("level", 2))))
            elif el["role"] == "caption":
                out.append(txt)
                fig = next((f for f in doc.get("figures", []) if f["id"] == el.get("figId")), None)
                if fig:
                    inner = _figure_inner_original(doc, fig)
                    if inner:
                        out.append("")
                        out.append("**图内文字识别（OCR / 矢量文字）**")
                        out.append("")
                        for b in inner:
                            out.append(f"- {b}")
            elif el["role"] == "paragraph":
                if txt.startswith("•"):
                    txt = "- " + txt.lstrip("•").strip()
                out.append(txt)
            else:
                out.append(txt)
            out.append("")
        elif kind == "figure":
            fig = next((f for f in doc.get("figures", []) if f["id"] == el.get("figId")), None)
            if fig is None:
                continue
            token = figure_num_token(fig.get("label"), 0)
            out.append(f"![图 {token}]({fig['image']})")
            out.append("")
        elif kind == "table":
            tb = next(t for t in doc.get("tables", []) if t["id"] == el["tableId"])
            out.append(md_table(tb["rows"]))
            out.append("")
    content = "\n".join(out).rstrip() + "\n"
    path = os.path.join(outdir, f"{doc['safeTitle']}-文献解析.md")
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    doc["analysisMarkdown"] = path
    return path


def md_table(rows: list[list[str]]) -> str:
    from common import md_table as _md_table
    return _md_table(rows)


def attach_ocr(doc_path: str, ocr_path: str) -> dict[str, Any]:
    from common import read_json
    from common import write_json as wj
    doc = read_json(doc_path)
    ocr = read_json(ocr_path, {})
    if doc is None:
        raise RuntimeError("document.json 不存在或损坏")
    for fig in doc.get("figures", []):
        raw = ocr.get(fig["id"])
        if raw is None:
            continue
        clip = fig.get("clipBBox") or fig["bbox"]
        w = max(1.0, float(fig.get("imageWidth") or 1))
        h = max(1.0, float(fig.get("imageHeight") or 1))
        sx = (float(clip[2]) - float(clip[0])) / w
        sy = (float(clip[3]) - float(clip[1])) / h
        lines: list[dict[str, Any]] = []
        seen: set[tuple[Any, ...]] = set()
        for item in raw:
            if isinstance(item, dict) and "words" in item:
                words = item["words"]
                text = " ".join(str(x.get("text", "")) for x in words)
                if not words:
                    continue
                x = min(float(x["x"]) for x in words)
                y = min(float(x["y"]) for x in words)
                x1 = max(float(x["x"]) + float(x["w"]) for x in words)
                y1 = max(float(x["y"]) + float(x["h"]) for x in words)
                words_keep = words
            else:
                text = str(item.get("text", ""))
                x, y, ww, hh = (float(item.get(k, 0)) for k in ("x", "y", "w", "h"))
                x1, y1 = x + ww, y + hh
                words_keep = item.get("words") or []
            text = collapse_spaces(text)
            if len(text) < 2 or not re.search(r"[A-Za-z]{2,}", text):
                continue
            # OCR sometimes emits a single punctuation/box garbage line.
            if len(re.findall(r"[A-Za-z0-9]", text)) < 2:
                continue
            bbox = [round(float(clip[0]) + x * sx, 3), round(float(clip[1]) + y * sy, 3), round(float(clip[0]) + x1 * sx, 3), round(float(clip[1]) + y1 * sy, 3)]
            key = (text, round(bbox[0], 1), round(bbox[1], 1))
            if key in seen:
                continue
            seen.add(key)
            ln = {
                "id": f"{fig['id']}-ocr-{len(lines) + 1:04d}",
                "text": text,
                "bbox": bbox,
                "pxBox": [round(float(x), 2), round(float(y), 2), round(float(x1), 2), round(float(y1), 2)],
                "words": words_keep,
                "pixelHeight": round(float(y1 - y), 2),
                "kind": "figure-line",
                "translate": True,
            }
            lines.append(ln)
        fig["ocrLines"] = lines
    doc["stats"]["ocrLines"] = sum(len(f.get("ocrLines", [])) for f in doc.get("figures", []))
    wj(doc_path, doc)
    outdir = os.path.dirname(os.path.dirname(doc_path))
    # Update analysis markdown with OCR recognition.
    # write_original_md writes into outdir passed explicitly.
    write_original_md(doc, outdir)
    return doc


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("analyze")
    a.add_argument("--input", required=True)
    a.add_argument("--outdir", required=True)
    o = sub.add_parser("attach-ocr")
    o.add_argument("--doc", required=True)
    o.add_argument("--ocr", required=True)
    args = ap.parse_args()
    try:
        if args.cmd == "analyze":
            doc = analyze(os.path.abspath(args.input), os.path.abspath(args.outdir))
            summary = {
                "ok": True,
                "title": doc["title"],
                "safeTitle": doc["safeTitle"],
                "pageCount": doc["pageCount"],
                "stats": doc["stats"],
                "warnings": doc["warnings"],
                "figures": [{"id": f["id"], "label": f.get("label"), "page": f["page"], "image": f["image"], "imageWidth": f["imageWidth"], "imageHeight": f["imageHeight"]} for f in doc["figures"]],
                "tables": [{"id": t["id"], "label": t.get("label"), "page": t["page"], "rows": len(t["rows"]), "cols": len(t["columns"])} for t in doc["tables"]],
            }
        else:
            doc = attach_ocr(os.path.abspath(args.doc), os.path.abspath(args.ocr))
            summary = {"ok": True, "stats": doc["stats"], "warnings": doc.get("warnings", [])}
        sys.stdout.buffer.write(json.dumps(summary, ensure_ascii=False).encode("utf-8"))
        return 0
    except Exception as exc:  # noqa: BLE001 - CLI boundary reports structured error
        sys.stdout.buffer.write(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False).encode("utf-8"))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
