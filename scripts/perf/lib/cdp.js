/**
 * scripts/perf/lib/cdp.js
 *
 * 計測用スクリプトの共通部分。Chrome DevTools Protocol（CDP）に WebSocket でつなぐ。
 * Node 22 以降の組み込み WebSocket / fetch を使うので、追加のパッケージは要らない。
 *
 * Chrome は scripts/perf/launch-chrome.sh で、--remote-debugging-port を付けて起動しておく。
 */

'use strict';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * コマンドラインの --key=value / --flag を読む（位置引数は _ に入る）
 * @param {string[]} argv
 * @returns {Object}
 */
function parseArgs(argv) {
  const out = { _: [] };
  for (const a of argv) {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) out[m[1]] = m[2] === undefined ? true : m[2];
    else out._.push(a);
  }
  return out;
}

/**
 * CDP の WebSocket に 1 本つなぐ
 * @param {string} wsUrl
 * @returns {Promise<{send: Function, on: Function, close: Function}>}
 */
async function connectWs(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  const handlers = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    else if (m.method) handlers.forEach(h => h(m));
  };
  return {
    send: (method, params = {}) => new Promise(resolve => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); }),
    on: (fn) => handlers.push(fn),
    close: () => ws.close()
  };
}

/**
 * 拡張を開発用の仕組み（Extensions.loadUnpacked）で読み込む。
 * Chrome を --enable-unsafe-extension-debugging 付きで起動しておくこと
 * @param {number|string} port
 * @param {string} dir - manifest.json のあるフォルダ（配布用 zip を展開したもの）
 * @returns {Promise<string>} 拡張の ID
 */
async function loadExtension(port, dir) {
  const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const b = await connectWs(v.webSocketDebuggerUrl);
  const r = await b.send('Extensions.loadUnpacked', { path: dir });
  b.close();
  if (!r.result) throw new Error('拡張を読み込めません: ' + JSON.stringify(r.error));
  return r.result.id;
}

/**
 * ページ（タブ）につなぐ。拡張の世界（isolated world）での評価と、拡張に関係するエラーの収集もする
 * @param {number|string} port
 * @param {{urlMatch?: RegExp}} [opts] - つなぐタブの URL（省略時は最初のタブ）
 */
async function connectPage(port, opts = {}) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  let t = list.find(x => x.type === 'page' && (!opts.urlMatch || opts.urlMatch.test(x.url)));
  if (!t) t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const c = await connectWs(t.webSocketDebuggerUrl);
  let mainFrameId = null;
  const page = {
    send: c.send,
    on: c.on,
    close: c.close,
    extensionContextId: null,
    /** 測る拡張の ID（expectExtension で指定。指定が無ければ最後に見つかった拡張の世界を使う） */
    expectedExtensionId: null,
    /** いまのページで動いている、測る拡張以外の拡張（同じ Chrome に別の版を読み込んだままのとき） */
    otherExtensions: new Set(),
    expectExtension(id) { page.expectedExtensionId = id; },
    /** 拡張（egov-ext）に関係するコンソールのエラー・警告と例外 */
    errors: [],
    /**
     * 式を評価する（await 可）。world: 'main'（ページ）か 'extension'（拡張の content script の世界）
     */
    async evaluate(expression, world = 'main') {
      const params = { expression, awaitPromise: true, returnByValue: true };
      if (world === 'extension') {
        if (!page.extensionContextId) return { error: '拡張の世界が見つかりません（拡張を読み込んだ Chrome か確かめてください）' };
        params.contextId = page.extensionContextId;
      }
      const r = await c.send('Runtime.evaluate', params);
      if (r.result && r.result.exceptionDetails) {
        const d = r.result.exceptionDetails;
        return { error: (d.exception && d.exception.description) || d.text };
      }
      return r.result && r.result.result ? r.result.result.value : undefined;
    },
    /** 別の版の拡張も同じページで動いていたら知らせる（測った値が混ざるので、Chrome を起動し直す） */
    warnIfOtherExtensions() {
      if (page.otherExtensions.size) {
        console.warn(`注意: 測る拡張のほかに ${Array.from(page.otherExtensions).join(', ')} も動いています。値が混ざるので、launch-chrome.sh で起動し直してください`);
      }
    },
    /** about:blank を挟んで開く（同じ URL でも読み込み直させる） */
    async navigate(url) {
      page.extensionContextId = null;
      await c.send('Page.navigate', { url: 'about:blank' });
      await sleep(300);
      await c.send('Page.navigate', { url });
    },
    /**
     * 拡張の分割処理・定義語の抽出が終わり、DOM の要素数が落ち着くまで待つ
     * @param {{timeoutMs?: number, quietTicks?: number}} [o]
     * @returns {Promise<number>} 待った時間（ms）
     */
    async waitForExtensionIdle(o = {}) {
      const start = Date.now();
      let quiet = 0, last = '';
      while (Date.now() - start < (o.timeoutMs || 120000)) {
        await sleep(1000);
        const s = await page.evaluate(`(() => { const e = window.egovExt; if (!e || !e.activeTasks) return 'noext';
          const busy = Object.values(e.activeTasks).some(Boolean) || (e.definitionExtractionPromise && !e.definitionExtractionCompleted);
          return (busy ? 'busy' : 'idle') + ':' + document.querySelectorAll('.Article, ._div_Article, article.article').length + ':' + document.querySelectorAll('*').length; })()`, 'extension');
        if (typeof s === 'string' && s.startsWith('idle') && s === last && !/^idle:0:/.test(s)) quiet++; else quiet = 0;
        last = s;
        if (quiet >= (o.quietTicks || 3)) break;
      }
      return Date.now() - start;
    }
  };
  c.on((m) => {
    if (m.method === 'Runtime.executionContextCreated') {
      const ctx = m.params.context;
      if (ctx.auxData && ctx.auxData.type === 'isolated' && /^chrome-extension:/.test(ctx.origin || '') && ctx.auxData.isDefault === false) {
        const id = ctx.origin.replace(/^chrome-extension:\/\//, '').replace(/\/$/, '');
        if (!page.expectedExtensionId || page.expectedExtensionId === id) {
          if (ctx.auxData.frameId === mainFrameId || !mainFrameId) page.extensionContextId = ctx.id;
        } else {
          page.otherExtensions.add(id);
        }
      }
    } else if (m.method === 'Runtime.executionContextsCleared') {
      page.extensionContextId = null;
      page.otherExtensions.clear();
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      const txt = (d.exception && d.exception.description) || d.text || '';
      if (/chrome-extension|egov/.test(txt + (d.url || ''))) page.errors.push('exception: ' + txt.slice(0, 300));
    } else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) {
      const txt = m.params.args.map(a => a.value || a.description || '').join(' ');
      if (/egov-ext/.test(txt)) page.errors.push(m.params.type + ': ' + txt.slice(0, 300));
    }
  });
  await c.send('Page.enable');
  const tree = await c.send('Page.getFrameTree');
  mainFrameId = tree.result && tree.result.frameTree ? tree.result.frameTree.frame.id : null;
  await c.send('Runtime.enable');
  await c.send('Page.bringToFront');
  return page;
}

/**
 * 拡張の設定（chrome.storage.sync の egovSettings）を一部だけ変える。拡張の世界で書き込むので、
 * 拡張が動いている e-Gov のページを開いた状態で呼ぶ
 * @param {Object} page - connectPage の戻り値
 * @param {Object} patch - 例 { fastrender: false }
 */
async function patchExtensionSettings(page, patch) {
  for (let i = 0; i < 60 && !page.extensionContextId; i++) await sleep(250);
  return page.evaluate(`(async () => { const cur = (await chrome.storage.sync.get('egovSettings')).egovSettings || {};
    await chrome.storage.sync.set({ egovSettings: Object.assign({}, cur, ${JSON.stringify(patch)}) }); return true; })()`, 'extension');
}

module.exports = { sleep, parseArgs, connectWs, loadExtension, connectPage, patchExtensionSettings };
