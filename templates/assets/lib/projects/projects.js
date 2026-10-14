/*
 * Moesora — 项目展示页脚本
 * 只由 templates/projects.html 加载（其它页面零开销）。
 *
 * 设计要点：
 * 1) 数据来自主题设置 projects_repos / projects_custom，模板内联到 window.__moeProjects；
 * 2) 仓库信息由浏览器直连 GitHub API 拉取 —— 8 秒超时，结果缓存 30 分钟（localStorage）；
 * 3) 拉取失败（网络不通 / 触发限流 / 仓库不存在）时**不丢弃项目**，而是退化成一张
 *    「按链接生成」的卡片，至少保证链接可点、页面不空；
 * 4) 暴露 window.MoesoraProjects 供主题的 MoesoraInitPage 在 Pjax 切页后重复调用（幂等）。
 */
(function () {
  'use strict';

  var API = 'https://api.github.com';
  var TIMEOUT = 8000;
  var TTL_REPO = 30 * 60 * 1000;   // 仓库信息缓存 30 分钟
  var TTL_REL = 10 * 60 * 1000;    // 版本列表缓存 10 分钟
  var NS = 'moe-prj:v1:';

  var LANG_COLORS = {
    JavaScript: '#f1e05a', TypeScript: '#3178c6', Python: '#3572A5', Java: '#b07219',
    Go: '#00ADD8', Rust: '#dea584', 'C++': '#f34b7d', C: '#555555', 'C#': '#178600',
    PHP: '#4F5D95', Ruby: '#701516', Swift: '#F05138', Kotlin: '#A97BFF', Vue: '#41b883',
    HTML: '#e34c26', CSS: '#563d7c', SCSS: '#c6538c', Shell: '#89e051', Dart: '#00B4AB',
    Lua: '#000080', Zig: '#ec915c', Svelte: '#ff3e00', Astro: '#ff5a03'
  };

  // ---------- 通用小工具 ----------

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // 只放行 http/https/协议相对/站内绝对路径，其余回退
  function safeUrl(u, fb) {
    if (typeof u !== 'string') return fb == null ? '#' : fb;
    var s = u.trim();
    if (!s) return fb == null ? '#' : fb;
    if (/^https?:\/\//i.test(s) || s.indexOf('//') === 0 || s.charAt(0) === '/') return s;
    return fb == null ? '#' : fb;
  }

  // 解析 https://github.com/owner/repo（也接受缺协议的 github.com/owner/repo、结尾 .git）
  function parseRepo(u) {
    if (typeof u !== 'string') return null;
    var s = u.trim().replace(/^\/+/, '');
    if (!s) return null;
    var url;
    try {
      url = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    } catch (e) {
      return null;
    }
    if (String(url.hostname).toLowerCase().indexOf('github.com') === -1) return null;
    var parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    var repo = parts[1].replace(/\.git$/i, '');
    if (!parts[0] || !repo) return null;
    return { owner: parts[0], repo: repo };
  }

  function lsGet(key) {
    try {
      var raw = window.localStorage.getItem(NS + key);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      if (!obj || typeof obj.t !== 'number') return null;
      if (Date.now() - obj.t > (obj.ttl || TTL_REPO)) return null;
      return obj.v;
    } catch (e) {
      return null;
    }
  }

  function lsSet(key, val, ttl) {
    try {
      window.localStorage.setItem(NS + key, JSON.stringify({ t: Date.now(), ttl: ttl, v: val }));
    } catch (e) { /* 隐私模式 / 配额满，忽略 */ }
  }

  function ownerLabel(ownerType) {
    return ownerType === 'starred' ? '收藏项目' : '我的项目';
  }

  function categoryOf(item) {
    var c = typeof item.category === 'string' ? item.category.trim() : '';
    return c || ownerLabel(item.ownerType);
  }

  function fmtNum(n) {
    n = parseInt(n, 10) || 0;
    return n >= 1000 ? n.toLocaleString('en-US') : String(n);
  }

  function timeAgo(date) {
    if (!(date instanceof Date) || isNaN(date.getTime())) return '';
    var days = Math.floor((Date.now() - date.getTime()) / 86400000);
    if (days <= 0) return '今天';
    if (days === 1) return '昨天';
    if (days < 7) return days + ' 天前';
    if (days < 30) return Math.floor(days / 7) + ' 周前';
    if (days < 365) return Math.floor(days / 30) + ' 个月前';
    return Math.floor(days / 365) + ' 年前';
  }

  // ---------- 网络 ----------

  function authHeaders() {
    var t = window.__moeProjects && window.__moeProjects.token;
    return t ? { Authorization: 'token ' + String(t).trim() } : {};
  }

  function isArray(v) {
    return Object.prototype.toString.call(v) === '[object Array]';
  }

  // 校验响应/缓存的形状，避免把「对象当成版本数组」这类脏数据当成有效结果
  function shapeOk(v, expect) {
    if (v == null) return false;
    if (expect === 'array') return isArray(v);
    if (expect === 'object') return typeof v === 'object' && !isArray(v);
    return true;
  }

  // 返回 { ok, data, reason }；reason: 'network' | 'notfound' | 'ratelimit' | 'error'
  function apiGet(path, cacheKey, ttl, expect) {
    if (cacheKey) {
      var hit = lsGet(cacheKey);
      if (shapeOk(hit, expect)) return Promise.resolve({ ok: true, data: hit, cached: true });
    }
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT) : null;
    return fetch(API + path, { headers: authHeaders(), signal: ctrl ? ctrl.signal : undefined })
      .then(function (res) {
        if (timer) clearTimeout(timer);
        if (res.ok) {
          return res.json().then(function (data) {
            if (!shapeOk(data, expect)) return { ok: false, reason: 'error' };
            if (cacheKey) lsSet(cacheKey, data, ttl || TTL_REPO);
            return { ok: true, data: data };
          });
        }
        if (res.status === 404) return { ok: false, reason: 'notfound' };
        if (res.status === 403 || res.status === 429) return { ok: false, reason: 'ratelimit' };
        return { ok: false, reason: 'error', status: res.status };
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        return { ok: false, reason: 'network' };
      });
  }

  // 用链接拼一个简短别名（host + path），拿不到任何信息时的兜底显示
  function shortLabel(url) {
    try {
      var u = new URL(safeUrl(url, '#'));
      return u.hostname.replace(/^www\./, '') + (u.pathname && u.pathname !== '/' ? u.pathname : '');
    } catch (e) {
      return url;
    }
  }

  // 「直接跳转链接」的项目：本就不查 API，用链接生成一张普通卡片（不是失败降级）
  function linkData(url) {
    return {
      name: shortLabel(url),
      description: '点击访问项目',
      html_url: safeUrl(url, '#'),
      stargazers_count: 0,
      forks_count: 0
    };
  }

  // 拿不到仓库信息时，用链接本身凑一张卡片，保证项目不会从页面上消失
  function fallbackData(url, repoInfo) {
    return {
      name: repoInfo ? repoInfo.owner + '/' + repoInfo.repo : shortLabel(url),
      description: '暂时没能取到仓库信息，点击可前往查看',
      html_url: safeUrl(url, '#'),
      stargazers_count: 0,
      forks_count: 0,
      _fallback: true
    };
  }

  // ---------- Markdown 轻渲染（Release 说明；先转义再放开少量标记） ----------

  function mdInline(s) {
    var t = esc(s);
    t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
    t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, function (m, label, url) {
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer nofollow">' + label + '</a>';
    });
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    return t;
  }

  function mdToHtml(md) {
    if (!md) return '';
    var src = String(md).replace(/\r\n?/g, '\n');
    var codes = [];
    src = src.replace(/```[^\n]*\n?([\s\S]*?)```/g, function (m, code) {
      codes.push(code.replace(/\n$/, ''));
      return '\u0000C' + (codes.length - 1) + '\u0000';
    });

    var out = [];
    var listOpen = false;
    function closeList() {
      if (listOpen) { out.push('</ul>'); listOpen = false; }
    }

    src.split('\n').forEach(function (line) {
      var t = line.trim();
      if (!t) return;
      var m;
      if ((m = t.match(/^(#{1,4})\s+(.*)$/))) {
        closeList();
        var lv = Math.min(m[1].length + 1, 5);
        out.push('<h' + lv + '>' + mdInline(m[2]) + '</h' + lv + '>');
        return;
      }
      if ((m = t.match(/^[-*+]\s+(.*)$/))) {
        if (!listOpen) { out.push('<ul>'); listOpen = true; }
        out.push('<li>' + mdInline(m[1]) + '</li>');
        return;
      }
      closeList();
      out.push('<p>' + mdInline(t) + '</p>');
    });
    closeList();

    var html = out.join('');
    html = html.replace(/\u0000C(\d+)\u0000/g, function (m, i) {
      return '<pre class="moe-prj-code"><code>' + esc(codes[+i]) + '</code></pre>';
    });
    return html;
  }

  // ---------- 卡片 ----------

  var ICON = {
    mine: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    starred: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m12 2 3.1 6.3 6.9 1-5 4.8 1.2 6.9-6.2-3.3-6.2 3.3L7 14.1l-5-4.8 6.9-1z"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="m12 .6 3.7 7.6 8.3 1.1-6 5.8 1.5 8.3-7.5-4-7.4 4 1.5-8.3-6.1-5.8 8.3-1.1z"/></svg>',
    fork: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 9 2 12l3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3"/></svg>',
    arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>',
    gh: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .6C5.4.6 0 6 0 12.6c0 5.3 3.4 9.8 8.2 11.4.6.1.8-.3.8-.6v-2c-3 .6-3.8-.7-4-1.4-.1-.4-.7-1.4-1.2-1.7-.4-.2-1-.8 0-.8.9 0 1.6.9 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.4 11.4 0 0 1 6 0C17.7 3 18.7 3.3 18.7 3.3c.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 24 12.6C24 6 18.6.6 12 .6z"/></svg>'
  };

  function buildCard(p) {
    var d = p.data || {};
    var ownerType = p.ownerType === 'starred' ? 'starred' : 'mine';
    var linkMode = p.openMode === 'link';
    var url = safeUrl(p.isCustom ? d.url : (d.html_url || d.url), '#');
    var hasUrl = url !== '#';
    var avatar = safeUrl(p.logo || d.avatar || (d.owner && d.owner.avatar_url) || '', '');

    var el = document.createElement(hasUrl && linkMode ? 'a' : 'button');
    el.className = 'moe-prj-card' + (d._fallback ? ' is-fallback' : '');
    if (el.tagName === 'A') {
      el.href = url;
      el.target = '_blank';
      el.rel = 'noopener noreferrer';
    } else {
      el.type = 'button';
      if (!hasUrl) el.disabled = true;
    }
    el.setAttribute('data-owner', ownerType);

    var stars = parseInt(d.stargazers_count != null ? d.stargazers_count : d.stars, 10) || 0;
    var forks = parseInt(d.forks_count != null ? d.forks_count : d.forks, 10) || 0;
    var lang = d.language ? String(d.language) : '';
    var dot = LANG_COLORS[lang] || '#8b8b8b';

    var topics = [];
    if (typeof d.topics === 'string') {
      topics = d.topics.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    } else if (Object.prototype.toString.call(d.topics) === '[object Array]') {
      topics = d.topics.map(function (s) { return String(s); });
    }
    topics = topics.slice(0, 2);

    el.innerHTML =
      '<span class="moe-prj-badge" title="' + (ownerType === 'starred' ? '收藏项目' : '我的项目') + '">' +
        (ownerType === 'starred' ? ICON.starred : ICON.mine) +
      '</span>' +
      '<span class="moe-prj-logo' + (avatar ? '' : ' is-empty') + '">' +
        (avatar
          ? '<img src="' + esc(avatar) + '" alt="" loading="lazy" referrerpolicy="no-referrer"/>'
          : ICON.gh) +
      '</span>' +
      '<span class="moe-prj-info">' +
        '<span class="moe-prj-name">' + esc(d.name || d.full_name || '未命名项目') + '</span>' +
        '<span class="moe-prj-desc">' + esc(d.description || '暂无描述') + '</span>' +
        '<span class="moe-prj-meta">' +
          (lang ? '<span class="moe-prj-lang"><i style="background:' + esc(dot) + '"></i>' + esc(lang) + '</span>' : '') +
          '<span class="moe-prj-mi">' + ICON.star + '<b>' + fmtNum(stars) + '</b></span>' +
          '<span class="moe-prj-mi">' + ICON.fork + '<b>' + fmtNum(forks) + '</b></span>' +
          (topics.length
            ? '<span class="moe-prj-topics">' + topics.map(function (t) {
                return '<em>' + esc(t) + '</em>';
              }).join('') + '</span>'
            : '') +
        '</span>' +
      '</span>' +
      '<span class="moe-prj-go">' + ICON.arrow + '</span>';

    // 头像加载失败（404 / 被墙 / 私有图床）时回退成默认图标，避免显示浏览器破图
    if (avatar) {
      var img = el.querySelector('.moe-prj-logo img');
      if (img) {
        img.addEventListener('error', function () {
          var box = img.parentNode;
          if (!box) return;
          box.className = 'moe-prj-logo is-empty';
          box.innerHTML = ICON.gh;
        });
      }
    }

    if (!(hasUrl && linkMode) && hasUrl) {
      el.addEventListener('click', function (e) {
        e.preventDefault();
        openModal(p);
      });
    }
    return el;
  }

  // ---------- 弹窗 ----------

  var modal = null;
  var lastFocus = null;

  function openModal(p) {
    modal = modal || document.getElementById('moe-prj-modal');
    if (!modal) return;
    var d = p.data || {};
    var url = safeUrl(p.isCustom ? d.url : (d.html_url || d.url), '#');
    var avatar = safeUrl(p.logo || d.avatar || (d.owner && d.owner.avatar_url) || '', '');

    var logo = document.getElementById('moe-prj-m-logo');
    logo.src = avatar;
    logo.style.visibility = avatar ? 'visible' : 'hidden';
    // 头像加载失败就干脆不显示（只绑一次，可被重复调用）
    if (!logo.getAttribute('data-moe-prj-err')) {
      logo.setAttribute('data-moe-prj-err', '1');
      logo.addEventListener('error', function () { logo.style.visibility = 'hidden'; });
    }
    document.getElementById('moe-prj-m-name').textContent = d.name || d.full_name || '未命名项目';
    document.getElementById('moe-prj-m-desc').textContent = d.description || '暂无描述';
    document.getElementById('moe-prj-m-link').href = url;

    var loading = document.getElementById('moe-prj-m-loading');
    var empty = document.getElementById('moe-prj-m-empty');
    var timeline = document.getElementById('moe-prj-m-timeline');
    loading.hidden = false;
    empty.hidden = true;
    timeline.innerHTML = '';

    lastFocus = document.activeElement;
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    // 强制一次回流，保证 opacity/transform 过渡生效
    void modal.offsetHeight;
    modal.classList.add('is-open');
    modal.setAttribute('aria-hidden', 'false');
    var closeBtn = document.getElementById('moe-prj-m-close');
    if (closeBtn) closeBtn.focus();

    var info = parseRepo(url);
    if (!info) {
      loading.hidden = true;
      empty.hidden = false;
      return;
    }
    apiGet('/repos/' + info.owner + '/' + info.repo + '/releases?per_page=20',
      'rel:' + info.owner + '/' + info.repo, TTL_REL, 'array').then(function (res) {
      if (!modal || modal.getAttribute('aria-hidden') === 'true') return;
      loading.hidden = true;
      var list = res.ok && Object.prototype.toString.call(res.data) === '[object Array]' ? res.data : [];
      if (!list.length) {
        empty.hidden = false;
        return;
      }
      list.forEach(function (rel, i) { timeline.appendChild(buildRelease(rel, i === 0)); });
    });
  }

  function buildRelease(rel, isLatest) {
    var item = document.createElement('div');
    item.className = 'moe-prj-release' + (isLatest ? ' is-latest' : '');
    var when = rel.published_at || rel.created_at;
    var dt = when ? new Date(when) : null;
    var dateStr = dt && !isNaN(dt.getTime())
      ? dt.toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' })
      : '';

    item.innerHTML =
      '<span class="moe-prj-rel-mark"><i></i></span>' +
      '<div class="moe-prj-rel-body">' +
        '<div class="moe-prj-rel-top">' +
          '<span class="moe-prj-tag">' + esc(rel.tag_name || rel.name || '') + '</span>' +
          (isLatest ? '<span class="moe-prj-chip is-latest">最新</span>' : '') +
          (rel.prerelease ? '<span class="moe-prj-chip is-pre">预发布</span>' : '') +
          (dateStr ? '<span class="moe-prj-rel-date">' + esc(dateStr) + '</span>' : '') +
          (dt && !isNaN(dt.getTime()) ? '<span class="moe-prj-rel-ago">' + timeAgo(dt) + '</span>' : '') +
        '</div>' +
        (rel.name && rel.name !== rel.tag_name
          ? '<h4 class="moe-prj-rel-title">' + esc(rel.name) + '</h4>' : '') +
        (rel.body ? '<div class="moe-prj-rel-md">' + mdToHtml(rel.body) + '</div>' : '') +
        (rel.html_url
          ? '<a class="moe-prj-rel-link" href="' + esc(safeUrl(rel.html_url, '#')) +
            '" target="_blank" rel="noopener noreferrer nofollow">查看该版本详情' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14 21 3"/></svg>' +
            '</a>'
          : '') +
      '</div>';
    return item;
  }

  function closeModal() {
    modal = modal || document.getElementById('moe-prj-modal');
    if (!modal || modal.getAttribute('aria-hidden') === 'true') return;
    modal.classList.remove('is-open');
    modal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    var done = false;
    function hide() {
      if (done) return;
      done = true;
      if (modal && modal.getAttribute('aria-hidden') === 'true') modal.hidden = true;
    }
    modal.addEventListener('transitionend', hide, { once: true });
    setTimeout(hide, 320);
    if (lastFocus && lastFocus.focus) {
      try { lastFocus.focus(); } catch (e) { /* ignore */ }
    }
  }

  // ESC / 遮罩 / 关闭按钮：只绑一次，重复初始化不会叠加监听
  if (!window.__moeProjectsBound) {
    window.__moeProjectsBound = true;
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) closeModal();
    });
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('[data-moe-prj-close]') || t.closest('#moe-prj-m-close')) {
        e.preventDefault();
        closeModal();
      }
    });
  }

  // ---------- 数据整理 ----------

  // 兼容三种形态：字符串 / 对象 / Halo 某些版本的 { realNode: {...} }
  function pickNode(item) {
    if (item == null) return null;
    if (typeof item === 'string') return { url: item };
    if (typeof item !== 'object') return null;
    if (item.realNode && typeof item.realNode === 'object') return item.realNode;
    return item;
  }

  function readValue(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'object' && typeof v.url === 'string') return v.url; // attachment 对象形态
    return '';
  }

  function normalizeRepos(raw) {
    var out = [];
    (Object.prototype.toString.call(raw) === '[object Array]' ? raw : []).forEach(function (item) {
      var n = pickNode(item);
      if (!n || !n.url) return;
      out.push({
        url: String(n.url).trim(),
        ownerType: n.owner_type === 'starred' ? 'starred' : 'mine',
        openMode: n.open_mode === 'link' ? 'link' : 'display',
        category: typeof n.category === 'string' ? n.category : ''
      });
    });
    return out;
  }

  function normalizeCustom(raw) {
    var out = [];
    (Object.prototype.toString.call(raw) === '[object Array]' ? raw : []).forEach(function (item) {
      var n = pickNode(item);
      if (!n || !n.name || !n.url) return;
      out.push({
        data: {
          name: String(n.name).trim(),
          description: typeof n.description === 'string' ? n.description : '',
          url: String(n.url).trim(),
          html_url: String(n.url).trim(),
          language: typeof n.language === 'string' ? n.language : '',
          stars: parseInt(n.stars, 10) || 0,
          forks: parseInt(n.forks, 10) || 0,
          topics: typeof n.topics === 'string' ? n.topics : ''
        },
        logo: readValue(n.logo),
        ownerType: n.owner_type === 'starred' ? 'starred' : 'mine',
        openMode: n.open_mode === 'link' ? 'link' : 'display',
        category: typeof n.category === 'string' ? n.category : ''
      });
    });
    return out;
  }

  // ---------- 渲染 ----------

  function setStat(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  function renderGroups(grid, groups, order) {
    grid.innerHTML = '';
    order.forEach(function (cat) {
      var items = groups[cat];
      if (!items || !items.length) return;
      var section = document.createElement('section');
      section.className = 'moe-prj-group';

      var h = document.createElement('h2');
      h.className = 'moe-prj-group-title';
      var count = items.length;
      h.innerHTML = '<span class="moe-prj-group-name">' + esc(cat) + '</span>' +
        '<span class="moe-prj-group-count">' + count + '</span>';
      section.appendChild(h);

      var wrap = document.createElement('div');
      wrap.className = 'moe-prj-cards';
      items.forEach(function (p, i) {
        var card = buildCard(p);
        card.style.setProperty('--moe-prj-i', String(Math.min(i, 8)));
        wrap.appendChild(card);
      });
      section.appendChild(wrap);
      grid.appendChild(section);
    });
  }

  function showEmpty(emptyEl, loadingEl, reason) {
    if (loadingEl) loadingEl.hidden = true;
    if (!emptyEl) return;
    var tip = emptyEl.querySelector('p');
    if (tip && reason === 'ratelimit') {
      tip.textContent = 'GitHub 接口访问次数已用尽（未登录每小时 60 次），请在主题设置里填一个 GitHub Token 后重试';
    }
    emptyEl.hidden = false;
  }

  // ---------- 入口（幂等，Pjax 切页后可重复调用） ----------

  function init() {
    var grid = document.getElementById('moe-prj-grid');
    if (!grid) return;                                   // 不是项目页
    if (grid.getAttribute('data-moe-prj') === 'done') return; // 已经渲染过
    grid.setAttribute('data-moe-prj', 'done');

    // Pjax 切页离开时若弹窗还开着，这里顺手恢复一次滚动
    document.body.style.overflow = '';

    var loading = grid.querySelector('#moe-prj-loading') || document.getElementById('moe-prj-loading');
    var empty = document.getElementById('moe-prj-empty');
    var cfg = window.__moeProjects || {};
    var repos = normalizeRepos(cfg.repos);
    var customs = normalizeCustom(cfg.custom);

    if (!repos.length && !customs.length) {
      showEmpty(empty, loading);
      return;
    }

    var jobs = repos.map(function (item) {
      if (item.openMode === 'link') {
        return Promise.resolve({
          data: linkData(item.url),
          logo: '',
          isCustom: false,
          ownerType: item.ownerType,
          openMode: 'link',
          category: categoryOf(item)
        });
      }
      var info = parseRepo(item.url);
      if (!info) return Promise.resolve(null);
      return apiGet('/repos/' + info.owner + '/' + info.repo,
        'repo:' + info.owner + '/' + info.repo, TTL_REPO, 'object').then(function (res) {
        return {
          data: res.ok ? res.data : fallbackData(item.url, info),
          logo: '',
          isCustom: false,
          ownerType: item.ownerType,
          openMode: 'display',
          category: categoryOf(item)
        };
      });
    });

    Promise.all(jobs).then(function (list) {
      var projects = list.filter(Boolean);

      customs.forEach(function (c) {
        projects.push(c);
      });

      if (!projects.length) {
        showEmpty(empty, loading);
        return;
      }

      var groups = {};
      var order = [];
      var totalStars = 0, totalForks = 0, mineCount = 0, starredCount = 0;

      projects.forEach(function (p) {
        var d = p.data || {};
        totalStars += parseInt(d.stargazers_count != null ? d.stargazers_count : d.stars, 10) || 0;
        totalForks += parseInt(d.forks_count != null ? d.forks_count : d.forks, 10) || 0;
        if (p.ownerType === 'starred') starredCount++; else mineCount++;
        var cat = p.category || ownerLabel(p.ownerType);
        if (!groups[cat]) { groups[cat] = []; order.push(cat); }
        groups[cat].push(p);
      });

      setStat('moe-prj-n-total', projects.length);
      setStat('moe-prj-n-mine', mineCount);
      setStat('moe-prj-n-starred', starredCount);
      setStat('moe-prj-n-stars', fmtNum(totalStars));
      setStat('moe-prj-n-forks', fmtNum(totalForks));

      renderGroups(grid, groups, order);
    });
  }

  window.MoesoraProjects = init;

  // 首次加载：脚本是 defer，此时 DOM 已可读
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
