/* ============================================================================
 * _pyrun.js —— 给页面里已有的 Python 代码块加「▶ 运行 / ✎ 编辑」能力
 * ----------------------------------------------------------------------------
 * 由 _serve.py 在 HTML 响应末尾以 <script src="/_pyrun.js" defer> 注入，
 * 不改动磁盘上的任何 .html 文件。
 *
 * 工作流程：
 *   1. 扫描页面里所有 <pre>（含页面 JS 后来动态生成的，靠 MutationObserver 兜住）
 *   2. 用 classify() 判断这段代码是不是 Python；是才加按钮，避免在 shell/JSON/
 *      目录树/C++ 块上放一个点了就报错的按钮
 *   3. 点「运行」才第一次去加载 Pyodide（13MB wasm），加载后所有块共用同一个实例，
 *      共享同一份全局命名空间 —— 所以第 1 块里 def 的函数，第 3 块能直接调用
 *
 * 为什么编辑用 textarea 而不是把 <pre> 设成 contenteditable：
 *   这些页面里有的代码块带语法高亮（<span class="line"> 层层嵌套），
 *   contenteditable 编辑这种结构会插进 <div>/<br>，取回来时换行会乱。
 *   textarea 的 value 天生是纯文本，换行绝对可靠。
 * ==========================================================================*/
(function () {
  'use strict';

  if (window.__pyrunInstalled) return;      // 防止被重复注入两次
  window.__pyrunInstalled = true;

  var PYODIDE_DIR = new URL('_pyodide/', document.currentScript ? document.currentScript.src : location.href).href;           // 运行时目录（相对站点根目录）
  var pyodideReady = null;                  // Promise，缓存加载过程
  var pyodideObj = null;

  /* ──────────────────────────────────────────────────────────────
   * 一、判断「这段代码是不是 Python」
   * ────────────────────────────────────────────────────────────── */

  // 命中任一条就一票否决：明显是别的东西，加了按钮只会误导
  var HARD_NO = [
    /#include\s*[<"]/,              // C/C++ 头文件
    /\bint\s+main\s*\(/,            // C/C++
    /\bpublic\s+static\s+void\s+main\b/, // Java
    /<!DOCTYPE|<html|<div|<span/i,  // HTML 片段
    /^\s*(\$|PS [A-Z]:\\|C:\\>)/m,  // shell 提示符
    /[├└]──/,                       // 目录树
    /^\s*(npm|npx|yarn|pnpm|git|cd|ls|dir|curl|wget|ffmpeg|node)\s+\S/m, // 命令行
    /^\s*pip\s+install\s+-r\s/m,    // requirements 安装命令
    /^\s*[\w.-]+==[\d.]+$/m,        // requirements.txt 内容
    /^\s*[{[][\s\S]*[}\]]\s*$/         // 整块就是一坨 JSON（首字符 { 或 [，末尾闭合）
                                       // ★ 不能写成 /^\s*[{[][\s\S]*"[^"]+"\s*:/m ——
                                       //   那样只要中间某行以 { 开头、后面出现过 "key": 就会
                                       //   把整份 Python 源码误杀（实测踩过）
  ];

  // 命中越多越像 Python
  // 强信号：一条就 +2，单独出现基本就能定性（比如整段只有 import re）
  var STRONG = [
    /^\s*def\s+\w+\s*\(/m,
    /^\s*class\s+\w+\s*[:(]/m,
    /^\s*import\s+[\w.]+/m,
    /^\s*from\s+[\w.]+\s+import\s/m,
    /\bprint\s*\(/,
    /^\s*if\s+__name__\s*==/m,
    /^\s*@[\w.]+/m,                                  // 装饰器
    /^\s*[rbuRBU]?("""|''')/m,                       // 文档字符串开头
    /\b(range|len|enumerate|zip|sorted|isinstance|open|input)\s*\(/,
    /^\s*with\s+[^\n]+\bas\b/m
  ];

  // 弱信号：一条 +1，通常要凑够两条
  var MEDIUM = [
    /\b(None|True|False)\b/,
    /\blambda\b/,
    /\bself\./,
    /^\s*#/m,                                        // 注释行（shell 已在 HARD_NO 里挡掉）
    /^\s*\w+\s*=\s*[^=]/m,                           // 赋值（排除 == 比较）
    /\[[^\]\n]*\bfor\b[^\]\n]*\bin\b[^\]\n]*\]/,      // 推导式
    /^\s*(if|elif|else|for|while|try|except|finally|with|return|raise|assert|yield)\b[^\n]*:\s*$/m,
    /\b(except|raise|assert|yield|elif)\b/,
    /[\[{]\s*['"]/,                                  // 字符串列表/字典字面量
    /\.(append|split|join|strip|format|keys|items)\(/
  ];

  // 反向信号：一条 -3，基本能判定不是 Python
  var NEG = [
    /;\s*$/m,                       // C/C++/JS 每行分号收尾
    /=>/,                           // 箭头函数（但不排除 Python 的 -> 注解）
    /\bfunction\s*\(/,
    /\$\{/,                         // JS 模板占位符（没渲染的模板也算）
    /#include|std::|printf|cout\s*<</,
    /console\.log/,
    /^\s*import\s+[^\n]*\bfrom\s+['"]/m   // JS 的 import x from 'y'
  ];

  /**
   * 伪代码惩罚：像「if 条件:」下面缩进着纯中文说明的块，是语法示意图而不是可执行代码。
   * 判据：缩进行里含中文、且不含任何 ASCII 代码符号的，累计 >= 2 行 → -3。
   * 注意只认 ASCII 的 ()[]{}'",.;:，全角（）不算 —— 正是这个区别把
   * 「f.write("买牛奶")」和「条件为真时执行（缩进）」分开了。
   */
  function pseudoPenalty(t) {
    var n = 0;
    var lines = t.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      if (!/^[ \t]+\S/.test(L)) continue;             // 只看有缩进的行
      if (!/[\u4e00-\u9fff]/.test(L)) continue;       // 含中文
      if (/[=()\[\]{}'".,;:]/.test(L)) continue;      // 但有代码符号 → 仍算代码
      n++;
    }
    return n >= 2 ? -3 : 0;
  }

  function classify(text) {
    var t = (text || '').replace(/\u00a0/g, ' ');
    if (!t.trim()) return false;
    if (t.length > 8000) return false;             // 太长的不给跑，避免卡住页面

    for (var i = 0; i < HARD_NO.length; i++) {
      if (HARD_NO[i].test(t)) return false;
    }

    var score = 0, j;
    for (j = 0; j < STRONG.length; j++) if (STRONG[j].test(t)) score += 2;
    for (j = 0; j < MEDIUM.length; j++) if (MEDIUM[j].test(t)) score += 1;
    for (j = 0; j < NEG.length; j++) if (NEG[j].test(t)) score -= 3;

    // 花括号比缩进语法多得多 → 大概率不是 Python（C++/JS/CSS 常见）
    var braces = (t.match(/[{}]/g) || []).length;
    var colons = (t.match(/:\s*$/gm) || []).length;
    if (braces > colons * 2 + 2) score -= 2;

    score += pseudoPenalty(t);

    return score >= 2;
  }

  /* ──────────────────────────────────────────────────────────────
   * 二、注入样式（用 currentColor / 半透明灰，明暗主题都能看）
   * ────────────────────────────────────────────────────────────── */

  var CSS = [
    '.pyrun-bar{display:flex;align-items:center;gap:8px;margin:12px 0 6px;',
    'font:12px/1.4 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:inherit;opacity:.9}',
    '.pyrun-btn{cursor:pointer;border:1px solid rgba(127,127,127,.55);background:transparent;',
    'border-radius:6px;padding:3px 11px;font-size:12px;font-family:inherit;color:inherit;',
    'opacity:.8;transition:all .15s;line-height:1.5}',
    '.pyrun-btn:hover{opacity:1;background:rgba(127,127,127,.14)}',
    '.pyrun-btn:disabled{opacity:.45;cursor:progress}',
    '.pyrun-run{border-color:#3fb950;color:#3fb950;opacity:.95;font-weight:600}',
    '.pyrun-run:hover{background:rgba(63,185,80,.14)}',
    '.pyrun-tip{opacity:.45;font-size:11.5px}',
    '.pyrun-edit-area{display:block;width:100%;box-sizing:border-box;resize:vertical;',
    'border-radius:8px;border:1px solid rgba(127,127,127,.5);outline:none;tab-size:4}',
    '.pyrun-edit-area:focus{border-color:#4d6bfe;box-shadow:0 0 0 2px rgba(77,107,254,.22)}',
    '.pyrun-out{display:none;margin:8px 0 16px;padding:10px 13px;border-left:3px solid #3fb950;',
    'background:rgba(127,127,127,.09);border-radius:0 6px 6px 0;white-space:pre-wrap;',
    'word-break:break-word;font:12.5px/1.6 Consolas,"Courier New",monospace;color:inherit;',
    'max-height:420px;overflow:auto}',
    '.pyrun-out.show{display:block}',
    '.pyrun-out.err{border-left-color:#f85149}',
    '.pyrun-out.busy{border-left-color:#d29922;opacity:.85}',
    '.pyrun-out .pyrun-meta{opacity:.55;font-size:11px}',
    '.pyrun-hud{position:fixed;left:14px;bottom:14px;z-index:99999;display:flex;align-items:center;',
    'gap:9px;padding:7px 12px;border-radius:999px;border:1px solid rgba(127,127,127,.4);',
    'background:rgba(127,127,127,.13);backdrop-filter:blur(10px);color:inherit;',
    'font:12px/1.4 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;opacity:.75;transition:opacity .2s}',
    '.pyrun-hud:hover{opacity:1}',
    '.pyrun-hud b{font-weight:600}',
    '.pyrun-dot{width:7px;height:7px;border-radius:50%;background:#8b98b3;flex:0 0 auto}',
    '.pyrun-dot.on{background:#3fb950;box-shadow:0 0 6px rgba(63,185,80,.8)}',
    '.pyrun-dot.load{background:#d29922;animation:pyrunPulse 1s infinite}',
    '@keyframes pyrunPulse{0%,100%{opacity:.35}50%{opacity:1}}',
    '.pyrun-hud button{cursor:pointer;border:none;background:transparent;color:inherit;',
    'font:inherit;opacity:.7;padding:0 2px;text-decoration:underline dotted}',
    '.pyrun-hud button:hover{opacity:1}'
  ].join('');

  function addStyle() {
    var s = document.createElement('style');
    s.setAttribute('data-pyrun', 'style');
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  /* ──────────────────────────────────────────────────────────────
   * 三、Pyodide 的按需加载
   * ────────────────────────────────────────────────────────────── */

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var el = document.createElement('script');
      el.src = src;
      el.async = true;
      el.onload = resolve;
      el.onerror = function () { reject(new Error('加载失败：' + src)); };
      document.head.appendChild(el);
    });
  }

  function ensurePyodide() {
    if (pyodideReady) return pyodideReady;

    pyodideReady = (async function () {
      setHud('正在加载 Python 运行时…', 'load');
      if (typeof window.loadPyodide !== 'function') {
        await loadScript(PYODIDE_DIR + 'pyodide.js');
      }
      var py = await window.loadPyodide({ indexURL: PYODIDE_DIR });
      pyodideObj = py;
      // ★ 别用 py.version 拼字符串：新版里它是 PyProxy 对象，会打印出一坨内部结构。
      //   走 runPython 拿 sys.version 才是干净的纯字符串。
      var ver = '';
      try { ver = py.runPython('import sys; sys.version.split()[0]'); } catch (e) {}

      // ── 让 input() 能用 ────────────────────────────────────────
      // Pyodide 里没有标准输入，直接调 input() 会抛 OSError/IOError，
      // 而入门课的代码大量用到 input()。这里把一个 JS 函数挂进 Python 全局，
      // 再用它替换 builtins.input → 弹浏览器输入框，取消当空字符串。
      try {
        py.globals.set('__pyrun_js_input', function (prompt) {
          var v = window.prompt(prompt ? String(prompt) : '请输入：', '');
          return v === null ? '' : String(v);
        });
        py.runPython([
          'import builtins as _b',
          'def _pyrun_input(prompt=""):',
          '    return __pyrun_js_input(str(prompt))',
          '_b.input = _pyrun_input',
          'del _b'
        ].join('\n'));
      } catch (e) {
        /* 装不上就算了，input() 会照原样报错，不影响其它代码 */
      }

      setHud('Python ' + (ver || '就绪'), 'on');
      return py;
    })().catch(function (e) {
      setHud('运行时加载失败', '');
      pyodideReady = null;                 // 允许下次重试
      throw e;
    });

    return pyodideReady;
  }

  /* ──────────────────────────────────────────────────────────────
   * 四、左下角状态条
   * ────────────────────────────────────────────────────────────── */

  var hudEl = null, hudDot = null, hudText = null, hudToggle = null;
  var buttonsHidden = false;
  try { buttonsHidden = localStorage.getItem('pyrun.hidden') === '1'; } catch (e) {}

  function buildHud() {
    if (hudEl || document.body === null) return;
    hudEl = document.createElement('div');
    hudEl.className = 'pyrun-hud';
    hudEl.setAttribute('data-pyrun', 'hud');
    hudEl.innerHTML =
      '<span class="pyrun-dot"></span>' +
      '<span>Python 运行器 · <b>未加载</b></span>' +
      '<button type="button" data-act="toggle">隐藏按钮</button>';
    hudDot = hudEl.querySelector('.pyrun-dot');
    hudText = hudEl.querySelector('b');
    hudToggle = hudEl.querySelector('[data-act]');
    hudToggle.addEventListener('click', function () {
      buttonsHidden = !buttonsHidden;
      try { localStorage.setItem('pyrun.hidden', buttonsHidden ? '1' : '0'); } catch (e) {}
      applyVisibility();
    });
    document.body.appendChild(hudEl);
    applyVisibility();
  }

  function setHud(text, cls) {
    if (!hudEl) return;
    hudText.textContent = text;
    hudDot.className = 'pyrun-dot' + (cls ? ' ' + cls : '');
  }

  function applyVisibility() {
    if (hudToggle) hudToggle.textContent = buttonsHidden ? '显示按钮' : '隐藏按钮';
    var bars = document.querySelectorAll('.pyrun-bar');
    for (var i = 0; i < bars.length; i++) {
      bars[i].style.display = buttonsHidden ? 'none' : 'flex';
    }
  }

  /* ──────────────────────────────────────────────────────────────
   * 五、给单个代码块装配按钮
   * ────────────────────────────────────────────────────────────── */

  function getCode(pre) {
    var s;
    // 处于编辑态 → 用 textarea 的 value（纯文本，换行绝对可靠）
    if (pre.__pyrunArea && pre.__pyrunArea.style.display !== 'none') {
      s = pre.__pyrunArea.value;
    } else {
      // 否则用 textContent：会自动剥掉语法高亮的 <span>，保留原始换行
      s = pre.textContent;
    }

    // ★ 修补页面自带高亮器的残缺标签。
    //   「Python 手把手入门」「C++ 手把手入门」两页的 hl() 生成的高亮 HTML 有 bug，
    //   会把 `class="com">` 这种半截属性漏成正文（实测 `class="kw">int main() {`）。
    //   保护条件：只有在出现了 class=" 却完全没有 <span 时才动手 —— 这样正常
    //   Python 代码里 `print('<span class="x">')` 这种字符串不会被误伤。
    //   ★ 只用「高亮器类名白名单」来匹配，绝不能写成 class="[^"]*" ——
    //     那样会把用户代码里合法的 class="clip"（Hyperframes 的轨道图层标记）
    //     一起删掉，导致页面上运行结果和本机跑不一致（实测踩过）。
    var HL_CLASSES = 'com|str|kw|kr|num|fn|op|dec|line|builtin|typ|var|atn|lit|comment|string|keyword';
    var hlRe = new RegExp('\\bclass="(?:' + HL_CLASSES + ')"\\s*>', 'g');
    if (s.indexOf('class="') !== -1 && s.indexOf('<span') === -1) {
      s = s.replace(hlRe, '');          // 没命中就是原样返回，无需先 test
    }

    return s;
  }

  function appendOut(out, text) {
    out.appendChild(document.createTextNode(text));
    out.scrollTop = out.scrollHeight;
  }

  /** 复制到剪贴板：优先用 Clipboard API（127.0.0.1 属于安全上下文，可用），
   *  失败则退回 textarea + execCommand 的老办法。 */
  function copyText(text, btn) {
    function done() {
      var old = btn.textContent;
      btn.textContent = '✓ 已复制';
      setTimeout(function () { btn.textContent = old; }, 1400);
    }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch (e) {}
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  // 串行队列：连点多个代码块时排队执行。
  // 为什么必须串行：py.setStdout() 作用于整个 Pyodide 实例（全局钩子），两段代码
  // 同时跑时，后设的那个会抢走前一段的 print 输出 —— 实测表现为「块 2 的输出区里
  // 出现了块 1 的结果」。排队同时避开 runPythonAsync 不可重入的问题。
  var runQueue = Promise.resolve();

  function doRun(pre, btn) {
    runQueue = runQueue.then(function () { return runOne(pre, btn); })
                       .catch(function () {});
    return runQueue;
  }

  async function runOne(pre, btn) {
    var out = pre.__pyrunOut;
    var code = getCode(pre);

    out.className = 'pyrun-out show busy';
    out.textContent = '';
    if (!code.trim()) {
      out.className = 'pyrun-out show err';
      out.textContent = '（这段代码是空的）';
      return;
    }

    btn.disabled = true;
    var oldLabel = btn.textContent;
    btn.textContent = '运行中…';

    try {
      var py = await ensurePyodide();

      // 每次运行前重设输出钩子：Python 的 print() 会被 batched 按行收走
      py.setStdout({ batched: function (line) { appendOut(out, line + '\n'); } });
      py.setStderr({ batched: function (line) { appendOut(out, line + '\n'); } });

      // 不能在这里就去掉 busy：运行期间必须保持"忙"状态，
      // 否则外部会以为已经完成，读到半截输出（验证脚本就踩了这一点）。
      var t0 = performance.now();
      var result = await py.runPythonAsync(code);
      var ms = Math.round(performance.now() - t0);

      if (result !== undefined && result !== null) {
        appendOut(out, String(result) + '\n');
        try { if (result.destroy) result.destroy(); } catch (e) {}
      }
      var meta = document.createElement('div');
      meta.className = 'pyrun-meta';
      meta.textContent = '— 执行完成，耗时 ' + ms + ' ms';
      out.appendChild(meta);
      out.className = 'pyrun-out show';        // 到这里才算真正完成，去掉 busy
    } catch (err) {
      out.className = 'pyrun-out show err';
      // PythonError 的 message 才是带 Traceback 的字符串；别的异常类型逐个兜
      var msg = '未知错误';
      if (err) {
        if (typeof err.message === 'string' && err.message) msg = err.message;
        else if (typeof err === 'string') msg = err;
        else msg = err.type || err.name || String(err);
      }
      appendOut(out, msg.trim() + '\n');

      // 缺第三方库是最常见的情况（Pyodide 只带标准库 + 少量预编译包）。
      // 报错原文照留，但在下面补一句人话，否则新手会以为是自己代码写错了。
      var miss = /No module named '?([\w.]+)'?/.exec(msg);
      if (miss) {
        var why = document.createElement('div');
        why.className = 'pyrun-meta';
        why.textContent = '↑ 这不是代码写错了：浏览器里的 Python 只带标准库，没有装 “' +
                          miss[1] + '”。这类依赖第三方库的工程代码请在本机 PyCharm 里跑；' +
                          '想验证语法/逻辑，可以点「复制」把代码拿走。';
        out.appendChild(why);
      }
      if (!miss) {
        var hint = document.createElement('div');
        hint.className = 'pyrun-meta';
        hint.textContent = '（浏览器环境：读不了本地文件；input() 会弹输入框；' +
                           '第三方库需要事先打进运行时）';
        out.appendChild(hint);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = oldLabel;
    }
  }

  function enterEdit(pre) {
    if (pre.__pyrunArea) {                       // 已经建过 textarea：直接显示
      pre.__pyrunArea.style.display = 'block';
      pre.style.display = 'none';
      pre.__pyrunArea.focus();
      return pre.__pyrunArea;
    }

    var cs = getComputedStyle(pre);
    var area = document.createElement('textarea');
    area.className = 'pyrun-edit-area';
    area.value = pre.textContent;                // 剥掉高亮，拿到干净的纯文本
    area.spellcheck = false;

    // 继承原代码块的视觉，切换时不会"跳一下"
    area.style.fontFamily = cs.fontFamily;
    area.style.fontSize = cs.fontSize;
    area.style.lineHeight = cs.lineHeight;
    area.style.padding = cs.padding;
    area.style.background = cs.backgroundColor;
    area.style.color = cs.color;
    area.style.minHeight = Math.max(60, pre.offsetHeight) + 'px';

    var lines = area.value.split('\n').length;
    area.rows = Math.min(Math.max(lines + 1, 3), 30);

    // Ctrl/Cmd + Enter 直接运行，省得来回点
    area.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        doRun(pre, pre.__pyrunRunBtn);
      }
    });

    pre.parentNode.insertBefore(area, pre.nextSibling);
    pre.style.display = 'none';
    pre.__pyrunArea = area;
    area.focus();
    return area;
  }

  function leaveEdit(pre) {
    if (!pre.__pyrunArea) return;
    pre.textContent = pre.__pyrunArea.value;      // 回写，让显示区就是改后的内容
    pre.__pyrunArea.style.display = 'none';
    pre.style.display = '';
  }

  function attach(pre) {
    if (pre.__pyrunDone) return;               // 已经加过按钮
    if (pre.closest('[data-pyrun]')) return;   // 别把我们自己的输出区当成代码块

    // 作者显式标了 class="ref" → 这是"仅供阅读的参考代码"，无论如何都不加按钮。
    // （不能只靠 HARD_NO 兜：一段 npx 命令块既没有 <div 也没有 $，会被启发式误判成 Python）
    if (pre.classList.contains('ref') || pre.hasAttribute('data-no-run')) return;

    // 作者显式标了 language-python / class="python" → 无条件信任，跳过启发式判断
    var codeEl = pre.querySelector('code');
    var explicit = /python/i.test((codeEl && codeEl.className) || '') ||
                   /python/i.test(pre.className || '');

    if (!explicit && !classify(pre.textContent)) return;
    // ★ 这里不标记任何"已处理"状态：有些页面（如 Python 手把手入门）会先建空 <pre>
    //   再往里填 innerHTML，空块此时判为"不像 Python"。若在此处就标记，后续内容
    //   填进来也永远不会再加按钮（实测踩过：pre=2 但按钮只有 1）。

    pre.__pyrunDone = true;                    // 只有真要加按钮时才落标记

    var bar = document.createElement('div');
    bar.className = 'pyrun-bar';
    bar.setAttribute('data-pyrun', 'bar');

    var runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'pyrun-btn pyrun-run';
    runBtn.textContent = '▶ 运行';

    var editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'pyrun-btn pyrun-edit';
    editBtn.textContent = '✎ 编辑';

    var copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'pyrun-btn pyrun-copy';
    copyBtn.textContent = '📋 复制';
    copyBtn.addEventListener('click', function () { copyText(getCode(pre), copyBtn); });

    var tip = document.createElement('span');
    tip.className = 'pyrun-tip';
    tip.textContent = 'Ctrl + Enter 也可运行';

    bar.appendChild(runBtn);
    bar.appendChild(editBtn);
    bar.appendChild(copyBtn);
    bar.appendChild(tip);

    var out = document.createElement('div');
    out.className = 'pyrun-out';
    out.setAttribute('data-pyrun', 'out');

    pre.parentNode.insertBefore(bar, pre);
    pre.parentNode.insertBefore(out, pre.nextSibling);

    pre.__pyrunOut = out;
    pre.__pyrunRunBtn = runBtn;

    runBtn.addEventListener('click', function () { doRun(pre, runBtn); });

    editBtn.addEventListener('click', function () {
      var editing = pre.__pyrunArea && pre.__pyrunArea.style.display !== 'none';
      if (editing) {
        leaveEdit(pre);
        editBtn.textContent = '✎ 编辑';
      } else {
        enterEdit(pre);
        editBtn.textContent = '✓ 完成';
      }
    });
  }

  /* ──────────────────────────────────────────────────────────────
   * 六、扫描（含后续动态生成的代码块）
   * ────────────────────────────────────────────────────────────── */

  var count = 0;

  function scan(root) {
    var pres = (root || document).querySelectorAll('pre');
    for (var i = 0; i < pres.length; i++) {
      var pre = pres[i];
      if (pre.__pyrunDone) continue;
      if (pre.closest('[data-pyrun]')) continue;   // 别把我们自己的输出区当成代码块
      var before = pre.__pyrunDone;
      attach(pre);
      if (pre.__pyrunDone && !before && pre.__pyrunOut) count++;
    }
    if (count > 0) {
      setHud('未加载 · 已标注 ' + count + ' 个代码块', '');
    }
  }

  function boot() {
    addStyle();
    buildHud();
    scan(document);

    // 有些页面的课程内容是 JS 动态渲染的（比如训练营），只在加载后才有 <pre>
    var mo = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var added = records[i].addedNodes;
        for (var k = 0; k < added.length; k++) {
          var n = added[k];
          if (n.nodeType === 1) {
            if (n.tagName === 'PRE' || (n.querySelector && n.querySelector('pre'))) {
              scan(n.parentNode || document);
            }
          }
        }
      }
    });
    if (document.body) {
      mo.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
