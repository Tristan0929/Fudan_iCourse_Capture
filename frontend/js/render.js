/**
 * Markdown + KaTeX rendering pipeline.
 * Sets window.ICS.render global.
 *
 * Depends on CDN globals: marked, DOMPurify, renderMathInElement
 *
 * Pipeline: stash formulas → marked → restore formulas → DOMPurify → KaTeX
 * We stash formula delimiters before marked.parse() because characters like
 * * and _ inside $...$ LaTeX (e.g. D^*, P_n, \sum_{i=1}) would otherwise
 * be treated as markdown emphasis and break the formula structure.
 */

window.ICS = window.ICS || {};

var _FORMULA_PLACEHOLDER_PREFIX = "";
var _FORMULA_PLACEHOLDER_SUFFIX = "";

/** Replace $...$ and $$...$$ with placeholders so marked won't touch them. */
function _stashFormulas(mdText) {
  var formulas = [];
  function stash(replacement) {
    var key = _FORMULA_PLACEHOLDER_PREFIX + formulas.length + _FORMULA_PLACEHOLDER_SUFFIX;
    formulas.push(replacement);
    return key;
  }

  var text = mdText;

  // 1. Stash existing \(...\) and \[...\] (already-LaTeX, protect from double-processing)
  text = text.replace(/(\\\([\s\S]*?\\\))|(\\\[[\s\S]*?\\\])/g, function (m) {
    return stash(m);
  });

  // 2. Stash $$...$$ (must run before $ → to avoid consuming individual $ chars of $$)
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, function (_, f) {
    return stash("\\[" + f + "\\]");
  });

  // 2.5 Normalize the model's "pseudo-math" money amounts into plain text.
  //     The LLM wraps plain figures in $...$ with LaTeX {,} thousands
  //     separators — "$5{,}000$", "$500$", "$1{,}000+2{,}000=3{,}000$".
  //     Because step 3's currency-aware rule (correctly) refuses to open math
  //     on $<digit>, these would otherwise leak verbatim as "$5{,}000$" with
  //     the braces showing. Content here is purely numeric/operator (no
  //     letters, no CJK), so it can never span real prose — turn it into clean
  //     "$5,000". Plain text reads better than KaTeX inside Chinese sentences
  //     and matches how amounts are written elsewhere. Real inline math
  //     ($x+y$, $a_1$) starts with a non-digit and is untouched.
  text = text.replace(/\$(\d(?:[\d.,+\-=\s]|\{,\})*?)\$/g, function (_, inner) {
    return "$" + inner.replace(/\{,\}/g, ",");
  });

  // 3. Stash $...$ inline math — CURRENCY-AWARE. The model is told to write
  //    inline math as $...$, but finance/econ notes also use $ for money
  //    (US$25 billion, $43.5 billion). A naive $...$ pairs a currency $ with a
  //    later math/currency $, swallowing whole paragraphs into KaTeX and
  //    cascade-breaking every $ after it. Pandoc-style rule: a $ opens only when
  //    the next char is neither whitespace nor a digit (so $25 / $3 can't open),
  //    closes only when the prev char isn't whitespace and the next isn't a
  //    digit, and the span stays on one line.
  text = text.replace(/\$(?![\s\d])((?:[^$\n])*?[^\s$])\$(?!\d)/g, function (_, f) {
    return stash("\\(" + f + "\\)");
  });

  return { text: text, formulas: formulas };
}

/** Restore stashed formulas in the HTML output after marked.parse(). */
function _restoreFormulas(html, formulas) {
  for (var i = 0; i < formulas.length; i++) {
    html = html.split(_FORMULA_PLACEHOLDER_PREFIX + i + _FORMULA_PLACEHOLDER_SUFFIX).join(formulas[i]);
  }
  return html;
}

function _normalizeMarkdown(mdText) {
  if (!mdText) return "";
  var s = String(mdText).replace(/\r\n?/g, "\n").trim();
  // 去掉外层误包的 ```markdown ... ``` 代码块
  s = s.replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i, "$1");
  // 暂存代码块，避免误改代码里的 # 注释
  var blocks = [];
  s = s.replace(/```[\s\S]*?```/g, function (m) {
    blocks.push(m);
    return "@@CODE_BLOCK_" + (blocks.length - 1) + "@@";
  });
  // 修复标题行：去行首缩进/零宽字符/误转义 \#，统一把全角空格或漏空格规范为单个半角空格
  s = s.replace(/^[ \t\u3000\u200b\ufeff]*\\?(#{1,6})[ \t\u3000]*([^\n#])/gm, "$1 $2");
  // 标题前若紧贴正文，自动补一个空行
  s = s.replace(/([^\n])\n(#{1,6} )/g, "$1\n\n$2");
  // 引用块：行首 `>紧贴正文`（或全角＞）补一个半角空格——CommonMark 需要 "> 文"，
  // 否则整行当普通文本，引用不生效。保留原有缩进；已空格 / 嵌套 >> 不动。
  s = s.replace(/^([ \t]*)[>＞][ \t　]*(?=[^\s>])/gm, "$1> ");
  // 还原代码块
  s = s.replace(/@@CODE_BLOCK_(\d+)@@/g, function (_, i) { return blocks[Number(i)]; });
  return s;
}

// CommonMark emphasis requires the ** / * delimiters to "flank" by whitespace /
// punctuation rules that routinely FAIL in Chinese: `**词（注）**后文` leaves the
// ** literal because the closing ** sits between a fullwidth ）and a Han char
// (the closing delimiter is not "right-flanking"). marked follows CommonMark, so
// the on-screen view AND the PDF (same renderer) show raw **. Obsidian relaxes
// this, which is why the copied Markdown reads fine there. We convert emphasis to
// HTML ourselves with a CJK-lenient rule. Runs AFTER formulas + inline code are
// stashed, so * inside math or `code` is never touched.
function _fixCjkEmphasis(text) {
  var codes = [];
  // Protect inline code spans (`...`, ``...``) from emphasis conversion.
  text = text.replace(/(`+)(?:[^`]|(?!\1)`)*?\1/g, function (m) {
    codes.push(m); return "\u0000C" + (codes.length - 1) + "\u0000";
  });
  // ***bold italic*** (do first so the ** / * passes below don't split it).
  text = text.replace(/\*\*\*(?!\s)([\s\S]*?[^\s])\*\*\*/g, "<strong><em>$1</em></strong>");
  // **bold** — nearest pair, content may not start/end with whitespace.
  text = text.replace(/\*\*(?!\s)((?:(?!\*\*)[\s\S])*?[^\s])\*\*/g, "<strong>$1</strong>");
  // *italic* — leftover single * only; `(?!\s)` + ending `[^\s]` skips list
  // bullets (`* x`) and spaced multiplication (`a * b`); `(?!\*)` avoids **.
  text = text.replace(/\*(?!\s)((?:(?!\*)[\s\S])*?[^\s])\*(?!\*)/g, "<em>$1</em>");
  text = text.replace(/\u0000C(\d+)\u0000/g, function (_, i) { return codes[Number(i)]; });
  return text;
}

function _renderMarkdown(mdText, parser = marked) {
  if (!mdText) return "";
  mdText = _normalizeMarkdown(mdText);
  var stashed = _stashFormulas(mdText);
  // Repair CJK-adjacent emphasis AFTER math is stashed (so * inside formulas is
  // untouched) and BEFORE marked, so bold/italic render in the page and PDF.
  var repaired = _fixCjkEmphasis(stashed.text);
  var rawHtml = parser.parse(repaired, { breaks: true });
  var restored = _restoreFormulas(rawHtml, stashed.formulas);
  return DOMPurify.sanitize(restored);
}

const _citationSyntax = {
  name: "lectureCitation",
  level: "inline",
  start(src) { return src.indexOf("[[cite:"); },
  tokenizer(src) {
    const match = /^\[\[cite:([^\s[\]]+?):(summary|transcript|ocr)\]\]/.exec(src);
    if (match) return { type: "lectureCitation", raw: match[0], id: match[1], mode: match[2] };
  },
};

let _citationReader;

function _citationNumber(numbers, key) {
  if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
  return numbers.get(key);
}

function _indexCitations(text, numbers) {
  if (!text.includes("[[cite:")) return;
  _citationReader ??= new marked.Marked({ extensions: [_citationSyntax] });
  _citationReader.walkTokens(_citationReader.lexer(_stashFormulas(text).text), token => {
    if (token.type === _citationSyntax.name) _citationNumber(numbers, JSON.stringify([token.id, token.mode]));
  });
}

function _renderAnswer(text, findSource, numbers) {
  if (!text.includes("[[cite:")) return _renderMarkdown(text);
  const visibleNumbers = new Map(numbers);
  const rendered = new Map();
  const parser = new marked.Marked({ extensions: [{
    ..._citationSyntax,
    renderer({ id, mode }) {
      const key = JSON.stringify([id, mode]);
      if (rendered.has(key)) return rendered.get(key);
      const number = _citationNumber(visibleNumbers, key);
      const source = findSource(id);
      const mark = document.createElement(source ? "button" : "span");
      mark.className = "agent-citation";
      mark.textContent = number <= 20 ? String.fromCodePoint(0x245f + number) : "(" + number + ")";
      if (source) {
        mark.type = "button";
        mark.dataset.lectureId = id;
        mark.dataset.mode = mode;
        mark.title = [source.course_title, source.teacher || "教师未标注", source.lecture_title].join(" · ");
        mark.setAttribute("aria-label", "引用 " + number + "：" + mark.title);
      } else {
        mark.title = "本地资料中找不到该课次";
      }
      const html = mark.outerHTML;
      rendered.set(key, html);
      return html;
    },
  }] });
  return _renderMarkdown(text, parser);
}

function _activateKaTeX(element) {
  if (typeof renderMathInElement !== "function") return;
  renderMathInElement(element, {
    delimiters: [
      { left: "$$", right: "$$", display: true },
      { left: "\\[", right: "\\]", display: true },
      { left: "\\(", right: "\\)", display: false },
      // NOTE: $...$ intentionally omitted from KaTeX — converted to \(...\) in _stashFormulas
    ],
    throwOnError: false,
  });
}

function _plainSnippet(mdText, maxLen) {
  maxLen = maxLen || 100;
  if (!mdText) return "";
  var text = mdText
    .replace(/\$\$.+?\$\$/gs, "...")
    .replace(/\\\[.+?\\\]/gs, "...")
    .replace(/\$[^$]+?\$/g, "...")
    .replace(/\\\(.+?\\\)/g, "...")
    .replace(/#{1,6}\s+/g, "")
    .replace(/\*{1,3}(.+?)\*{1,3}/g, "$1")
    .replace(/`{1,3}[^`]*`{1,3}/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[|:\-]+/g, " ")
    .replace(/\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > maxLen ? text.slice(0, maxLen) + "..." : text;
}

window.ICS.render = {
  renderMarkdown: _renderMarkdown,
  renderAnswer: _renderAnswer,
  indexCitations: _indexCitations,
  activateKaTeX: _activateKaTeX,
  plainSnippet: _plainSnippet,
};
