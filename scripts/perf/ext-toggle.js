/**
 * scripts/perf/ext-toggle.js
 *
 * 画面右上の切り替えボタンを実際のクリックで押し、処理が終わるまでの時間と、その間のフレームの最大の空きを測る。
 * 各ボタンを 2 回ずつ押す（オフ → オン）。
 *
 * 使い方:
 *   node scripts/perf/ext-toggle.js [--law=...] [--article=...] [--reuse] [--port=9333] [--ext=DIR | --ref=COMMIT] [キー ...]
 *
 *   キー: horizontal dim conjunction definition citation backref marker（省略時は horizontal dim conjunction definition）
 */

'use strict';

const { parseArgs, sleep } = require('./lib/cdp');
const { openLawPage } = require('./lib/session');

const args = parseArgs(process.argv.slice(2));
const keys = args._.length ? args._ : ['horizontal', 'dim', 'conjunction', 'definition'];

async function main() {
  const { page, article } = await openLawPage(args);
  await page.send('Page.bringToFront');
  await sleep(300);

  for (const key of keys) {
    for (let round = 0; round < 2; round++) {
      const pos = await page.evaluate(`(() => { const b = document.querySelector('.egov-ext-quick-btn[data-key="${key}"]'); if (!b) return null;
        const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: b.textContent.trim() }; })()`, 'extension');
      if (!pos || pos.error) { console.log(key, 'ボタンが見つかりません', pos && pos.error || ''); break; }
      await page.evaluate(`(() => { window.__gaps = []; let last = performance.now(); window.__run = true;
        const tick = (t) => { window.__gaps.push(t - last); last = t; if (window.__run) requestAnimationFrame(tick); };
        requestAnimationFrame(tick); window.__t0 = performance.now(); return true; })()`, 'extension');
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
      const res = await page.evaluate(`(async () => { const e = window.egovExt; await new Promise(r => setTimeout(r, 50));
        const busy = () => Object.values(e.activeTasks).some(Boolean) || (e.definitionExtractionPromise && !e.definitionExtractionCompleted);
        for (let i = 0; i < 400 && busy(); i++) await new Promise(r => setTimeout(r, 50));
        const done = performance.now() - window.__t0; await new Promise(r => setTimeout(r, 800)); window.__run = false;
        const g = window.__gaps.slice(1);
        const title = document.querySelector('#' + CSS.escape(${JSON.stringify(article)}) + ' ._div_ArticleTitle');
        return { setting: e.settings['${key}'], doneMs: Math.round(done), maxFrameGapMs: Math.round(Math.max(0, ...g)), title: title ? title.textContent.trim().slice(0, 9) : null }; })()`, 'extension');
      console.log(key, pos.label, JSON.stringify(res));
      await sleep(500);
    }
  }
  console.log('errors', JSON.stringify(page.errors));
  page.close();
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
