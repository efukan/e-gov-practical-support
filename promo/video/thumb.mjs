// YouTube のサムネイル（1280×720）を作る。素材は先に撮っておく：DPR=4 REC=rec-thumb node rec.mjs thumb
//   node thumb.mjs     … 出来は thumbnail.jpg（YouTube の上限 2MB より十分小さい）
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep } from './lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const rec = readFileSync(`${HERE}/out/rec-thumb/thumb.json`, 'utf8');
const { page } = await launch({ port: 9561, profile: `${HERE}/out/profile-thumb`, args: ['--headless=new', '--allow-file-access-from-files'] });
await page.send('Page.enable');
await page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
await page.send('Page.navigate', { url: `file://${HERE}/thumb.html` });
await sleep(1000);
const r = await page.send('Runtime.evaluate', { expression: `window.show(${rec})`, awaitPromise: true, returnByValue: true });
if (r.result?.result?.value !== true) throw new Error(JSON.stringify(r).slice(0, 400));
const s = await page.send('Page.captureScreenshot', { format: 'jpeg', quality: 94 });
const jpg = Buffer.from(s.result.data, 'base64');
writeFileSync(`${HERE}/thumbnail.jpg`, jpg);
console.log(`thumbnail.jpg ${(jpg.length / 1024).toFixed(0)}KB`);
process.exit(0);
