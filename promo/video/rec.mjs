// 宣伝動画の素材を撮る：拡張を読み込んだ Chrome で e-Gov法令検索を開き、場面ごとに「状態」を高解像度の静止画で撮る
//   node rec.mjs [場面…]      … 場面は tidy ref def cite deleg（省略で全部）。出来は out/rec/{場面}/NN.png と out/rec/{場面}.json
//
// 録画ではなく状態の静止画にした理由：拡張の画面の動き（ポップアップの出入り・色の付き方）は 0.2 秒ほどの短いもので、
// 動画の動きの大半はカメラの寄り引きとカーソルの移動（compose.html が描く）。静止画なら 2 倍の解像度で撮れ、寄っても字がにじまない。
// 状態の間は compose.html で溶かしてつなぐ。**画面の中身はすべて本物の拡張が e-Gov のページに出したもの**（作り物の画面は使わない）
//
// サムネイル（thumb.mjs）用：DPR=4 REC=rec-thumb node rec.mjs thumb （字を大きく置くので 4 倍で撮る）
//
// 画面の大きさは 1360×800（CSS px）を 2 倍で撮る。1320 px 以上で右上の切り替えボタンが全部（被引用・参照元も）並ぶ
import { mkdirSync, cpSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
export const VW = 1360, VH = 800, DPR = Number(process.env.DPR ?? 2);
const ALL = ['tidy', 'ref', 'def', 'cite', 'deleg'];
const want = process.argv.slice(2).length ? process.argv.slice(2) : ALL;

// 配布用 ZIP と同じものを写して読み込む（照合のコアが空の版だと委任先の場面が撮れない）
const EXT = `${HERE}/out/ext`;
rmSync(EXT, { recursive: true, force: true });
for (const e of ['manifest.json', 'options.html', 'popup.html', 'notes.html', 'LICENSE', '_locales', 'css', 'js', 'icons']) {
  if (existsSync(`${ROOT}/${e}`)) cpSync(`${ROOT}/${e}`, `${EXT}/${e}`, { recursive: true, filter: (p) => !p.endsWith('.DS_Store') });
}
const PROFILE = `${HERE}/out/profile-rec`;
rmSync(PROFILE, { recursive: true, force: true });
const { page, browser } = await launch({ port: 9445, profile: PROFILE, args: ['--enable-unsafe-extension-debugging', '--window-size=1500,1000'] });
const loaded = await browser.send('Extensions.loadUnpacked', { path: EXT });
if (!loaded.result) throw new Error('拡張を読み込めません: ' + JSON.stringify(loaded.error));
const extId = loaded.result.id;
let ctx = null;
page.on((m) => {
  if (m.method === 'Runtime.executionContextCreated') {
    const c = m.params.context;
    if (c.origin === `chrome-extension://${extId}` && c.auxData?.isDefault === false && c.auxData?.type === 'isolated') ctx = c.id;
  } else if (m.method === 'Runtime.executionContextsCleared') ctx = null;
});
await page.send('Page.enable');
await page.send('Runtime.enable');
await page.send('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: DPR, mobile: false });

/** 拡張の世界（content script）で式を評価する */
async function ev(expr, world = 'ext') {
  for (let i = 0; i < 80 && world === 'ext' && !ctx; i++) await sleep(250);
  const r = await page.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, ...(world === 'ext' ? { contextId: ctx } : {}) });
  if (r.result?.exceptionDetails) throw new Error((r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text).slice(0, 400));
  return r.result?.result?.value;
}
async function waitFor(expr, ms = 60000, label = expr) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await ev(expr).catch(() => false)) return;
    await sleep(250);
  }
  throw new Error('待ちきれませんでした: ' + label);
}
/** 拡張の分割処理・定義語の抽出が終わり、DOM の要素数が落ち着くまで（scripts/perf と同じ見方） */
async function idle() {
  let quiet = 0, last = '';
  for (let i = 0; i < 180 && quiet < 3; i++) {
    await sleep(700);
    const s = await ev(`(() => { const e = window.egovExt; if (!e || !e.activeTasks) return 'noext';
      const busy = Object.values(e.activeTasks).some(Boolean) || (e.definitionExtractionPromise && !e.definitionExtractionCompleted);
      return (busy ? 'busy' : 'idle') + ':' + document.querySelectorAll('*').length; })()`).catch(() => 'err');
    if (s.startsWith('idle') && s === last) quiet++; else quiet = 0;
    last = s;
  }
}
async function setSettings(patch) {
  await ev(`(async () => { const cur = (await chrome.storage.sync.get('egovSettings')).egovSettings || {};
    await chrome.storage.sync.set({ egovSettings: Object.assign({}, cur, ${JSON.stringify(patch)}) }); return true; })()`);
}
const DEFAULTS = { global: true, horizontal: true, dim: true, conjunction: true, definition: true, citation: true, backref: true, delegation: true, marker: true, quickToggle: true, fastrender: true };

async function open(url) {
  await page.send('Page.navigate', { url: 'about:blank' });
  await sleep(300);
  ctx = null;
  await page.send('Page.navigate', { url });
  await waitFor(`!!(window.egovExt && window.egovExt.getLawContainer && window.egovExt.getLawContainer() && document.querySelector('[id*="-At_"]'))`, 90000, '本文');
  await sleep(1500);
  await idle();
}

/** 要素（id）の頭を、画面の上から top px の位置に置く（本文の枠をスクロールする） */
async function align(id, top) {
  for (let k = 0; k < 4; k++) {
    await ev(`(() => { const el = document.getElementById(${JSON.stringify(id)}); if (!el) throw new Error('無い: ${id}');
      let sc = el.parentElement; while (sc && !(sc.scrollHeight > sc.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
      const d = el.getBoundingClientRect().top - ${top};
      if (sc) sc.scrollTop += d; else window.scrollBy(0, d); return true; })()`);
    await sleep(700);
  }
  await idle();
  await sleep(500);
}

let cursor = [VW - 60, VH - 40];   // カーソルの居場所（CSS px）。何も無い右下の余白に置いておく
async function move(x, y) {
  // 途中の語に引っかからないよう、一息に動かす（動く様子は compose.html が描く）
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  cursor = [x, y];
}
async function click(x, y) {
  await move(x, y);
  await sleep(120);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}
const tipReady = `(() => { const t = [...document.querySelectorAll('.egov-ext-tip.visible')]; return t.length > 0 && !t.some(x => /読み込んでいます|読み込み中|探しています/.test(x.innerText)); })()`;

/** Highlight の範囲（name）から、本文の語の箱を探す（within: その id の要素の中・text: 語） */
const hlRect = (name, within, text, nth = 0) => `(() => { const h = CSS.highlights.get(${JSON.stringify(name)}); if (!h) return null;
  const root = document.getElementById(${JSON.stringify(within)}); const out = [];
  h.forEach(r => { if (!root.contains(r.startContainer)) return; const rg = document.createRange(); rg.setStart(r.startContainer, r.startOffset); rg.setEnd(r.endContainer, r.endOffset);
    if (rg.toString() !== ${JSON.stringify(text)}) return; const b = rg.getClientRects()[0]; if (b && b.top > 120 && b.bottom < ${VH}) out.push({ x: b.left, y: b.top, w: b.width, h: b.height }); });
  out.sort((a, b) => a.y - b.y || a.x - b.x); return out[${nth}] || null; })()`;
/** 要素（id）の中で text が n 番目に出る所の箱（行をまたぐときは最初の行の分） */
const textRect = (within, text, nth = 0) => `(() => { const root = document.getElementById(${JSON.stringify(within)}); const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n = 0; const want = ${JSON.stringify(text)};
  while (tw.nextNode()) { const v = tw.currentNode.nodeValue; let i = v.indexOf(want);
    while (i >= 0) { if (n++ === ${nth}) { const rg = document.createRange(); rg.setStart(tw.currentNode, i); rg.setEnd(tw.currentNode, i + want.length);
      const b = rg.getClientRects()[0]; return b ? { x: b.left, y: b.top, w: b.width, h: b.height } : null; } i = v.indexOf(want, i + 1); } }
  return null; })()`;
/** いちばん上に出ているポップアップの見出しの帯の箱（押した語 → 開いた条、と目で追えるよう、開いた後に枠で示す） */
const tipHead = `(() => { const t = [...document.querySelectorAll('.egov-ext-tip.visible')].pop(); if (!t) return null;
  const h = t.querySelector('.egov-ext-tip-header'); if (!h) return null; const b = h.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })()`;
const elRect = (js) => `(() => { const el = ${js}; if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })()`;

// ------------------------------------------------------------------
const REC = process.env.REC ?? 'rec';   // 置き場所（out/ の中の名前）。サムネイル用に撮るときに替えて、動画の素材を上書きしない
const OUT = `${HERE}/out/${REC}`;
async function scene(key, fn) {
  const dir = `${OUT}/${key}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const shots = [];
  const marks = {};
  cursor = [VW - 60, VH - 40];   // 場面ごとに、何も無い右下の余白から始める
  const shot = async (note) => {
    await sleep(700);   // ポップアップの出入り（0.2 秒ほどの透明度の移り）が終わるまで
    const s = await page.send('Page.captureScreenshot', { format: 'png' });
    const file = `${REC}/${key}/${String(shots.length).padStart(2, '0')}.png`;
    writeFileSync(`${HERE}/out/${file}`, Buffer.from(s.result.data, 'base64'));
    shots.push({ file, cursor: [...cursor], note });
    console.log(`  ${key} ${shots.length - 1}: ${note}（カーソル ${cursor.map(Math.round).join(',')}）`);
  };
  await fn({ shot, marks });
  writeFileSync(`${OUT}/${key}.json`, JSON.stringify({ key, VW, VH, DPR, shots, marks }, null, 1));
}

const SCENES = {
  // 1. 画面はそのままで、読みやすく：右上の切り替えボタンで、算用数字・括弧・接続詞・定義語を順に入れていく
  async tidy({ shot, marks }) {
    await open('https://laws.e-gov.go.jp/law/325AC0000000201#Mp-Ch_1-At_6');
    await setSettings({ ...DEFAULTS, horizontal: false, dim: false, conjunction: false, definition: false, citation: false, backref: false, delegation: false });
    await open('https://laws.e-gov.go.jp/law/325AC0000000201#Mp-Ch_1-At_6');
    await align('Mp-Ch_1-At_6', 150);
    await move(...cursor);
    await shot('拡張の加工なし');
    // 入れるたびに、本文で変わった所の一例の箱を控える（動画では、ボタンではなく本文に寄って、そこを枠で囲む。
    // ボタンを押す動きだけでは何が変わったか分かりにくかった。2026-12-08 利用者）
    const example = { horizontal: ['第６条', 0], dim: ['（増築しようとする場合においては', 0], conjunction: ['若しくは', 0], definition: ['建築物', 1] };   // 建築物の 0 番目は条の見出し（下線が無い）
    const tg = [];
    for (const k of ['horizontal', 'dim', 'conjunction', 'definition']) {
      const r = await ev(elRect(`document.querySelector('[data-key="${k}"]')`));
      tg.push(r);
      await click(r.x + r.w / 2, r.y + r.h / 2);
      await sleep(1500);
      await idle();
      await move(900, 112);   // ボタンのマウスを乗せた色が写らないよう、題名の行の空いた所へ
      await align('Mp-Ch_1-At_6', 150);   // 字が変わって折り返しが動いても、条の頭を同じ高さに置く（状態を溶かしてつなぐので）
      const ex = await ev(textRect('Mp-Ch_1-At_6', ...example[k]));
      if (!ex) throw new Error(`${k} の例（${example[k][0]}）が本文に見つかりません`);
      marks[k] = ex;
      await shot(`${k} を入れた`);
    }
    // 右上の 4 つのボタンをまとめた箱（最後に引いて、ここで切り替えられることを示す）
    const x0 = Math.min(...tg.map((r) => r.x)), y0 = Math.min(...tg.map((r) => r.y));
    marks.toggles = { x: x0, y: y0, w: Math.max(...tg.map((r) => r.x + r.w)) - x0, h: Math.max(...tg.map((r) => r.y + r.h)) - y0 };
    await setSettings(DEFAULTS);
  },
  // 2. 参照先を、その場で：施行令第137条の「法第52条第1項」にマウスを乗せる
  async ref({ shot, marks }) {
    await setSettings(DEFAULTS);
    await open('https://laws.e-gov.go.jp/law/325CO0000000338#Mp-Ch_8-At_137');
    await align(await ev(`[...document.querySelectorAll('[id$="-At_137"]')][0].id`), 150);
    await move(...cursor);
    await shot('乗せる前');
    const r = await ev(elRect(`[...document.querySelectorAll('[id$="-At_137"] a')].find(a => a.textContent.trim() === '法第５２条第１項')`));
    marks.word = r;
    await move(r.x + r.w * 0.45, r.y + r.h * 0.6);
    await waitFor(tipReady, 30000, '参照のポップアップ');
    marks.head = await ev(tipHead);
    await shot('参照先が出た');
  },
  // 3. 定義語：第6条の「大規模の修繕」にマウスを乗せる
  async def({ shot, marks }) {
    await setSettings(DEFAULTS);
    await open('https://laws.e-gov.go.jp/law/325AC0000000201#Mp-Ch_1-At_6');
    await align('Mp-Ch_1-At_6', 150);
    await move(...cursor);
    await shot('乗せる前');
    const r = await ev(hlRect('egov-def-word', 'Mp-Ch_1-At_6', '大規模の修繕'));
    if (!r) throw new Error('「大規模の修繕」の印が見つかりません');
    marks.word = r;
    await move(r.x + r.w * 0.5, r.y + r.h * 0.6);
    await waitFor(tipReady, 30000, '定義のポップアップ');
    marks.head = await ev(tipHead);
    await shot('定義が出た');
  },
  // サムネイル用（動画には使わない。名前を挙げたときだけ撮る）：第6条の頭の「建築主」にマウスを乗せる。語のすぐ下に、短い定義が全部入って開く
  async thumb({ shot, marks }) {
    await open('https://laws.e-gov.go.jp/law/325AC0000000201#Mp-Ch_1-At_6');
    await setSettings({ ...DEFAULTS, citation: false, backref: false });   // 条名と本文の間のボタンを出さない（小さくて読めず、語が右へずれる）
    await open('https://laws.e-gov.go.jp/law/325AC0000000201#Mp-Ch_1-At_6');
    await align('Mp-Ch_1-At_6', 150);
    marks.article = await ev(textRect('Mp-Ch_1-At_6', '第６条'));
    const r = await ev(hlRect('egov-def-word', 'Mp-Ch_1-At_6', '建築主'));
    if (!r) throw new Error('「建築主」の印が見つかりません');
    marks.word = r;
    await move(r.x + r.w * 0.5, r.y + r.h * 0.6);
    await waitFor(tipReady, 30000, '定義のポップアップ');
    marks.tip = await ev(elRect(`[...document.querySelectorAll('.egov-ext-tip.visible')].pop()`));
    await shot('定義が出た');
    await setSettings(DEFAULTS);
  },
  // 4. 被引用：第6条の「引用」にマウスを乗せ、一覧の行にマウスを乗せて本文を横に出す
  async cite({ shot, marks }) {
    await setSettings(DEFAULTS);
    await open('https://laws.e-gov.go.jp/law/325AC0000000201#Mp-Ch_1-At_6');
    await align('Mp-Ch_1-At_6', 150);
    await waitFor(`!!document.querySelector('[id="Mp-Ch_1-At_6"] .egov-ext-citation-btn')`, 60000, '「引用」ボタン');
    await move(...cursor);
    await shot('押す前');
    const b = await ev(elRect(`document.querySelector('[id="Mp-Ch_1-At_6"] .egov-ext-citation-btn')`));
    marks.button = b;
    // 「引用」はマウスを乗せると一覧が出る（押さなくてよい）
    await move(b.x + b.w / 2, b.y + b.h / 2);
    await waitFor(tipReady, 30000, '被引用の一覧');
    await shot('一覧が出た');
    const item = await ev(`(() => { const tip = [...document.querySelectorAll('.egov-ext-tip.visible')].pop();
      const links = [...tip.querySelectorAll('[data-object-id]')].filter(a => { const b = a.getBoundingClientRect(); return b.height > 0 && b.bottom < ${VH - 20}; });
      const a = links.find(x => /建築基準法施行令/.test(x.textContent) && /第九条/.test(x.textContent)) || links.find(x => /建築基準法施行令/.test(x.textContent)) || links[0]; if (!a) return null; const b = a.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, t: a.textContent.trim() }; })()`);
    if (!item) throw new Error('一覧の行が見つかりません');
    marks.item = item;
    await move(item.x + Math.min(item.w * 0.35, 90), item.y + item.h * 0.55);
    await sleep(600);
    await waitFor(`document.querySelectorAll('.egov-ext-tip.visible').length >= 2 && ${tipReady}`, 30000, '引用元の本文');
    marks.head = await ev(tipHead);
    await shot(`引用元の本文が出た（${item.t}）`);
  },
  // 5. 委任先：第2条第7号（耐火構造）の「政令で定める」を押す → 施行令第107条
  async deleg({ shot, marks }) {
    await setSettings(DEFAULTS);
    await open('https://laws.e-gov.go.jp/law/325AC0000000201#Mp-Ch_1-At_2');
    await align('Mp-Ch_1-At_2-Pr_1-It_7', 300);
    await move(...cursor);
    await shot('押す前');
    const r = await ev(hlRect('egov-deleg', 'Mp-Ch_1-At_2-Pr_1-It_7', '政令で定める'));
    if (!r) throw new Error('第2条第7号の「政令で定める」の印が見つかりません');
    marks.word = r;
    await click(r.x + r.w * 0.5, r.y + r.h * 0.6);
    await waitFor(tipReady, 90000, '委任先のポップアップ');
    marks.head = await ev(tipHead);
    await shot('委任先が出た');
  }
};

for (const k of want) {
  console.log(`== ${k}`);
  await scene(k, SCENES[k]);
}
process.exit(0);
