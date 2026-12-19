/**
 * GenplanWidget: container height + edge label clamp (task #17).
 * Run: NODE_PATH=/opt/agents/node_modules node sites/em/sahmatka/tests/genplan_widget_container_height.test.js
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const WIDGET_JS = path.resolve(__dirname, '../template/default/js/genplan_widget.js');
const WIDGET_ROUTE = '/template/default/js/genplan_widget.js';

const MOCK_DATA = {
  success: true,
  kvartalId: 6,
  title: 'ДИНАСТИЯ',
  imageUrl: '/plan.svg',
  imageWidth: 1584,
  imageHeight: 884,
  objects: [
    { id: 3, kind: 'point', titleText: '916', titleHtml: '916', labelX: 1175, labelY: 171, showTitleDesktop: true, showTitleMobile: true },
    { id: 4, kind: 'point', titleText: '915', titleHtml: '915', labelX: 1453, labelY: 185, showTitleDesktop: true, showTitleMobile: true },
    { id: 5, kind: 'point', titleText: '914', titleHtml: '914', labelX: 1073, labelY: 295, statusText: 'Строится', showTitleDesktop: true, showTitleMobile: true },
    { id: 6, kind: 'point', titleText: '913', titleHtml: '913', labelX: 1198, labelY: 371, statusText: 'Строится', showTitleDesktop: true, showTitleMobile: true },
    { id: 7, kind: 'point', titleText: '911', titleHtml: '911', labelX: 905, labelY: 401, statusText: 'Строится', showTitleDesktop: true, showTitleMobile: true },
    { id: 8, kind: 'point', titleText: '912', titleHtml: '912', labelX: 715, labelY: 430, statusText: 'Строится', showTitleDesktop: true, showTitleMobile: true },
    { id: 9, kind: 'point', titleText: '909', titleHtml: '909', labelX: 577, labelY: 534, statusText: 'Строится', showTitleDesktop: true, showTitleMobile: true },
    { id: 10, kind: 'point', titleText: '907', titleHtml: '907', labelX: 348, labelY: 577, statusText: 'Сдан', showTitleDesktop: true, showTitleMobile: true },
    { id: 11, kind: 'point', titleText: '905', titleHtml: '905', labelX: 170, labelY: 669, statusText: 'Строится', showTitleDesktop: true, showTitleMobile: true },
    { id: 12, kind: 'point', titleText: '903', titleHtml: '903', labelX: 134, labelY: 765, statusText: 'Сдан', showTitleDesktop: true, showTitleMobile: true },
    { id: 13, kind: 'point', titleText: '902', titleHtml: '902', labelX: 158, labelY: 859, statusText: 'Квартиры проданы', showTitleDesktop: true, showTitleMobile: true },
    { id: 14, kind: 'point', titleText: '901', titleHtml: '901', labelX: 303, labelY: 797, statusText: 'Квартиры проданы', showTitleDesktop: true, showTitleMobile: true },
    { id: 15, kind: 'point', titleText: '904', titleHtml: '904', labelX: 392, labelY: 718, statusText: 'строится', showTitleDesktop: true, showTitleMobile: true },
    { id: 16, kind: 'point', titleText: '906', titleHtml: '906', labelX: 517, labelY: 669, statusText: 'Сдан', showTitleDesktop: true, showTitleMobile: true },
    { id: 17, kind: 'point', titleText: '908', titleHtml: '908', labelX: 764, labelY: 575, statusText: 'Квартиры проданы', showTitleDesktop: true, showTitleMobile: true },
    { id: 18, kind: 'point', titleText: '910', titleHtml: '910', labelX: 963, labelY: 474, statusText: 'Строится', showTitleDesktop: true, showTitleMobile: true }
  ]
};

function fixtureHtml(kind) {
  let wrapCss = '';
  let wrapHtml = '';
  if (kind === 'main') {
    wrapCss = '.pict { width: 1188px; height: 380px; overflow: hidden; }';
    wrapHtml = '<div class="pict" id="wrap"><div id="genplan"></div></div>';
  } else if (kind === 'auto') {
    wrapCss = '.plain { width: 600px; }';
    wrapHtml = '<div class="plain" id="wrap"><div id="genplan"></div></div>';
  } else if (kind === 'nested') {
    wrapCss = '.outer { width: 1188px; height: 380px; overflow: hidden; } .inner { width: 1188px; height: 320px; overflow: hidden; }';
    wrapHtml = '<div class="outer" id="wrap"><div class="inner" id="inner"><div id="genplan"></div></div></div>';
  } else if (kind === 'padded') {
    wrapCss = '.padded { box-sizing: border-box; width: 1188px; height: 380px; padding-bottom: 20px; border-bottom: 10px solid #000; overflow: hidden; }';
    wrapHtml = '<div class="padded" id="wrap"><div id="genplan"></div></div>';
  } else if (kind === 'hostclip') {
    wrapCss = '.hostclip { width: 600px; height: 380px; overflow: hidden; }';
    wrapHtml = '<div id="wrap"><div id="genplan" class="hostclip"></div></div>';
  } else {
    throw new Error('unknown fixture: ' + kind);
  }
  return '<!doctype html><html><head><meta charset="utf-8"><style>' +
    'html, body { margin: 0; padding: 0; background: #fff; }' +
    '#genplan { margin: 0; padding: 0; }' + wrapCss +
    '</style></head><body>' + wrapHtml +
    '<script src="' + WIDGET_ROUTE + '"></script>' +
    '<script>window.__widget = GenplanWidget.mount({' +
    'el: "#genplan", kvartalId: 6, apiBase: "/api", width: "100%", maxHeight: 500, offsetBottom: 100' +
    '});</script></body></html>';
}

const PLAN_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1584" height="884" viewBox="0 0 1584 884">' +
  '<rect width="1584" height="884" fill="#d9dde1"/></svg>';

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === WIDGET_ROUTE) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(WIDGET_JS));
        return;
      }
      if (u.pathname === '/api') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(MOCK_DATA));
        return;
      }
      if (u.pathname === '/plan.svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(PLAN_SVG);
        return;
      }
      if (u.pathname.startsWith('/template/fonts/')) {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end('');
        return;
      }
      if (u.pathname === '/main.html' || u.pathname === '/auto.html' || u.pathname === '/nested.html' ||
          u.pathname === '/padded.html' || u.pathname === '/hostclip.html') {
        const kind = u.pathname.slice(1, -'.html'.length);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(fixtureHtml(kind));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function near(actual, expected, tolerance, label) {
  assert(Math.abs(actual - expected) <= tolerance,
    label + ': expected ' + expected + ' ±' + tolerance + ', got ' + actual);
}

async function waitReady(page) {
  await page.waitForFunction(() => {
    const host = document.querySelector('#genplan');
    const root = host && host.shadowRoot;
    const vp = root && root.querySelector('.gw-root > .gw-viewport');
    const img = root && root.querySelector('.gw-stage img');
    return !!(vp && img && img.complete && img.naturalWidth > 0);
  }, null, { timeout: 8000 });
}

async function readGeometry(page) {
  return page.evaluate(() => {
    const host = document.querySelector('#genplan');
    const root = host.shadowRoot;
    const wrap = document.querySelector('#wrap');
    const vp = root.querySelector('.gw-root > .gw-viewport');
    const img = root.querySelector('.gw-stage img');
    function r(el) {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
    }
    const wr = r(wrap);
    const boxes = {};
    const anchors = {};
    const labels = root.querySelectorAll('.gw-labels-overlay .gw-label');
    for (let i = 0; i < labels.length; i++) {
      const el = labels[i];
      const id = String(el.dataset.objectId);
      const box = el.querySelector('.gw-label__box');
      boxes[id] = box ? r(box) : null;
      anchors[id] = {
        x: wr.left + (parseFloat(el.style.left) || 0),
        y: wr.top + (parseFloat(el.style.top) || 0)
      };
    }
    return {
      host: r(host),
      wrap: wr,
      vp: { clientWidth: vp.clientWidth, clientHeight: vp.clientHeight, rect: r(vp) },
      img: r(img),
      boxes: boxes,
      anchors: anchors
    };
  });
}

function boxInsideViewport(box, wrapRect, vh, label) {
  assert(!!box, label + ': label box missing');
  assert(box.top >= wrapRect.top - 1, label + ': top ' + box.top + ' < ' + wrapRect.top);
  assert(box.bottom <= wrapRect.top + vh + 1,
    label + ': bottom ' + box.bottom + ' > ' + (wrapRect.top + vh));
}

async function dragMap(page, fromX, fromY, toX, toY) {
  await page.mouse.move(fromX, fromY);
  await page.mouse.down();
  await page.mouse.move(toX, toY, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(60);
}

async function testMain(page, baseUrl) {
  await page.goto(baseUrl + '/main.html');
  await waitReady(page);

  let g = await readGeometry(page);
  assert(g.vp.clientHeight === 380, 'expected viewport 380, got ' + g.vp.clientHeight);
  near(g.host.height, 380, 1, 'host height');

  // Pan map down to the top edge: label 902 near the upper edge stays inside the viewport.
  await dragMap(page, 400, 40, 400, 360);
  g = await readGeometry(page);
  near(g.img.top - g.wrap.top, 0, 1.5, 'img top after pan to top edge');
  const box902 = g.boxes['13'];
  assert(!!box902, 'label 902 box missing');
  assert(box902.top >= g.wrap.top - 1, 'label 902 at top edge: top ' + (box902.top - g.wrap.top));
  assert(box902.bottom <= g.wrap.top + 381, 'label 902 at top edge: bottom ' + (box902.bottom - g.wrap.top));

  // Pan map up to the bottom edge: image bottom clamps to the 380px container edge,
  // and labels 915/916 remain fully inside the viewport.
  await dragMap(page, 400, 340, 400, 20);
  g = await readGeometry(page);
  near(g.img.bottom - g.wrap.top, 380, 1.5, 'img bottom after pan to bottom edge');
  boxInsideViewport(g.boxes['4'], g.wrap, 380, 'label 915 at bottom edge');
  boxInsideViewport(g.boxes['3'], g.wrap, 380, 'label 916 at bottom edge');

  // Offscreen anchor (902 is far above the viewport now): its chip must not stick to an edge.
  const offBox = g.boxes['13'];
  const offAnchor = g.anchors['13'];
  assert(offBox.top < g.wrap.top - 20, 'offscreen label 902 should stay above viewport, top ' + (offBox.top - g.wrap.top));
  near(offBox.left + offBox.width / 2, offAnchor.x, 1.5, 'offscreen label 902 chip center X');
  console.log('PASS viewport/host height 380 and top/bottom edges reachable in 380px container');
  console.log('PASS idle labels clamp inside top/bottom edges and offscreen anchors stay unclamped');

  // Zoom out to minScale: the whole image fits inside the container and all labels
  // stay within horizontal viewport bounds.
  await page.mouse.move(400, 190);
  for (let i = 0; i < 30; i++) await page.mouse.wheel(0, 120);
  await page.waitForTimeout(120);
  g = await readGeometry(page);
  assert(g.img.top >= g.wrap.top - 0.5, 'min zoom img top ' + g.img.top + ' < ' + g.wrap.top);
  assert(g.img.bottom <= g.wrap.top + 380 + 0.5, 'min zoom img bottom ' + g.img.bottom);
  assert(g.img.left >= g.wrap.left - 0.5, 'min zoom img left ' + g.img.left);
  assert(g.img.right <= g.wrap.left + 1188 + 0.5, 'min zoom img right ' + g.img.right);
  Object.keys(g.boxes).forEach((id) => {
    const b = g.boxes[id];
    assert(!!b, 'label ' + id + ' box missing at min zoom');
    assert(b.left >= g.wrap.left - 1, 'min zoom label ' + id + ' left ' + b.left);
    assert(b.right <= g.wrap.left + 1188 + 1, 'min zoom label ' + id + ' right ' + b.right);
  });
  console.log('PASS min-zoom image fits container');
  console.log('PASS all labels stay inside horizontal bounds at min zoom');

  // Runtime container resize must be observed (380 -> 300).
  await page.evaluate(() => { document.querySelector('#wrap').style.height = '300px'; });
  await page.waitForFunction(() => {
    const host = document.querySelector('#genplan');
    const root = host && host.shadowRoot;
    const vp = root && root.querySelector('.gw-root > .gw-viewport');
    return !!(vp && vp.clientHeight === 300);
  }, null, { timeout: 3000 });
  g = await readGeometry(page);
  assert(g.vp.clientHeight === 300, 'expected viewport 300 after resize, got ' + g.vp.clientHeight);
  near(g.img.height, 300, 1, 'image height after resize to 300 (scale recalculated)');
  assert(g.img.top >= g.wrap.top - 0.5, 'resize img top ' + (g.img.top - g.wrap.top));
  assert(g.img.bottom <= g.wrap.top + 300 + 0.5, 'resize img bottom ' + (g.img.bottom - g.wrap.top));
  Object.keys(g.boxes).forEach((id) => {
    const a = g.anchors[id];
    const b = g.boxes[id];
    const anchorY = a.y - g.wrap.top;
    if (anchorXInside(a.x, g.wrap, 1188) && anchorY >= 0 && anchorY <= 300) {
      assert(!!b, 'label ' + id + ' box missing after resize');
      assert(b.top >= g.wrap.top - 1, 'resize label ' + id + ' top ' + (b.top - g.wrap.top));
      assert(b.bottom <= g.wrap.top + 301, 'resize label ' + id + ' bottom ' + (b.bottom - g.wrap.top));
    }
  });
  console.log('PASS ResizeObserver recalculates viewport, scale, clamp and labels 380 -> 300');
}

function anchorXInside(x, wrap, vw) {
  return x >= wrap.left && x <= wrap.left + vw;
}

async function testAutoHeight(page, baseUrl) {
  await page.goto(baseUrl + '/auto.html');
  await waitReady(page);
  const g = await readGeometry(page);
  assert(g.vp.clientHeight === 500, 'auto-height container expected viewport 500, got ' + g.vp.clientHeight);
  console.log('PASS auto-height container keeps maxHeight 500');
}

async function testNested(page, baseUrl) {
  await page.goto(baseUrl + '/nested.html');
  await waitReady(page);
  const g = await readGeometry(page);
  assert(g.vp.clientHeight === 320, 'nested clippers expected viewport 320, got ' + g.vp.clientHeight);
  console.log('PASS nested clippers pick min height 320');
}

async function testPadded(page, baseUrl) {
  await page.goto(baseUrl + '/padded.html');
  await waitReady(page);
  const g = await readGeometry(page);
  assert(g.vp.clientHeight === 350, 'padding-bottom/border-bottom clipper expected viewport 350, got ' + g.vp.clientHeight);
  console.log('PASS clipper padding-bottom and border-bottom accounted (380 - 20 - 10 = 350)');
}

async function testHostClip(page, baseUrl) {
  await page.goto(baseUrl + '/hostclip.html');
  await waitReady(page);
  const g = await readGeometry(page);
  assert(g.vp.clientHeight === 380, 'host overflow clipping expected viewport 380, got ' + g.vp.clientHeight);
  console.log('PASS host element clipping fits viewport to 380');
}

(async () => {
  const { server, port } = await startServer();
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || '/usr/local/bin/chromium';
  const launchOpts = { headless: true, args: ['--no-sandbox'] };
  if (fs.existsSync(executablePath)) launchOpts.executablePath = executablePath;
  const browser = await chromium.launch(launchOpts);
  const baseUrl = 'http://127.0.0.1:' + port;
  try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    await testMain(page, baseUrl);
    await testAutoHeight(page, baseUrl);
    await testNested(page, baseUrl);
    await testHostClip(page, baseUrl);
    await testPadded(page, baseUrl);
    console.log('ALL PASS');
  } catch (err) {
    console.error('FAIL: ' + (err && err.message ? err.message : err));
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
  }
})();
