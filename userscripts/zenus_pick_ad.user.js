// ==UserScript==
// @name         Aegis 点选屏蔽（应急版）
// @namespace    aw6202.aegis
// @version      0.1.0
// @updateURL    https://aw6202.github.io/zenus-lite/userscripts/zenus_pick_ad.user.js
// @downloadURL  https://aw6202.github.io/zenus-lite/userscripts/zenus_pick_ad.user.js
// @description  点一下广告就隐藏，规则按站点存在本机，下次自动生效。内置「屏蔽元素」在 iframe/触摸跳转下选不中，先用这个顶上。
// @match        *://*/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-start
// ==/UserScript==
(function () {
  'use strict';
  if (window.__aegisPickAd) return;
  window.__aegisPickAd = true;

  var KEY = 'aegis_block_rules_v1';
  var STYLE_ID = '__aegis_block_css';
  var host = location.hostname;

  function loadRules() {
    try { return GM_getValue(KEY, {}) || {}; } catch (e) { return {}; }
  }
  function saveRules(all) {
    try { GM_setValue(KEY, all); } catch (e) {}
  }
  function rulesFor(h) {
    var all = loadRules();
    return (all[h] || []).slice();
  }

  function applyCss() {
    var list = rulesFor(host);
    var css = list.map(function (s) { return s + '{display:none!important}'; }).join('\n');
    var st = document.getElementById(STYLE_ID);
    if (!css) { if (st) st.remove(); return; }
    if (!st) {
      st = document.createElement('style');
      st.id = STYLE_ID;
      (document.head || document.documentElement).appendChild(st);
    }
    if (st.textContent !== css) st.textContent = css;
  }
  applyCss();
  document.addEventListener('DOMContentLoaded', applyCss, true);

  function escId(s) { return String(s).replace(/([^\w-])/g, '\\$1'); }
  function stableId(el) {
    var id = el.id;
    if (!id || !/^[A-Za-z][\w-]*$/.test(id)) return '';
    try { return document.querySelectorAll('#' + escId(id)).length === 1 ? '#' + id : ''; } catch (e) { return ''; }
  }
  function selectorOf(el) {
    if (!el || el.nodeType !== 1) return '';
    var idSel = stableId(el);
    if (idSel) return idSel;
    var attrs = ['data-id', 'data-index', 'data-src', 'data-type', 'name'];
    for (var i = 0; i < attrs.length; i++) {
      var v = el.getAttribute && el.getAttribute(attrs[i]);
      if (v && v.length < 100 && /^[\w-]+$/.test(v)) {
        var s = el.tagName.toLowerCase() + '[' + attrs[i] + '="' + v + '"]';
        try { if (document.querySelectorAll(s).length === 1) return s; } catch (e) {}
      }
    }
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement && depth < 6) {
      var curId = stableId(cur);
      if (curId) { parts.unshift(curId); break; }
      var tag = cur.tagName.toLowerCase();
      var idx = 1;
      var sib = cur;
      while ((sib = sib.previousElementSibling)) { if (sib.tagName === cur.tagName) idx++; }
      var cls = (typeof cur.className === 'string' ? cur.className : '').trim().split(/\s+/)
        .filter(function (c) { return /^[A-Za-z][\w-]*$/.test(c); }).slice(0, 2);
      var part = tag + (cls.length ? '.' + cls.join('.') : '') + ':nth-of-type(' + idx + ')';
      parts.unshift(part);
      cur = cur.parentElement;
      depth++;
    }
    var sel = parts.join(' > ');
    if (!sel) return '';
    try { return document.querySelectorAll(sel).length ? sel : ''; } catch (e) { return ''; }
  }

  // 点到的是 <a>/<img> 或内联小壳时，自动升到「整块广告」那一层；
  // 只升到「父级比它大不过 1.8 倍」为止，含正文的容器一律不碰。
  function areaOf(el) {
    var r = el.getBoundingClientRect();
    return Math.max(0, r.width) * Math.max(0, r.height);
  }
  function isContentBox(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.tagName.toLowerCase();
    if (tag === 'article' || tag === 'main') return true;
    if (el.getAttribute && el.getAttribute('role') === 'main') return true;
    try { return !!el.querySelector('article, main, [role="main"]'); } catch (e) { return false; }
  }
  function normalizeTarget(el) {
    if (!el || el.nodeType !== 1) return el;
    var cur = el;
    var guard = 0;
    while (cur && guard++ < 6) {
      var cs = getComputedStyle(cur);
      var inline = cs.display === 'inline' || cs.display === 'contents';
      if (!inline && areaOf(cur) >= 24 * 12) break;
      cur = cur.parentElement;
    }
    var base = areaOf(cur);
    while (cur && cur.parentElement && cur.parentElement !== document.body
      && cur.parentElement !== document.documentElement && guard++ < 14) {
      var p = cur.parentElement;
      if (isContentBox(p)) break;
      var pa = areaOf(p);
      if (base > 0 && pa > base * 1.8) break;
      cur = p;
      base = pa;
    }
    return cur;
  }

  function hideNow(sel) {
    try {
      var nodes = document.querySelectorAll(sel);
      for (var i = 0; i < nodes.length; i++) {
        nodes[i].style.setProperty('display', 'none', 'important');
      }
    } catch (e) {}
  }

  function saveRule(sel) {
    if (!sel) return false;
    var all = loadRules();
    var list = all[host] || [];
    if (list.indexOf(sel) < 0) list.push(sel);
    all[host] = list;
    saveRules(all);
    applyCss();
    return true;
  }

  function undoLast() {
    var all = loadRules();
    var list = all[host] || [];
    if (!list.length) return false;
    var gone = list.pop();
    if (list.length) all[host] = list; else delete all[host];
    saveRules(all);
    applyCss();
    return gone;
  }

  // ── 取元素：全屏覆盖层，所有触摸都落在我们身上，页面/iframe 收不到 ──
  function startPick() {
    if (document.getElementById('__aegis_pick_ov')) return;

    var ov = document.createElement('div');
    ov.id = '__aegis_pick_ov';
    ov.style.cssText = 'position:fixed;inset:0;z-index:2147483646;background:transparent;'
      + 'touch-action:none;-webkit-tap-highlight-color:transparent;';

    var tip = document.createElement('div');
    tip.id = '__aegis_pick_tip';
    tip.textContent = '点要屏蔽的元素（点这里取消）';
    tip.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:2147483647;background:#b00;'
      + 'color:#fff;font:14px/1.9 sans-serif;padding:8px 12px;text-align:center;';

    var bar = document.createElement('div');
    bar.id = '__aegis_pick_bar';
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;display:none;'
      + 'background:#111;color:#fff;font:14px/1.6 sans-serif;padding:10px 12px;text-align:center;';

    var picked = null;

    function mkBtn(text, fn) {
      var b = document.createElement('button');
      b.textContent = text;
      b.style.cssText = 'margin:0 6px;padding:8px 14px;font:14px sans-serif;border:1px solid #888;'
        + 'background:#222;color:#fff;border-radius:4px;';
      b.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); fn(); }, true);
      return b;
    }

    function showBar(el) {
      picked = el;
      bar.innerHTML = '';
      var label = el.tagName.toLowerCase()
        + ((typeof el.className === 'string' && el.className.trim())
          ? '.' + el.className.trim().split(/\s+/)[0] : '');
      var head = document.createElement('div');
      head.textContent = '选中的是：' + label;
      head.style.marginBottom = '8px';
      bar.appendChild(head);
      bar.appendChild(mkBtn('屏蔽这个', function () {
        var sel = selectorOf(picked);
        if (!sel) { tip.textContent = '这个元素没有稳定选择器，换一个或选「上一层」'; return; }
        hideNow(sel);
        saveRule(sel);
        tip.textContent = '已屏蔽：' + sel;
        setTimeout(stop, 900);
      }));
      bar.appendChild(mkBtn('上一层', function () {
        var p = picked && picked.parentElement;
        if (!p || p === document.body || p === document.documentElement) { tip.textContent = '已经到最外层'; return; }
        picked = p;
        showBar(p);
      }));
      bar.appendChild(mkBtn('取消', stop));
      bar.style.display = 'block';
    }

    function stop() {
      try { ov.remove(); } catch (e) {}
      try { tip.remove(); } catch (e) {}
      try { bar.remove(); } catch (e) {}
    }

    function point(e) {
      var t = (e.changedTouches && e.changedTouches[0]) || (e.touches && e.touches[0]) || e;
      return { x: t.clientX, y: t.clientY };
    }

    function hitTest(p) {
      ov.style.pointerEvents = 'none';
      var el = document.elementFromPoint(p.x, p.y);
      ov.style.pointerEvents = '';
      return el;
    }

    function swallow(e) {
      if (e.cancelable) e.preventDefault();
      e.stopPropagation();
    }

    function onTap(e) {
      swallow(e);
      var p = point(e);
      if (p.y < 44) { stop(); return; }               // 顶部提示条 = 取消
      if (bar.style.display === 'block') {
        if (e.target && (e.target === bar || bar.contains(e.target))) return; // 交给按钮
        bar.style.display = 'none';
      }
      var el = hitTest(p);
      if (!el || el === ov || el === tip || el === bar) return;
      if (el === document.body || el === document.documentElement) return;
      showBar(normalizeTarget(el));
    }

    ['touchstart', 'touchmove', 'touchend', 'pointerdown', 'pointermove', 'pointerup', 'click']
      .forEach(function (t) {
        ov.addEventListener(t, function (e) {
          if (t === 'touchend' || t === 'click') onTap(e);
          else swallow(e);
        }, { capture: true, passive: false });
      });
    // 顶部提示条在覆盖层之上，点它 = 取消；不让事件漏进页面
    ['touchstart', 'touchend', 'click'].forEach(function (t) {
      tip.addEventListener(t, function (e) { swallow(e); stop(); }, { capture: true, passive: false });
    });

    // 确认条上的事件不要漏进页面（按钮自己的 capture 处理先跑，不会被这条挡住）
    ['touchstart', 'touchmove', 'touchend', 'click', 'pointerdown', 'pointerup'].forEach(function (t) {
      bar.addEventListener(t, function (e) { e.stopPropagation(); }, false);
    });

    (document.body || document.documentElement).appendChild(ov);
    document.documentElement.appendChild(tip);
    document.documentElement.appendChild(bar);
  }

  GM_registerMenuCommand('点选屏蔽（本页）', startPick);
  GM_registerMenuCommand('撤销本页上一次屏蔽', function () {
    var gone = undoLast();
    // 无 toast 能力：用标题短暂提示，失败也不影响页面
    var old = document.title;
    document.title = gone ? '已撤销屏蔽' : '本页没有屏蔽记录';
    setTimeout(function () { document.title = old; }, 1200);
  });
})();
