/**
 * scripts/perf/compare-results.js
 *
 * ext-collect.js で集めた 2 つの結果を比べ、法令ごとに違いを出す（文字列が違うときは最初に違う箇所の前後）。
 *
 * 使い方: node scripts/perf/compare-results.js <before.json> <after.json>
 */

'use strict';

const fs = require('fs');

const [beforePath, afterPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
  console.error('使い方: node scripts/perf/compare-results.js <before.json> <after.json>');
  process.exit(1);
}
const a = JSON.parse(fs.readFileSync(beforePath, 'utf8'));
const b = JSON.parse(fs.readFileSync(afterPath, 'utf8'));

const firstDiff = (x, y) => { let i = 0; while (i < x.length && i < y.length && x[i] === y[i]) i++; return i; };
let diffs = 0;

for (const law of Object.keys(a)) {
  const o = a[law], n = b[law];
  if (!n) { console.log(law, 'after に無い'); diffs++; continue; }
  if (o.error || n.error) { console.log(law, 'error', o.error || '', n.error || ''); diffs++; continue; }
  console.log([law, (o.title || '').split(' |')[0],
    `usesHL ${o.usesHL}/${n.usesHL}`,
    `textLen ${o.textLen === n.textLen ? 'same' : o.textLen + '→' + n.textLen}`,
    `defs ${o.defs}/${n.defs}`, `cite ${o.cite}/${n.cite}`, `backref ${o.backref}/${n.backref}`,
    `dimChars ${o.dimChars}/${n.dimChars}`, `bodySpans after=${n.bodySpans}`,
    `errors ${o.errors.length}/${n.errors.length}`].join(' | '));
  for (const k of ['defText', 'declText', 'bracketSeq', 'conjSeq']) {
    if (o[k] === n[k]) { console.log(`   ${k}: same (${o[k].length} chars)`); continue; }
    diffs++;
    const i = firstDiff(o[k], n[k]);
    console.log(`   ${k}: DIFF len ${o[k].length}→${n[k].length} at ${i}: before「${o[k].slice(Math.max(0, i - 15), i + 25)}」 after「${n[k].slice(Math.max(0, i - 15), i + 25)}」`);
  }
  if (n.errors.length) { diffs++; console.log('   after errors:', n.errors); }
}
console.log(diffs ? `違い ${diffs} 件` : '違いなし');
process.exit(diffs ? 2 : 0);
