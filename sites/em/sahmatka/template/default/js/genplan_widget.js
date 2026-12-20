/**
 * GenplanWidget — встраиваемый read-only виджет интерактивного плана ЖК (EM).
 * Изоляция: Shadow DOM. Без Leaflet / внешних deps.
 * API: GenplanWidget.mount({ el, kvartalId, apiBase?, width?, maxHeight?, minZoom?, maxZoom?,
 *   offsetX?, offsetY?, offsetBottom?, idleHighlight?, highlight?, labelSkin?, … })
 * labelSkin (дефолт 'card'): 'card' — карточка над чипом, чуть сдвинута (заголовок остаётся);
 *   'expand' — текущее раскрытие чипа в карточку.
 * idleHighlight (дефолт true): по очереди подсвечивает дома, пока курсор вне карты / мобилка не в explore.
 */
(function (global) {
  'use strict';

  var SCRIPT_SRC = (function () {
    try {
      if (document.currentScript && document.currentScript.src) {
        return document.currentScript.src;
      }
    } catch (e) { /* ignore */ }
    return '';
  })();

  function exo2StylesheetHref() {
    if (!SCRIPT_SRC) return '';
    return SCRIPT_SRC.replace(/\/default\/js\/[^/?#]+(?:\?.*)?$/, '/fonts/exo2/exotwo.css');
  }

  var DEFAULT_LOCALE = {
    loading: 'Загрузка…',
    error: 'Не удалось загрузить данные',
    explore: 'Увеличить',
    close: 'Закрыть',
    ariaLabel: 'Интерактивный план'
  };

  var HL_DEFAULT = {
    color: '#5B8FB8',
    opacity: 0.58,
    idleOpacity: 0,
    hoverOpacity: 0.58,
    revealOpacity: 0.58
  };

  /** Высота SVG-хвостика; бокс поднимаем на 1px меньше, чтобы треугольник зашёл под край. */
  var LABEL_POINTER_H = 9;
  var LABEL_POINTER_OVERLAP = 1;
  var LABEL_CARD_W = 280;
  var LABEL_CARD_GAP = 12;
  var LABEL_CARD_V_GAP = 0;
  /** Точка входа чипа: 30% ширины карточки от края (не центр). */
  var LABEL_CARD_ANCHOR = 0.3;
  /** После открытия тултипа на coarse глушим клики по CTA/apt (ghost-tap). */
  var CTA_SUPPRESS_MS = 400;

  /** Реестр скинов тултипов: имя → описание. Новые скины = CSS + ветка в _isCardSkin/_applyLabelPlacement. */
  var LABEL_SKIN_ALIASES = {
    card: 'card',
    beside: 'card',
    side: 'card',
    default: 'card',
    expand: 'expand',
    classic: 'expand',
    current: 'expand',
    inline: 'expand'
  };
  var DEFAULT_LABEL_SKIN = 'card';

  function normalizeLabelSkin(name) {
    var s = String(name == null ? '' : name).trim().toLowerCase();
    if (!s) return DEFAULT_LABEL_SKIN;
    return LABEL_SKIN_ALIASES[s] || (s === 'card' || s === 'expand' ? s : DEFAULT_LABEL_SKIN);
  }

  // Общий счётчик блокировки скролла страницы (несколько виджетов на одной странице).
  var scrollLockCount = 0;
  var savedBodyOverflow = '';
  var touchMoveBlocked = false;

  function onTouchMoveBlock(e) {
    e.preventDefault();
  }

  function acquireScrollLock() {
    scrollLockCount += 1;
    if (scrollLockCount === 1) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      if (!touchMoveBlocked) {
        document.addEventListener('touchmove', onTouchMoveBlock, { passive: false });
        touchMoveBlocked = true;
      }
    }
  }

  function releaseScrollLock() {
    if (scrollLockCount <= 0) return;
    scrollLockCount -= 1;
    if (scrollLockCount === 0) {
      document.body.style.overflow = savedBodyOverflow;
      savedBodyOverflow = '';
      if (touchMoveBlocked) {
        document.removeEventListener('touchmove', onTouchMoveBlock);
        touchMoveBlocked = false;
      }
    }
  }

  function resolveEl(el) {
    if (!el) return null;
    if (typeof el === 'string') return document.querySelector(el);
    return el;
  }

  function normalizeWidth(width) {
    if (width === '100%' || width == null) return { type: 'pct', value: 100 };
    if (typeof width === 'number' && isFinite(width) && width > 0) {
      return { type: 'px', value: width };
    }
    if (typeof console !== 'undefined' && console.warn) {
      console.warn('[GenplanWidget] width: "100%" или число px. Fallback 100%. Got:', width);
    }
    return { type: 'pct', value: 100 };
  }

  function normalizeOffset01(v, fallback) {
    if (v == null || v === '') return fallback;
    var n = Number(v);
    if (!isFinite(n)) return fallback;
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
  }

  function normalizeMaxHeight(v) {
    if (typeof v === 'number' && isFinite(v) && v > 0) return v;
    return 600;
  }

  function normalizeZoomMult(v, fallback) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return fallback;
    return n;
  }

  function normalizeOffsetPx(v) {
    if (v == null || v === '') return null;
    var n = Number(v);
    if (!isFinite(n)) return null;
    return n;
  }

  /** host и его предки (до body/html, ближайший → дальний) с overflow != visible. */
  function collectHeightClippers(host) {
    var clippers = [];
    if (!host) return clippers;
    var body = document.body;
    var html = document.documentElement;
    var el = host;
    while (el && el !== body && el !== html) {
      var cs = null;
      try { cs = window.getComputedStyle(el); } catch (e) { cs = null; }
      if (cs) {
        var oy = cs.overflowY;
        var ov = cs.overflow;
        if ((oy && oy !== 'visible') || (ov && ov !== 'visible')) clippers.push(el);
      }
      el = el.parentElement;
    }
    return clippers;
  }

  /** Доступная высота host с учётом клипперов; при отсутствии ограничений — maxHeight. */
  function resolveContainerHeight(host, maxHeight, clippers) {
    var fallback = maxHeight;
    if (!host) return fallback;
    var hostRect = host.getBoundingClientRect();
    var list = clippers || [];
    var minH = maxHeight;
    var found = false;
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!el || typeof el.getBoundingClientRect !== 'function') continue;
      var rect = el.getBoundingClientRect();
      var borderBottom = 0;
      var paddingBottom = 0;
      try {
        var cs = window.getComputedStyle(el);
        borderBottom = parseFloat(cs.borderBottomWidth) || 0;
        paddingBottom = parseFloat(cs.paddingBottom) || 0;
      } catch (e) { /* ignore */ }
      var avail = rect.bottom - borderBottom - paddingBottom - hostRect.top;
      if (avail > 0) {
        found = true;
        if (avail < minH) minH = avail;
      }
    }
    if (!found) return fallback;
    return Math.max(1, Math.floor(Math.min(fallback, minH)));
  }

  function detectApiBase() {
    if (!SCRIPT_SRC) return '';
    try {
      var u = new URL(SCRIPT_SRC);
      // …/sahmatka/template/default/js/genplan_widget.js → …/sahmatka/ajax_router.php?ctr=genplans
      var path = u.pathname.replace(/\/template\/default\/js\/[^/]+$/, '');
      return u.origin + path + '/ajax_router.php?ctr=genplans';
    } catch (e) {
      return '';
    }
  }

  function clamp01(n, fallback) {
    n = typeof n === 'number' ? n : parseFloat(n);
    if (!isFinite(n)) return fallback;
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
  }

  function normalizeHexColor(raw, fallback) {
    if (typeof raw !== 'string') return fallback;
    var s = raw.trim();
    if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)) return s;
    if (/^rgba?\(/i.test(s) || /^hsla?\(/i.test(s)) return s;
    return fallback;
  }

  /**
   * highlight: { color, opacity, idleOpacity?, hoverOpacity?, revealOpacity? }
   * Обводка = тот же color, opacity×0.7, stroke-width 2px (как facadeHighlight).
   */
  function normalizeHighlightOpts(opt, defaults) {
    opt = opt || {};
    return {
      color: normalizeHexColor(opt.color, defaults.color),
      opacity: clamp01(opt.opacity, defaults.opacity),
      idleOpacity: clamp01(opt.idleOpacity, defaults.idleOpacity),
      hoverOpacity: clamp01(opt.hoverOpacity, defaults.hoverOpacity),
      revealOpacity: clamp01(opt.revealOpacity, defaults.revealOpacity)
    };
  }

  function prefersReducedMotion() {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch (e) {
      return false;
    }
  }

  /** Explore (fullscreen pan/zoom + ✕) — мобильный UX + узкий viewport. */
  function allowsExploreMode() {
    try {
      if (window.matchMedia('(hover: none) and (pointer: coarse)').matches) return true;
      if (window.matchMedia('(max-width: 768px)').matches) return true;
    } catch (e) {
      return typeof window !== 'undefined'
        && ('ontouchstart' in window)
        && window.innerWidth <= 768;
    }
    return false;
  }

  function isCoarsePointer() {
    try {
      return window.matchMedia('(hover: none) and (pointer: coarse)').matches
        || window.matchMedia('(max-width: 768px)').matches;
    } catch (e) {
      return allowsExploreMode();
    }
  }

  function pointsToSvgAttr(points, imageHeight) {
    var parts = [];
    var h = Number(imageHeight) || 0;
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      if (!p || p.length < 2) continue;
      var x = Number(p[0]);
      var y = h > 0 ? (h - Number(p[1])) : Number(p[1]);
      parts.push(x + ',' + y);
    }
    return parts.join(' ');
  }

  function polygonCentroid(points) {
    var sx = 0;
    var sy = 0;
    var n = 0;
    for (var i = 0; i < points.length; i++) {
      var p = points[i];
      if (!p || p.length < 2) continue;
      sx += Number(p[0]);
      sy += Number(p[1]);
      n += 1;
    }
    if (!n) return { x: 0, y: 0 };
    return { x: sx / n, y: sy / n };
  }

  function markerToneColor(tone) {
    if (tone === 'ok') return '#28a745';
    if (tone === 'warn') return '#e53935';
    if (tone === 'wait') return '#2f80ed';
    if (tone === 'danger') return '#dc3545';
    return '#9aa0a6';
  }

  function statusToneColor(tone) {
    return markerToneColor(tone);
  }

  function resolveMarkerColor(obj) {
    var raw = obj && obj.markerColor ? String(obj.markerColor).trim() : '';
    if (raw) return raw;
    if (!(obj && obj.homeId)) return '#009DFF';
    return markerToneColor(obj.statusTone || 'muted');
  }

  function isHashOnlyHref(href) {
    if (!href) return false;
    var s = String(href).trim();
    return s.charAt(0) === '#' && s.length > 1;
  }

  function isHashHref(href) {
    if (!href) return false;
    if (isHashOnlyHref(href)) return true;
    try {
      var u = new URL(String(href).trim(), (typeof window !== 'undefined' && window.location) ? window.location.href : 'https://example.invalid/');
      if (!u.hash || u.hash.length < 2) return false;
      // путь пустой или "/" + только якорь — считаем hash-only (часто из‑за <base href=/>)
      if (u.pathname === '/' || u.pathname === '') {
        var rest = String(href).trim().replace(/^https?:\/\/[^/]+/i, '');
        if (rest === u.hash || rest === '/' + u.hash) return true;
      }
      if (typeof window === 'undefined' || !window.location) return false;
      return u.origin === window.location.origin && u.pathname === window.location.pathname;
    } catch (e) {
      return false;
    }
  }

  function hashFromHref(href) {
    var s = String(href || '').trim();
    if (s.charAt(0) === '#') return s;
    try {
      return new URL(s, window.location.href).hash || '';
    } catch (e) {
      return '';
    }
  }

  /** Текущий URL страницы без hash (учитывает parent при same-origin iframe). */
  function hostPagePathAndSearch() {
    function fromLoc(loc) {
      if (!loc) return '';
      return String(loc.pathname || '/') + String(loc.search || '');
    }
    try {
      if (window.self !== window.top && window.parent && window.parent.location) {
        return fromLoc(window.parent.location) || fromLoc(window.location);
      }
    } catch (e) { /* cross-origin */ }
    return fromLoc(window.location);
  }

  function samePageHrefForHash(hash) {
    if (!hash || hash.charAt(0) !== '#') return hash || '#';
    var path = hostPagePathAndSearch();
    if (!path) return hash;
    return path + hash;
  }

  function scrollHostPageToHash(hash) {
    if (!hash || hash.charAt(0) !== '#') return false;
    var id = '';
    try { id = decodeURIComponent(hash.slice(1)); } catch (e) { id = hash.slice(1); }
    if (!id) return false;

    function tryWin(win) {
      if (!win || !win.document) return false;
      var doc = win.document;
      var el = doc.getElementById(id);
      if (!el) {
        try {
          el = doc.querySelector('[name="' + id.replace(/"/g, '\\"') + '"]');
        } catch (e2) { el = null; }
      }
      if (!el) {
        try {
          el = doc.getElementsByName(id)[0] || null;
        } catch (e3) { el = null; }
      }
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      try {
        var nextUrl = String((win.location && win.location.pathname) || '/') +
          String((win.location && win.location.search) || '') + hash;
        if (win.history && typeof win.history.replaceState === 'function') {
          win.history.replaceState(null, '', nextUrl);
        } else if (win.location) {
          win.location.hash = hash;
        }
      } catch (e4) {
        try { win.location.hash = hash; } catch (e5) {}
      }
      return true;
    }

    var inFrame = false;
    try { inFrame = window.self !== window.top; } catch (e) { inFrame = true; }

    if (inFrame) {
      try { if (tryWin(window.parent)) return true; } catch (e6) { /* cross-origin */ }
      try { if (window.top && window.top !== window && tryWin(window.top)) return true; } catch (e7) { /* cross-origin */ }
      try {
        window.parent.postMessage({ source: 'GenplanWidget', type: 'scrollToHash', hash: hash }, '*');
        return true;
      } catch (e8) { /* ignore */ }
    }

    return tryWin(window);
  }

  function flipY(y, imageHeight) {
    var h = Number(imageHeight) || 0;
    return h > 0 ? (h - Number(y)) : Number(y);
  }

  var UI_STACK = 'Arial, Helvetica, sans-serif';
  var HL = HL_DEFAULT.color;

  var WIDGET_CSS = [
    ':host { display: block; box-sizing: border-box; }',
    '*, *::before, *::after { box-sizing: border-box; }',
    '.gw-root { position: relative; width: 100%; font-family: ' + UI_STACK + '; color: #1a1a1a; background: #f0f2f4; }',
    '.gw-root button { font-family: inherit; }',
    '.gw-viewport { position: relative; overflow: hidden; background: #f0f2f4; touch-action: manipulation; -webkit-user-select: none; user-select: none; margin: 0 auto; }',
    '.gw-stage { position: relative; transform-origin: 0 0; will-change: transform; margin: 0; width: 100%; }',
    /* pan/zoom жестами: десктоп всегда; мобилка — только в explore */
    '.gw-root.is-pannable:not(.is-coarse) .gw-viewport { cursor: grab; touch-action: none; }',
    '.gw-root.is-pannable:not(.is-coarse) .gw-stage.is-dragging { cursor: grabbing; }',
    '.gw-root.is-explore .gw-explore-inner .gw-viewport { touch-action: none; cursor: grab; }',
    '.gw-root.is-explore .gw-explore-inner .gw-stage.is-dragging { cursor: grabbing; }',
    '.gw-root.is-coarse:not(.is-explore) .gw-viewport { touch-action: pan-y; cursor: default; }',
    /* collapsed mobile: карта инерна — скролл страницы; hit только у gate-кнопки */
    '.gw-root.is-coarse:not(.is-explore) .gw-stage { pointer-events: none !important; }',
    '.gw-root.is-coarse:not(.is-explore) .gw-labels-overlay { pointer-events: none !important; }',
    '.gw-root.is-coarse:not(.is-explore) .gw-poly { pointer-events: none !important; }',
    '.gw-stage img { display: block; width: 100%; height: auto; border: 0; max-width: none; pointer-events: none; -webkit-user-drag: none; vertical-align: top; }',
    '.gw-stage svg { position: absolute; left: 0; top: 0; width: 100%; height: 100%; overflow: visible; }',
    /* pointer-events:all — иначе при idle fill-opacity:0 клик «пролетает» сквозь polygon (SVG visiblePainted) */
    '.gw-poly { fill: var(--gw-hl-color, ' + HL + '); fill-opacity: var(--gw-idle-opacity, 0); stroke: var(--gw-hl-color, ' + HL + '); stroke-width: 2; stroke-opacity: 0; cursor: pointer; pointer-events: all; transition: fill-opacity 0.18s ease, stroke-opacity 0.18s ease, stroke-width 0.18s ease; outline: none; }',
    '.gw-poly.is-hover, .gw-poly.is-active, .gw-poly.is-showcase, .gw-poly:focus-visible { fill: var(--gw-hl-color, ' + HL + ') !important; stroke: var(--gw-hl-color, ' + HL + ') !important; fill-opacity: var(--gw-hl-opacity, 0.58); stroke-opacity: var(--gw-stroke-opacity, 0.4); stroke-width: 2; }',
    /* открытый tooltip: на desktop чужие полигоны не перехватывают путь к карточке;
       на mobile/coarse оставляем hit у всех домов — иначе тап по соседнему дому «пролетает» */
    '.gw-root.has-label-expanded:not(.is-coarse) .gw-poly:not(.is-hover):not(.is-active) { pointer-events: none !important; }',
    '@media (prefers-reduced-motion: reduce) { .gw-poly { transition: none; } }',
    '.gw-labels-overlay { position: absolute; left: 0; top: 0; width: 100%; height: 100%; pointer-events: none; z-index: 5; overflow: visible; }',
    /* якорь = точка дома; chip/заголовок остаётся у якоря, тело растёт в свободную сторону */
    '.gw-label { position: absolute; left: 0; top: 0; width: 0; height: 0; overflow: visible; pointer-events: auto; z-index: 5; cursor: pointer; -webkit-tap-highlight-color: transparent; }',
    '.gw-label.is-expanded { z-index: 200; }',
    '.gw-labels-overlay.has-expanded .gw-label:not(.is-expanded) { pointer-events: none !important; }',
    /* чужие чипы под полупрозрачной карточкой не должны просвечивать */
    '.gw-label.is-obscured { visibility: hidden !important; pointer-events: none !important; }',
    '.gw-label__box { position: absolute; left: 0; bottom: 0; top: auto; display: flex; flex-direction: column; width: fit-content; max-width: 220px; text-align: left; background: #fff; border-radius: 6px; box-shadow: 0 1px 5px rgba(0,0,0,0.18); overflow: hidden; transform: translate(-50%, 0); transform-origin: center bottom; transition: border-radius 0.12s ease, box-shadow 0.12s ease, background 0.12s ease, width 0.12s ease, min-width 0.12s ease; }',
    /* белый хвостик: SVG 16×9, низ = якорь дома, верх стыкуется с плашкой */
    '.gw-label__pointer { position: absolute; left: 0; bottom: 0; width: 16px; height: 9px; transform: translate(-50%, 0); overflow: visible; pointer-events: none; z-index: 6; filter: drop-shadow(0 1px 1px rgba(0,0,0,0.18)); display: block; }',
    '.gw-label__pointer polygon { fill: #fff; }',
    /* раскрытие вверх: низ заголовка на якоре, контент растёт вверх */
    '.gw-label.is-expanded:not(.is-below) .gw-label__box { flex-direction: column-reverse; transform-origin: center bottom; }',
    /* раскрытие вниз: позицию низа заголовка держит JS (translateY -headH); хвостик скрыт */
    '.gw-label.is-below .gw-label__box { top: 0; bottom: auto; transform-origin: center top; }',
    '.gw-label.is-below .gw-label__pointer { display: none; }',
    '.gw-label.is-expanded .gw-label__box { background: transparent; border-radius: 5px; box-shadow: 0 4px 16px rgba(0,0,0,0.12); box-sizing: border-box; width: 260px; min-width: 260px; max-width: 260px; }',
    '.gw-label.is-expanded .gw-label__box::before { content: ""; position: absolute; inset: 0; z-index: 0; background: #fff; opacity: 0.85; border-radius: inherit; pointer-events: none; }',
    '.gw-label.is-expanded .gw-label__head, .gw-label.is-expanded .gw-label__body-wrap { position: relative; z-index: 1; }',
    '.gw-label__head { display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; color: #000; font-size: 13px; font-weight: 600; line-height: 1.25; white-space: nowrap; width: fit-content; max-width: 100%; flex: 0 0 auto; }',
    '.gw-label.is-compact .gw-label__head { padding: 4px 6px; }',
    '.gw-label.is-expanded .gw-label__head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; padding: 4px 9px; white-space: normal; width: 100%; max-width: none; box-sizing: border-box; color: #000; font-weight: 700; }',
    '.gw-label.is-compact.is-expanded .gw-label__head { padding: 4px 6px; }',
    '.gw-label.is-expanded .gw-label__head .gw-label__text { color: #000 !important; font-weight: 700; }',
    '.gw-label.is-expanded .gw-label__head .gw-label__status { color: #000 !important; font-weight: 400; }',
    '.gw-label.is-expanded.is-below .gw-label__head { border-bottom: 1px solid #000; }',
    '.gw-label.is-expanded:not(.is-below) .gw-label__head { border-top: 1px solid #000; }',
    '.gw-label__tri { width: 0; height: 0; border-left: 5px solid transparent; border-right: 5px solid transparent; border-bottom: 8px solid #9aa0a6; flex: 0 0 auto; }',
    '.gw-label__text { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }',
    '.gw-label.is-expanded .gw-label__text { overflow: visible; text-overflow: unset; white-space: normal; flex: 1 1 auto; min-width: 0; }',
    '.gw-label:not(.is-expanded) .gw-label__status { display: none !important; }',
    '.gw-label__status { font-weight: 400; font-size: 12px; line-height: 1.25; color: #000; }',
    '.gw-label.is-expanded .gw-label__status { display: inline; }',
    '.gw-label__body-wrap { display: grid; grid-template-rows: 0fr; max-width: 0; min-width: 0; overflow: hidden; opacity: 0; flex: 0 0 auto; transition: grid-template-rows 0.12s ease, max-width 0.12s ease, opacity 0.1s ease; }',
    '.gw-label.is-expanded .gw-label__body-wrap { grid-template-rows: 1fr; max-width: none; width: 100%; opacity: 1; }',
    '.gw-label__body { overflow: hidden; min-height: 0; font-size: 12px; line-height: 1.45; color: #000; padding: 0 12px; box-sizing: border-box; width: 100%; transition: padding 0.12s ease; }',
    /* мгновенное закрытие при смене дома — без «хвоста» анимации */
    '.gw-label.is-snap .gw-label__box, .gw-label.is-snap .gw-label__body-wrap, .gw-label.is-snap .gw-label__body, .gw-label.is-snap .gw-label__head, .gw-label.is-snap .gw-label__card { transition: none !important; }',
    '.gw-label.is-expanded .gw-label__body { padding: 8px 12px 12px; }',
    '.gw-label__content { margin-bottom: 6px; }',
    '.gw-label__meta-line { display: block; color: #000; margin-bottom: 4px; font-size: 12px; line-height: 1.45; }',
    '.gw-label__badges { display: flex; flex-wrap: wrap; gap: 8px; margin: 22px 0 0; }',
    '.gw-label__badge { display: inline-block; padding: 5px 10px; border: 1px solid #e53935; border-radius: 5px; font-size: 12px; font-weight: 700; color: #000; background: transparent; line-height: 1.2; }',
    '.gw-label__apts { display: flex; flex-direction: column; gap: 4px; margin: 6px 0; }',
    '.gw-label__apts a { color: #056bf5; text-decoration: none; font-size: 12px; }',
    '.gw-label__apts a:hover { text-decoration: underline; }',
    '.gw-label__cta { display: flex; align-items: center; justify-content: center; margin-top: 28px; padding: 0 14px; height: 40px; border-radius: 5px; background: #e53935; color: #fff !important; font-size: 14px; font-weight: 600; text-align: center; text-decoration: none !important; box-sizing: border-box; }',
    '.gw-label__cta:hover { background: #c62828; }',
    /* ghost-tap: на время после открытия тултипа глушим ссылки внутри карточки */
    '.gw-label.is-click-guard .gw-label__card, .gw-label.is-click-guard .gw-label__box { pointer-events: none !important; }',
    '.gw-root.is-coarse:not(.is-explore) .gw-label { pointer-events: none !important; }',
    '.gw-root.is-coarse.is-explore .gw-label { pointer-events: auto; }',
    '.gw-root.is-coarse .gw-label:not(.is-expanded) .gw-label__head { gap: 4px; max-width: 120px; padding: 2px 6px; font-size: 10px; }',
    '.gw-root.is-coarse .gw-label__tri { border-left-width: 4px; border-right-width: 4px; border-bottom-width: 7px; }',
    '.gw-root.is-coarse .gw-label__pointer { width: 14px; height: 8px; }',
    '.gw-root.is-coarse .gw-label.is-expanded .gw-label__box { width: min(280px, calc(100vw - 24px)); min-width: min(280px, calc(100vw - 24px)); max-width: min(280px, calc(100vw - 24px)); }',
    '.gw-root.is-coarse .gw-label.is-expanded .gw-label__head { font-size: 10px; padding: 2px 6px; max-width: none; }',
    '.gw-root.is-coarse .gw-label.is-expanded .gw-label__body { font-size: 11px; padding: 6px 10px 10px; }',
    '@media (prefers-reduced-motion: reduce) { .gw-label__box, .gw-label__body-wrap, .gw-label__body { transition: none; } }',
    '.gw-btn { appearance: none; border: 0; border-radius: 8px; background: rgba(255,255,255,0.95); color: #111; box-shadow: 0 1px 6px rgba(0,0,0,0.22); cursor: pointer; font: inherit; line-height: 1; margin: 0; padding: 0; }',
    '.gw-btn-close { position: absolute; top: 12px; right: 12px; z-index: 20; width: 40px; height: 40px; padding: 0; display: none; align-items: center; justify-content: center; }',
    '.gw-btn-close svg { display: block; width: 18px; height: 18px; }',
    '.gw-root.is-explore .gw-btn-close { display: flex; }',
    /* legacy corner btn — скрыт; вход через .gw-explore-gate */
    '.gw-btn-explore { display: none !important; }',
    '.gw-explore-gate { display: none; position: absolute; inset: 0; z-index: 7; align-items: center; justify-content: center; background: rgba(0,0,0,0.4); pointer-events: none; box-sizing: border-box; }',
    '.gw-root.is-coarse:not(.is-explore).has-explore-gate .gw-explore-gate { display: flex; }',
    '.gw-explore-gate__btn { pointer-events: auto; appearance: none; border: 0; min-height: 44px; min-width: 44px; padding: 12px 22px; border-radius: 8px; background: rgba(255,255,255,0.95); color: #111; box-shadow: 0 1px 6px rgba(0,0,0,0.22); cursor: pointer; font: inherit; font-size: 15px; font-weight: 600; line-height: 1.2; -webkit-tap-highlight-color: transparent; }',
    '.gw-root.is-explore .gw-explore-gate { display: none !important; }',
    '.gw-msg { padding: 16px; font-size: 14px; line-height: 1.45; color: #444; background: transparent; border: 0; border-radius: 0; }',
    '.gw-msg.is-error { color: #8a1f11; background: #fdecea; border: 1px solid #f5c2c0; border-radius: 6px; }',
    '.gw-msg.is-loading { color: #666; background: transparent; border: 0; box-shadow: none; margin: 0; }',
    '.gw-root.is-boot-loading { min-height: 240px; background: #fff; display: flex; align-items: center; justify-content: center; }',
    '.gw-root.is-boot-loading > .gw-msg.is-loading { padding: 24px; font-size: 15px; font-weight: 500; color: #666; text-align: center; }',
    '.gw-explore-layer { display: none; position: fixed; inset: 0; z-index: 2147483000; background: rgba(0,0,0,0.72); padding: 0; }',
    '.gw-root.is-explore .gw-explore-layer { display: block; }',
    '.gw-explore-inner { position: absolute; inset: 0; width: 100%; height: 100%; overflow: hidden; background: #111; }',
    '@media (min-width: 900px) {',
    '  .gw-explore-inner { inset: 5vh auto auto 50%; left: 50%; top: 5vh; width: min(96vw, 1400px); height: 90vh; transform: translateX(-50%); border-radius: 10px; overflow: hidden; box-shadow: 0 12px 40px rgba(0,0,0,0.45); }',
    '}',
    '.gw-explore-inner .gw-viewport { width: 100%; height: 100%; background: #1a1a1a; margin: 0; }',
    '.gw-explore-inner .gw-stage { cursor: grab; }',
    '.gw-explore-inner .gw-stage.is-dragging { cursor: grabbing; }',
    /* ── skin: card — чип на якоре, карточка прижата сверху ── */
    '.gw-root[data-label-skin="card"] .gw-label { font-family: "Exo 2", Exo2, sans-serif; }',
    '.gw-root[data-label-skin="card"] .gw-label__box { z-index: 9; }',
    '.gw-root[data-label-skin="card"] .gw-label.is-expanded .gw-label__box { z-index: 8; }',
    '.gw-root[data-label-skin="card"] .gw-label.is-expanded .gw-label__box { width: fit-content; min-width: 0; max-width: 220px; background: #fff; border-radius: 5px; box-shadow: 0 1px 5px rgba(0,0,0,0.18); flex-direction: column; }',
    '.gw-root[data-label-skin="card"] .gw-label.is-expanded .gw-label__box::before { content: none; }',
    '.gw-root[data-label-skin="card"] .gw-label.is-expanded .gw-label__head { display: inline-flex; flex-wrap: nowrap; align-items: center; gap: 6px; padding: 4px 9px !important; white-space: nowrap; width: fit-content; max-width: 100%; border: 0 !important; font-size: 13px; font-weight: 600; }',
    '.gw-root[data-label-skin="card"] .gw-label.is-compact.is-expanded .gw-label__head { padding: 4px 6px !important; }',
    '.gw-root[data-label-skin="card"] .gw-label.is-expanded .gw-label__text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 0 1 auto; font-weight: 600; }',
    '.gw-root[data-label-skin="card"] .gw-label__box .gw-label__status { display: none !important; }',
    '.gw-root[data-label-skin="card"] .gw-label__card { position: absolute; left: 0; bottom: 0; z-index: 8; width: 280px; min-width: 280px; max-width: 280px; visibility: hidden; pointer-events: none; font-family: "Exo 2", Exo2, sans-serif; }',
    '.gw-root[data-label-skin="card"] .gw-label.is-expanded .gw-label__card { z-index: 10; visibility: visible; pointer-events: auto; }',
    '.gw-root[data-label-skin="card"] .gw-label.is-expanded .gw-label__card::before { content: ""; position: absolute; left: 18%; width: 28%; height: 8px; bottom: -8px; pointer-events: auto; }',
    '.gw-root[data-label-skin="card"] .gw-label.is-expanded[data-expand-side="left"] .gw-label__card::before { left: auto; right: 18%; }',
    '.gw-root[data-label-skin="card"] .gw-label__card-inner { position: relative; display: flex; flex-direction: column; box-sizing: border-box; width: 100%; overflow: hidden; padding: 16px; background: transparent; border-radius: 5px; box-shadow: 0 4px 16px rgba(0,0,0,0.12); }',
    '.gw-root[data-label-skin="card"] .gw-label__card-inner::before { content: ""; position: absolute; inset: 0; z-index: 0; background: #fff; opacity: 0.85; border-radius: 5px; pointer-events: none; }',
    '.gw-root[data-label-skin="card"] .gw-label__card-inner > * { position: relative; z-index: 1; }',
    '.gw-root[data-label-skin="card"] .gw-label__card-head { display: flex; flex-wrap: nowrap; align-items: center; gap: 6px; padding: 0 0 8px; margin: 0; font-size: 14px; font-weight: 700; line-height: 1.25; color: #000; box-sizing: border-box; width: 100%; }',
    '.gw-root[data-label-skin="card"] .gw-label__card-head .gw-label__text { color: #000 !important; font-weight: 700; }',
    '.gw-root[data-label-skin="card"] .gw-label__card-head .gw-label__status { color: #000 !important; font-weight: 400; font-size: 14px; display: inline; flex: 0 0 auto; }',
    '.gw-root[data-label-skin="card"] .gw-label__card-head .gw-label__text { overflow: visible; text-overflow: unset; white-space: nowrap; flex: 0 1 auto; min-width: 0; }',
    '.gw-root[data-label-skin="card"] .gw-label__card-head:not(:last-child) { border-bottom: 1px solid #000; margin-bottom: 14px; }',
    '.gw-root[data-label-skin="card"] .gw-label__card-head .gw-label__tri { border-left-width: 5px; border-right-width: 5px; border-bottom-width: 8px; }',
    '.gw-root[data-label-skin="card"] .gw-label__card .gw-label__body { padding: 0; width: 100%; font-size: 12px; line-height: 1.45; color: #000; }',
    '.gw-root[data-label-skin="card"] .gw-label__card .gw-label__content { margin-bottom: 6px; }',
    '.gw-root[data-label-skin="card"] .gw-label__card .gw-label__meta-line { font-size: 12px; font-weight: 400; color: #000; margin-bottom: 4px; line-height: 1.45; }',
    '.gw-root[data-label-skin="card"] .gw-label__card .gw-label__meta-line:last-of-type { margin-bottom: 0; }',
    '.gw-root[data-label-skin="card"] .gw-label__card .gw-label__badges { gap: 8px; margin: 22px 0 0; }',
    '.gw-root[data-label-skin="card"] .gw-label__card .gw-label__badge { padding: 5px 10px; border-radius: 5px; border: 1px solid #e53935; font-size: 12px; font-weight: 700; color: #000; background: transparent; line-height: 1.2; }',
    '.gw-root[data-label-skin="card"] .gw-label__card .gw-label__cta { display: flex; align-items: center; justify-content: center; margin-top: 28px; padding: 0 14px; height: 40px; border-radius: 5px; font-size: 14px; font-weight: 600; font-family: inherit; background: #e53935; color: #fff !important; box-sizing: border-box; }',
    '.gw-root[data-label-skin="card"].is-coarse .gw-label.is-expanded .gw-label__box { width: fit-content; min-width: 0; max-width: 120px; }',
    '.gw-root[data-label-skin="card"].is-coarse .gw-label.is-expanded .gw-label__head { font-size: 10px; padding: 2px 6px !important; max-width: 120px; font-weight: 600; }',
    '.gw-root[data-label-skin="card"].is-coarse .gw-label.is-expanded .gw-label__card { width: min(300px, calc(100vw - 24px)); min-width: min(300px, calc(100vw - 24px)); max-width: min(300px, calc(100vw - 24px)); }',
    '.gw-root[data-label-skin="card"].is-coarse .gw-label__card-inner { padding: 16px; }',
    '.gw-root[data-label-skin="card"].is-coarse .gw-label__card-head { font-size: 14px; padding: 0 0 8px; }',
    '.gw-root[data-label-skin="card"].is-coarse .gw-label__card .gw-label__body { font-size: 12px; padding: 0; }',
    '@media (prefers-reduced-motion: reduce) { .gw-root[data-label-skin="card"] .gw-label__card { transition: none; } }'
  ].join('\n');

  function GenplanWidgetInstance(host, options) {
    this.host = host;
    this.options = options;
    this.shadow = null;
    this.data = null;
    this.destroyed = false;
    this.exploring = false;
    this.widthSpec = normalizeWidth(options.width);
    this.maxHeight = normalizeMaxHeight(options.maxHeight);
    this.minZoom = normalizeZoomMult(options.minZoom, 1);
    this.maxZoom = Math.max(this.minZoom, normalizeZoomMult(options.maxZoom, 4));
    this._offsetXFrac = normalizeOffset01(options.offsetX, 0);
    this._offsetYFrac = normalizeOffset01(options.offsetY, 0);
    this.offsetBottom = normalizeOffsetPx(options.offsetBottom);
    this.locale = Object.assign({}, DEFAULT_LOCALE, options.locale || {});
    this.exploreFullscreen = options.exploreFullscreen !== false;
    this.openLinksInNewTab = options.openLinksInNewTab !== false;
    this.idleHighlight = options.idleHighlight !== false;
    this.labelSkin = normalizeLabelSkin(options.labelSkin || options.tooltipSkin || options.skin);
    this._highlight = normalizeHighlightOpts(options.highlight, HL_DEFAULT);

    this._fitScale = 1;
    this._stageW = 0;
    this._stageH = 0;
    this._vpW = 0;
    this._vpH = 0;
    this._imgW = 0;
    this._imgH = 0;
    this._inlinePannable = false;
    this._inlineReady = false;
    this._inlineSnap = null;
    this._labelsBaseScale = 0;
    this._pointerInside = false;
    this._showcaseTimer = null;
    this._showcaseIndex = 0;
    this._showcaseIds = [];
    this._showcaseObjectId = null;
    this._onShowcaseTick = this._onShowcaseTick.bind(this);

    this._scale = 1;
    this._tx = 0;
    this._ty = 0;
    this._minScale = 1;
    this._maxScale = 6;

    this._pointers = new Map();
    this._pinchStartDist = 0;
    this._pinchStartScale = 1;
    this._panStart = null;
    this._moved = false;
    this._activeObjectId = null;
    this._hoverObjectId = null;
    this._hoverClearTimer = null;
    this._lastPointerX = null;
    this._lastPointerY = null;
    this._objectsById = {};
    this._scrollLockHeld = 0;

    this._onResize = this._onResize.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._ro = null;
    this._heightClippers = [];
    this._els = {};
  }

  GenplanWidgetInstance.prototype._availableHeight = function () {
    return resolveContainerHeight(this.host, this.maxHeight, this._heightClippers || []);
  };

  GenplanWidgetInstance.prototype.mount = function () {
    var self = this;
    this._heightClippers = collectHeightClippers(this.host);
    this.host.innerHTML = '';
    this.shadow = this.host.attachShadow({ mode: 'open' });

    var style = document.createElement('style');
    style.textContent = WIDGET_CSS;
    this.shadow.appendChild(style);

    var fontHref = exo2StylesheetHref();
    if (fontHref) {
      var fontLink = document.createElement('link');
      fontLink.rel = 'stylesheet';
      fontLink.href = fontHref;
      this.shadow.appendChild(fontLink);
    }

    var root = document.createElement('div');
    root.className = 'gw-root is-boot-loading';
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', this.locale.ariaLabel);
    this.shadow.appendChild(root);
    this._els.root = root;
    root.setAttribute('data-label-skin', this.labelSkin);
    this._applyHighlightCssVars();
    this._syncCoarseClass();

    var msg = document.createElement('div');
    msg.className = 'gw-msg is-loading';
    msg.textContent = this.locale.loading;
    root.appendChild(msg);
    this._els.msg = msg;

    this._load().then(function () {
      if (self.destroyed) return;
      root.classList.remove('is-boot-loading');
      self._render();
    }).catch(function (err) {
      if (self.destroyed) return;
      root.classList.remove('is-boot-loading');
      self._showError((err && err.message) || self.locale.error);
    });

    return this;
  };

  GenplanWidgetInstance.prototype.destroy = function () {
    if (this.destroyed) return;
    this.destroyed = true;
    this._cancelHoverClear();
    this._stopIdleHighlight();
    if (this.exploring) {
      this._exitExplore(true);
    }
    while (this._scrollLockHeld > 0) {
      releaseScrollLock();
      this._scrollLockHeld -= 1;
    }
    if (this._ro) {
      try { this._ro.disconnect(); } catch (e) { /* ignore */ }
      this._ro = null;
    }
    window.removeEventListener('resize', this._onResize);
    document.removeEventListener('keydown', this._onKeyDown);
    if (this.shadow) {
      this.shadow.innerHTML = '';
    }
    this.host.innerHTML = '';
    this._els = {};
    this.data = null;
    this._objectsById = {};
    this._activeObjectId = null;
    this._hoverObjectId = null;
  };

  GenplanWidgetInstance.prototype.getState = function () {
    return {
      kvartalId: this.options.kvartalId,
      activeObjectId: this._activeObjectId,
      exploring: !!this.exploring
    };
  };

  GenplanWidgetInstance.prototype._showError = function (text) {
    var root = this._els.root;
    if (!root) return;
    root.innerHTML = '';
    root.classList.remove('is-boot-loading', 'is-explore');
    var msg = document.createElement('div');
    msg.className = 'gw-msg is-error';
    msg.setAttribute('role', 'alert');
    msg.textContent = text || this.locale.error;
    root.appendChild(msg);
    this._els.msg = msg;
  };

  GenplanWidgetInstance.prototype._applyHighlightCssVars = function () {
    var root = this._els.root;
    if (!root) return;
    var h = this._highlight;
    root.style.setProperty('--gw-hl-color', h.color);
    root.style.setProperty('--gw-hl-opacity', String(h.opacity));
    root.style.setProperty('--gw-idle-opacity', String(h.idleOpacity));
    root.style.setProperty('--gw-stroke-opacity', String(Math.max(0, Math.min(1, h.opacity * 0.7))));
  };

  GenplanWidgetInstance.prototype._syncCoarseClass = function () {
    if (!this._els.root) return;
    this._els.root.classList.toggle('is-coarse', isCoarsePointer());
    this._syncMobileLabelsVisibility();
    this._syncExploreGate();
  };

  GenplanWidgetInstance.prototype._syncExploreGate = function () {
    var root = this._els && this._els.root;
    if (!root) return;
    var show = !!(this.exploreFullscreen && allowsExploreMode() && isCoarsePointer() && !this.exploring);
    root.classList.toggle('has-explore-gate', show);
    if (this._els.exploreGate) {
      this._els.exploreGate.setAttribute('aria-hidden', show ? 'false' : 'true');
    }
  };

  GenplanWidgetInstance.prototype._syncMobileLabelsVisibility = function () {
    if (!this._els.root) return;
    // desktop и mobile — заголовки видны (на mobile compact: только ▲ если showTitleMobile=0)
    this._els.root.classList.add('is-labels-visible');
  };

  GenplanWidgetInstance.prototype._stopIdleHighlight = function () {
    if (this._showcaseTimer) {
      clearInterval(this._showcaseTimer);
      this._showcaseTimer = null;
    }
    this._clearShowcaseHighlight();
  };

  GenplanWidgetInstance.prototype._clearShowcaseHighlight = function () {
    var stage = this._els.stage;
    if (stage) {
      stage.querySelectorAll('.gw-poly.is-showcase').forEach(function (el) {
        el.classList.remove('is-showcase');
      });
    }
    this._showcaseObjectId = null;
  };

  GenplanWidgetInstance.prototype._shouldRunIdleHighlight = function () {
    if (!this.idleHighlight || this.destroyed) return false;
    if (prefersReducedMotion()) return false;
    if (!this.data || !this._els.stage) return false;
    if (this._activeObjectId != null) return false;
    if (this._hoverObjectId != null) return false;
    if (isCoarsePointer()) {
      // мобилка: только неувеличенный вид (не explore)
      return !this.exploring;
    }
    // десктоп: пока курсор вне карты
    return !this._pointerInside;
  };

  GenplanWidgetInstance.prototype._rebuildShowcaseIds = function () {
    var ids = [];
    var objects = (this.data && this.data.objects) || [];
    for (var i = 0; i < objects.length; i++) {
      var o = objects[i];
      if (o && o.id != null && o.points && o.points.length >= 3) ids.push(String(o.id));
    }
    this._showcaseIds = ids;
    if (this._showcaseIndex >= ids.length) this._showcaseIndex = 0;
  };

  GenplanWidgetInstance.prototype._onShowcaseTick = function () {
    if (!this._shouldRunIdleHighlight()) {
      this._clearShowcaseHighlight();
      return;
    }
    var stage = this._els.stage;
    if (!stage || !this._showcaseIds.length) return;
    this._clearShowcaseHighlight();
    var id = this._showcaseIds[this._showcaseIndex % this._showcaseIds.length];
    this._showcaseIndex = (this._showcaseIndex + 1) % this._showcaseIds.length;
    this._showcaseObjectId = id;
    this._polysById(stage, id).forEach(function (el) {
      if (!el.classList.contains('is-active')) el.classList.add('is-showcase');
    });
  };

  GenplanWidgetInstance.prototype._startIdleHighlight = function () {
    this._stopIdleHighlight();
    if (!this.idleHighlight || prefersReducedMotion()) return;
    this._rebuildShowcaseIds();
    if (!this._showcaseIds.length) return;
    this._onShowcaseTick();
    this._showcaseTimer = setInterval(this._onShowcaseTick, 1400);
  };

  GenplanWidgetInstance.prototype._syncIdleHighlight = function () {
    if (this._shouldRunIdleHighlight()) {
      if (!this._showcaseTimer) this._startIdleHighlight();
    } else {
      this._clearShowcaseHighlight();
    }
  };

  GenplanWidgetInstance.prototype._apiUrl = function () {
    var base = this.options.apiBase || detectApiBase();
    if (!base) {
      throw new Error('Не задан apiBase и не удалось определить URL из script.src. Передайте options.apiBase.');
    }
    // apiBase обычно уже содержит ?ctr=genplans
    var join = base.indexOf('?') >= 0 ? '&' : '?';
    return base + join + 'act=widget_data&kvartal_id=' + encodeURIComponent(this.options.kvartalId);
  };

  GenplanWidgetInstance.prototype._load = function () {
    var self = this;
    var url = this._apiUrl();
    return fetch(url, { credentials: 'omit', cache: 'no-cache' }).then(function (res) {
      if (!res.ok) throw new Error(self.locale.error + ' (HTTP ' + res.status + ')');
      return res.json();
    }).then(function (json) {
      if (!json || json.success === false) {
        throw new Error((json && json.message) || self.locale.error);
      }
      self.data = json;
      self._objectsById = {};
      (json.objects || []).forEach(function (obj) {
        if (obj && obj.id != null) self._objectsById[String(obj.id)] = obj;
      });
      return json;
    });
  };

  GenplanWidgetInstance.prototype._render = function () {
    var self = this;
    var data = this.data;
    var root = this._els.root;
    root.innerHTML = '';

    this._imgW = data.imageWidth;
    this._imgH = data.imageHeight;

    var viewport = document.createElement('div');
    viewport.className = 'gw-viewport';
    root.appendChild(viewport);
    this._els.viewport = viewport;

    var stage = this._buildMapStage(true);
    viewport.appendChild(stage);
    this._els.stage = stage;
    var labelsOverlay = this._buildLabelsOverlay(true);
    viewport.appendChild(labelsOverlay);

    // Mobile gate: оверлей + кнопка по центру (единственный вход в explore)
    var exploreGate = document.createElement('div');
    exploreGate.className = 'gw-explore-gate';
    exploreGate.setAttribute('aria-hidden', 'true');
    var gateBtn = document.createElement('button');
    gateBtn.type = 'button';
    gateBtn.className = 'gw-explore-gate__btn';
    gateBtn.textContent = this.locale.explore;
    gateBtn.setAttribute('aria-label', this.locale.explore);
    gateBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (self.exploreFullscreen) self._enterExplore();
    });
    exploreGate.appendChild(gateBtn);
    root.appendChild(exploreGate);
    this._els.exploreGate = exploreGate;
    this._els.exploreGateBtn = gateBtn;
    this._syncExploreGate();

    // Explore overlay
    var exploreLayer = document.createElement('div');
    exploreLayer.className = 'gw-explore-layer';
    exploreLayer.setAttribute('aria-hidden', 'true');
    var exploreInner = document.createElement('div');
    exploreInner.className = 'gw-explore-inner';

    var exploreViewport = document.createElement('div');
    exploreViewport.className = 'gw-viewport';
    exploreInner.appendChild(exploreViewport);

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'gw-btn gw-btn-close';
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6.4 6.4l11.2 11.2M17.6 6.4L6.4 17.6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
    closeBtn.setAttribute('aria-label', this.locale.close);
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      self._exitExplore();
    });
    exploreInner.appendChild(closeBtn);

    exploreLayer.appendChild(exploreInner);
    root.appendChild(exploreLayer);
    this._els.exploreLayer = exploreLayer;
    this._els.exploreInner = exploreInner;
    this._els.exploreViewport = exploreViewport;
    this._els.closeBtn = closeBtn;

    // wheel на explore-viewport вешается в _cloneStageIntoExplore (viewport пересоздаётся)

    viewport.addEventListener('wheel', function (ev) {
      if (self.destroyed || self.exploring) return;
      // мобилка: зум/скролл карты только в режиме «Увеличить»
      if (isCoarsePointer()) return;
      ev.preventDefault();
      var factor = ev.deltaY < 0 ? 1.1 : 1 / 1.1;
      self._setScaleAt(self._scale * factor, ev.clientX, ev.clientY, viewport);
      self._syncOffsetFromPan();
    }, { passive: false });

    // десктоп: курсор в карте → стоп showcase; вне → снова крутим
    viewport.addEventListener('pointerenter', function () {
      self._pointerInside = true;
      self._clearShowcaseHighlight();
    });
    viewport.addEventListener('pointerleave', function () {
      self._pointerInside = false;
      self._syncIdleHighlight();
    });

    this._bindStageInteractions(stage, viewport, false);

    this._heightClippers = collectHeightClippers(this.host);
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(function () { self._onResize(); });
      this._ro.observe(this.host);
      for (var hc = 0; hc < this._heightClippers.length; hc++) {
        try { this._ro.observe(this._heightClippers[hc]); } catch (e) { /* ignore */ }
      }
    }
    window.addEventListener('resize', this._onResize);

    this._syncCoarseClass();
    this._layoutFit();
    this._startIdleHighlight();
  };

  GenplanWidgetInstance.prototype._buildMapStage = function (storeEls) {
    var data = this.data;
    var stage = document.createElement('div');
    stage.className = 'gw-stage';

    var img = document.createElement('img');
    img.src = data.imageUrl;
    img.alt = data.title || 'Интерактивный план';
    img.draggable = false;
    img.setAttribute('role', 'img');
    stage.appendChild(img);

    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + data.imageWidth + ' ' + data.imageHeight);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    svg.setAttribute('aria-hidden', 'false');
    stage.appendChild(svg);

    var objects = data.objects || [];
    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];
      if (!obj) continue;
      var isPoint = obj.kind === 'point' || !obj.points || obj.points.length < 3;
      if (!isPoint && obj.points.length >= 3) {
        var poly = document.createElementNS(svgNS, 'polygon');
        poly.setAttribute('points', pointsToSvgAttr(obj.points, data.imageHeight));
        poly.setAttribute('class', 'gw-poly');
        poly.setAttribute('tabindex', '0');
        poly.setAttribute('role', 'button');
        poly.setAttribute('aria-label', obj.titleText || ('Объект ' + obj.id));
        poly.dataset.objectId = String(obj.id);
        if (this._activeObjectId && String(this._activeObjectId) === String(obj.id)) {
          poly.classList.add('is-active');
        }
        svg.appendChild(poly);
      }
    }

    if (storeEls) {
      this._els.img = img;
      this._els.svg = svg;
    }

    return stage;
  };

  GenplanWidgetInstance.prototype._buildLabelsOverlay = function (storeEls) {
    var data = this.data;
    var labels = document.createElement('div');
    labels.className = 'gw-labels-overlay';

    var objects = data.objects || [];
    for (var j = 0; j < objects.length; j++) {
      var o = objects[j];
      if (!o || (o.labelX == null && o.labelY == null && (!o.points || !o.points.length))) continue;
      labels.appendChild(this._buildLabelElement(o, data));
    }

    if (storeEls) {
      this._els.labels = labels;
    }

    return labels;
  };

  GenplanWidgetInstance.prototype._shouldShowTitleChip = function (obj) {
    if (!obj) return true;
    if (isCoarsePointer()) return obj.showTitleMobile !== false;
    return obj.showTitleDesktop !== false;
  };

  GenplanWidgetInstance.prototype._objectHasExpandableBody = function (obj) {
    if (!obj) return false;
    if (obj.statusText) return true;
    return this._objectHasLabelBody(obj);
  };

  GenplanWidgetInstance.prototype._objectHasLabelBody = function (obj) {
    if (!obj) return false;
    if (obj.contentHtml) return true;
    if (obj.metaDelivery || obj.metaAddress) return true;
    if (obj.floorsLabel || obj.sectionsLabel) return true;
    if (obj.aptLinks && obj.aptLinks.length) return true;
    if (obj.ctaLabel && obj.ctaUrl) return true;
    return false;
  };

  GenplanWidgetInstance.prototype._isCardSkin = function () {
    return this.labelSkin === 'card';
  };

  /** В карточке только номер (без слова «Дом»), как в макете. */
  GenplanWidgetInstance.prototype._cardHeadNumber = function (o) {
    var raw = '';
    if (o && o.titleText) raw = String(o.titleText);
    else if (o && o.titleHtml) {
      var d = document.createElement('div');
      d.innerHTML = o.titleHtml;
      raw = String(d.textContent || '');
    }
    raw = raw.replace(/\s+/g, ' ').trim();
    raw = raw.replace(/^(дом)\s+/i, '');
    return raw;
  };

  GenplanWidgetInstance.prototype._makeTri = function (tone, color) {
    var tri = document.createElement('span');
    tri.className = 'gw-label__tri';
    tri.style.borderBottomColor = color || markerToneColor(tone || 'muted');
    tri.setAttribute('aria-hidden', 'true');
    return tri;
  };

  GenplanWidgetInstance.prototype._isLinkClickSuppressed = function () {
    return Date.now() < (this._suppressLinkClicksUntil || 0);
  };

  GenplanWidgetInstance.prototype._armClickGuard = function (labelEl) {
    if (!labelEl || !isCoarsePointer()) return;
    this._suppressLinkClicksUntil = Date.now() + CTA_SUPPRESS_MS;
    labelEl.classList.add('is-click-guard');
    if (labelEl._gwClickGuardTimer) clearTimeout(labelEl._gwClickGuardTimer);
    labelEl._gwClickGuardTimer = setTimeout(function () {
      labelEl._gwClickGuardTimer = null;
      labelEl.classList.remove('is-click-guard');
    }, CTA_SUPPRESS_MS);
  };

  /** Перед hash-навигацией закрываем explore (иначе scroll-lock + оверлей глотают скролл на mobile). */
  GenplanWidgetInstance.prototype._navigateHashFromCta = function (hash) {
    var self = this;
    if (!hash) return;
    // Снимаем suppress — это осознанный тап по CTA, не ghost
    this._suppressLinkClicksUntil = 0;
    if (this.exploring) {
      this._exitExplore();
      // дать layout/unlock отработать до scrollIntoView
      setTimeout(function () {
        if (self.destroyed) return;
        scrollHostPageToHash(hash);
      }, 50);
      return;
    }
    scrollHostPageToHash(hash);
  };

  GenplanWidgetInstance.prototype._bindHostLink = function (anchor, href) {
    var self = this;
    var url = String(href || (anchor && anchor.getAttribute('href')) || '').trim();
    var hash = isHashHref(url) ? (hashFromHref(url) || (isHashOnlyHref(url) ? url : '')) : '';

    if (hash && hash.length > 1) {
      // Не оставляем href="#…" — из‑за <base href="/"> браузер показывает em-nsk.ru/#…
      anchor.setAttribute('href', samePageHrefForHash(hash));
      anchor.removeAttribute('target');
      anchor.removeAttribute('rel');
      anchor.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (self._isLinkClickSuppressed()) return;
        self._navigateHashFromCta(hash);
      });
      return;
    }
    if (self.openLinksInNewTab) {
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
    }
    anchor.addEventListener('click', function (e) {
      e.stopPropagation();
      if (self._isLinkClickSuppressed()) {
        e.preventDefault();
      }
    });
  };

  GenplanWidgetInstance.prototype._buildLabelBody = function (o, self) {
    var body = document.createElement('div');
    body.className = 'gw-label__body';

    if (o.contentHtml) {
      var content = document.createElement('div');
      content.className = 'gw-label__content';
      content.innerHTML = o.contentHtml;
      body.appendChild(content);
    }
    if (o.metaDelivery) {
      var d1 = document.createElement('span');
      d1.className = 'gw-label__meta-line';
      d1.textContent = o.metaDelivery;
      body.appendChild(d1);
    }
    if (o.metaAddress) {
      var d2 = document.createElement('span');
      d2.className = 'gw-label__meta-line';
      d2.textContent = o.metaAddress;
      body.appendChild(d2);
    }
    if (o.floorsLabel || o.sectionsLabel) {
      var badges = document.createElement('div');
      badges.className = 'gw-label__badges';
      if (o.floorsLabel) {
        var b1 = document.createElement('span');
        b1.className = 'gw-label__badge';
        b1.textContent = o.floorsLabel;
        badges.appendChild(b1);
      }
      if (o.sectionsLabel) {
        var b2 = document.createElement('span');
        b2.className = 'gw-label__badge';
        b2.textContent = o.sectionsLabel;
        badges.appendChild(b2);
      }
      body.appendChild(badges);
    }
    if (o.aptLinks && o.aptLinks.length) {
      var apts = document.createElement('div');
      apts.className = 'gw-label__apts';
      o.aptLinks.forEach(function (link) {
        var a = document.createElement('a');
        a.href = link.url;
        a.textContent = link.label;
        if (self.openLinksInNewTab) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        a.addEventListener('click', function (e) {
          e.stopPropagation();
          if (self._isLinkClickSuppressed()) e.preventDefault();
        });
        apts.appendChild(a);
      });
      body.appendChild(apts);
    }
    if (o.ctaLabel && o.ctaUrl) {
      var cta = document.createElement('a');
      cta.className = 'gw-label__cta';
      cta.href = o.ctaUrl;
      cta.textContent = o.ctaLabel;
      this._bindHostLink(cta, o.ctaUrl);
      body.appendChild(cta);
    }

    return body;
  };

  GenplanWidgetInstance.prototype._buildCardHead = function (o, showTitle, tone, markerColor) {
    var head = document.createElement('div');
    head.className = 'gw-label__card-head';
    var num = this._cardHeadNumber(o);
    if (num) {
      var t = document.createElement('span');
      t.className = 'gw-label__text';
      t.textContent = num;
      head.appendChild(t);
    }
    head.appendChild(this._makeTri(tone, markerColor));
    if (o.statusText) {
      var st = document.createElement('span');
      st.className = 'gw-label__status';
      st.textContent = o.statusText;
      head.appendChild(st);
    }
    return head;
  };

  GenplanWidgetInstance.prototype._buildLabelElement = function (o, data) {
    var self = this;
    var anchor = this._labelAnchor(o);
    var showTitle = this._shouldShowTitleChip(o);
    var tone = o.statusTone || 'muted';
    var markerColor = resolveMarkerColor(o);
    var expandable = this._objectHasExpandableBody(o);
    var hasBody = this._objectHasLabelBody(o);

    var label = document.createElement('div');
    label.className = 'gw-label' + (showTitle ? ' is-title' : ' is-compact') + (expandable ? ' gw-label--expandable' : '');
    label.dataset.objectId = String(o.id);
    label.dataset.anchorX = String(anchor.xSvg);
    label.dataset.anchorY = String(anchor.ySvg);
    label.dataset.shiftX = '0';
    label.dataset.shiftY = '0';

    var box = document.createElement('div');
    box.className = 'gw-label__box';

    var head = document.createElement('div');
    head.className = 'gw-label__head';
    head.appendChild(this._makeTri(tone, markerColor));
    if (showTitle) {
      var chipText = document.createElement('span');
      chipText.className = 'gw-label__text';
      chipText.textContent = this._cardHeadNumber(o);
      head.appendChild(chipText);
    }
    if (o.statusText) {
      var st = document.createElement('span');
      st.className = 'gw-label__status';
      st.textContent = o.statusText;
      head.appendChild(st);
    }
    box.appendChild(head);

    var card = null;
    if (this._isCardSkin() && expandable) {
      card = document.createElement('div');
      card.className = 'gw-label__card';
      var inner = document.createElement('div');
      inner.className = 'gw-label__card-inner';
      inner.appendChild(this._buildCardHead(o, showTitle, tone, markerColor));
      if (hasBody) inner.appendChild(this._buildLabelBody(o, self));
      card.appendChild(inner);
    } else if (hasBody) {
      var bodyWrap = document.createElement('div');
      bodyWrap.className = 'gw-label__body-wrap';
      bodyWrap.appendChild(this._buildLabelBody(o, self));
      box.appendChild(bodyWrap);
    }

    var pointer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    pointer.setAttribute('class', 'gw-label__pointer');
    pointer.setAttribute('viewBox', '0 0 16 9');
    pointer.setAttribute('aria-hidden', 'true');
    var poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    poly.setAttribute('points', '0,0 16,0 8,9');
    pointer.appendChild(poly);

    label.appendChild(box);
    if (card) label.appendChild(card);
    label.appendChild(pointer);
    return label;
  };

  GenplanWidgetInstance.prototype._viewportForStage = function (stage) {
    return stage && stage.parentElement ? stage.parentElement : null;
  };

  GenplanWidgetInstance.prototype._labelsOverlayForStage = function (stage) {
    var vp = this._viewportForStage(stage);
    return vp ? vp.querySelector('.gw-labels-overlay') : null;
  };

  GenplanWidgetInstance.prototype._syncExpandedOverlayClass = function (stage) {
    var overlay = this._labelsOverlayForStage(stage);
    if (!overlay) return;
    var has = !!overlay.querySelector('.gw-label.is-expanded, .gw-label[data-expand-pending="1"]');
    overlay.classList.toggle('has-expanded', has);
    if (this._els && this._els.root) {
      this._els.root.classList.toggle('has-label-expanded', has);
    }
    this._syncObscuredLabels(stage);
  };

  /** Прячет чужие чипы, которые попадают под открытую (полупрозрачную) карточку. */
  GenplanWidgetInstance.prototype._syncObscuredLabels = function (stage) {
    var overlay = this._labelsOverlayForStage(stage);
    if (!overlay) return;
    var expanded = overlay.querySelector('.gw-label.is-expanded');
    var nodes = overlay.querySelectorAll('.gw-label');
    var i;
    if (!expanded) {
      for (i = 0; i < nodes.length; i++) nodes[i].classList.remove('is-obscured');
      return;
    }
    var card = this._isCardSkin()
      ? (expanded.querySelector('.gw-label__card') || expanded.querySelector('.gw-label__box'))
      : expanded.querySelector('.gw-label__box');
    if (!card) {
      for (i = 0; i < nodes.length; i++) nodes[i].classList.remove('is-obscured');
      return;
    }
    var cr = card.getBoundingClientRect();
    if (!cr.width || !cr.height) {
      for (i = 0; i < nodes.length; i++) nodes[i].classList.remove('is-obscured');
      return;
    }
    var pad = 2;
    for (i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el === expanded) {
        el.classList.remove('is-obscured');
        continue;
      }
      var chip = el.querySelector('.gw-label__box') || el;
      var br = chip.getBoundingClientRect();
      var hit = br.right > cr.left + pad
        && br.left < cr.right - pad
        && br.bottom > cr.top + pad
        && br.top < cr.bottom - pad;
      el.classList.toggle('is-obscured', hit);
    }
  };

  GenplanWidgetInstance.prototype._labelElById = function (stage, objectId) {
    var root = this._labelsOverlayForStage(stage);
    if (!root || objectId == null) return null;
    return root.querySelector('.gw-label[data-object-id="' + String(objectId) + '"]');
  };

  GenplanWidgetInstance.prototype._applyLabelPlacement = function (el, viewport) {
    if (!el || !viewport) return;
    var S = this._scale;
    var ax = parseFloat(el.dataset.anchorX || '0') || 0;
    var ay = parseFloat(el.dataset.anchorY || '0') || 0;
    var dx = parseFloat(el.dataset.shiftX || '0') || 0;
    var dy = parseFloat(el.dataset.shiftY || '0') || 0;
    var box = el.querySelector('.gw-label__box');
    var head = el.querySelector('.gw-label__head');
    var pointer = el.querySelector('.gw-label__pointer');
    el.style.left = (this._tx + ax * S) + 'px';
    el.style.top = (this._ty + ay * S) + 'px';
    if (!box) return;

    var cardSkin = this._isCardSkin();
    var boxDx = cardSkin ? 0 : dx;
    var boxDy = cardSkin ? 0 : dy;
    var pointerBoxDy = boxDy;

    if (!cardSkin && el.classList.contains('is-below')) {
      // низ заголовка на якоре; тело раскрывается вниз (хвостик скрыт)
      var headH = (head && head.offsetHeight) ? head.offsetHeight : 28;
      box.style.top = '0';
      box.style.bottom = 'auto';
      box.style.transform = 'translate(calc(-50% + ' + boxDx + 'px), ' + (-headH + boxDy) + 'px)';
      if (pointer) pointer.style.transform = 'translate(-50%, 0)';
    } else {
      // idle / раскрытие вверх: кончик хвостика на якоре → бокс выше на LABEL_POINTER_H
      box.style.top = 'auto';
      box.style.bottom = '0';
      box.style.transform = 'translate(calc(-50% + ' + boxDx + 'px), ' + (-boxDy - (LABEL_POINTER_H - LABEL_POINTER_OVERLAP)) + 'px)';
      if (pointer) pointer.style.transform = 'translate(-50%, ' + (-pointerBoxDy) + 'px)';
    }

    if (cardSkin) this._applyCardBesidePlacement(el);

    // Idle-чип у края viewport сдвигаем внутрь; якорь (pointer) остаётся на месте.
    if (!el.classList.contains('is-expanded')) {
      var anchorX = this._tx + ax * S;
      var anchorY = this._ty + ay * S;
      var vw = viewport.clientWidth || 0;
      var vh = viewport.clientHeight || 0;
      if (anchorX >= 0 && anchorX <= vw && anchorY >= 0 && anchorY <= vh) {
        var bw = box.offsetWidth || 0;
        var bh = box.offsetHeight || 0;
        if (bw > 0 && bh > 0) {
          var margin = 4;
          var clampDx = boxDx;
          var clampDy = boxDy;
          var left = anchorX + clampDx - bw / 2;
          var right = anchorX + clampDx + bw / 2;
          if (right > vw - margin) clampDx -= right - (vw - margin);
          left = anchorX + clampDx - bw / 2;
          if (left < margin) clampDx += margin - left;

          var lift = LABEL_POINTER_H - LABEL_POINTER_OVERLAP;
          var bottom = anchorY - clampDy - lift;
          var top = bottom - bh;
          if (top < margin) clampDy -= margin - top;
          bottom = anchorY - clampDy - lift;
          if (bottom > vh - margin) clampDy += bottom - (vh - margin);

          box.style.transform = 'translate(calc(-50% + ' + clampDx + 'px), ' + (-clampDy - lift) + 'px)';
        }
      }
    }
  };

  GenplanWidgetInstance.prototype._chipMetrics = function (el) {
    var box = el.querySelector('.gw-label__box');
    var head = el.querySelector('.gw-label__head');
    var idleW = (box && box.offsetWidth) ? box.offsetWidth : 40;
    var chipH = (head && head.offsetHeight) ? head.offsetHeight : ((box && box.offsetHeight) ? box.offsetHeight : 28);
    var lift = LABEL_POINTER_H - LABEL_POINTER_OVERLAP;
    return { idleW: idleW, chipH: chipH, lift: lift };
  };

  GenplanWidgetInstance.prototype._cardAboveYFromChip = function (el) {
    var m = this._chipMetrics(el);
    // Вплотную к верху чипа (как в макете): без зазора, без наезда.
    return -(m.lift + m.chipH + LABEL_CARD_V_GAP);
  };

  GenplanWidgetInstance.prototype._chipLocalRect = function (el) {
    var m = this._chipMetrics(el);
    return {
      left: -m.idleW / 2,
      right: m.idleW / 2,
      top: -m.lift - m.chipH,
      bottom: -m.lift,
      idleW: m.idleW,
      chipH: m.chipH,
      lift: m.lift
    };
  };

  GenplanWidgetInstance.prototype._cardLocalRect = function (opt, cardW, cardH, dx, dy) {
    var y = opt.y - (dy || 0);
    var x = opt.x + (dx || 0);
    return { left: x, right: x + cardW, top: y - cardH, bottom: y };
  };

  GenplanWidgetInstance.prototype._cardOverlapsChip = function (cardR, chipR, yMode) {
    if (yMode === 'beside') return false;
    var slack = 1;
    var xOverlap = cardR.right > chipR.left + slack && cardR.left < chipR.right - slack;
    if (!xOverlap) return false;
    return cardR.bottom > chipR.top + slack && cardR.top < chipR.bottom - slack;
  };

  GenplanWidgetInstance.prototype._cardViewportOverflow = function (opt, cardW, cardH, dx, dy, anchorX, anchorY, vw, vh, margin) {
    var effY = opt.y - (dy || 0);
    var effX = opt.x + (dx || 0);
    var left = anchorX + effX;
    var bottom = anchorY + effY;
    var top = bottom - cardH;
    var right = left + cardW;
    return Math.max(0, margin - left, margin - top, right - (vw - margin), bottom - (vh - margin));
  };

  GenplanWidgetInstance.prototype._cardHorizontalClamp = function (opt, cardW, anchorX, vw, margin) {
    var dx = 0;
    var left = anchorX + opt.x;
    var right = left + cardW;
    if (right > vw - margin) dx += (vw - margin) - right;
    if (left + dx < margin) dx += margin - (left + dx);
    return dx;
  };

  /** Карточка над/рядом/под чипом; чип не двигается. */
  GenplanWidgetInstance.prototype._cardBesideBase = function (el) {
    var card = el.querySelector('.gw-label__card');
    var m = this._chipMetrics(el);
    var cardW = (card && card.offsetWidth) ? card.offsetWidth : LABEL_CARD_W;
    var side = el.dataset.expandSide || 'right';
    var yMode = el.dataset.cardY || 'above';
    var x;
    if (yMode === 'beside') {
      x = side === 'left'
        ? -(m.idleW / 2 + LABEL_CARD_GAP + cardW)
        : (m.idleW / 2 + LABEL_CARD_GAP);
    } else if (side === 'left') {
      x = -cardW * (1 - LABEL_CARD_ANCHOR);
    } else if (side === 'center') {
      x = -cardW / 2;
    } else {
      x = -cardW * LABEL_CARD_ANCHOR;
    }
    var y;
    if (yMode === 'beside') {
      y = -m.lift;
    } else if (yMode === 'below') {
      y = LABEL_CARD_GAP + m.lift;
    } else {
      y = this._cardAboveYFromChip(el);
    }
    return { x: x, y: y, idleW: m.idleW, chipH: m.chipH, cardW: cardW, side: side, yMode: yMode, lift: m.lift };
  };

  GenplanWidgetInstance.prototype._applyCardBesidePlacement = function (el) {
    var card = el.querySelector('.gw-label__card');
    var chip = el.querySelector('.gw-label__box');
    if (!card) return;
    var base = this._cardBesideBase(el);
    var dx = parseFloat(el.dataset.shiftX || '0') || 0;
    var dy = parseFloat(el.dataset.shiftY || '0') || 0;
    card.style.transform = 'translate(' + (base.x + dx) + 'px, ' + (base.y - dy) + 'px)';

    // Страховка: если карточка всё же наехала на свой чип — поднять ровно на overlap
    // (только режим above; сбоку/снизу overlap чинит flip).
    if (base.yMode === 'above' && chip) {
      var cr = card.getBoundingClientRect();
      var br = chip.getBoundingClientRect();
      var overlap = cr.bottom - br.top;
      if (overlap > 0.5) {
        dy += overlap;
        el.dataset.shiftY = String(dy);
        card.style.transform = 'translate(' + (base.x + dx) + 'px, ' + (base.y - dy) + 'px)';
      }
    }
  };

  GenplanWidgetInstance.prototype._clearMeasureStyles = function (el) {
    if (!el) return;
    el.style.visibility = '';
    var bodyWrap = el.querySelector('.gw-label__body-wrap');
    var body = el.querySelector('.gw-label__body');
    var head = el.querySelector('.gw-label__head');
    if (bodyWrap) {
      bodyWrap.style.transition = '';
      bodyWrap.style.gridTemplateRows = '';
      bodyWrap.style.maxWidth = '';
      bodyWrap.style.width = '';
      bodyWrap.style.opacity = '';
    }
    if (body) {
      body.style.transition = '';
      body.style.padding = '';
    }
    if (head) {
      head.style.transition = '';
    }
  };

  /**
   * Быстрый расчёт стороны/сдвига без visibility:hidden и лишних reflow.
   * Точный clamp — после появления (_nudgeExpandedIntoViewport).
   */
  GenplanWidgetInstance.prototype._prepareExpandPlacement = function (el, viewport) {
    if (!el || !viewport) return;
    var margin = 10;
    var head = el.querySelector('.gw-label__head');
    var box = el.querySelector('.gw-label__box');

    el.classList.remove('is-below');
    el.dataset.shiftX = '0';
    el.dataset.shiftY = '0';
    this._applyLabelPlacement(el, viewport);

    if (this._isCardSkin()) {
      this._prepareCardBesidePlacement(el, viewport, margin);
      return;
    }

    var idleW = (box && box.offsetWidth) ? box.offsetWidth : 40;
    var headH = (head && head.offsetHeight) ? head.offsetHeight : 28;
    var headHExp = headH + 10;
    var cardW = isCoarsePointer()
      ? Math.min(280, Math.max(200, viewport.clientWidth - 24))
      : 260;
    var bodyH = parseFloat(el.dataset.cachedBodyH || '') || 150;

    var S = this._scale;
    var ax = parseFloat(el.dataset.anchorX || '0') || 0;
    var ay = parseFloat(el.dataset.anchorY || '0') || 0;
    var anchorX = this._tx + ax * S;
    var anchorY = this._ty + ay * S;
    var vw = viewport.clientWidth;
    var vh = viewport.clientHeight;

    var spaceAbove = Math.max(0, anchorY - LABEL_POINTER_H - headHExp - margin);
    var spaceBelow = Math.max(0, vh - anchorY - margin);
    var below = bodyH > spaceAbove;
    if (below && bodyH > spaceBelow && spaceAbove >= spaceBelow) below = false;

    // левый край idle-chip → буквы на месте; сдвиг только у края viewport
    var dx = Math.max(0, (cardW - idleW) / 2);
    var left = anchorX + dx - cardW / 2;
    var right = anchorX + dx + cardW / 2;
    if (right > vw - margin) dx += (vw - margin) - right;
    left = anchorX + dx - cardW / 2;
    if (left < margin) dx += margin - left;

    var dy = 0;
    var h = headHExp + bodyH;
    if (below) {
      var bottom = anchorY + bodyH;
      if (bottom > vh - margin) dy = (vh - margin) - bottom;
      var topBelow = anchorY - headHExp + dy;
      if (topBelow < margin) dy += margin - topBelow;
    } else {
      var topAbove = anchorY - h;
      if (topAbove < margin) dy = topAbove - margin;
    }

    el.dataset.expandSide = below ? 'below' : 'above';
    el.dataset.shiftX = String(dx);
    el.dataset.shiftY = String(dy);
    el.dataset.placementReady = '1';
    this._applyLabelPlacement(el, viewport);
  };

  GenplanWidgetInstance.prototype._prepareCardBesidePlacement = function (el, viewport, margin, opts) {
    opts = opts || {};
    var card = el.querySelector('.gw-label__card');
    var m = this._chipMetrics(el);
    var cardW = (card && card.offsetWidth) ? card.offsetWidth : (
      isCoarsePointer()
        ? Math.min(300, Math.max(220, viewport.clientWidth - 24))
        : LABEL_CARD_W
    );
    var cardH = (card && card.offsetHeight)
      ? card.offsetHeight
      : (parseFloat(el.dataset.cachedCardH || '') || 200);

    var S = this._scale;
    var ax = parseFloat(el.dataset.anchorX || '0') || 0;
    var ay = parseFloat(el.dataset.anchorY || '0') || 0;
    var anchorX = this._tx + ax * S;
    var anchorY = this._ty + ay * S;
    var vw = viewport.clientWidth;
    var vh = viewport.clientHeight;
    var chipR = this._chipLocalRect(el);
    var aboveY = this._cardAboveYFromChip(el);

    var rightX = m.idleW / 2 + LABEL_CARD_GAP;
    var leftX = -(m.idleW / 2 + LABEL_CARD_GAP + cardW);
    var besideY = -m.lift;
    var belowY = LABEL_CARD_GAP + m.lift;
    var aboveRightX = -cardW * LABEL_CARD_ANCHOR;
    var aboveLeftX = -cardW * (1 - LABEL_CARD_ANCHOR);
    var aboveCenterX = -cardW / 2;

    var candidates = [
      { side: 'right', yMode: 'above', x: aboveRightX, y: aboveY },
      { side: 'left', yMode: 'above', x: aboveLeftX, y: aboveY },
      { side: 'center', yMode: 'above', x: aboveCenterX, y: aboveY },
      { side: 'right', yMode: 'beside', x: rightX, y: besideY },
      { side: 'left', yMode: 'beside', x: leftX, y: besideY },
      { side: 'right', yMode: 'below', x: aboveRightX, y: belowY },
      { side: 'left', yMode: 'below', x: aboveLeftX, y: belowY },
      { side: 'center', yMode: 'below', x: aboveCenterX, y: belowY }
    ];

    if (opts.skipAbove) {
      candidates = candidates.filter(function (c) { return c.yMode !== 'above'; });
    }

    var best = null;
    var bestScore = Infinity;

    for (var i = 0; i < candidates.length; i++) {
      var opt = candidates[i];
      var dx = this._cardHorizontalClamp(opt, cardW, anchorX, vw, margin);
      var dy = 0;
      var overflow = this._cardViewportOverflow(opt, cardW, cardH, dx, dy, anchorX, anchorY, vw, vh, margin);
      var cardR = this._cardLocalRect(opt, cardW, cardH, dx, dy);
      var overlaps = this._cardOverlapsChip(cardR, chipR, opt.yMode);

      if (overflow === 0 && !overlaps) {
        best = { opt: opt, dx: dx, dy: dy, score: i };
        break;
      }

      var score = overflow * 10 + i + (overlaps ? 10000 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = { opt: opt, dx: dx, dy: dy, score: score };
      }
    }

    if (!best) best = { opt: candidates[0], dx: 0, dy: 0, score: 0 };

    el.dataset.expandSide = best.opt.side;
    el.dataset.cardY = best.opt.yMode;
    el.dataset.shiftX = String(best.dx);
    el.dataset.shiftY = String(best.dy);
    el.dataset.placementReady = '1';
    this._applyLabelPlacement(el, viewport);
  };

  GenplanWidgetInstance.prototype._snapCollapseLabel = function (el, viewport) {
    if (!el) return;
    el.classList.add('is-snap');
    el.dataset.expandPending = '0';
    el.classList.remove('is-expanded');
    el.classList.remove('is-below');
    el.dataset.shiftX = '0';
    el.dataset.shiftY = '0';
    el.dataset.placementReady = '0';
    el.dataset.expandSide = '';
    el.dataset.cardY = '';
    this._clearMeasureStyles(el);
    if (el._gwClampTimer) {
      clearTimeout(el._gwClampTimer);
      el._gwClampTimer = null;
    }
    this._applyLabelPlacement(el, viewport);
    // снять snap на следующем кадре — следующие expand снова с анимацией
    var self = this;
    requestAnimationFrame(function () {
      if (!self.destroyed) el.classList.remove('is-snap');
    });
  };

  GenplanWidgetInstance.prototype._syncLabelPositionsForViewport = function (viewport) {
    if (!viewport) return;
    var overlay = viewport.querySelector('.gw-labels-overlay');
    if (!overlay) return;
    var nodes = overlay.querySelectorAll('.gw-label');
    for (var i = 0; i < nodes.length; i++) {
      this._applyLabelPlacement(nodes[i], viewport);
    }
  };

  GenplanWidgetInstance.prototype._syncLabelsForStage = function (stage) {
    var vp = this._viewportForStage(stage);
    if (vp) this._syncLabelPositionsForViewport(vp);
  };

  GenplanWidgetInstance.prototype._viewportEl = function () {
    if (this.exploring && this._els.exploreViewport) return this._els.exploreViewport;
    return this._els.viewport;
  };

  GenplanWidgetInstance.prototype._cardOverlapsOwnChipScreen = function (el) {
    if (!el) return false;
    var card = el.querySelector('.gw-label__card');
    var chip = el.querySelector('.gw-label__box');
    if (!card || !chip) return false;
    var cr = card.getBoundingClientRect();
    var br = chip.getBoundingClientRect();
    var pad = 1;
    return cr.right > br.left + pad
      && cr.left < br.right - pad
      && cr.bottom > br.top + pad
      && cr.top < br.bottom - pad;
  };

  GenplanWidgetInstance.prototype._nudgeExpandedIntoViewport = function (el, viewport) {
    if (!el || !viewport) return;
    var margin = 10;
    var stage = (this._els && (this.exploring ? this._els.exploreStage : this._els.stage)) || null;
    var vr = viewport.getBoundingClientRect();
    this._applyLabelPlacement(el, viewport);
    var box = this._isCardSkin()
      ? (el.querySelector('.gw-label__card') || el.querySelector('.gw-label__box') || el)
      : (el.querySelector('.gw-label__box') || el);
    var r = box.getBoundingClientRect();
    var dx = parseFloat(el.dataset.shiftX || '0') || 0;
    var dy = parseFloat(el.dataset.shiftY || '0') || 0;
    var dScreenX = 0;
    var dScreenY = 0;
    if (r.right > vr.right - margin) dScreenX += (vr.right - margin) - r.right;
    if (r.left < vr.left + margin) dScreenX += (vr.left + margin) - r.left;
    if (r.bottom > vr.bottom - margin) dScreenY += (vr.bottom - margin) - r.bottom;
    if (r.top < vr.top + margin) dScreenY += (vr.top + margin) - r.top;

    if (this._isCardSkin()) {
      // сверху не влезло или карточка наехала на свой чип → открыть в другую сторону,
      // а не «вдавливать» карточку вниз поверх заголовка
      if (el.dataset.cardY === 'above' && (dScreenY > 0 || this._cardOverlapsOwnChipScreen(el))) {
        this._prepareCardBesidePlacement(el, viewport, margin, { skipAbove: true });
        this._syncObscuredLabels(stage);
        return;
      }
      // для above — только горизонтальный clamp, вертикальный запрещён
      if (el.dataset.cardY === 'above') {
        if (dScreenX) {
          el.dataset.shiftX = String(dx + dScreenX);
          this._applyLabelPlacement(el, viewport);
        }
        this._syncObscuredLabels(stage);
        return;
      }
    }

    if (!dScreenX && !dScreenY) {
      this._syncObscuredLabels(stage);
      return;
    }

    dx += dScreenX;
    // below: +dy вниз; above / card: transform Y=-dy → для сдвига вниз уменьшаем dy
    if (el.classList.contains('is-below')) dy += dScreenY;
    else dy -= dScreenY;
    el.dataset.shiftX = String(dx);
    el.dataset.shiftY = String(dy);
    this._applyLabelPlacement(el, viewport);

    if (this._isCardSkin() && this._cardOverlapsOwnChipScreen(el) && el.dataset.cardY !== 'beside') {
      this._prepareCardBesidePlacement(el, viewport, margin, { skipAbove: true });
    }
    this._syncObscuredLabels(stage);
  };

  GenplanWidgetInstance.prototype._hitTestObjectId = function (clientX, clientY) {
    var root = this.shadow;
    if (!root || clientX == null || clientY == null) return null;

    // Пока tooltip открыт, CSS гасит pointer-events у чужих poly/chip
    // (чтобы курсор мог дойти до карточки). Для hit-test временно снимаем —
    // иначе быстрый переход A→B не видит дом B, clear схлопывает tooltip,
    // а без нового pointermove он больше не открывается.
    // Важно: трогаем overlay активного viewport (не первый в shadow — там ещё inline).
    var rootEl = this._els && this._els.root;
    var vp = this._viewportEl();
    var overlay = vp ? vp.querySelector('.gw-labels-overlay') : null;
    var hadRootBlock = !!(rootEl && rootEl.classList.contains('has-label-expanded'));
    var hadOverlayBlock = !!(overlay && overlay.classList.contains('has-expanded'));
    if (hadRootBlock) rootEl.classList.remove('has-label-expanded');
    if (hadOverlayBlock) overlay.classList.remove('has-expanded');

    var stack = null;
    try {
      if (typeof root.elementsFromPoint === 'function') {
        try { stack = root.elementsFromPoint(clientX, clientY); } catch (e) { stack = null; }
      }
      if (!stack || !stack.length) {
        var one = typeof root.elementFromPoint === 'function' ? root.elementFromPoint(clientX, clientY) : null;
        stack = one ? [one] : [];
      }
    } finally {
      if (hadRootBlock) rootEl.classList.add('has-label-expanded');
      if (hadOverlayBlock) overlay.classList.add('has-expanded');
    }

    var activeVp = vp;
    var expandedLabelId = null;
    var polyId = null;
    var chipId = null;

    for (var i = 0; i < stack.length; i++) {
      var n = stack[i];
      if (!n || !n.classList) continue;
      // игнор подписей/полигонов скрытого inline-слоя, пока открыт explore
      if (activeVp && typeof activeVp.contains === 'function' && !activeVp.contains(n)) continue;

      var label = (n.classList.contains('gw-label') ? n : (n.closest && n.closest('.gw-label')));
      if (label && label.dataset && label.dataset.objectId) {
        if (label.classList.contains('is-expanded')) {
          if (!expandedLabelId) expandedLabelId = String(label.dataset.objectId);
        } else if (!chipId) {
          chipId = String(label.dataset.objectId);
        }
        continue;
      }

      if (n.classList.contains('gw-poly') && n.dataset && n.dataset.objectId) {
        if (!polyId) polyId = String(n.dataset.objectId);
      }
    }

    if (expandedLabelId) return expandedLabelId;

    // sticky только пока курсор на том же доме (poly/chip); иначе сразу переключаем / отпускаем
    if (this._hoverObjectId != null) {
      var stickyId = String(this._hoverObjectId);
      var stickyEl = null;
      try {
        stickyEl = activeVp
          ? activeVp.querySelector('.gw-label[data-object-id="' + stickyId + '"]')
          : root.querySelector('.gw-label[data-object-id="' + stickyId + '"]');
      } catch (err) { stickyEl = null; }
      var stickyOpen = stickyEl && stickyEl.classList.contains('is-expanded');
      if (stickyOpen) {
        if (chipId && chipId === stickyId) return stickyId;
        if (polyId && polyId === stickyId) return stickyId;
        if (chipId && chipId !== stickyId) return chipId;
        if (polyId && polyId !== stickyId) return polyId;
        return null;
      }
    }

    if (polyId) return polyId;
    if (chipId) return chipId;
    return null;
  };

  GenplanWidgetInstance.prototype._reclampExpandedLabels = function (stage) {
    if (!stage) return;
    var self = this;
    var root = this._labelsOverlayForStage(stage);
    if (!root) return;
    var viewport = this._viewportForStage(stage);
    root.querySelectorAll('.gw-label.is-expanded').forEach(function (el) {
      self._nudgeExpandedIntoViewport(el, viewport);
    });
  };

  GenplanWidgetInstance.prototype._setLabelExpanded = function (stage, objectId, expanded) {
    if (!stage) return;
    var self = this;
    var root = this._labelsOverlayForStage(stage);
    if (!root) return;
    var viewport = this._viewportForStage(stage);
    var nodes = root.querySelectorAll('.gw-label');

    // при открытии нового — мгновенно гасим все остальные
    if (expanded) {
      self._expandGen = (self._expandGen || 0) + 1;
      for (var j = 0; j < nodes.length; j++) {
        var other = nodes[j];
        if (String(other.dataset.objectId) === String(objectId)) continue;
        if (other.classList.contains('is-expanded') || other.dataset.expandPending === '1') {
          self._snapCollapseLabel(other, viewport);
        }
      }
    }

    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (String(el.dataset.objectId) !== String(objectId)) continue;

      if (expanded) {
        if (el.classList.contains('is-expanded')) {
          self._syncExpandedOverlayClass(stage);
          return;
        }
        var targetEl = el;
        var targetId = String(objectId);
        self._prepareExpandPlacement(targetEl, viewport);
        if (!self._isCardSkin() && targetEl.dataset.expandSide === 'below') targetEl.classList.add('is-below');
        else targetEl.classList.remove('is-below');
        targetEl.dataset.expandPending = '0';
        targetEl.classList.remove('is-snap');
        targetEl.classList.add('is-expanded');
        self._applyLabelPlacement(targetEl, viewport);
        self._armClickGuard(targetEl);
        self._syncExpandedOverlayClass(stage);
        if (targetEl._gwClampTimer) clearTimeout(targetEl._gwClampTimer);
        targetEl._gwClampTimer = setTimeout(function () {
          targetEl._gwClampTimer = null;
          if (self.destroyed || !targetEl.classList.contains('is-expanded')) return;
          if (self._hoverObjectId != null && String(self._hoverObjectId) !== targetId
            && self._activeObjectId != null && String(self._activeObjectId) !== targetId) {
            return;
          }
          var body = targetEl.querySelector('.gw-label__body');
          var card = targetEl.querySelector('.gw-label__card');
          if (body && body.offsetHeight) {
            targetEl.dataset.cachedBodyH = String(body.offsetHeight);
          }
          if (card && card.offsetHeight) {
            targetEl.dataset.cachedCardH = String(card.offsetHeight);
          }
          self._nudgeExpandedIntoViewport(targetEl, viewport);
        }, 80);
      } else {
        self._expandGen = (self._expandGen || 0) + 1;
        self._snapCollapseLabel(el, viewport);
      }
    }
    self._syncExpandedOverlayClass(stage);
  };

  GenplanWidgetInstance.prototype._collapseAllLabels = function (stage) {
    if (!stage) return;
    var self = this;
    this._expandGen = (this._expandGen || 0) + 1;
    var root = this._labelsOverlayForStage(stage);
    if (!root) return;
    var viewport = this._viewportForStage(stage);
    root.querySelectorAll('.gw-label.is-expanded, .gw-label[data-expand-pending="1"]').forEach(function (el) {
      self._snapCollapseLabel(el, viewport);
    });
    self._syncExpandedOverlayClass(stage);
  };

  GenplanWidgetInstance.prototype._labelAnchor = function (obj) {
    var h = this._imgH || (this.data && this.data.imageHeight) || 0;
    var x;
    var y;
    if (obj.labelX != null && obj.labelY != null) {
      x = Number(obj.labelX);
      y = Number(obj.labelY);
    } else {
      var c = polygonCentroid(obj.points || []);
      x = c.x;
      y = c.y;
    }
    return { x: x, y: y, xSvg: x, ySvg: flipY(y, h) };
  };

  GenplanWidgetInstance.prototype._objectByPoly = function (poly) {
    if (!poly || !poly.dataset) return null;
    return this._objectsById[String(poly.dataset.objectId)] || null;
  };

  GenplanWidgetInstance.prototype._objectById = function (id) {
    if (id == null) return null;
    return this._objectsById[String(id)] || null;
  };

  GenplanWidgetInstance.prototype._polysById = function (stage, id) {
    var list = [];
    if (!stage || id == null) return list;
    var key = String(id);
    var nodes = stage.querySelectorAll('.gw-poly');
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].dataset.objectId === key) list.push(nodes[i]);
    }
    return list;
  };

  GenplanWidgetInstance.prototype._cancelHoverClear = function () {
    if (this._hoverClearTimer) {
      clearTimeout(this._hoverClearTimer);
      this._hoverClearTimer = null;
    }
  };

  GenplanWidgetInstance.prototype._scheduleHoverClear = function (stage) {
    var self = this;
    this._cancelHoverClear();
    this._hoverClearTimer = setTimeout(function () {
      self._hoverClearTimer = null;
      if (self._activeObjectId != null) return;
      self._setHover(stage, null, true);
      // после схлопывания pointer-events у polys снова включены —
      // если курсор уже над другим домом (без нового move), открыть его
      if (self._lastPointerX != null && self._lastPointerY != null) {
        var again = self._hitTestObjectId(self._lastPointerX, self._lastPointerY);
        if (again != null) self._setHover(stage, again);
      }
    }, this._isCardSkin() ? 90 : 40);
  };

  GenplanWidgetInstance.prototype._setHover = function (stage, objectId, fromTimer) {
    if (objectId != null) this._cancelHoverClear();
    else if (!fromTimer) this._cancelHoverClear();

    if (objectId != null && this._hoverObjectId != null
      && String(this._hoverObjectId) === String(objectId)) {
      return;
    }

    this._clearShowcaseHighlight();
    var prev = this._hoverObjectId;

    if (prev && String(prev) !== String(objectId || '')) {
      this._polysById(stage, prev).forEach(function (el) {
        if (!el.classList.contains('is-active')) el.classList.remove('is-hover');
      });
    }

    this._hoverObjectId = objectId || null;
    if (objectId != null) {
      this._polysById(stage, objectId).forEach(function (el) { el.classList.add('is-hover'); });
      if (this._activeObjectId != null && String(this._activeObjectId) !== String(objectId)) {
        return;
      }
      var obj = this._objectsById[String(objectId)];
      if (obj && this._objectHasExpandableBody(obj)) {
        // сразу открывает новый и snap-закрывает остальные
        this._setLabelExpanded(stage, objectId, true);
      } else {
        this._collapseAllLabels(stage);
      }
    } else if (this._activeObjectId == null) {
      this._collapseAllLabels(stage);
    }
    if (objectId == null) this._syncIdleHighlight();
  };

  GenplanWidgetInstance.prototype._setActive = function (stage, objectId) {
    this._clearShowcaseHighlight();
    var prev = this._activeObjectId;
    if (prev != null) {
      this._polysById(stage, prev).forEach(function (el) {
        el.classList.remove('is-active');
        el.classList.remove('is-hover');
      });
    }
    this._activeObjectId = objectId != null ? objectId : null;
    if (objectId != null) {
      this._polysById(stage, objectId).forEach(function (el) {
        el.classList.add('is-active');
        el.classList.remove('is-hover');
        el.classList.remove('is-showcase');
      });
      var obj = this._objectsById[String(objectId)];
      if (obj && this._objectHasExpandableBody(obj)) {
        this._setLabelExpanded(stage, objectId, true);
      } else {
        this._setLabelExpanded(stage, objectId, false);
      }
    } else {
      this._collapseAllLabels(stage);
    }
    if (objectId == null) this._syncIdleHighlight();
  };

  GenplanWidgetInstance.prototype._clearSelection = function (stage) {
    this._setHover(stage, null);
    this._setActive(stage, null);
  };

  /** @deprecated #16: explore только через .gw-explore-gate, не через tap/pan по карте */
  GenplanWidgetInstance.prototype._shouldUseInlineExploreTap = function (/* isExplore */) {
    return false;
  };

  GenplanWidgetInstance.prototype._notifyObjectSelect = function (obj) {
    if (!obj || typeof this.options.onObjectClick !== 'function') return;
    try {
      this.options.onObjectClick({
        id: obj.id,
        homeId: obj.homeId,
        titleText: obj.titleText,
        titleHtml: obj.titleHtml,
        linkUrl: obj.linkUrl || '',
        statusText: obj.statusText,
        statusTone: obj.statusTone,
        metaDelivery: obj.metaDelivery,
        metaAddress: obj.metaAddress
      });
    } catch (e) {
      if (typeof console !== 'undefined' && console.error) console.error(e);
    }
  };

  GenplanWidgetInstance.prototype._handleObjectActivate = function (obj, stage, isExplore) {
    if (!obj) return;
    // #16: на свёрнутом mobile не открываем explore по тапу дома — только gate-кнопка
    if (!isExplore && isCoarsePointer()) return;
    if (this._activeObjectId != null && String(this._activeObjectId) === String(obj.id)) {
      this._clearSelection(stage);
      return;
    }
    this._setActive(stage, obj.id);
    this._notifyObjectSelect(obj);
  };

  GenplanWidgetInstance.prototype._bindStageInteractions = function (stage, viewport, isExplore) {
    var self = this;
    var surface = viewport;

    function isStaleExploreBinding() {
      // после повторного входа в explore старые listener'ы на удалённом viewport
      // не должны трогать state / detached stage
      if (!isExplore) return false;
      return !self.exploring
        || stage !== self._els.exploreStage
        || viewport !== self._els.exploreViewport
        || !stage
        || !stage.isConnected;
    }

    function liveStage() {
      if (isExplore) return self._els.exploreStage || stage;
      return stage;
    }

    function targetPoly(ev) {
      var t = ev.target;
      if (t && t.classList && t.classList.contains('gw-poly')) return t;
      // fallback: pointercapture / labels могут сдвинуть target
      if (typeof ev.composedPath === 'function') {
        var path = ev.composedPath();
        for (var i = 0; i < path.length; i++) {
          var n = path[i];
          if (n && n.classList && n.classList.contains('gw-poly')) return n;
        }
      }
      return null;
    }

    function targetLabel(ev) {
      var t = ev.target;
      if (!t) return null;
      if (t.closest) {
        var fromClosest = t.closest('.gw-label');
        if (fromClosest) return fromClosest;
      }
      if (t.classList && t.classList.contains('gw-label')) return t;
      if (typeof ev.composedPath === 'function') {
        var path = ev.composedPath();
        for (var i = 0; i < path.length; i++) {
          var n = path[i];
          if (n && n.classList && n.classList.contains('gw-label')) return n;
        }
      }
      return null;
    }

    function resolveHoverId(ev) {
      return self._hitTestObjectId(ev.clientX, ev.clientY);
    }

    surface.addEventListener('pointerdown', function (ev) {
      if (self.destroyed || isStaleExploreBinding()) return;
      // #16: свёрнутый mobile — карта инерна (скролл страницы); explore только через gate
      if (!isExplore && isCoarsePointer()) return;

      var label = targetLabel(ev);
      var labelAnchor = null;
      if (label && ev.target && ev.target.closest) {
        var hitA = ev.target.closest('a');
        if (hitA && label.contains(hitA)) labelAnchor = hitA;
      }

      // клик по <a> в tooltip (CTA / apt links) — не captur'им и не начинаем pan,
      // иначе на desktop срывается переход по ссылке
      if (labelAnchor) {
        self._panStart = null;
        self._moved = false;
        return;
      }

      // на мобилке в компактном виде не captur'им — иначе ломается скролл страницы
      if (!(isCoarsePointer() && !isExplore)) {
        surface.setPointerCapture && surface.setPointerCapture(ev.pointerId);
      }
      self._pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      self._moved = false;

      if (self._pointers.size === 2 && isExplore) {
        var pts = Array.from(self._pointers.values());
        var dx = pts[0].x - pts[1].x;
        var dy = pts[0].y - pts[1].y;
        self._pinchStartDist = Math.hypot(dx, dy) || 1;
        self._pinchStartScale = self._scale;
        self._panStart = null;
        return;
      }

      var poly = label ? null : targetPoly(ev);
      self._panStart = {
        x: ev.clientX,
        y: ev.clientY,
        tx: self._tx,
        ty: self._ty,
        poly: poly,
        label: label,
        labelAnchor: null,
        time: Date.now()
      };
    });

    surface.addEventListener('pointermove', function (ev) {
      if (self.destroyed || isStaleExploreBinding()) return;
      var curStage = liveStage();
      if (self._pointers.has(ev.pointerId)) {
        self._pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      }

      if (isExplore && self._pointers.size === 2) {
        var pts = Array.from(self._pointers.values());
        var dx = pts[0].x - pts[1].x;
        var dy = pts[0].y - pts[1].y;
        var dist = Math.hypot(dx, dy) || 1;
        var next = self._pinchStartScale * (dist / self._pinchStartDist);
        self._setScaleAt(next, (pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2, viewport);
        self._moved = true;
        return;
      }

      if (!self._panStart) {
        if (!isCoarsePointer() || isExplore) {
          self._lastPointerX = ev.clientX;
          self._lastPointerY = ev.clientY;
          var hoverId = resolveHoverId(ev);
          if (hoverId != null) {
            self._cancelHoverClear();
            self._setHover(curStage, hoverId);
          } else if (self._activeObjectId == null) {
            self._scheduleHoverClear(curStage);
          } else {
            self._hoverObjectId = null;
            curStage.querySelectorAll('.gw-poly.is-hover').forEach(function (el) {
              if (!el.classList.contains('is-active')) el.classList.remove('is-hover');
            });
          }
        }
        return;
      }

      // если жест начался на ссылке — не паним и не сбрасываем tooltip
      if (self._panStart.labelAnchor) return;

      var dx2 = ev.clientX - self._panStart.x;
      var dy2 = ev.clientY - self._panStart.y;
      if (Math.hypot(dx2, dy2) > 8) {
        if (!self._moved) {
          self._clearSelection(curStage);
        }
        self._moved = true;
      }

      if (isExplore && self.exploring) {
        // увеличенный режим: pan/zoom карты
        self._tx = self._panStart.tx + dx2;
        self._ty = self._panStart.ty + dy2;
        self._clampTransform(viewport);
        self._applyExploreTransform();
        curStage.classList.add('is-dragging');
      } else if (!isExplore && self._moved && !isCoarsePointer()) {
        // десктоп: pan в обычном виджете
        self._tx = self._panStart.tx + dx2;
        self._ty = self._panStart.ty + dy2;
        self._clampTransform(viewport);
        self._applyInlineTransform();
        self._syncOffsetFromPan();
        curStage.classList.add('is-dragging');
      }
    });

    function endPointer(ev) {
      if (self.destroyed || isStaleExploreBinding()) return;
      var curStage = liveStage();
      self._pointers.delete(ev.pointerId);
      if (curStage) curStage.classList.remove('is-dragging');

      if (self._pointers.size < 2) {
        self._pinchStartDist = 0;
      }

      if (!self._panStart) return;
      var start = self._panStart;
      self._panStart = null;

      var shortTap = !self._moved && (Date.now() - start.time < 500);
      if (!shortTap) return;

      // #16: tap-anywhere → explore убран; вход только через .gw-explore-gate

      // тап по подписи → выбор объекта (переход только по <a> внутри tooltip)
      if (start.labelAnchor) return;

      var activateId = null;
      if (start.label && start.label.dataset && start.label.dataset.objectId) {
        activateId = start.label.dataset.objectId;
      } else if (start.poly) {
        var polyObj = self._objectByPoly(start.poly);
        if (polyObj) activateId = polyObj.id;
      } else {
        // открытый tooltip гасит pointer-events у чужих poly — target пустой,
        // добиваем hit-test (со снятием блокировки)
        activateId = self._hitTestObjectId(ev.clientX, ev.clientY);
      }

      if (activateId != null) {
        var activateObj = self._objectById(activateId);
        if (activateObj) {
          self._handleObjectActivate(activateObj, curStage, isExplore);
        }
        return;
      }

      if (isCoarsePointer() || self._activeObjectId != null) {
        self._clearSelection(curStage);
      }
    }

    surface.addEventListener('pointerup', endPointer);
    surface.addEventListener('pointercancel', endPointer);
    surface.addEventListener('pointerleave', function () {
      if (isStaleExploreBinding()) return;
      if (!self._panStart && !isCoarsePointer() && self._activeObjectId == null) {
        self._scheduleHoverClear(liveStage());
      }
    });

    var labelsOverlay = viewport.querySelector('.gw-labels-overlay');
    if (labelsOverlay) {
      labelsOverlay.addEventListener('pointerover', function (ev) {
        if (isStaleExploreBinding()) return;
        if (isCoarsePointer() && !isExplore) return;
        var label = ev.target.closest && ev.target.closest('.gw-label');
        if (!label || !label.dataset.objectId) return;
        self._cancelHoverClear();
        self._setHover(liveStage(), label.dataset.objectId);
      });
      labelsOverlay.addEventListener('pointerout', function (ev) {
        if (isStaleExploreBinding()) return;
        if (isCoarsePointer() && !isExplore) return;
        var label = ev.target.closest && ev.target.closest('.gw-label');
        if (!label) return;
        var related = ev.relatedTarget;
        if (related && label.contains(related)) return;
        if (self._activeObjectId != null) return;
        // не сбрасываем сразу: pointermove на surface решит через hit-test / delay
        if (self._hoverObjectId != null
          && String(self._hoverObjectId) === String(label.dataset.objectId)) {
          self._scheduleHoverClear(liveStage());
        }
      });
    }

    stage.addEventListener('keydown', function (ev) {
      if (isStaleExploreBinding()) return;
      var poly = targetPoly(ev);
      if (!poly) return;
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        var obj = self._objectByPoly(poly);
        self._handleObjectActivate(obj, liveStage(), isExplore);
      }
    });
  };

  GenplanWidgetInstance.prototype._saveInlineCamera = function () {
    this._inlineSnap = {
      scale: this._scale,
      tx: this._tx,
      ty: this._ty,
      minScale: this._minScale,
      maxScale: this._maxScale,
      fitScale: this._fitScale,
      labelsBaseScale: this._labelsBaseScale,
      offsetXFrac: this._offsetXFrac,
      offsetYFrac: this._offsetYFrac,
      vpW: this._vpW,
      vpH: this._vpH
    };
  };

  GenplanWidgetInstance.prototype._restoreInlineCamera = function () {
    var snap = this._inlineSnap;
    this._inlineSnap = null;
    if (!snap) return false;
    // вернуть scale/minScale как до explore — _layoutFit возьмёт верный prevZoom
    this._scale = snap.scale;
    this._tx = snap.tx;
    this._ty = snap.ty;
    this._minScale = snap.minScale;
    this._maxScale = snap.maxScale;
    this._fitScale = snap.fitScale;
    this._labelsBaseScale = snap.labelsBaseScale;
    this._offsetXFrac = snap.offsetXFrac;
    this._offsetYFrac = snap.offsetYFrac;
    return true;
  };

  GenplanWidgetInstance.prototype._resetInteractionState = function () {
    this._cancelHoverClear();
    this._activeObjectId = null;
    this._hoverObjectId = null;
    this._lastPointerX = null;
    this._lastPointerY = null;
    this._panStart = null;
    this._moved = false;
    this._pointers.clear();
    this._pinchStartDist = 0;
    if (this._els.root) this._els.root.classList.remove('has-label-expanded');
  };

  GenplanWidgetInstance.prototype._cloneStageIntoExplore = function () {
    var self = this;
    var exploreInner = this._els.exploreInner;
    if (!exploreInner) return;

    // Новый viewport — иначе pointer-listener'ы копятся и тапают по detached stage
    var oldVp = this._els.exploreViewport;
    var exploreViewport = document.createElement('div');
    exploreViewport.className = 'gw-viewport';
    if (oldVp && oldVp.parentNode === exploreInner) {
      exploreInner.replaceChild(exploreViewport, oldVp);
    } else {
      // closeBtn должен остаться поверх — viewport в начало
      exploreInner.insertBefore(exploreViewport, exploreInner.firstChild);
      if (oldVp && oldVp.parentNode) oldVp.parentNode.removeChild(oldVp);
    }
    this._els.exploreViewport = exploreViewport;

    exploreViewport.addEventListener('wheel', function (ev) {
      if (!self.exploring) return;
      ev.preventDefault();
      var factor = ev.deltaY < 0 ? 1.08 : 1 / 1.08;
      self._setScaleAt(self._scale * factor, ev.clientX, ev.clientY, exploreViewport);
    }, { passive: false });

    var stage = this._buildMapStage(false);
    exploreViewport.appendChild(stage);
    exploreViewport.appendChild(this._buildLabelsOverlay(false));
    this._els.exploreStage = stage;

    this._bindStageInteractions(stage, exploreViewport, true);
    // каждый вход в explore — с чистого состояния (без «залипшего» тултипа)
    this._activeObjectId = null;
    this._hoverObjectId = null;
    this._applyExploreTransform();
  };

  GenplanWidgetInstance.prototype._enterExplore = function () {
    if (this.destroyed || this.exploring) return;
    if (!this.exploreFullscreen) return;
    this._syncOffsetFromPan();
    this._saveInlineCamera();
    this._resetInteractionState();
    // сбрасываем выбор на inline до клона, чтобы не тащить expanded в компакт
    if (this._els.stage) this._clearSelection(this._els.stage);
    if (this._els.labels) this._els.labels.classList.remove('has-expanded');
    this.exploring = true;
    this._els.root.classList.add('is-explore');
    this._els.exploreLayer.setAttribute('aria-hidden', 'false');
    this._cloneStageIntoExplore();
    this._syncMobileLabelsVisibility();
    this._clearShowcaseHighlight();

    var vp = this._els.exploreViewport;
    var vw = vp.clientWidth || window.innerWidth;
    var vh = vp.clientHeight || window.innerHeight;
    var fit = Math.min(vw / this._imgW, vh / this._imgH);
    this._minScale = fit;
    this._maxScale = Math.max(fit * 4, fit);
    this._scale = Math.min(Math.max(fit * 1.15, fit), this._maxScale);
    this._tx = (vw - this._imgW * this._scale) / 2;
    this._ty = (vh - this._imgH * this._scale) / 2;
    this._applyExploreTransform();

    acquireScrollLock();
    this._scrollLockHeld += 1;
    document.addEventListener('keydown', this._onKeyDown);
    if (this._els.closeBtn) this._els.closeBtn.focus();
    this._syncExploreGate();
  };

  GenplanWidgetInstance.prototype._exitExplore = function (fromDestroy) {
    if (!this.exploring) return;
    this.exploring = false;
    this._resetInteractionState();
    if (this._els.root) this._els.root.classList.remove('is-explore');
    if (this._els.exploreLayer) this._els.exploreLayer.setAttribute('aria-hidden', 'true');
    if (this._els.exploreViewport) this._els.exploreViewport.innerHTML = '';
    this._els.exploreStage = null;
    if (this._scrollLockHeld > 0) {
      releaseScrollLock();
      this._scrollLockHeld -= 1;
    }
    document.removeEventListener('keydown', this._onKeyDown);
    if (!fromDestroy) {
      // тултипы скрыть, камера — как до «Увеличить»
      if (this._els.stage) this._clearSelection(this._els.stage);
      if (this._els.labels) this._els.labels.classList.remove('has-expanded');
      this._restoreInlineCamera();
      this._layoutFit();
      this._syncIdleHighlight();
      this._syncExploreGate();
      if (this._els.exploreGateBtn && typeof this._els.exploreGateBtn.focus === 'function') {
        try { this._els.exploreGateBtn.focus(); } catch (err) { /* ignore */ }
      }
    } else {
      this._inlineSnap = null;
    }
  };

  GenplanWidgetInstance.prototype._onKeyDown = function (ev) {
    if (ev.key === 'Escape' && this.exploring) {
      ev.preventDefault();
      this._exitExplore();
    }
  };

  GenplanWidgetInstance.prototype._applyExploreTransform = function () {
    var stage = this._els.exploreStage;
    if (!stage) return;
    stage.style.width = this._imgW + 'px';
    stage.style.height = this._imgH + 'px';
    stage.style.transform = 'translate(' + this._tx + 'px,' + this._ty + 'px) scale(' + this._scale + ')';
    this._syncLabelPositionsForViewport(this._els.exploreViewport);
    this._reclampExpandedLabels(stage);
  };

  GenplanWidgetInstance.prototype._clampTransform = function (viewport) {
    if (!viewport) return;
    var vw = viewport.clientWidth;
    var vh = viewport.clientHeight;
    var sw = this._imgW * this._scale;
    var sh = this._imgH * this._scale;

    if (sw <= vw) {
      this._tx = (vw - sw) / 2;
    } else {
      this._tx = Math.min(0, Math.max(vw - sw, this._tx));
    }
    if (sh <= vh) {
      this._ty = (vh - sh) / 2;
    } else {
      this._ty = Math.min(0, Math.max(vh - sh, this._ty));
    }
  };

  GenplanWidgetInstance.prototype._setScaleAt = function (nextScale, clientX, clientY, viewport) {
    nextScale = Math.max(this._minScale, Math.min(this._maxScale, nextScale));
    var rect = viewport.getBoundingClientRect();
    var cx = clientX - rect.left;
    var cy = clientY - rect.top;
    var sx = (cx - this._tx) / this._scale;
    var sy = (cy - this._ty) / this._scale;
    this._scale = nextScale;
    this._tx = cx - sx * this._scale;
    this._ty = cy - sy * this._scale;
    this._clampTransform(viewport);
    if (this.exploring) this._applyExploreTransform();
    else this._applyInlineTransform();
    this._updatePannableClass();
    this._syncMobileLabelsVisibility();
    // при зуме скрываем активный/hover тултип
    if (this.exploring) {
      this._clearSelection(this._els.exploreStage);
    } else {
      this._clearSelection(this._els.stage);
    }
  };

  GenplanWidgetInstance.prototype._applyInlineTransform = function () {
    var stage = this._els.stage;
    if (!stage || this.exploring) return;
    stage.style.width = this._imgW + 'px';
    stage.style.height = this._imgH + 'px';
    stage.style.transformOrigin = '0 0';
    stage.style.transform = 'translate(' + this._tx + 'px,' + this._ty + 'px) scale(' + this._scale + ')';
    this._syncLabelPositionsForViewport(this._els.viewport);
    this._reclampExpandedLabels(stage);
  };

  GenplanWidgetInstance.prototype._updatePannableClass = function () {
    if (!this._els.root) return;
    var vw = this._vpW;
    var vh = this._vpH;
    var sw = this._imgW * this._scale;
    var sh = this._imgH * this._scale;
    this._inlinePannable = (sw > vw + 0.5) || (sh > vh + 0.5);
    this._els.root.classList.add('is-pannable');
  };

  GenplanWidgetInstance.prototype._syncOffsetFromPan = function () {
    var vw = this._vpW;
    var vh = this._vpH;
    var sw = this._imgW * this._scale;
    var sh = this._imgH * this._scale;
    var ox = Math.max(0, sw - vw);
    var oy = Math.max(0, sh - vh);
    this._offsetXFrac = ox > 0 ? Math.max(0, Math.min(1, -this._tx / ox)) : 0;
    this._offsetYFrac = oy > 0 ? Math.max(0, Math.min(1, -this._ty / oy)) : 0;
  };

  GenplanWidgetInstance.prototype._layoutFit = function () {
    if (this.destroyed || !this.data || !this._els.viewport) return;

    var hostW = this.host.clientWidth || this.host.offsetWidth || 300;
    var vw;
    if (this.widthSpec.type === 'px') {
      vw = Math.min(this.widthSpec.value, hostW || this.widthSpec.value);
      this._els.root.style.width = this.widthSpec.value + 'px';
      this._els.root.style.maxWidth = '100%';
    } else {
      vw = Math.max(1, hostW);
      this._els.root.style.width = '100%';
    }
    var collapsedMobile = isCoarsePointer() && !this.exploring;
    var availableH = this._availableHeight();
    var vh;
    if (collapsedMobile) {
      // высота = картинка по ширине, без серых полей сверху/снизу
      var widthFitH = this._imgH * (vw / this._imgW);
      vh = Math.max(1, Math.min(this.maxHeight, widthFitH, availableH));
    } else {
      vh = Math.max(1, Math.min(this.maxHeight, availableH));
    }

    var prevZoom = this._inlineReady && this._minScale > 0
      ? (this._scale / this._minScale)
      : null;

    this._minScale = Math.min(vw / this._imgW, vh / this._imgH) * this.minZoom;
    this._maxScale = Math.min(vw / this._imgW, vh / this._imgH) * this.maxZoom;
    if (this._maxScale < this._minScale) this._maxScale = this._minScale;

    this._vpW = vw;
    this._vpH = vh;
    this._fitScale = this._minScale;

    var viewport = this._els.viewport;
    viewport.style.width = '100%';
    viewport.style.maxWidth = '100%';
    viewport.style.height = vh + 'px';

    var stage = this._els.stage;
    if (stage) {
      stage.style.width = this._imgW + 'px';
      stage.style.height = this._imgH + 'px';
      stage.style.transformOrigin = '0 0';
    }

    if (collapsedMobile) {
      var coverM = Math.max(vw / this._imgW, vh / this._imgH);
      this._scale = coverM;
      this._minScale = coverM;
      this._maxScale = coverM;
      this._fitScale = coverM;
      this._labelsBaseScale = coverM;
      var swM = this._imgW * this._scale;
      var shM = this._imgH * this._scale;
      this._tx = (vw - swM) / 2;
      this._ty = (vh - shM) / 2;
      this._inlineReady = true;
    } else if (!this._inlineReady) {
      // стартовый масштаб — cover, чтобы был pan по обеим осям (если аспект не совпал)
      var cover = Math.max(vw / this._imgW, vh / this._imgH);
      this._scale = Math.max(this._minScale, Math.min(this._maxScale, cover));
      this._labelsBaseScale = this._scale;
      var sw = this._imgW * this._scale;
      var sh = this._imgH * this._scale;
      var ox = Math.max(0, sw - vw);
      var oy = Math.max(0, sh - vh);
      this._tx = ox > 0 ? -ox * this._offsetXFrac : (vw - sw) / 2;
      if (this.offsetBottom != null && oy > 0) {
        // 100px от низа = снизу вверх на offsetBottom
        this._ty = vh - sh + this.offsetBottom;
      } else if (oy > 0) {
        this._ty = -oy * this._offsetYFrac;
      } else {
        this._ty = (vh - sh) / 2;
      }
      this._inlineReady = true;
    } else if (prevZoom != null) {
      this._scale = Math.max(this._minScale, Math.min(this._maxScale, this._minScale * prevZoom));
      // база для скрытия подписей — cover текущего viewport
      this._labelsBaseScale = Math.max(this._minScale, Math.min(this._maxScale, Math.max(vw / this._imgW, vh / this._imgH)));
      var sw2 = this._imgW * this._scale;
      var sh2 = this._imgH * this._scale;
      var ox2 = Math.max(0, sw2 - vw);
      var oy2 = Math.max(0, sh2 - vh);
      this._tx = ox2 > 0 ? -ox2 * this._offsetXFrac : (vw - sw2) / 2;
      this._ty = oy2 > 0 ? -oy2 * this._offsetYFrac : (vh - sh2) / 2;
    }

    this._clampTransform(viewport);
    this._applyInlineTransform();
    this._updatePannableClass();
    this._syncMobileLabelsVisibility();
    if (this._els.stage) this._reclampExpandedLabels(this._els.stage);
  };

  GenplanWidgetInstance.prototype._onResize = function () {
    if (this.destroyed) return;
    this._syncCoarseClass();
    if (!this.exploring) this._layoutFit();
    else if (this._els.exploreStage) {
      this._syncLabelPositionsForViewport(this._els.exploreViewport);
      this._reclampExpandedLabels(this._els.exploreStage);
    }
  };

  function mount(options) {
    options = options || {};
    var host = resolveEl(options.el);
    if (!host) {
      throw new Error('[GenplanWidget] el not found');
    }
    if (!options.kvartalId) {
      throw new Error('[GenplanWidget] kvartalId is required');
    }
    if (options.width == null) options.width = '100%';
    if (options.maxHeight == null) {
      options.maxHeight = normalizeMaxHeight(null);
    }
    if (options.minZoom == null) options.minZoom = 1;
    if (options.maxZoom == null) options.maxZoom = 4;
    if (options.offsetX == null) options.offsetX = 0;
    if (options.offsetY == null) options.offsetY = 0;
    if (options.exploreFullscreen == null) options.exploreFullscreen = true;
    if (options.openLinksInNewTab == null) options.openLinksInNewTab = true;
    if (options.idleHighlight == null) options.idleHighlight = true;
    if (options.labelSkin == null && options.tooltipSkin == null && options.skin == null) {
      options.labelSkin = DEFAULT_LABEL_SKIN;
    }
    var inst = new GenplanWidgetInstance(host, options);
    inst.mount();
    return inst;
  }

  global.GenplanWidget = {
    mount: mount,
    version: '2.5.24',
    labelSkins: { card: 'card', expand: 'expand' },
    defaultLabelSkin: DEFAULT_LABEL_SKIN
  };
})(typeof window !== 'undefined' ? window : this);
