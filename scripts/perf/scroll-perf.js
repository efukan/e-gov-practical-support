/**
 * scripts/perf/scroll-perf.js
 *
 * ホイールで一定の速さにスクロールし、フレームの間隔（中央値・90%・99%・最大・50ms を超えた数）を測る。
 * 読み込み直後の固まりが落ち着いてから始める（フレームが 1.5 秒続けて 200ms 以上空かなくなるまで、最長 90 秒）。
 *
 * 使い方:
 *   node scripts/perf/scroll-perf.js [--law=...] [--article=...] [--reuse] [--steps=90] [--delta=400]
 *        [--screencast=<フォルダ>] [--label=<表示名>] [--port=9333] [--ext=DIR | --ref=COMMIT]
 *
 *   --screencast  スクロール中の画面をコマ撮りする（白いままの箇所が出ないかを見る）
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { parseArgs, sleep } = require('./lib/cdp');
const { openLawPage } = require('./lib/session');

const args = parseArgs(process.argv.slice(2));
const steps = Number(args.steps || 90);
const delta = Number(args.delta || 400);

async function main() {
  const { page } = await openLawPage(args);
  await page.send('Page.bringToFront');
  await page.evaluate(`(async () => { const end = performance.now() + 90000; let last = performance.now(), calm = 0;
    while (performance.now() < end) { await new Promise(r => requestAnimationFrame(r)); const now = performance.now();
      if (now - last < 200) calm += now - last; else calm = 0; last = now; if (calm > 1500) return true; } return false; })()`);

  let frames = 0;
  if (typeof args.screencast === 'string') {
    fs.mkdirSync(args.screencast, { recursive: true });
    page.on((m) => {
      if (m.method !== 'Page.screencastFrame') return;
      fs.writeFileSync(path.join(args.screencast, `f${String(frames++).padStart(4, '0')}_${m.params.metadata.timestamp.toFixed(3)}.jpg`), Buffer.from(m.params.data, 'base64'));
      page.send('Page.screencastFrameAck', { sessionId: m.params.sessionId });
    });
    await page.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1000, maxHeight: 640, everyNthFrame: 1 });
  }

  await page.evaluate(`(() => { window.__gaps = []; let last = performance.now(); window.__run = true;
    const tick = (t) => { window.__gaps.push(t - last); last = t; if (window.__run) requestAnimationFrame(tick); };
    requestAnimationFrame(tick); return true; })()`);
  const { x, y } = await page.evaluate('({ x: Math.round(innerWidth * 0.6), y: Math.round(innerHeight / 2) })');
  for (let i = 0; i < steps; i++) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: delta });
    await sleep(16);
  }
  await sleep(500);
  if (typeof args.screencast === 'string') await page.send('Page.stopScreencast');

  const g = await page.evaluate(`(() => { window.__run = false; const g = window.__gaps.slice(1).sort((a, b) => a - b);
    const q = (p) => Math.round(g[Math.min(g.length - 1, Math.floor(g.length * p))]);
    return { frames: g.length, p50: q(0.5), p90: q(0.9), p99: q(0.99), max: Math.round(g[g.length - 1]), over50ms: g.filter(v => v > 50).length }; })()`);
  console.log(args.label || '', JSON.stringify(g), frames ? `screencast ${frames} frames` : '');
  page.close();
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
