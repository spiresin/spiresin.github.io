/* 有声朗读（Web Speech API）
   - 首页/列表：点某条卡片的「朗读」，从这条开始读，读完自动接下一张卡，一直连播；
     文本取 .sum-full（「点击展开」里的全文），所以没展开也能整条读完。
   - 内页：只读当前 .post-content，读完即停。
   - 与音乐互斥：开始朗读先停掉页内的网易云播放器；用户去点播放器时停止朗读。
   - iOS：整段都由点击触发；连播在 onend 里同步 speak（否则第二句不响）；
     暂停用 cancel + 记位置重播，因为 iOS 的 pause() 不可靠。
   依赖：无。自动注入按钮与底部控制条。 */
(function () {
  'use strict';

  var synth = window.speechSynthesis;
  /* 不支持语音接口的浏览器（部分 App 内置 WebView）也要把按钮画出来，
     只是置灰并标注原因——否则用户会以为"站点没更新" */
  var TTS_OK = !!(synth && typeof window.SpeechSynthesisUtterance === 'function');
  if (window.__diaryReadReady) return;
  window.__diaryReadReady = true;
  document.documentElement.setAttribute('data-tts', TTS_OK ? '1' : '0');

  var MAX_SEG = 120;                        /* 单句上限：过长浏览器会截断或不响 */
  var RATES = [1, 1.2, 0.8, 1.5];
  var RATE_KEY = 'diary-tts-rate';
  var ENDS = '。！？!?；;…';
  var SPEAKER = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>';

  var st = { entries: [], ei: -1, si: 0, playing: false, paused: false, rate: 1, token: 0, voice: null };
  var bar, infoEl, toggleEl, rateEl;
  var engineChecked = false;              /* 是否已验证过"这台设备真的能发声" */

  /* ---------- 轻提示（引擎不可用等一次性告知） ---------- */
  var tipEl = null, tipTimer = 0;

  function tip(msg) {
    if (!tipEl) {
      tipEl = document.createElement('div');
      tipEl.id = 'diary-tts-tip';
      tipEl.setAttribute('role', 'status');
      tipEl.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:calc(72px + env(safe-area-inset-bottom,0px))',
        'transform:translateX(-50%)', 'z-index:91', 'max-width:calc(100vw - 32px)',
        'padding:9px 14px', 'border-radius:10px', 'background:rgba(20,20,20,.92)',
        'color:#fff', 'font-size:12.5px', 'line-height:1.55',
        'box-shadow:0 6px 22px rgba(0,0,0,.22)', 'opacity:0', 'transition:opacity .18s',
        'pointer-events:none', 'text-align:center'
      ].join(';');
      document.body.appendChild(tipEl);
    }
    tipEl.textContent = msg;
    tipEl.style.opacity = '1';
    clearTimeout(tipTimer);
    tipTimer = setTimeout(function () { tipEl.style.opacity = '0'; }, 5200);
  }

  /* ---------- 取文本 ---------- */
  function plainTextOf(el) {
    var c = el.cloneNode(true);
    var kill = c.querySelectorAll('.diary-music, iframe, script, style, .diary-share, ' +
      '.diary-read, .sum-more, .sum-dots, .diary-music-player, .diary-card-imgs, .diary-mood');
    for (var i = 0; i < kill.length; i++) kill[i].parentNode.removeChild(kill[i]);
    var brs = c.querySelectorAll('br');
    for (var j = 0; j < brs.length; j++) brs[j].replaceWith(document.createTextNode('\n'));
    var blocks = c.querySelectorAll('p, li, h1, h2, h3, h4, blockquote');
    for (var k = 0; k < blocks.length; k++) blocks[k].appendChild(document.createTextNode('\n'));
    return c.textContent || '';
  }

  /* ---------- 分句：按标点与换行切，单句不超过 MAX_SEG ---------- */
  function splitSegments(text) {
    var t = String(text).replace(/\r/g, '').replace(/[ \t\u00a0]+/g, ' ')
      .replace(/ *\n */g, '\n').replace(/\n{2,}/g, '\n');
    var segs = [], buf = '';

    function flush() {
      var s = buf.replace(/^\s+|\s+$/g, '');
      if (s) segs.push(s);
      buf = '';
    }

    for (var i = 0; i < t.length; i++) {
      var ch = t.charAt(i);
      if (ch === '\n') { flush(); continue; }
      buf += ch;
      if (ENDS.indexOf(ch) >= 0) { flush(); continue; }
      if (buf.length >= MAX_SEG) {
        var cut = Math.max(buf.lastIndexOf('，'), buf.lastIndexOf('、'), buf.lastIndexOf(','));
        if (cut > 30) { segs.push(buf.slice(0, cut + 1)); buf = buf.slice(cut + 1); }
        else { flush(); }
      }
    }
    flush();
    return segs;
  }

  /* ---------- 播放列表 ---------- */
  function visible(el) {
    if (!el || el.offsetParent === null) return false;
    return window.getComputedStyle(el).display !== 'none';
  }

  function buildPlaylist() {
    var cards = [].slice.call(document.querySelectorAll('article.post-entry'));
    var list = [];
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (!visible(card)) continue;
      var src = card.querySelector('.sum-full') || card.querySelector('.entry-content');
      if (!src) continue;
      var segs = splitSegments(plainTextOf(src));
      if (segs.length) list.push({ el: card, segments: segs });
    }
    if (!list.length) {
      var pc = document.querySelector('.post-content');
      if (pc) {
        var s2 = splitSegments(plainTextOf(pc));
        if (s2.length) list.push({ el: pc, segments: s2, title: '本页', single: true });
      }
    }
    return list;
  }

  /* ---------- 控制条 ---------- */
  function ensureBar() {
    if (bar) return;
    bar = document.createElement('div');
    bar.id = 'diary-speakbar';   /* 注意：diary-readbar 是内页顶部的阅读进度条，别撞 id */
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', '朗读控制');
    bar.innerHTML =
      '<button class="rb-btn" data-act="prev" type="button" title="上一句" aria-label="上一句">⏮</button>' +
      '<button class="rb-btn rb-main" data-act="toggle" type="button" aria-label="暂停朗读">⏸</button>' +
      '<button class="rb-btn" data-act="next" type="button" title="下一句" aria-label="下一句">⏭</button>' +
      '<span class="rb-info"></span>' +
      '<button class="rb-btn rb-rate" data-act="rate" type="button" title="语速" aria-label="切换语速">1x</button>' +
      '<button class="rb-btn rb-close" data-act="close" type="button" title="结束朗读" aria-label="结束朗读">✕</button>';
    document.body.appendChild(bar);
    infoEl = bar.querySelector('.rb-info');
    toggleEl = bar.querySelector('[data-act="toggle"]');
    rateEl = bar.querySelector('[data-act="rate"]');
    bar.addEventListener('click', function (ev) {
      var b = ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!b) return;
      ev.stopPropagation();
      var act = b.getAttribute('data-act');
      if (act === 'toggle') { st.paused ? resume() : pause(); }
      else if (act === 'prev') prevSeg();
      else if (act === 'next') nextSeg();
      else if (act === 'rate') cycleRate();
      else if (act === 'close') stop(true);
    });
  }

  function updateUI() {
    if (!bar) return;
    var e = st.entries[st.ei];
    var total = st.entries.length;
    if (toggleEl) {
      toggleEl.textContent = st.paused ? '▶' : '⏸';
      toggleEl.setAttribute('aria-label', st.paused ? '继续朗读' : '暂停朗读');
    }
    if (rateEl) rateEl.textContent = (st.rate === 1 ? '1' : String(st.rate)) + 'x';
    if (infoEl) {
      if (!e) { infoEl.textContent = ''; return; }
      var pos = '';
      if (total > 1) pos = '第 ' + (st.ei + 1) + ' / ' + total + ' 条 · ';
      infoEl.textContent = pos + '第 ' + Math.min(st.si + 1, e.segments.length) + ' / ' + e.segments.length + ' 句';
    }
  }

  function showBar() {
    ensureBar();
    bar.classList.add('show');
    document.body.classList.add('has-speakbar');
    updateUI();
  }

  function hideBar() {
    if (bar) bar.classList.remove('show');
    document.body.classList.remove('has-speakbar');
  }

  /* ---------- 朗读核心 ---------- */
  function speakCurrent() {
    var e = st.entries[st.ei];
    if (!e) return stop(true);
    if (st.si >= e.segments.length) return nextEntry();
    var token = ++st.token;
    var u = new SpeechSynthesisUtterance(e.segments[st.si]);
    u.lang = 'zh-CN';
    if (st.voice) u.voice = st.voice;
    u.rate = st.rate;
    u.pitch = 1;
    /* iOS 要求连播在 onend 里同步 speak，否则第二句不出声 */
    u.onend = function () {
      if (token !== st.token) return;
      st.si++;
      speakCurrent();
    };
    u.onerror = function (ev) {
      if (token !== st.token) return;
      var err = ev && ev.error;
      if (err === 'interrupted' || err === 'canceled') return;
      if (err === 'not-allowed' || err === 'audio-busy') {
        st.playing = false;
        st.paused = true;
        updateUI();
        return;
      }
      st.si++;
      setTimeout(speakCurrent, 400);
    };
    st.playing = true;
    st.paused = false;
    updateUI();

    var started = false;
    u.onstart = function () { started = true; engineChecked = true; };

    synth.speak(u);

    /* 有些安卓浏览器（夸克/部分定制内核）接口在、但没接系统语音引擎：
       speak() 不报错也没有声音。首句 2.2 秒还没真正开始，就当作不可用并告知用户。 */
    if (!engineChecked) {
      var tk = token;
      setTimeout(function () {
        if (started || tk !== st.token || engineChecked) return;
        if (synth.speaking || synth.pending) return;
        engineChecked = true;
        st.playing = false;
        st.paused = true;
        document.documentElement.setAttribute('data-tts', 'no-engine');
        tip('这台设备没有可用的中文语音，换个浏览器（Chrome / 系统浏览器）再试');
        updateUI();
      }, 2200);
    }
  }

  function nextEntry() {
    var n = st.ei + 1;
    if (n >= st.entries.length) return stop(true);
    st.ei = n;
    st.si = 0;
    activate(n);
    speakCurrent();
  }

  function activate(i) {
    var e = st.entries[i];
    if (!e) return;
    var all = document.querySelectorAll('.is-reading');
    for (var k = 0; k < all.length; k++) all[k].classList.remove('is-reading');
    if (e.el && e.el.classList) e.el.classList.add('is-reading');
    /* 没展开的卡片：展开它，方便跟着看 */
    var more = e.el.querySelector && e.el.querySelector('.sum-more');
    var ec = e.el.querySelector && e.el.querySelector('.entry-content');
    if (more && ec && !ec.classList.contains('expanded')) more.click();
    if (e.el.scrollIntoView) {
      var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      try { e.el.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' }); } catch (err) { e.el.scrollIntoView(); }
    }
  }

  function startAt(index) {
    if (!TTS_OK) return;
    st.entries = buildPlaylist();
    if (!st.entries.length) return;
    if (index < 0 || index >= st.entries.length) index = 0;
    st.token++;
    try { synth.cancel(); } catch (e) {}
    stopMusic();
    st.ei = index;
    st.si = 0;
    showBar();
    activate(index);
    speakCurrent();
  }

  function pause() {
    if (!st.playing) return;
    st.token++;
    st.playing = false;
    st.paused = true;
    try { synth.cancel(); } catch (e) {}
    updateUI();
  }

  function resume() {
    if (!st.paused) return;
    st.paused = false;
    st.playing = true;
    speakCurrent();
  }

  function jump(play) {
    st.token++;
    try { synth.cancel(); } catch (e) {}
    if (play) speakCurrent(); else updateUI();
  }

  function prevSeg() {
    var e = st.entries[st.ei];
    if (!e) return;
    st.si = Math.max(0, st.si - 1);
    jump(!st.paused);
  }

  function nextSeg() {
    var e = st.entries[st.ei];
    if (!e) return;
    st.si = Math.min(e.segments.length - 1, st.si + 1);
    jump(!st.paused);
  }

  function cycleRate() {
    var i = RATES.indexOf(st.rate);
    st.rate = RATES[(i + 1) % RATES.length];
    try { localStorage.setItem(RATE_KEY, String(st.rate)); } catch (e) {}
    if (st.playing) jump(true); else updateUI();
  }

  function stop(closeBar) {
    st.token++;
    st.playing = false;
    st.paused = false;
    st.ei = -1;
    st.si = 0;
    try { synth.cancel(); } catch (e) {}
    var all = document.querySelectorAll('.is-reading');
    for (var k = 0; k < all.length; k++) all[k].classList.remove('is-reading');
    if (closeBar) hideBar();
  }

  /* ---------- 与音乐互斥 ---------- */
  function stopMusic() {
    var frames = document.querySelectorAll('.diary-music iframe');
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i];
      var nf = f.cloneNode(false);        /* 同 src 重新插入：播放器复位，声音停住 */
      if (f.parentNode) f.parentNode.replaceChild(nf, f);
    }
  }

  function musicStarted() {
    if (st.playing || st.paused) stop(true);
  }

  /* 用户去点播放器里的 ▶：焦点会落进 iframe。blur 事件在部分移动端不触发，
     再加一个轻量轮询兜底（只在朗读中跑，成本可忽略） */
  function iframeFocused() {
    var a = document.activeElement;
    return !!(a && a.tagName === 'IFRAME' && a.className && a.className.indexOf('netease-player') >= 0);
  }

  window.addEventListener('blur', function () {
    setTimeout(function () { if (iframeFocused()) musicStarted(); }, 0);
  });

  setInterval(function () { if (st.playing && iframeFocused()) musicStarted(); }, 700);
  document.addEventListener('pointerdown', function (ev) {
    var t = ev.target;
    if (t && t.closest && t.closest('.diary-music')) musicStarted();
  }, true);

  /* ---------- 按钮注入 ---------- */
  function makeBtn(single) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'diary-read';
    b.innerHTML = SPEAKER + '<span>' + (single ? '朗读本页' : '朗读') + '</span>';
    if (!TTS_OK) {
      b.disabled = true;
      b.className += ' is-unsupported';
      b.title = '这个浏览器不支持语音朗读，换 Safari / Chrome 试试';
      b.setAttribute('aria-label', b.title);
    }
    return b;
  }

  function inject() {
    var cards = document.querySelectorAll('article.post-entry');
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (card.querySelector('.diary-read')) continue;
      var host = card.querySelector('.entry-footer') || card.querySelector('.entry-content');
      if (!host) continue;
      var btn = makeBtn(false);
      btn.addEventListener('click', function (card) {
        return function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          var list = buildPlaylist();
          var idx = -1;
          for (var k = 0; k < list.length; k++) if (list[k].el === card) { idx = k; break; }
          if (idx < 0) return;
          if (st.ei === idx && st.playing) return pause();
          if (st.ei === idx && st.paused) return resume();
          startAt(idx);
        };
      }(card));
      host.appendChild(btn);
    }

    var meta = document.querySelector('.post-meta');
    var pc = document.querySelector('.post-content');
    if (meta && pc && !meta.querySelector('.diary-read')) {
      var sb = makeBtn(true);
      sb.addEventListener('click', function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        if (st.playing) return pause();
        if (st.paused) return resume();
        startAt(0);
      });
      meta.appendChild(sb);
    }
  }

  /* ---------- 语音与初始化 ---------- */
  function pickVoice() {
    var vs = synth.getVoices() || [];
    if (!vs.length) return;
    var zh = [];
    for (var i = 0; i < vs.length; i++) if (/^zh/i.test(vs[i].lang)) zh.push(vs[i]);
    if (!zh.length) { st.voice = null; return; }
    for (var j = 0; j < zh.length; j++) if (/zh[-_]?CN/i.test(zh[j].lang)) { st.voice = zh[j]; return; }
    st.voice = zh[0];
  }

  try {
    var saved = parseFloat(localStorage.getItem(RATE_KEY));
    if (saved && RATES.indexOf(saved) >= 0) st.rate = saved;
  } catch (e) {}

  if (TTS_OK) {
    if (typeof synth.addEventListener === 'function') synth.addEventListener('voiceschanged', pickVoice);
    synth.onvoiceschanged = pickVoice;
    pickVoice();

    document.addEventListener('visibilitychange', function () {
      /* 切后台/锁屏：先暂停，回来由用户点继续（iOS 锁屏会直接断掉，不做假续播） */
      if (document.visibilityState === 'hidden' && st.playing) pause();
    });
    window.addEventListener('pagehide', function () { try { synth.cancel(); } catch (e) {} });
  }

  function boot() { inject(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.DIARY_READ = { start: startAt, stop: function () { stop(true); }, pause: pause, resume: resume };
})();
