// 宣伝動画を組む（compose.html を 1 コマずつ Chrome で描いて撮り、音を合成して ffmpeg でつなぐ）
//   node compose.mjs [spec-video.json]      … 出来は out/{name}.mp4。素材（out/rec）は rec.mjs で撮っておく
//
// 書体（BIZ UDPゴシック・しっぽり明朝）と音（music.py）は法令ひもときのものを使う（HIMOTOKI_DIR。既定は ~/Documents/Development/hourei-himotoki）。
// このリポジトリには写さない——法令ひもときは非公開で、音の作りも法令ひもときの宣伝動画と同じにするため（js/vendor と同じ扱い）
//
// 組み方（spec）の場面：
//   states  [{t, shot, fade}]   … t 秒から、撮った状態 shot を出す（前の状態から fade 秒で溶かす）
//   moves   [{t, m, to}]        … カーソルが t 秒に to へ着く（m 秒かけて動く）。to は [x, y] か "shot:N"（その状態を撮ったときのマウスの位置）か "mark:名前"（箱の真ん中）
//   clicks  [t]                 … 押した時刻（輪が広がる・音が鳴る）
//   marks   [{t, box, lead, out, pad, dim}] … 押す語・乗せる語・開いた条の見出しの白い枠（box は撮ったときに控えた箱の名前。t の lead 秒前から out 秒後まで）
//   checks  [{text, t}]         … 見出しの下の一覧。t 秒に点く（最初の場面で、入った機能を言葉でも示す）
//   sounds  [t]                 … 押さずに音だけ鳴らす時刻
//   cursor  false               … カーソルを出さない
//   cam     [{t, m, z, fx, fy, px, py}] … 画面の点 (fx, fy) を舞台の (px, py) に倍率 z で置く。fx・fy は "mark:名前" でもよい
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { sleep } from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HIMOTOKI = process.env.HIMOTOKI_DIR ?? `${homedir()}/Documents/Development/hourei-himotoki`;
const spec = JSON.parse(readFileSync(resolve(HERE, process.argv[2] ?? 'spec-video.json'), 'utf8'));
const FPS = spec.fps;

// 書体
mkdirSync(`${HERE}/out/fonts`, { recursive: true });
for (const f of ['BIZUDPGothic-Bold.woff2', 'ShipporiMincho-Bold.woff2']) {
  const src = `${HIMOTOKI}/app-fonts/${f}`;
  if (!existsSync(src)) throw new Error(`書体が見つかりません: ${src}（HIMOTOKI_DIR=<法令ひもときのフォルダ> を付けてください）`);
  cpSync(src, `${HERE}/out/fonts/${f}`);
}

// 1. 場面を組む：撮った状態とその控え（out/rec/{場面}.json）を読み、名前で書いた位置を座標に直す
let start = 0;
for (const sc of spec.scenes) {
  const rec = JSON.parse(readFileSync(`${HERE}/out/rec/${sc.key}.json`, 'utf8'));
  if (rec.VW !== spec.VW || rec.VH !== spec.VH) throw new Error(`${sc.key}: 撮った画面の大きさ（${rec.VW}×${rec.VH}）が組み方と違う`);
  sc.shots = rec.shots.map((s) => `out/${s.file}`);
  const box = (name) => { const b = rec.marks[name]; if (!b) throw new Error(`${sc.key}: 箱 ${name} が無い`); return b; };
  const point = (v) => {
    if (Array.isArray(v)) return v;
    const [kind, name] = String(v).split(':');
    if (kind === 'shot') return rec.shots[Number(name)].cursor;
    if (kind === 'mark') { const b = box(name); return [b.x + b.w / 2, b.y + b.h * 0.6]; }
    throw new Error(`${sc.key}: 位置 ${v} が読めない`);
  };
  // 最初のカーソルは、撮ったときの居場所（右下の余白）ではなく場面ごとの cursor0（押す語の近く）に置く（画面写真にカーソルは写らないので、どこでもよい）
  sc.cursor0 = point(sc.cursor0 ?? spec.cursor0 ?? 'shot:0');
  sc.moves = (sc.moves ?? []).map((m) => ({ ...m, to: point(m.to) }));
  sc.marks = (sc.marks ?? []).map((m) => ({ ...m, box: box(m.box) }));
  sc.cam = (sc.cam ?? []).map((c) => {
    if (typeof c.fx === 'string') { const [x, y] = point(c.fx); return { ...c, fx: x, fy: y }; }
    return c;
  });
  sc.clicks = sc.clicks ?? [];
  // music.py は taps の t で音を鳴らす。押した時刻のほか、押さずに音だけ鳴らす時刻（sounds。最初の場面で機能が入る時刻）も
  sc.taps = [...sc.clicks, ...(sc.sounds ?? [])].sort((a, b) => a - b).map((t) => ({ t }));
  sc.start = start;
  start += sc.dur;
  console.log(`${sc.key}: ${sc.start.toFixed(2)}〜${start.toFixed(2)} 秒（状態 ${sc.states.length}・押す ${sc.clicks.length}）`);
}
const total = Math.round((start + (spec.end?.dur ?? 0)) * FPS);
writeFileSync(`${HERE}/out/tl-${spec.name}.js`, `window.TL = ${JSON.stringify(spec)};`);

// 2. Chrome で 1 コマずつ描いて撮る
const PORT = 9555;
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${HERE}/out/profile-compose`, '--hide-scrollbars',
  '--allow-file-access-from-files', '--force-device-scale-factor=1', `--window-size=${spec.W},${spec.H}`, 'about:blank'], { stdio: 'ignore' });
process.on('exit', () => chrome.kill());
process.on('uncaughtException', (e) => { console.error(e); chrome.kill(); process.exit(1); });
let tabs;
for (let i = 0; i < 40; i++) {
  await sleep(250);
  try { tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (tabs.length) break; } catch {}
}
const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pend = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
await send('Emulation.setDeviceMetricsOverride', { width: spec.W, height: spec.H, deviceScaleFactor: 1, mobile: false });
await send('Page.enable');
const html = readFileSync(`${HERE}/compose.html`, 'utf8').replace('<script>\n// TL', `<script src="out/tl-${spec.name}.js"></script>\n<script>\n// TL`);
writeFileSync(`${HERE}/.compose-run.html`, html);
await send('Page.navigate', { url: `file://${HERE}/.compose-run.html` });
for (let i = 0; i < 40; i++) { await sleep(250); if (await evalJs('typeof window.ready === "function"').catch(() => false)) break; }
await evalJs('window.ready()');

const only = process.env.FRAMES ? process.env.FRAMES.split(',').map(Number) : null;   // 確かめ用：FRAMES=120,600 で、そのコマだけ PNG で撮る
const FR = `${HERE}/out/frames/${spec.name}`;
if (!only) { rmSync(FR, { recursive: true, force: true }); }
mkdirSync(FR, { recursive: true });
const t0 = Date.now();
for (let i = 0; i < total; i++) {
  if (only && !only.includes(i)) continue;
  await evalJs(`window.draw(${i})`);
  const r = await send('Page.captureScreenshot', { format: only ? 'png' : 'jpeg', quality: only ? undefined : 95, clip: { x: 0, y: 0, width: spec.W, height: spec.H, scale: 1 } });
  writeFileSync(`${FR}/${only ? 'check-' : ''}${String(i).padStart(5, '0')}.${only ? 'png' : 'jpg'}`, Buffer.from(r.result.data, 'base64'));
  if (!only && i % 240 === 0) console.log(`  ${i}/${total}（${((Date.now() - t0) / 1000).toFixed(0)} 秒）`);
}
ws.close();
chrome.kill();
rmSync(`${HERE}/.compose-run.html`, { force: true });
if (only) { console.log(`確かめ用のコマ: ${FR}/check-*.png`); process.exit(0); }

// 3. 音を合成して（法令ひもときの music.py。押した時刻に音が鳴る）、H.264 でつなぐ
const outFile = `${HERE}/out/${spec.name}.mp4`;
const music = `${HIMOTOKI}/hourei-pwa-docs/store/preview/music.py`;
let audio = ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo'];
if (spec.music) {
  execFileSync('python3', ['-I', music, `${HERE}/out/tl-${spec.name}.js`, `${HERE}/out/music-${spec.name}.wav`], { stdio: 'inherit' });
  audio = ['-i', `${HERE}/out/music-${spec.name}.wav`];
}
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', `${FR}/%05d.jpg`,
  ...audio, '-shortest',
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-r', String(FPS),
  '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outFile]);
const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size,bit_rate:stream=codec_name,profile,width,height,r_frame_rate', '-of', 'compact', outFile]).toString();
console.log(outFile.split('/').pop(), '\n' + probe);
