// 執行：node tests/test_core.js
const assert = require("assert");
const G = require("../static/core.js");

const heart =
  "觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空，度一切苦厄。舍利子！色不異空，空不異色；色即是空，空即是色。受想行識，亦復如是。\n\n" +
  "舍利子，是諸法空相，不生不滅，不垢不淨，不增不減。";

// 按段落
assert.deepStrictEqual(G.segment(heart).length, 2);
// 沒有空行時按換行
assert.deepStrictEqual(G.segment("一行。\n二行。\n三行。"), ["一行。", "二行。", "三行。"]);
// 長段落會在句號處切開，且每段不超過上限
const parts = G.segment(heart, { maxChars: 40 });
assert.ok(parts.length >= 3);
parts.forEach((p) => assert.ok(G.len(p) <= 40, p));
// 切開後文字不遺失
assert.strictEqual(parts.join(""), G.normalize(heart).replace(/\n+/g, ""));
// 按句子
const s = G.segment(heart, { mode: "sentence", maxChars: 30 });
s.forEach((p) => assert.ok(G.len(p) <= 30, p));
assert.strictEqual(s[0], "觀自在菩薩，行深般若波羅蜜多時，照見五蘊皆空，度一切苦厄。");
// 超長且沒有句號的句子：先按逗號，再硬切
const long = "甲".repeat(25) + "，" + "乙".repeat(25);
G.segment(long, { mode: "sentence", maxChars: 20 }).forEach((p) => assert.ok(G.len(p) <= 20));
// 每行一段、分隔符號
assert.deepStrictEqual(G.segment("a\n\nb\nc", { mode: "line", maxChars: 0 }), ["a", "b", "c"]);
assert.deepStrictEqual(G.segment("一|二| 三 ", { mode: "delimiter", maxChars: 0 }), ["一", "二", "三"]);
assert.deepStrictEqual(G.segment("一##二", { mode: "delimiter", delimiter: "##" }), ["一", "二"]);
// 引號跟著句末標點
assert.deepStrictEqual(G.splitSentences("他說：「善哉！」然後走了。"), ["他說：「善哉！」", "然後走了。"]);
// 空輸入
assert.deepStrictEqual(G.segment("   \n "), []);
// Windows 換行
assert.deepStrictEqual(G.segment("一。\r\n\r\n二。"), ["一。", "二。"]);

// 提示套版
const p = G.renderPrompt("《{title}》{index}/{total}：{segment}｜前：{prev}｜後：{next}｜{unknown}", {
  title: "心經", index: 2, total: 3, segment: "色即是空", prev: "甲", next: "",
});
assert.strictEqual(p, "《心經》2/3：色即是空｜前：甲｜後：｜{unknown}");
assert.ok(G.renderPrompt("", { segment: "X", index: 1, total: 1, title: "T" }).includes("X"));

// 引用標記
assert.strictEqual(G.stripCitations("答[1]，又[2, 3]與 [4-6]。保留[註]"), "答，又與。保留[註]");

// 中文數字
assert.deepStrictEqual([1, 10, 11, 20, 21, 99, 100, 101, 110].map(G.chineseNumber),
  ["一", "十", "十一", "二十", "二十一", "九十九", "一百", "一百零一", "一百一十"]);

// 合併
const art = G.mergeArticle(
  [{ text: "色即是空", answer: "解說一[1]" }, { text: "空即是色", answer: "" }, { text: "受想行識\n亦復如是", answer: "解說三" }],
  { title: "心經講記", intro: "前言" }
);
assert.strictEqual(art,
  "# 心經講記\n\n前言\n\n## 第一段\n\n> 色即是空\n\n解說一\n\n## 第二段\n\n> 受想行識\n> 亦復如是\n\n解說三\n");
const art2 = G.mergeArticle([{ text: "色即是空色即是空色即是空色即是空色即是空", answer: "A[1]" }],
  { headingStyle: "excerpt", includeOriginal: false, stripCitations: false });
assert.strictEqual(art2, "## 色即是空色即是空色即是空色即是空…\n\nA[1]\n");
assert.strictEqual(G.mergeArticle([{ text: "x", answer: "y" }], { headingStyle: "none" }), "> x\n\ny\n");
assert.strictEqual(G.markdownToText("# T\n\n> 經\n\n**粗**"), "T\n\n經\n\n粗");

// 依卷、品、科判分段
assert.deepStrictEqual(G.headingOf("大方廣佛華嚴經卷第一"), { level: 1, text: "大方廣佛華嚴經卷第一" });
assert.strictEqual(G.headingOf("卷下").level, 1);
assert.strictEqual(G.headingOf("法會因由分第一").level, 2);
assert.strictEqual(G.headingOf("序品第一").level, 2);
assert.strictEqual(G.headingOf("乙二、發起序").level, 4);
assert.strictEqual(G.headingOf("一、總說").level, 3);
assert.strictEqual(G.headingOf("佛說此經已。"), null);
assert.strictEqual(G.headingOf("華嚴經"), null);
const lotus = "妙法蓮華經卷第一\n序品第一\n如是我聞。\n\n與大比丘眾俱。\n方便品第二\n爾時世尊。\n妙法蓮華經卷第二\n譬喻品第三\n爾時舍利弗。";
const st = G.segmentStructured(lotus, { maxChars: 300 });
assert.strictEqual(st.headings, 5);
assert.deepStrictEqual(st.segments.map((x) => x.text), ["如是我聞。", "與大比丘眾俱。", "爾時世尊。", "爾時舍利弗。"]);
assert.strictEqual(G.headingLabel(st.segments[2].heading), "妙法蓮華經卷第一 方便品第二");
assert.deepStrictEqual(G.segment(lotus, { mode: "structure" }), st.segments.map((x) => x.text));
assert.strictEqual(G.segmentStructured("一。\n\n二。").headings, 0);
const merged = G.mergeArticle(st.segments.map((x) => Object.assign({ answer: "答" }, x)), { includeOriginal: false });
assert.strictEqual(merged,
  "## 妙法蓮華經卷第一\n\n### 序品第一\n\n#### 第一段\n\n答\n\n#### 第二段\n\n答\n\n### 方便品第二\n\n#### 第一段\n\n答\n\n" +
  "## 妙法蓮華經卷第二\n\n### 譬喻品第三\n\n#### 第一段\n\n答\n");
const kp = G.segmentStructured("甲一、序分\n如是我聞。\n甲二、正宗分\n佛告須菩提。").segments;
assert.strictEqual(G.mergeArticle(kp.map((x) => Object.assign({ answer: "答" }, x)), { includeOriginal: false, headingStyle: "none" }),
  "## 甲一、序分\n\n答\n\n## 甲二、正宗分\n\n答\n");
assert.ok(G.renderPrompt("{heading}：{segment}", { heading: "卷一 序品", segment: "X" }) === "卷一 序品：X");

assert.strictEqual(G.markdownToHtml("# 題<x>\n\n## 卷一\n\n> 經一\n> 經二\n\n說**明**\n第二行"),
  "<h1>題&lt;x&gt;</h1>\n<h2>卷一</h2>\n<blockquote>經一<br>經二</blockquote>\n<p>說<strong>明</strong><br>第二行</p>");
console.log("core.js: all tests passed");
