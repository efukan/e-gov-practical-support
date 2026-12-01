/**
 * scripts/perf/lib/extension.js
 *
 * 計測に使う拡張のフォルダを用意する。配布用 zip（npm run package）と同じファイルだけを一時フォルダへ写す。
 * --ref=<コミット> を付けると、そのコミットの版を git archive で取り出す（変更前と比べるとき）。
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/** 配布用 zip に入れるもの（package.json の package と同じ並び） */
const PACKAGE_ENTRIES = ['manifest.json', 'options.html', 'popup.html', 'notes.html', 'LICENSE', '_locales', 'css', 'js', 'icons'];

/**
 * @param {{ref?: string, label?: string}} [opts] - ref: git のコミット（省略時は作業中のファイル）
 * @returns {string} manifest.json のあるフォルダ
 */
function prepareExtensionDir(opts = {}) {
  const label = (opts.label || opts.ref || 'worktree').replace(/[^\w.-]/g, '_');
  const dir = path.join(os.tmpdir(), `egov-perf-ext-${label}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (opts.ref) {
    // 古いコミットに無いもの（notes.html など）は除く
    const present = execFileSync('git', ['-C', REPO_ROOT, 'ls-tree', '--name-only', opts.ref], { encoding: 'utf8' }).split('\n');
    const entries = PACKAGE_ENTRIES.filter(e => present.includes(e));
    const tar = execFileSync('git', ['-C', REPO_ROOT, 'archive', opts.ref, ...entries], { maxBuffer: 256 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', dir], { input: tar });
  } else {
    for (const entry of PACKAGE_ENTRIES) {
      const src = path.join(REPO_ROOT, entry);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(dir, entry), { recursive: true, filter: (p) => !p.endsWith('.DS_Store') });
    }
  }
  return dir;
}

/**
 * コマンドラインの指定に従って拡張を用意し、Chrome に読み込む
 *   --ext=<フォルダ>  そのフォルダをそのまま読み込む
 *   --ref=<コミット>  そのコミットの版を読み込む
 *   （どちらも無ければ作業中のファイル）
 * @param {number|string} port
 * @param {Object} args - parseArgs の戻り値
 * @returns {Promise<{id: string, dir: string}>}
 */
async function loadExtensionFromArgs(port, args) {
  const { loadExtension } = require('./cdp');
  const dir = typeof args.ext === 'string' ? path.resolve(args.ext)
    : prepareExtensionDir({ ref: typeof args.ref === 'string' ? args.ref : undefined, label: `${args.ref || 'worktree'}-${port}` });
  const id = await loadExtension(port, dir);
  return { id, dir };
}

module.exports = { REPO_ROOT, PACKAGE_ENTRIES, prepareExtensionDir, loadExtensionFromArgs };
