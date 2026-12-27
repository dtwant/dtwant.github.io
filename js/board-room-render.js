/* BOARD ROOM 共通レンダラ (黒板・会話共用): Markdown + LaTeX
   構成: markdown-it (html: false, breaks: true) + KaTeX (trust: false, maxExpand/maxSize 有限)。
   同梱: /js/vendor/markdown-it.min.js, /js/vendor/katex.min.js, /css/vendor/katex.min.css + fonts。
   方針:
   - コード (フェンス/スパン) と数式は Markdown 処理の前にトークン化して退避し、コード内は変換しない。
   - 数式: $...$ / $$...$$ / \(...\) / \[...\]。KaTeX で描けなかった式は原文のまま出す。
   - 画像は読み込まない (alt テキストのみ)。リンクは検証済みの安全なものだけ (markdown-it 標準検証 + noopener)。
   - 外部送信なし。保存原文は変更しない (描画時のみ変換)。 */
(function () {
  'use strict';

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  var md = null;
  if (window.markdownit) {
    md = window.markdownit({ html: false, breaks: true, linkify: false });
    md.renderer.rules.image = function (tokens, idx) {
      return '<span class="br-md-imgalt">[画像: ' + escapeHtml(tokens[idx].content || '') + ']</span>';
    };
    var defaultLinkOpen = md.renderer.rules.link_open ||
      function (tokens, idx, options, env, self) { return self.renderToken(tokens, idx, options); };
    md.renderer.rules.link_open = function (tokens, idx, options, env, self) {
      tokens[idx].attrSet('target', '_blank');
      tokens[idx].attrSet('rel', 'noopener noreferrer');
      return defaultLinkOpen(tokens, idx, options, env, self);
    };
  }

  function renderMath(tex, display) {
    if (!window.katex) return null;
    try {
      return window.katex.renderToString(tex, {
        displayMode: display,
        trust: false,
        throwOnError: true,
        strict: 'ignore',
        maxSize: 10,
        maxExpand: 200
      });
    } catch (e) {
      return null;
    }
  }

  var TOKEN = '\u0001';
  var TOKEN_END = '\u0002';

  /* コードと数式を退避し、プレースホルダへ置換する */
  function extract(text) {
    var store = [];
    function push(item) {
      store.push(item);
      return TOKEN + (store.length - 1) + TOKEN_END;
    }
    var out = '';
    var i = 0;
    var n = text.length;
    var lineStart = true;
    while (i < n) {
      // フェンスコード (行頭)
      if (lineStart) {
        var fm = /^( {0,3})(`{3,}|~{3,})[^\n]*\n/.exec(text.slice(i));
        if (fm) {
          var fence = fm[2];
          var ch = fence.charAt(0);
          var rest = text.slice(i + fm[0].length);
          var closeRe = new RegExp('^ {0,3}' + (ch === '`' ? '`' : '~') + '{' + fence.length + ',}[ \\t]*$', 'm');
          var cm = closeRe.exec(rest);
          var codeText, consumed;
          if (cm) {
            codeText = rest.slice(0, cm.index);
            consumed = fm[0].length + cm.index + cm[0].length;
          } else {
            codeText = rest;
            consumed = fm[0].length + rest.length;
          }
          out += '\n' + push({ kind: 'code', text: codeText.replace(/\n$/, '') }) + '\n';
          i += consumed;
          lineStart = true;
          continue;
        }
      }
      var c = text.charAt(i);
      // インラインコード (バッククォートの連なりで囲む)
      if (c === '`') {
        var run = /^`+/.exec(text.slice(i))[0];
        var closeIdx = text.indexOf(run, i + run.length);
        if (closeIdx !== -1) {
          var codeIn = text.slice(i + run.length, closeIdx);
          out += push({ kind: 'inlinecode', text: codeIn });
          i = closeIdx + run.length;
          lineStart = false;
          continue;
        }
      }
      // 表示数式 $$...$$ / \[...\]
      if (c === '$' && text.charAt(i + 1) === '$') {
        var endD = text.indexOf('$$', i + 2);
        if (endD !== -1 && endD > i + 2) {
          out += '\n' + push({ kind: 'math', tex: text.slice(i + 2, endD), display: true, raw: text.slice(i, endD + 2) }) + '\n';
          i = endD + 2;
          lineStart = false;
          continue;
        }
      }
      if (c === '\\' && text.charAt(i + 1) === '[') {
        var endB = text.indexOf('\\]', i + 2);
        if (endB !== -1 && endB > i + 2) {
          out += '\n' + push({ kind: 'math', tex: text.slice(i + 2, endB), display: true, raw: text.slice(i, endB + 2) }) + '\n';
          i = endB + 2;
          lineStart = false;
          continue;
        }
      }
      // インライン数式 \(...\) / $...$
      if (c === '\\' && text.charAt(i + 1) === '(') {
        var endP = text.indexOf('\\)', i + 2);
        if (endP !== -1 && endP > i + 2) {
          out += push({ kind: 'math', tex: text.slice(i + 2, endP), display: false, raw: text.slice(i, endP + 2) });
          i = endP + 2;
          lineStart = false;
          continue;
        }
      }
      if (c === '$' && text.charAt(i - 1) !== '\\') {
        var next = text.charAt(i + 1);
        if (next && !/\s/.test(next) && !/[0-9]/.test(next)) {
          var j = i + 1;
          var endI = -1;
          while (j < n && text.charAt(j) !== '\n') {
            if (text.charAt(j) === '$' && text.charAt(j - 1) !== '\\' && !/\s/.test(text.charAt(j - 1))) {
              endI = j;
              break;
            }
            j += 1;
          }
          if (endI > i + 1) {
            out += push({ kind: 'math', tex: text.slice(i + 1, endI), display: false, raw: text.slice(i, endI + 1) });
            i = endI + 1;
            lineStart = false;
            continue;
          }
        }
      }
      out += c;
      lineStart = c === '\n';
      i += 1;
    }
    return { text: out, store: store };
  }

  function tokenHtml(item) {
    if (item.kind === 'code') {
      return '<pre class="br-md-pre"><code>' + escapeHtml(item.text) + '</code></pre>';
    }
    if (item.kind === 'inlinecode') {
      return '<code class="br-md-code">' + escapeHtml(item.text) + '</code>';
    }
    var rendered = renderMath(item.tex, item.display);
    if (rendered === null) return escapeHtml(item.raw);
    return rendered;
  }

  function render(text) {
    var src = String(text == null ? '' : text).replace(/[\u0001\u0002]/g, '');
    if (!md) {
      return escapeHtml(src).replace(/\n/g, '<br>');
    }
    var ex = extract(src);
    var html = md.render(ex.text);
    // 表は専用の横スクロール枠で包む
    html = html.replace(/<table>/g, '<div class="br-md-xscroll"><table>')
               .replace(/<\/table>/g, '</table></div>');
    // ブロック級トークン (段落まるごと) を先に戻し、残りをインラインで戻す
    html = html.replace(/<p>\u0001(\d+)\u0002<\/p>/g, function (_, idx) {
      return tokenHtml(ex.store[Number(idx)]);
    });
    html = html.replace(/\u0001(\d+)\u0002/g, function (_, idx) {
      return tokenHtml(ex.store[Number(idx)]);
    });
    return html;
  }

  window.BRRender = { render: render, available: !!md };
})();
