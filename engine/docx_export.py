#!/usr/bin/env python3
"""Export translated document.json + translation.json to a reflowable DOCX.

The Word output is intentionally an editable, reflowable manuscript rather than
a fixed-page facsimile of the PDF.  It keeps the document hierarchy, translated
paragraphs, inline bold/italic/color runs, clickable external hyperlinks,
figures (original crops) and detected tables.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor

from common import read_json, write_json
from pdf_render import parse_rich_markup


def _rgb(hex_color: str | None) -> RGBColor | None:
    value = str(hex_color or "").lstrip("#")
    if len(value) != 6:
        return None
    try:
        return RGBColor(int(value[0:2], 16), int(value[2:4], 16), int(value[4:6], 16))
    except ValueError:
        return None


def _set_east_asia(style: Any, name: str) -> None:
    style.font.name = name
    rpr = style.element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.append(rfonts)
    rfonts.set(qn("w:eastAsia"), name)


def _add_hyperlink(paragraph: Any, text: str, url: str, bold: bool, italic: bool, color: RGBColor | None) -> None:
    rid = paragraph.part.relate_to(url, RT.HYPERLINK, is_external=True)
    hyperlink = OxmlElement("w:hyperlink")
    hyperlink.set(qn("r:id"), rid)
    run = paragraph.add_run(text)
    run.bold = bool(bold)
    run.italic = bool(italic)
    run.underline = True
    run.font.color.rgb = color if color is not None else RGBColor(0x15, 0x57, 0xC7)
    hyperlink.append(run._r)
    paragraph._p.append(hyperlink)


def _add_markup(paragraph: Any, markup: str, plain: str, base_size: float = 10.5) -> None:
    source = markup if isinstance(markup, str) and markup.strip() else str(plain or "")
    runs = parse_rich_markup(source)
    if not runs:
        if source:
            run = paragraph.add_run(source)
            run.font.size = Pt(base_size)
        return
    for item in runs:
        text = item.get("text", "")
        if not text:
            continue
        style = item.get("style", {})
        bold = bool(style.get("bold"))
        italic = bool(style.get("italic"))
        color = _rgb(style.get("color"))
        link = style.get("link") or None
        if link and link.get("kind") == "url" and link.get("url"):
            _add_hyperlink(paragraph, text, str(link["url"]), bold, italic, color)
        else:
            run = paragraph.add_run(text)
            run.bold = bold
            run.italic = italic
            run.font.size = Pt(base_size)
            if color is not None:
                run.font.color.rgb = color
            if link:
                run.underline = True


def _clean_plain(markup_or_plain: str) -> str:
    import re
    return re.sub(r"</?f\b[^>]*>", "", str(markup_or_plain or ""))


def export(doc_path: str, translations_path: str, output_path: str) -> dict[str, Any]:
    doc = read_json(doc_path)
    data = read_json(translations_path, {}) or {}
    if not doc:
        raise RuntimeError("document.json 不存在或损坏")
    plain: dict[str, str] = data.get("translations", {}) or {}
    rich: dict[str, str] = data.get("richTranslations", {}) or {}
    base_dir = os.path.dirname(os.path.dirname(os.path.abspath(doc_path)))

    word = Document()
    section = word.sections[0]
    section.top_margin = Inches(0.8)
    section.bottom_margin = Inches(0.8)
    section.left_margin = Inches(0.85)
    section.right_margin = Inches(0.85)

    normal = word.styles["Normal"]
    _set_east_asia(normal, "宋体")
    normal.font.size = Pt(10.5)
    for style_name, font_name, size in (("Title", "黑体", 20), ("Heading 1", "黑体", 16), ("Heading 2", "黑体", 14), ("Heading 3", "黑体", 12)):
        try:
            st = word.styles[style_name]
            _set_east_asia(st, font_name)
            st.font.size = Pt(size)
            st.font.bold = True
            st.font.color.rgb = RGBColor(0x16, 0x24, 0x3A)
        except KeyError:
            pass

    figures = {f.get("id"): f for f in doc.get("figures", [])}
    tables = {t.get("id"): t for t in doc.get("tables", [])}
    elements = doc.get("elements", [])
    exported_figures = 0
    exported_tables = 0
    # If a title element exists, make it Word's Title style. Keep only translated
    # main content; static headers/footers/page numbers are not useful in a
    # reflowable manuscript.
    title_id = next((e.get("id") for e in elements if e.get("kind") == "title" and e.get("id")), None)
    title_text = plain.get(title_id, "") if title_id else ""
    if title_text:
        word.core_properties.title = _clean_plain(title_text)

    for el in elements:
        kind = el.get("kind")
        if kind == "static":
            continue
        if kind == "figure":
            fig = figures.get(el.get("figId"))
            if not fig:
                continue
            img_path = os.path.normpath(os.path.join(base_dir, str(fig.get("image", "")).replace("/", os.sep)))
            if not os.path.isfile(img_path):
                continue
            # Size from the source crop (points), bounded by page width/height.
            bbox = fig.get("bbox") or [0, 0, 400, 300]
            width_in = max(1.6, (float(bbox[2]) - float(bbox[0])) / 72.0)
            width_in = min(width_in, 6.4)
            para = word.add_paragraph()
            para.alignment = WD_ALIGN_PARAGRAPH.CENTER
            para.add_run().add_picture(img_path, width=Inches(width_in))
            exported_figures += 1
            continue
        if kind == "table":
            tb = tables.get(el.get("tableId"))
            if not tb:
                continue
            rows = tb.get("rows") or []
            if not rows:
                continue
            cols = max((len(r) for r in rows), default=0)
            if not cols:
                continue
            table = word.add_table(rows=len(rows), cols=cols)
            table.style = "Table Grid"
            header_rows = int(tb.get("headerRows") or 1)
            for ri, row in enumerate(rows):
                for ci in range(cols):
                    cell = table.cell(ri, ci)
                    cell.text = ""
                    original = str(row[ci]) if ci < len(row) else ""
                    text = str(plain.get(f"{tb.get('id')}:{ri}:{ci}", original) or original)
                    p = cell.paragraphs[0]
                    run = p.add_run(text)
                    run.font.size = Pt(8.5)
                    if ri < header_rows:
                        run.bold = True
            exported_tables += 1
            word.add_paragraph()
            continue
        eid = el.get("id")
        text = plain.get(eid) if eid else None
        markup = rich.get(eid) if eid else None
        original = str(el.get("text") or "")
        if text is None:
            text = original
        if not str(text).strip() and not str(markup or "").strip():
            continue
        if kind == "title":
            para = word.add_paragraph(style="Title")
            _add_markup(para, markup or "", text, 20)
        elif kind == "heading":
            level = max(1, min(3, int(el.get("level") or 1)))
            para = word.add_paragraph(style=f"Heading {level}")
            _add_markup(para, markup or "", text, {1: 16, 2: 14, 3: 12}[level])
        else:
            para = word.add_paragraph(style="Normal")
            _add_markup(para, markup or "", text, 10.5)

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    word.save(output_path)
    size = os.path.getsize(output_path)
    return {
        "ok": True,
        "docx": output_path,
        "docxBytes": size,
        "figures": exported_figures,
        "tables": exported_tables,
        "notes": "可编辑重排 Word：保留标题层级、译文段落、行内粗体/斜体/颜色、外部超链接、插图与识别出的表格；内部引用链接仅保留颜色/下划线，不做 Word 内跳转。",
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    ex = sub.add_parser("export")
    ex.add_argument("--doc", required=True)
    ex.add_argument("--translations", required=True)
    ex.add_argument("--out", required=True)
    args = ap.parse_args()
    try:
        result = export(os.path.abspath(args.doc), os.path.abspath(args.translations), os.path.abspath(args.out))
        sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
        return 0
    except Exception as exc:  # noqa: BLE001
        import traceback
        sys.stdout.buffer.write(json.dumps({"ok": False, "error": str(exc), "trace": traceback.format_exc()[-2000:]}, ensure_ascii=False).encode("utf-8"))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
