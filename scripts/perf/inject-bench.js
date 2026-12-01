/**
 * scripts/perf/inject-bench.js
 *
 * 拡張を読み込まずに、content script 一式（manifest.json の並び）を DOMContentLoaded でページへ注入し、
 * 各機能の開始・終了の時刻、長いタスク、フレームの空き、毎秒の style/layout/script の時間を記録する。
 * 拡張の読み込み・保存の往復が無いぶん実機より少し速いが、手元のファイルをすぐ試せる。
 *
 * 使い方:
 *   node scripts/perf/inject-bench.js [--law=325AC0000000226] [--wait=60] [--port=9333]
 *        [--settings='{"fastrender":false}'] [--target=<条の id>] [--screencast=<フォルダ>] [--shot=<png>]
 *
 *   --settings    拡張の設定（egovSettings）の一部を JSON で上書きする
 *   --target      その条の中に定義語の印が付いた時刻（defVisibleAt）と、各分割処理がその条に届いた時刻を記録する
 *   --screencast  画面をコマ撮りして保存する（frames.py で色の出方を見る。ファイル名は f<番号>_<時刻>.jpg）
 *   --shot        最後に本文の一部を撮る
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { parseArgs, sleep, connectPage } = require('./lib/cdp');
const { REPO_ROOT } = require('./lib/extension');
const { DEFAULT_PORT, DEFAULT_LAW, lawUrl } = require('./lib/defaults');

const args = parseArgs(process.argv.slice(2));
const port = args.port || DEFAULT_PORT;
const lawId = args.law || DEFAULT_LAW;
const waitSec = Number(args.wait || 60);
const target = typeof args.target === 'string' ? args.target : '';
const settings = typeof args.settings === 'string' ? JSON.parse(args.settings) : null;

const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf8'));
const files = manifest.content_scripts[0].js;
const css = fs.readFileSync(path.join(REPO_ROOT, 'css/style.css'), 'utf8');

// 拡張の API の代わり（設定は --settings の値だけ。保存はしない）と、計測の仕掛け
const prelude = `
(() => {
  const log = window.__bench = [];
  const mark = (k, extra) => log.push([Math.round(performance.now()), k, extra === undefined ? '' : extra]);
  window.__mark = mark;
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.duration > 100) mark('longtask', Math.round(e.duration)); }).observe({ type: 'longtask' }); } catch (e) {}
  const store = ${JSON.stringify(settings ? { egovSettings: settings } : {})};
  window.chrome = window.chrome || {};
  Object.assign(window.chrome, {
    storage: { sync: { get: async () => ({ ...store }), set: async (o) => Object.assign(store, o) },
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} }, onChanged: { addListener() {} } },
    runtime: { onMessage: { addListener() {} }, sendMessage: async () => {}, getURL: p => p, openOptionsPage() {} }
  });
  const st = document.createElement('style'); st.textContent = ${JSON.stringify(css)}; document.head.appendChild(st);
  mark('inject', document.querySelectorAll('*').length);
  let last = performance.now(); const gaps = window.__gaps = [];
  const tick = (t) => { const d = t - last; if (d > 100) gaps.push([Math.round(last), Math.round(d)]); last = t; window.__frames = (window.__frames || 0) + 1; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  const TARGET = ${JSON.stringify(target)};
  const defWatch = () => { const h = typeof CSS !== 'undefined' && CSS.highlights && CSS.highlights.get('egov-def-word'); const a = document.getElementById(TARGET);
    if (h && a) { for (const r of h) { if (a.contains(r.startContainer)) { mark('defVisibleAt'); return; } } } requestAnimationFrame(defWatch); };
  if (TARGET) requestAnimationFrame(defWatch);
  const bodyMo = new MutationObserver(() => { if (document.getElementsByClassName('Article').length > 1000) { mark('bodyInserted'); bodyMo.disconnect(); } });
  bodyMo.observe(document.documentElement, { childList: true, subtree: true });
})();
`;

// content.js の前に差し込み、分割処理と主な関数の時間を記録する
const hook = `
(() => {
  const ext = window.egovExt; const mark = window.__mark;
  const TARGET = ${JSON.stringify(target)};
  const origRun = ext.runTaskInChunks;
  ext.runTaskInChunks = function(name, items, fn, size, onComplete, opts) {
    const s = performance.now();
    mark('task start ' + name, items.length);
    let busy = 0, calls = 0, maxOne = 0, targetSeen = false;
    const origFn = fn;
    fn = function(item) {
      if (TARGET && !targetSeen && item && item.closest && item.closest('#' + CSS.escape(TARGET))) { targetSeen = true; mark('target ' + name, Math.round(performance.now() - s) + 'ms'); }
      const a = performance.now(); const r = origFn.apply(this, arguments); const d = performance.now() - a;
      busy += d; calls++; if (d > maxOne) maxOne = d; return r;
    };
    return origRun.call(this, name, items, fn, size, (st) => {
      mark('task end ' + name, (st && st.cancelled ? 'CANCELLED ' : '') + Math.round(performance.now() - s) + 'ms busy=' + Math.round(busy) + ' calls=' + calls + ' max=' + Math.round(maxOne));
      if (onComplete) onComplete(st);
    }, opts);
  };
  const wrap = (name) => { const fn = ext[name]; if (typeof fn !== 'function') return;
    ext[name] = function(...a) { const s = performance.now(); const r = fn.apply(this, a);
      mark(name, Math.round(performance.now() - s) + 'ms' + (a[0] && a[0].nodeType ? ' (node)' : ''));
      if (r && typeof r.then === 'function') r.then(() => mark(name + ' resolved', Math.round(performance.now() - s) + 'ms'));
      return r; }; };
  ['loadSettings', 'extractDefinitionsAsync', 'applyHorizontalConversion', 'enableDimParentheses', 'enableConjunctionHighlight',
   'enableDefinitionHighlighting', 'restoreDefinitionsFromCache', 'prefetchDefinitionCache', 'estimateFastRenderSizes',
   'setupScrollSpy', 'enablePopup', 'enableCitations', 'enableBackrefs', 'enableAnnotations', 'setupFavoriteButton',
   'setupQuickToggles', 'setupSettingsButton', 'setupJumpSearch', 'restoreAllOriginalHTML', 'updateHeaderOffset', 'landOnHash'].forEach(wrap);
})();
`;

const source = prelude + files.map(f => (f === 'js/content.js' ? hook : '') + fs.readFileSync(path.join(REPO_ROOT, f), 'utf8') + '\n').join('\n') +
  '\n//# sourceURL=egov-ext-bundle.js';

// 毎秒の様子: 要素数・条の数・CSS Highlight の数と、画面に出ている文のうち括弧・接続詞・定義語の処理が済んだ数
const probe = `(() => ({
  t: Math.round(performance.now()),
  n: document.querySelectorAll('*').length,
  arts: document.querySelectorAll('.Article, ._div_Article').length,
  hl: (typeof CSS !== 'undefined' && CSS.highlights) ? Array.from(CSS.highlights.keys()).filter(k => /^egov-(dim|bracket-1|conj|def-word$)/.test(k)).map(k => k.replace('egov-', '') + '=' + CSS.highlights.get(k).size).join(',') : '',
  view: (() => { const seen = new Set(); const out = [0, 0, 0, 0];
    for (let k = 1; k <= 7; k++) { const y = innerHeight * k / 8; for (const x of [innerWidth * 0.45, innerWidth * 0.6]) {
      const el = document.elementFromPoint(x, y); const b = el && el.closest && el.closest('._div_ParagraphSentence, ._div_ItemSentence, ._div_Subitem1Sentence');
      if (!b || seen.has(b)) continue; seen.add(b); out[0]++; if (b._egov_dimDone !== undefined) out[1]++; if (b._egov_conjDone !== undefined) out[2]++; if (b._egov_defGen !== undefined) out[3]++; } }
    return 'blocks/dim/conj/def=' + out.join('/'); })()
}))()`;

async function main() {
  const page = await connectPage(port);
  await page.send('Network.enable');
  await page.send('Network.setCacheDisabled', { cacheDisabled: false });

  let armed = false;
  let injected = false;
  page.on(async (m) => {
    if (m.method === 'Page.domContentEventFired' && armed && !injected) {
      injected = true;
      const r = await page.send('Runtime.evaluate', { expression: source });
      if (r.result && r.result.exceptionDetails) console.log('inject error', JSON.stringify(r.result.exceptionDetails).slice(0, 800));
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      console.log('console.error', m.params.args.map(a => a.value || a.description).join(' ').slice(0, 300));
    }
  });
  await page.send('Page.navigate', { url: 'about:blank' });
  await sleep(500);
  armed = true;

  if (typeof args.screencast === 'string') {
    fs.mkdirSync(args.screencast, { recursive: true });
    let n = 0;
    page.on((m) => {
      if (m.method !== 'Page.screencastFrame') return;
      const ts = m.params.metadata.timestamp;
      fs.writeFileSync(path.join(args.screencast, `f${String(n++).padStart(4, '0')}_${ts.toFixed(3)}.jpg`), Buffer.from(m.params.data, 'base64'));
      page.send('Page.screencastFrameAck', { sessionId: m.params.sessionId });
    });
    await page.send('Page.startScreencast', { format: 'jpeg', quality: 40, maxWidth: 1000, maxHeight: 640, everyNthFrame: 1 });
  }

  await page.send('Page.navigate', { url: lawUrl(lawId, target) });
  await page.send('Performance.enable');
  const metricKeys = ['RecalcStyleDuration', 'LayoutDuration', 'ScriptDuration', 'TaskDuration', 'RecalcStyleCount', 'LayoutCount'];
  const samples = [];
  const metricsLog = [];
  const start = Date.now();
  while (Date.now() - start < waitSec * 1000) {
    await sleep(1000);
    samples.push(await page.evaluate(probe));
    const pm = await page.send('Performance.getMetrics');
    const o = {};
    for (const x of pm.result.metrics) if (metricKeys.includes(x.name)) o[x.name] = Math.round(x.value * (x.name.endsWith('Duration') ? 1000 : 1));
    metricsLog.push(o);
  }
  if (typeof args.screencast === 'string') await page.send('Page.stopScreencast');
  if (page.extensionContextId) console.log('注意: この Chrome には拡張が読み込まれていて、注入した分と二重に動いています。launch-chrome.sh で起動し直してください');

  if (typeof args.shot === 'string') {
    const sh = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 300, y: 140, width: 1000, height: 420, scale: 1.5 } });
    fs.writeFileSync(args.shot, Buffer.from(sh.result.data, 'base64'));
    console.log('shot', args.shot);
  }
  // コマ撮りのファイル名の時刻（秒）からこれを引くと、ページの performance.now() と同じ基準になる
  console.log('timeOrigin', (await page.evaluate('performance.timeOrigin / 1000')).toFixed(3));
  console.log('--- marks (ms from navigation)');
  for (const [t, k, e] of (await page.evaluate('window.__bench || []'))) console.log(String(t).padStart(7), k, e);
  const fv = await page.evaluate('({ frames: window.__frames, gaps: window.__gaps || [] })');
  console.log('frames', fv.frames, 'longest gaps [at, ms]', JSON.stringify(fv.gaps.slice().sort((a, b) => b[1] - a[1]).slice(0, 5)));
  console.log('--- per second: style / layout / script / task ms, style count, layout count');
  for (let i = 1; i < metricsLog.length; i++) {
    const a = metricsLog[i - 1], b = metricsLog[i];
    console.log(String(samples[i] && samples[i].t).padStart(7), metricKeys.map(k => b[k] - a[k]).join(' '));
  }
  console.log('--- samples');
  for (const s of samples) console.log(JSON.stringify(s));
  page.close();
}

main().catch(e => { console.error(e); process.exit(1); });
