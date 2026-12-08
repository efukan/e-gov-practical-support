// 宣伝動画の道具の共通部分（Chrome DevTools Protocol に WebSocket でつなぐ。Node 22 以降の組み込みの WebSocket / fetch を使う）
import { spawn } from 'node:child_process';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/**
 * Chrome を起こし、最初のタブにつなぐ
 * @param {{port: number, profile: string, args?: string[]}} o
 */
export async function launch(o) {
  const proc = spawn(CHROME, [
    `--remote-debugging-port=${o.port}`, `--user-data-dir=${o.profile}`, '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', ...(o.args ?? []), 'about:blank'],
  { stdio: 'ignore' });
  // **エラーで止まっても Chrome を閉じる**（残ると、次に起こした Chrome が古いほうへ引き継いで消え、付けた引数が効かない。法令ひもときの rec-chrome.mjs と同じ）
  process.on('exit', () => proc.kill());
  process.on('uncaughtException', (e) => { console.error(e); proc.kill(); process.exit(1); });
  let tabs = [];
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try { tabs = await (await fetch(`http://127.0.0.1:${o.port}/json/list`)).json(); if (tabs.some((t) => t.type === 'page')) break; } catch {}
  }
  const page = await connect(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
  const version = await (await fetch(`http://127.0.0.1:${o.port}/json/version`)).json();
  const browser = await connect(version.webSocketDebuggerUrl);
  return { proc, page, browser };
}

export async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  let id = 0;
  const pend = new Map();
  const handlers = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } else if (m.method) handlers.forEach((h) => h(m));
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  return { send, on: (h) => handlers.push(h), close: () => ws.close() };
}
