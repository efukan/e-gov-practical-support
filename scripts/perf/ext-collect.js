/**
 * scripts/perf/ext-collect.js
 *
 * 拡張を読み込んだ Chrome で法令を順に開き、加工の結果（定義語・定義の宣言・括弧・接続詞を文書順に並べた文字列、
 * 薄字の字数、引用・参照元のボタンの数、エラー）を JSON に保存する。
 * 変更の前後で集めて compare-results.js で比べると、加工の結果が変わっていないかを確かめられる。
 * 全部の範囲が登録されるように、高速レンダリングはオフにして測る。
 *
 * 使い方:
 *   node scripts/perf/ext-collect.js --out=<json> [--port=9333] [--ext=DIR | --ref=COMMIT] <法令 ID ...>
 *
 * 例（変更前と今を、別々の Chrome で並べて集める）:
 *   scripts/perf/launch-chrome.sh --port=9333 && scripts/perf/launch-chrome.sh --port=9334
 *   node scripts/perf/ext-collect.js --port=9333 --ref=HEAD~1 --out=before.json 321CONSTITUTION 417AC0000000086
 *   node scripts/perf/ext-collect.js --port=9334 --out=after.json 321CONSTITUTION 417AC0000000086
 *   node scripts/perf/compare-results.js before.json after.json
 */

'use strict';

const fs = require('fs');
const { parseArgs, sleep, connectPage, patchExtensionSettings } = require('./lib/cdp');
const { loadExtensionFromArgs } = require('./lib/extension');
const { DEFAULT_PORT, lawUrl } = require('./lib/defaults');

const args = parseArgs(process.argv.slice(2));
const port = args.port || DEFAULT_PORT;
const laws = args._;
if (typeof args.out !== 'string' || laws.length === 0) {
  console.error('使い方: node scripts/perf/ext-collect.js --out=<json> [--port=9333] [--ext=DIR | --ref=COMMIT] <法令 ID ...>');
  process.exit(1);
}

// CSS Highlight を使う版と、span で印を付ける版（古いコミット）のどちらでも同じ形に並べる
const collect = `(() => {
  const e = window.egovExt; const c = e.getLawContainer();
  const order = new Map(); const tw = document.createTreeWalker(c, NodeFilter.SHOW_TEXT); let n = 0;
  while (tw.nextNode()) order.set(tw.currentNode, n++);
  const hl = (names) => { const out = []; names.forEach(name => { const h = typeof CSS !== 'undefined' && CSS.highlights && CSS.highlights.get(name);
    if (h) h.forEach(r => { if (!order.has(r.startContainer)) return; out.push({ k: order.get(r.startContainer), o: r.startOffset, t: r.startContainer.nodeValue.slice(r.startOffset, r.endOffset), name }); }); });
    out.sort((a, b) => a.k - b.k || a.o - b.o); return out; };
  const spans = (sel) => Array.from(c.querySelectorAll(sel));
  const usesHL = !!(typeof CSS !== 'undefined' && CSS.highlights && (CSS.highlights.has('egov-def-word') || CSS.highlights.has('egov-bracket-1') || CSS.highlights.has('egov-conj-or-major')));
  let defText, declText, bracketSeq, conjSeq, dimChars;
  if (usesHL) {
    defText = hl(['egov-def-word', 'egov-def-word-link']).map(x => x.t).join('');
    declText = hl(['egov-def-decl']).map(x => x.t).join('');
    bracketSeq = hl(['egov-bracket-1', 'egov-bracket-2', 'egov-bracket-3', 'egov-bracket-4', 'egov-bracket-5']).map(x => x.name.slice(-1) + x.t).join('');
    conjSeq = hl(['egov-conj-and-major', 'egov-conj-and-minor', 'egov-conj-or-major', 'egov-conj-or-minor']).map(x => x.t).join('/');
    dimChars = hl(['egov-dim']).reduce((a, x) => a + x.t.length, 0);
  } else {
    defText = spans('.egov-definition-word').map(s => s.textContent).join('');
    declText = spans('.egov-definition-decl').map(s => s.textContent).join('');
    bracketSeq = spans('.egov-ext-bracket').map(s => { const m = s.className.match(/level-(\\d+)/); return (m && +m[1] <= 5) ? m[1] + s.textContent : ''; }).join('');
    conjSeq = spans('.egov-conjunction').map(s => s.textContent).join('/');
    dimChars = spans('.egov-ext-dimmed-text').reduce((a, s) => a + s.textContent.length, 0);
  }
  return { usesHL, title: document.title, arts: c.querySelectorAll('.Article, ._div_Article, article.article').length, textLen: c.textContent.length,
    defs: e.definitionMap ? e.definitionMap.size : 0, defText, declText, bracketSeq, conjSeq, dimChars,
    bodySpans: c.querySelectorAll('.egov-ext-dimmed-text, .egov-ext-bracket, .egov-conjunction, .egov-definition-word, .egov-definition-decl').length,
    cite: c.querySelectorAll('.egov-ext-citation-btn').length, backref: c.querySelectorAll('.egov-ext-backref-btn').length };
})()`;

async function main() {
  const { id } = await loadExtensionFromArgs(port, args);
  const page = await connectPage(port);
  page.expectExtension(id);
  await page.navigate(lawUrl(laws[0]));
  await patchExtensionSettings(page, { fastrender: false });

  const results = {};
  for (const law of laws) {
    page.errors.length = 0;
    await page.navigate(lawUrl(law));
    const waitedMs = await page.waitForExtensionIdle();
    page.warnIfOtherExtensions();
    await sleep(1500);
    const metrics = await page.evaluate(collect, 'extension');
    results[law] = Object.assign({ waitedMs, errors: page.errors.slice(0, 10) }, metrics);
    console.log(law, (metrics.title || '').split(' |')[0], 'waited', waitedMs, 'defs', metrics.defs, 'errors', page.errors.length);
  }
  fs.writeFileSync(args.out, JSON.stringify(results));
  console.log('saved', args.out);
  page.close();
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
