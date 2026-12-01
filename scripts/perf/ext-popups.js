/**
 * scripts/perf/ext-popups.js
 *
 * 実際のマウス操作で、ポップアップまわりが動くかを確かめる。
 *   1. 指定の条の定義語にマウスを乗せる → 定義のポップアップが出て、離すと消えるか
 *   2. 定義語を選択する → 定義のポップアップが出るか
 *   3. ポップアップの「定義へ」を押す → 定義の箇所へ移り、そこが光るか
 *   4. 同じ法令の中の参照リンクを法令全体から --refer=N 本選び、順にマウスを乗せる → 参照先のポップアップが出るか
 *
 * 使い方:
 *   node scripts/perf/ext-popups.js [--law=...] [--article=...] [--refer=10] [--shots=<保存先の頭>] [--reuse] [--port=9333] [--ext=DIR | --ref=COMMIT]
 *
 *   --shots  定義語・参照リンクのポップアップを撮る（<頭>_hover.png / <頭>_refer.png）
 */

'use strict';

const fs = require('fs');
const { parseArgs, sleep } = require('./lib/cdp');
const { openLawPage } = require('./lib/session');

const args = parseArgs(process.argv.slice(2));
const referSamples = Number(args.refer === undefined ? 10 : args.refer);

const visibleTips = `(() => Array.from(document.querySelectorAll('.egov-ext-tip.visible')).map(t => t.textContent.replace(/\\s+/g, '').slice(0, 40)))()`;

async function main() {
  const { page, law, article } = await openLawPage(args);
  const ev = (expr) => page.evaluate(expr, 'extension');
  const move = (x, y) => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const click = async (x, y) => {
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const shot = async (name, at) => {
    if (typeof args.shots !== 'string') return;
    const r = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: Math.max(0, at.x - 250), y: Math.max(0, at.y - 60), width: 800, height: 420, scale: 1 } });
    fs.writeFileSync(`${args.shots}_${name}.png`, Buffer.from(r.result.data, 'base64'));
  };
  const articleSel = `document.getElementById(${JSON.stringify(article)})`;
  // 画面の上下 200px を除いた範囲にある、指定の条の定義語（範囲と位置）
  const pickWord = `const pick = () => { const a = ${articleSel}; const h = CSS.highlights.get('egov-def-word'); if (!a || !h) return null;
    for (const r of h) { if (!a.contains(r.startContainer)) continue; const rg = document.createRange(); rg.setStart(r.startContainer, r.startOffset); rg.setEnd(r.endContainer, r.endOffset);
      const b = rg.getBoundingClientRect(); if (b.top > 200 && b.bottom < innerHeight - 200 && b.width > 0) return { rg, t: rg.toString(), x: b.left + b.width / 2, y: b.top + b.height / 2 }; }
    return null; };`;
  const result = {};

  await page.send('Page.bringToFront');
  await ev(`(() => { ${articleSel}.scrollIntoView({ block: 'start', behavior: 'instant' }); return true; })()`);
  await sleep(600); // 目次の欄が現在位置へ寄っている最中に乗せる（スクロールでポップアップが閉じないか）

  // 1. マウスを乗せる
  const word = await ev(`(() => { ${pickWord} const w = pick(); return w && { t: w.t, x: w.x, y: w.y }; })()`);
  if (word && !word.error) {
    await move(word.x + 40, word.y + 120); await sleep(100); await move(word.x, word.y); await sleep(800);
    result.word = word.t;
    result.hover = await ev(visibleTips);
    await shot('hover', word);
    await move(word.x, word.y + 400); await sleep(900);
    result.afterLeave = await ev(visibleTips);

    // 2. 選択する
    await ev(`(() => { ${pickWord} const w = pick(); if (!w) return false; const s = getSelection(); s.removeAllRanges(); s.addRange(w.rg); return true; })()`);
    await sleep(600);
    result.select = await ev(visibleTips);

    // 3. 「定義へ」
    const jump = await ev(`(() => { const b = document.querySelector('.egov-ext-tip.visible [data-def-index]'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    if (jump && !jump.error) {
      await click(jump.x, jump.y);
      await sleep(700);
      result.jumpFlash = await ev(`(() => { const h = CSS.highlights.get('egov-def-flash'); if (!h || !h.size) return null; const r = Array.from(h)[0];
        const rg = document.createRange(); rg.setStart(r.startContainer, r.startOffset); rg.setEnd(r.endContainer, r.endOffset); const b = rg.getBoundingClientRect();
        return { text: rg.toString(), inView: b.top > 0 && b.bottom < innerHeight }; })()`);
    } else {
      result.jumpFlash = '「定義へ」が見つかりません';
    }
    await ev('getSelection().removeAllRanges()');
  } else {
    result.word = '画面内に定義語が見つかりません';
  }

  // 4. 参照リンク
  if (referSamples > 0) {
    const total = await ev(`(() => { const c = window.egovExt.getLawContainer(); window.__perfLinks = Array.from(c.querySelectorAll('a[href*="/law/${law}#"]')); return window.__perfLinks.length; })()`);
    const refer = [];
    for (let k = 0; k < referSamples && total > 0; k++) {
      const idx = Math.floor(total * (k + 0.5) / referSamples);
      // 「定義へ」の移動先を見張る処理（pinScrollTarget）は、利用者のホイール操作では外れるが scrollIntoView では外れないので、先に外す
      const pos = await ev(`(async () => { const e = window.egovExt; if (e.cancelScrollPin) e.cancelScrollPin();
        const l = window.__perfLinks[${idx}]; l.scrollIntoView({ block: 'center', behavior: 'instant' });
        await new Promise(r => setTimeout(r, 2000)); const b = l.getBoundingClientRect();
        return { t: l.textContent, href: l.getAttribute('href').split('#')[1], x: b.left + Math.min(b.width / 2, 20), y: b.top + b.height / 2 }; })()`);
      if (!pos || pos.error) { refer.push({ error: pos && pos.error }); continue; }
      await move(5, 5); await sleep(400);
      await move(pos.x, pos.y); await sleep(1300);
      const tips = await ev(visibleTips);
      if (k === 0) await shot('refer', pos);
      refer.push({ link: pos.t, href: pos.href, ok: tips.length > 0, tip: tips[0] || '' });
    }
    await move(5, 5);
    result.refer = { total, ok: refer.filter(r => r.ok).length, samples: refer };
  }

  result.errors = page.errors;
  console.log(JSON.stringify(result, null, 1));
  page.close();
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
