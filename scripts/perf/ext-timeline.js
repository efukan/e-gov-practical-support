/**
 * scripts/perf/ext-timeline.js
 *
 * 拡張を読み込んだ Chrome で同じ法令を何度か開き、本文が入ってから、指定の条に
 * 括弧・接続詞の色と定義語の印が付くまでの時間を測る。2 回目以降は定義語の抽出結果の保存分が効く。
 *
 * 使い方:
 *   node scripts/perf/ext-timeline.js [--law=...] [--article=...] [--visits=3] [--fresh] [--settings=JSON] [--timeout=60] [--port=9333] [--ext=DIR | --ref=COMMIT]
 *
 *   --fresh     測る前に、定義語の抽出結果の保存分を消す（1 回目を初回の表示として測る）
 *   --settings  拡張の設定の一部を JSON で上書きしてから測る（例 '{"fastrender":false}'）
 *   --timeout   1 回あたり、色・定義語の印を待つ上限（秒、既定 60）
 *
 * 本文が入ってからのフレームの空き（300ms 超）も出す。performance.mark('egov:…') を打つように手を入れた版を
 * --ext で読み込むと、その印の時刻も出す
 */

'use strict';

const { parseArgs, sleep, connectPage, patchExtensionSettings } = require('./lib/cdp');
const { loadExtensionFromArgs } = require('./lib/extension');
const { DEFAULT_PORT, DEFAULT_LAW, DEFAULT_ARTICLE, lawUrl } = require('./lib/defaults');

const args = parseArgs(process.argv.slice(2));
const port = args.port || DEFAULT_PORT;
const law = args.law || DEFAULT_LAW;
const article = args.article || DEFAULT_ARTICLE;
const visits = Number(args.visits || 3);
const timeoutSec = Number(args.timeout || 60);
const settingsPatch = typeof args.settings === 'string' ? JSON.parse(args.settings) : null;

// 本文が入った時刻と、指定の条に色・定義語の印が付いた時刻（ページの performance.now()）
const watcher = `
  window.__marks = {};
  const mark = (k) => { if (!(k in window.__marks)) window.__marks[k] = Math.round(performance.now()); };
  new MutationObserver((l, mo) => { if (document.getElementsByClassName('Article').length > 1000) { mark('bodyInserted'); mo.disconnect(); } })
    .observe(document, { childList: true, subtree: true });
  const watch = () => {
    const a = document.getElementById(${JSON.stringify(article)});
    if (a && typeof CSS !== 'undefined' && CSS.highlights) {
      const has = (name) => { const h = CSS.highlights.get(name); if (!h) return false; for (const r of h) if (a.contains(r.startContainer)) return true; return false; };
      if (has('egov-bracket-1') || has('egov-conj-or-major') || has('egov-conj-and-major')) mark('colorsVisible');
      if (has('egov-def-word')) mark('defsVisible');
      if ('colorsVisible' in window.__marks && 'defsVisible' in window.__marks) return;
    }
    requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
  // フレームの長い空き（e-Gov 自体が固まる時間など）を控える
  window.__frameGaps = [];
  let lastFrame = performance.now();
  const gapTick = (t) => { if (t - lastFrame > 300) window.__frameGaps.push([Math.round(lastFrame), Math.round(t - lastFrame)]); lastFrame = t; requestAnimationFrame(gapTick); };
  requestAnimationFrame(gapTick);`;

const clearCache = `(async () => { const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter(k => k.startsWith('egovDefsCache'));
  if (keys.length) await chrome.storage.local.remove(keys); return keys.length; })()`;

async function main() {
  const { id } = await loadExtensionFromArgs(port, args);
  console.log('extension', id);
  const page = await connectPage(port);
  page.expectExtension(id);
  const url = lawUrl(law, article);

  if (args.fresh) {
    await page.navigate(url);
    for (let i = 0; i < 60 && !page.extensionContextId; i++) await sleep(250);
    console.log('cleared cache entries', await page.evaluate(clearCache, 'extension'));
  }
  if (settingsPatch) {
    if (!args.fresh) await page.navigate(url);
    await patchExtensionSettings(page, settingsPatch);
  }
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: watcher });

  for (let n = 1; n <= visits; n++) {
    await page.navigate(url);
    let m = {};
    for (let i = 0; i < timeoutSec * 2; i++) {
      await sleep(500);
      m = (await page.evaluate('window.__marks || {}')) || {};
      if (m.defsVisible && m.colorsVisible) break;
    }
    await sleep(4000);
    const st = await page.evaluate(`(async () => { const e = window.egovExt; const store = chrome.storage.local;
      const all = await store.get(null);
      return { defs: e.definitionMap ? e.definitionMap.size : 0, completed: !!e.definitionExtractionCompleted,
        cacheEntries: Object.keys(all).filter(k => k.startsWith('egovDefsCache:')).length,
        cacheBytes: await store.getBytesInUse(null) }; })()`, 'extension');
    page.warnIfOtherExtensions();
    const rel = (k) => (m[k] && m.bodyInserted) ? `+${m[k] - m.bodyInserted}ms` : '—';
    console.log(`visit ${n}: colors ${rel('colorsVisible')}, defs ${rel('defsVisible')} (本文が入ってから)`, JSON.stringify(st));
    // 本文が入ってからのフレームの空き（300ms 超）と、performance.mark('egov:…') の印（計測用に手を入れた版で使う）
    const detail = await page.evaluate(`({ gaps: window.__frameGaps || [], marks: performance.getEntriesByType('mark').filter(e => e.name.startsWith('egov:')).map(e => [Math.round(e.startTime), e.name]) })`);
    const base = m.bodyInserted || 0;
    const gaps = detail.gaps.filter(([t]) => t >= base).map(([t, d]) => `+${t - base}ms(${d}ms)`);
    if (gaps.length) console.log('   frame gaps', gaps.join(' '));
    if (detail.marks.length) console.log('   marks', detail.marks.map(([t, k]) => `${k}@${t >= base ? '+' : ''}${t - base}`).join(' '));
  }
  console.log('errors', JSON.stringify(page.errors));
  page.close();
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
