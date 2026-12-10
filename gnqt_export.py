"""匯出：Markdown 文章轉成 Word（.docx），以及繁簡轉換。

.docx 用 Python 標準函式庫的 zipfile 直接產生，不需要另外安裝套件。
繁簡轉換用 opencc-python-reimplemented（Docker 映像檔裡已安裝；
直接在 Mac 上跑時沒裝的話，轉換功能會顯示無法使用，其餘照常）。
"""

from __future__ import annotations

import io
import re
import time
import zipfile
from typing import Dict, List, Optional, Tuple
from xml.sax.saxutils import escape

_CONVERTERS: Dict[str, object] = {}


def opencc_available() -> bool:
    try:
        import opencc  # noqa: F401
        return True
    except ImportError:
        return False


def convert(text: str, to: str) -> str:
    """to="t"：簡轉繁（台灣用字）；to="s"：繁轉簡；其他：原樣。只轉字，不改詞。"""
    if to not in ("t", "s"):
        return text
    conf = "s2tw" if to == "t" else "tw2s"
    conv = _CONVERTERS.get(conf)
    if conv is None:
        try:
            from opencc import OpenCC
        except ImportError:
            raise RuntimeError("伺服器沒有安裝繁簡轉換元件（opencc-python-reimplemented）。")
        conv = OpenCC(conf)
        _CONVERTERS[conf] = conv
    return conv.convert(text)  # type: ignore[attr-defined]


# ---------------------------------------------------------------- Markdown 解析


def parse_markdown(md: str) -> List[Tuple[str, str]]:
    """把文章拆成 (種類, 文字)：title、h1~h4、quote、para。只處理 GNQT 會產生的格式。"""
    blocks: List[Tuple[str, str]] = []
    para: List[str] = []
    quote: List[str] = []

    def flush():
        if para:
            blocks.append(("para", "\n".join(para)))
            para.clear()
        if quote:
            blocks.append(("quote", "\n".join(quote)))
            quote.clear()

    for raw in str(md).replace("\r\n", "\n").split("\n"):
        line = raw.rstrip()
        m = re.match(r"^(#{1,6})\s+(.*)$", line)
        if m:
            flush()
            level = len(m.group(1))
            kind = "title" if level == 1 else "h" + str(min(level - 1, 4))
            blocks.append((kind, m.group(2).strip()))
            continue
        if line.startswith(">"):
            if para:
                flush()
            quote.append(re.sub(r"^>\s?", "", line))
            continue
        if not line.strip():
            flush()
            continue
        if quote:
            flush()
        para.append(line)
    flush()
    return blocks


def _runs(text: str, extra_rpr: str = "") -> str:
    """一段文字轉成 w:r；**粗體** 變粗體，換行變 w:br。"""
    out = []
    for i, part in enumerate(re.split(r"\*\*(.+?)\*\*", text)):
        if not part:
            continue
        rpr = extra_rpr + ("<w:b/>" if i % 2 else "")
        rpr_xml = "<w:rPr>" + rpr + "</w:rPr>" if rpr else ""
        lines = part.split("\n")
        for j, ln in enumerate(lines):
            if j:
                out.append("<w:r>" + rpr_xml + "<w:br/></w:r>")
            if ln:
                out.append('<w:r>' + rpr_xml + '<w:t xml:space="preserve">' + escape(ln) + "</w:t></w:r>")
    return "".join(out)


STYLE_IDS = {"title": "Title", "h1": "Heading1", "h2": "Heading2", "h3": "Heading3", "h4": "Heading4",
             "quote": "Quote", "para": "Normal"}


def _styles(body_font: str, quote_font: str) -> str:
    def style(sid, name, size, extra_ppr="", extra_rpr="", based="Normal", outline=None):
        ol = "<w:outlineLvl w:val=\"{}\"/>".format(outline) if outline is not None else ""
        return (
            '<w:style w:type="paragraph" w:styleId="{sid}"><w:name w:val="{name}"/>'
            '<w:basedOn w:val="{based}"/><w:next w:val="Normal"/><w:qFormat/>'
            '<w:pPr>{ppr}{ol}</w:pPr><w:rPr>{rpr}<w:sz w:val="{sz}"/><w:szCs w:val="{sz}"/></w:rPr></w:style>'
        ).format(sid=sid, name=name, based=based, ppr=extra_ppr, ol=ol, rpr=extra_rpr, sz=size)

    fonts = '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="{0}" w:cs="Times New Roman"/>'
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:docDefaults><w:rPrDefault><w:rPr>' + fonts.format(body_font) +
        '<w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="zh-TW" w:eastAsia="zh-TW"/></w:rPr></w:rPrDefault>'
        '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="400" w:lineRule="auto"/>'
        '<w:jc w:val="both"/></w:pPr></w:pPrDefault></w:docDefaults>'
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/>'
        '<w:pPr><w:ind w:firstLineChars="200" w:firstLine="480"/></w:pPr></w:style>'
        + style("Title", "Title", 40, '<w:spacing w:before="240" w:after="360"/><w:ind w:firstLine="0"/><w:jc w:val="center"/>',
                "<w:b/>", outline=0)
        + style("Heading1", "heading 1", 32, '<w:keepNext/><w:spacing w:before="360" w:after="200"/><w:ind w:firstLine="0"/>',
                "<w:b/>", outline=0)
        + style("Heading2", "heading 2", 28, '<w:keepNext/><w:spacing w:before="280" w:after="160"/><w:ind w:firstLine="0"/>',
                "<w:b/>", outline=1)
        + style("Heading3", "heading 3", 26, '<w:keepNext/><w:spacing w:before="240" w:after="120"/><w:ind w:firstLine="0"/>',
                "<w:b/>", outline=2)
        + style("Heading4", "heading 4", 24, '<w:keepNext/><w:spacing w:before="200" w:after="120"/><w:ind w:firstLine="0"/>',
                "<w:b/>", outline=3)
        + style("Quote", "Quote", 24,
                '<w:pBdr><w:left w:val="single" w:sz="12" w:space="12" w:color="B8A07A"/></w:pBdr>'
                '<w:spacing w:before="120" w:after="200"/><w:ind w:left="567" w:right="567" w:firstLine="0"/>',
                fonts.format(quote_font) + '<w:color w:val="4A4037"/>')
        + "</w:styles>"
    )


def markdown_to_docx(md: str, title: str = "", variant: str = "t") -> bytes:
    """variant：t＝繁體字型，s＝簡體字型（只影響預設字型，不轉換文字）。"""
    body_font, quote_font = ("新細明體", "標楷體") if variant != "s" else ("宋体", "楷体")
    paras = []
    for kind, text in parse_markdown(md):
        sid = STYLE_IDS[kind]
        paras.append('<w:p><w:pPr><w:pStyle w:val="{}"/></w:pPr>{}</w:p>'.format(sid, _runs(text)))
    if not paras:
        paras.append("<w:p/>")
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>'
        + "".join(paras) +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/>'
        "</w:sectPr></w:body></w:document>"
    )
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    files = {
        "[Content_Types].xml": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
            "</Types>"),
        "_rels/.rels": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
            "</Relationships>"),
        "word/_rels/document.xml.rels": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
            "</Relationships>"),
        "word/document.xml": document,
        "word/styles.xml": _styles(body_font, quote_font),
        "docProps/core.xml": (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
            'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
            "<dc:title>" + escape(title or "") + "</dc:title><dc:creator>GNQT</dc:creator>"
            '<dcterms:created xsi:type="dcterms:W3CDTF">' + now + "</dcterms:created>"
            "</cp:coreProperties>"),
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name in ["[Content_Types].xml", "_rels/.rels", "word/_rels/document.xml.rels",
                     "word/document.xml", "word/styles.xml", "docProps/core.xml"]:
            z.writestr(name, files[name])
    return buf.getvalue()


def search_variants(query: str) -> List[str]:
    """搜尋時一併找繁體、簡體寫法（沒裝轉換元件時就只找原字）。"""
    out = []
    if not opencc_available():
        return out
    for to in ("t", "s"):
        try:
            v = convert(query, to)
        except RuntimeError:
            continue
        if v != query and v not in out:
            out.append(v)
    return out


def safe_filename(name: Optional[str], ext: str) -> str:
    base = re.sub(r'[\\/:*?"<>|\r\n]+', "_", name or "").strip() or "經文解說"
    return base[:60] + ext
