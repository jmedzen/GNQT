/* GNQT 核心邏輯：分段、提示套版、合併成文章。
 * 純函式，不碰 DOM；瀏覽器裡掛在 window.GNQT，Node 裡用 require() 測試。 */
(function (root) {
  "use strict";

  // 句末標點（中文、英文），後面可接引號或括號
  var SENTENCE_RE = /[^。！？；!?;\n]+(?:[。！？；!?;]+[」』”’）)】]*|$)|[。！？；!?;]+[」』”’）)】]*/g;
  var COMMA_RE = /[^，、,：:]+(?:[，、,：:]+|$)/g;

  function len(s) {
    return Array.from(s).length;
  }

  function normalize(text) {
    return String(text || "")
      .replace(/\r\n?/g, "\n")
      .replace(/　+$/gm, "")
      .replace(/[ \t]+$/gm, "")
      .trim();
  }

  function splitParagraphs(text) {
    text = normalize(text);
    if (!text) return [];
    var parts = /\n\s*\n/.test(text) ? text.split(/\n\s*\n+/) : text.split(/\n/);
    return parts.map(function (p) { return p.trim(); }).filter(Boolean);
  }

  function splitLines(text) {
    return normalize(text).split("\n").map(function (l) { return l.trim(); }).filter(Boolean);
  }

  function splitSentences(text) {
    var out = [];
    String(text || "").split("\n").forEach(function (line) {
      line = line.trim();
      if (!line) return;
      var m = line.match(SENTENCE_RE) || [line];
      m.forEach(function (s) {
        s = s.trim();
        if (!s) return;
        // 單獨的標點併回上一句
        if (/^[。！？；!?;」』”’）)】]+$/.test(s) && out.length) out[out.length - 1] += s;
        else out.push(s);
      });
    });
    return out;
  }

  // 太長的單句：先按逗號切，再不行就硬切
  function splitLong(sentence, maxChars) {
    if (len(sentence) <= maxChars) return [sentence];
    var pieces = sentence.match(COMMA_RE) || [sentence];
    var out = pack(pieces, maxChars, "");
    var res = [];
    out.forEach(function (p) {
      if (len(p) <= maxChars) { res.push(p); return; }
      var chars = Array.from(p);
      for (var i = 0; i < chars.length; i += maxChars) res.push(chars.slice(i, i + maxChars).join(""));
    });
    return res;
  }

  // 依序把小片段裝進不超過 maxChars 的段落
  function pack(pieces, maxChars, joiner) {
    var out = [];
    var cur = "";
    pieces.forEach(function (p) {
      if (!cur) { cur = p; return; }
      if (len(cur) + len(joiner) + len(p) <= maxChars) cur += joiner + p;
      else { out.push(cur); cur = p; }
    });
    if (cur) out.push(cur);
    return out;
  }

  function packSentences(text, maxChars) {
    var sentences = [];
    splitSentences(text).forEach(function (s) {
      sentences = sentences.concat(splitLong(s, maxChars));
    });
    return pack(sentences, maxChars, "");
  }

  /**
   * 分段。
   * opts.mode:
   *   "paragraph"（預設）按空行分段；沒有空行時按換行。超過 maxChars 的段落再按句子切開。
   *   "sentence"  不管換行，按句子湊成每段約 maxChars 字。
   *   "line"      每一行一段。
   *   "delimiter" 按自訂分隔符號（opts.delimiter，預設 "|"）切開。
   * opts.maxChars: 每段字數上限（預設 300，0 表示不限）。
   */
  function segment(text, opts) {
    opts = opts || {};
    var mode = opts.mode || "paragraph";
    var maxChars = opts.maxChars === undefined ? 300 : Number(opts.maxChars) || 0;
    var base;
    if (mode === "structure") {
      return segmentStructured(text, opts).segments.map(function (s) { return s.text; });
    }
    if (mode === "sentence") {
      if (!maxChars) return splitSentences(normalize(text));
      return packSentences(normalize(text).replace(/\n+/g, ""), maxChars);
    }
    if (mode === "line") base = splitLines(text);
    else if (mode === "delimiter") {
      var d = opts.delimiter || "|";
      base = normalize(text).split(d).map(function (s) { return s.trim(); }).filter(Boolean);
    } else base = splitParagraphs(text);

    if (!maxChars) return base;
    var out = [];
    base.forEach(function (p) {
      if (len(p) <= maxChars) out.push(p);
      else out = out.concat(packSentences(p, maxChars));
    });
    return out;
  }

  // ------------------------------------------------ 依卷、品、科判分段
  var NUM = "[一二三四五六七八九十百千〇零兩0-9０-９]+";
  var STEMS = "甲乙丙丁戊己庚辛壬癸";
  var HEADING_RULES = [
    // 卷：大方廣佛華嚴經卷第一、卷上、第三卷
    { level: 1, re: new RegExp("(^|[^\\s])?卷(第)?" + NUM + "(之[上中下])?$") },
    { level: 1, re: new RegExp("^第" + NUM + "卷") },
    { level: 1, re: /卷[上中下]$/ },
    // 品、分、章：序品第一、法會因由分第一、第二品、正宗分、第一章
    { level: 2, re: new RegExp("[品分會]第" + NUM + "$") },
    { level: 2, re: new RegExp("^第" + NUM + "[品分會章篇節]") },
    { level: 2, re: /^(序分|正宗分|流通分|證信序|發起序)$/ },
  ];
  // 科判：甲一、乙二．丙三 依天干分層；「一、」這種當第三層
  var KEPAN_RE = new RegExp("^([" + STEMS + "])" + NUM + "[、．.:：\\s]");
  var LIST_RE = new RegExp("^" + NUM + "[、．]");

  /** 判斷一行是不是標題；是的話回傳 {level, text}。 */
  function headingOf(line) {
    var t = String(line || "").trim();
    if (!t || len(t) > 30 || /[。！？；!?;]/.test(t)) return null;
    for (var i = 0; i < HEADING_RULES.length; i++) {
      if (HEADING_RULES[i].re.test(t)) return { level: HEADING_RULES[i].level, text: t };
    }
    var m = t.match(KEPAN_RE);
    if (m) return { level: Math.min(6, 3 + STEMS.indexOf(m[1])), text: t };
    if (LIST_RE.test(t) && len(t) <= 12) return { level: 3, text: t };
    return null;
  }

  /**
   * 依卷、品、科判分段：標題行本身不送出，底下的經文再按段落切（每段不超過 maxChars）。
   * 回傳 {segments: [{text, heading: [{level, text}]}], headings: 找到幾個標題}。
   * 一個標題也沒找到時，等於按段落切，heading 是空的。
   */
  function segmentStructured(text, opts) {
    opts = opts || {};
    var lines = normalize(text).split("\n");
    var stack = {};
    var count = 0;
    var body = [];
    var out = [];
    function path() {
      return Object.keys(stack).map(Number).sort(function (a, b) { return a - b; })
        .map(function (lv) { return { level: lv, text: stack[lv] }; });
    }
    function flush() {
      var t = body.join("\n").trim();
      body = [];
      if (!t) return;
      var h = path();
      segment(t, { mode: "paragraph", maxChars: opts.maxChars }).forEach(function (p) {
        out.push({ text: p, heading: h });
      });
    }
    lines.forEach(function (line) {
      var h = headingOf(line);
      if (!h) { body.push(line); return; }
      flush();
      count += 1;
      Object.keys(stack).forEach(function (lv) { if (Number(lv) >= h.level) delete stack[lv]; });
      stack[h.level] = h.text;
    });
    flush();
    return { segments: out, headings: count };
  }

  function headingLabel(heading) {
    return (heading || []).map(function (h) { return h.text; }).join(" ");
  }

  var DEFAULT_PROMPT =
    "以下是《{title}》第 {index}／{total} 段經文：\n\n{segment}\n\n" +
    "請根據這本筆記本裡的資料來源，為這段經文：\n" +
    "1. 先用白話文解釋文意；\n" +
    "2. 再說明其中重要的名相與義理；\n" +
    "3. 如有可以對照的經論或祖師開示，請一併指出。\n" +
    "請用繁體中文回答，直接寫正文，不要加開場白。";

  var CHINESE_NUM = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
  function chineseNumber(n) {
    n = Number(n);
    if (n < 10) return CHINESE_NUM[n];
    if (n < 20) return "十" + (n % 10 ? CHINESE_NUM[n % 10] : "");
    if (n < 100) return CHINESE_NUM[Math.floor(n / 10)] + "十" + (n % 10 ? CHINESE_NUM[n % 10] : "");
    if (n < 1000) {
      var rest = n % 100;
      var head = CHINESE_NUM[Math.floor(n / 100)] + "百";
      if (!rest) return head;
      if (rest < 10) return head + "零" + CHINESE_NUM[rest];
      if (rest < 20) return head + "一" + chineseNumber(rest);
      return head + chineseNumber(rest);
    }
    return String(n);
  }

  /** 把 {segment} {index} {total} {title} {prev} {next} {heading} 換成實際內容。 */
  function renderPrompt(template, vars) {
    return String(template || DEFAULT_PROMPT).replace(/\{(segment|index|total|title|prev|next|heading)\}/g, function (_, k) {
      var v = vars[k];
      return v === undefined || v === null ? "" : String(v);
    });
  }

  /** 移除 Gemini Notebook 回答裡的引用標記，例如 [1]、[2, 3]、[4-6]。 */
  function stripCitations(text) {
    return String(text || "")
      .replace(/\s?\[\d+(?:\s*[-–,，、]\s*\d+)*\]/g, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/ {2,}/g, " ");
  }

  function firstWords(s, n) {
    var oneLine = String(s).replace(/\s+/g, "");
    var chars = Array.from(oneLine);
    return chars.length > n ? chars.slice(0, n).join("") + "…" : oneLine;
  }

  /**
   * 合併成 Markdown 文章。
   * segments: [{text, answer, heading}]；有 heading（卷、品、科判）時，換章就加章節標題，段號在每章重新算。
   * opts: { title, intro, headingStyle: "number"|"excerpt"|"none",
   *         includeOriginal: bool, stripCitations: bool, skipEmpty: bool }
   */
  function mergeArticle(segments, opts) {
    opts = opts || {};
    var lines = [];
    if (opts.title) lines.push("# " + opts.title, "");
    if (opts.intro && opts.intro.trim()) lines.push(opts.intro.trim(), "");
    var n = 0;
    var prev = [];
    // 文中實際用到的標題層級壓成連續的 ##、###…（例如只有科判時從 ## 開始）
    var used = {};
    (segments || []).forEach(function (seg) {
      (Array.isArray(seg.heading) ? seg.heading : []).forEach(function (h) { used[h.level] = true; });
    });
    var rank = {};
    Object.keys(used).map(Number).sort(function (a, b) { return a - b; })
      .forEach(function (lv, k) { rank[lv] = k + 1; });
    (segments || []).forEach(function (seg) {
      var answer = String(seg.answer || "").trim();
      if (!answer && opts.skipEmpty !== false) return;
      var path = Array.isArray(seg.heading) ? seg.heading : [];
      var i = 0;
      while (i < path.length && i < prev.length && path[i].level === prev[i].level && path[i].text === prev[i].text) i++;
      if (i < path.length || path.length !== prev.length) {
        for (var j = i; j < path.length; j++) {
          lines.push(new Array(Math.min(6, rank[path[j].level] + 1) + 1).join("#") + " " + path[j].text, "");
        }
        n = 0;
      }
      prev = path;
      n += 1;
      var deepest = path.length ? rank[path[path.length - 1].level] : 0;
      var mark = new Array(Math.min(6, deepest + 2) + 1).join("#");
      var style = opts.headingStyle || "number";
      if (style === "number") lines.push(mark + " 第" + chineseNumber(n) + "段", "");
      else if (style === "excerpt") lines.push(mark + " " + firstWords(seg.text, 16), "");
      if (opts.includeOriginal !== false && seg.text) {
        String(seg.text).trim().split("\n").forEach(function (l) { lines.push("> " + l); });
        lines.push("");
      }
      if (opts.stripCitations !== false) answer = stripCitations(answer).trim();
      if (answer) lines.push(answer, "");
    });
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  /** 把 Markdown 轉成純文字（給 .txt 下載）。 */
  function markdownToText(md) {
    return String(md)
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/^>\s?/gm, "")
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/\*(.+?)\*/g, "$1");
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function inlineHtml(s) {
    return escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\*(.+?)\*/g, "<em>$1</em>");
  }

  /** 把合併出來的 Markdown 轉成 HTML（給列印、存成 PDF）。只處理標題、引文、段落、粗體。 */
  function markdownToHtml(md) {
    var out = [];
    String(md || "").replace(/\r\n?/g, "\n").split(/\n{2,}/).forEach(function (block) {
      block = block.replace(/^\n+|\n+$/g, "");
      if (!block.trim()) return;
      var h = block.match(/^(#{1,6})\s+([^\n]*)$/);
      if (h) { out.push("<h" + h[1].length + ">" + inlineHtml(h[2].trim()) + "</h" + h[1].length + ">"); return; }
      var lines = block.split("\n");
      if (lines.every(function (l) { return /^>/.test(l); })) {
        out.push("<blockquote>" + lines.map(function (l) { return inlineHtml(l.replace(/^>\s?/, "")); }).join("<br>") +
          "</blockquote>");
        return;
      }
      out.push("<p>" + lines.map(inlineHtml).join("<br>") + "</p>");
    });
    return out.join("\n");
  }

  var api = {
    escapeHtml: escapeHtml,
    markdownToHtml: markdownToHtml,
    len: len,
    normalize: normalize,
    splitParagraphs: splitParagraphs,
    splitLines: splitLines,
    splitSentences: splitSentences,
    segment: segment,
    segmentStructured: segmentStructured,
    headingOf: headingOf,
    headingLabel: headingLabel,
    DEFAULT_PROMPT: DEFAULT_PROMPT,
    renderPrompt: renderPrompt,
    stripCitations: stripCitations,
    chineseNumber: chineseNumber,
    mergeArticle: mergeArticle,
    markdownToText: markdownToText,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.GNQT = api;
})(typeof window !== "undefined" ? window : this);
