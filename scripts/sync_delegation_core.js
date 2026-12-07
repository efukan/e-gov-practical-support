/**
 * scripts/sync_delegation_core.js
 *
 * 「政令で定める」の委任先を引く照合（js/delegation.js が使う）の中身を、Web アプリ「法令ひもとき」の共通コード
 * （src/shared/delegation.ts と、それが使う refChains.ts・num.ts）から作り直して js/vendor/delegation_core.js に置く。
 *
 * 照合の決まりは、法令ひもとき・政省令ひもときと同じものを使う（2 つのアプリで 1 字違わず同じものを置いて揃えている）。
 * ここで手で写したり書き換えたりすると、向こうで直した取り違えがこちらに来なくなるので、**生成物は手で直さない**。
 * 直したいときは法令ひもとき側を直してから、このスクリプトで作り直す。法令ひもときのリポジトリには書き込まない（読むだけ）。
 *
 * **生成物はこのリポジトリ（公開・MIT）に入れない**（.gitignore）。法令ひもときのコードは非公開で、MIT で使ってよいとは
 * 許していないため（2026-12-08 に利用者が決めた）。配布する拡張機能には入るので読むことはできるが、それは法令ひもときの
 * Web アプリが配っている JS と同じ状態——同じように縮めた形（minify）にし、頭に MIT の対象外であることを書く。
 * 公開リポジトリから読み込む人のために、生成物が無ければ「空の版」を置く（拡張機能は動き、委任先の機能だけが働かない）。
 *
 * 使い方:
 *   node scripts/sync_delegation_core.js --src=<法令ひもときのフォルダ>   作り直す（環境変数 HIMOTOKI_DIR でも指定できる）
 *   node scripts/sync_delegation_core.js --check                         置いてあるものが今の共通コードから作ったものと同じか確かめる（違えば終了コード 1）
 *   node scripts/sync_delegation_core.js --stub-if-missing               無ければ空の版を置く（npm test の前に呼ぶ）
 *   node scripts/sync_delegation_core.js --release                       配布用の ZIP を作る前に呼ぶ。法令ひもときの場所が分かれば作り直し、
 *                                                                         分からなければ置いてあるものが本物か（空の版でないか）だけを確かめる
 *
 * 束ねるのは法令ひもときの node_modules にある esbuild（このリポジトリには入れない）。
 * 法令ひもときの場所はこのリポジトリに書かない（公開なので、手元のフォルダ構成を出さない）。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'js', 'vendor', 'delegation_core.js');
const REL = 'js/vendor/delegation_core.js';

/** 拡張が使う関数だけを出す（使わないものを出すと、束ねたものが大きくなる） */
const EXPORTS = [
  'findDelegationPhrases',
  'delegationSpans',
  'findReceipts',
  'matchDelegations',
  'resolveCrossRefs',
  'matchConfidence',
  'kindOfWord'
];

/** 生成物の頭に書く、元にした共通コードのファイル */
const SOURCES = ['src/shared/delegation.ts', 'src/shared/refChains.ts', 'src/shared/num.ts'];

/** 本物の印（空の版には無い） */
const REAL_MARK = 'window.egovExt.delegCore.SOURCE_COMMIT';

const LICENSE_NOTE = [
  ' * このファイルは、e-Gov法令ひもとき（拡張機能）のリポジトリの MIT ライセンスの対象外です。',
  ' * 拡張機能の中で動かすためにだけ入れています。複製・改変・再配布はできません。',
  ' * This file is NOT covered by the MIT License of this extension. All rights reserved.',
  ' * It is included only to run inside the extension; copying, modification and redistribution are not permitted.',
  ' * Copyright (c) 2026 efukan'
];

const STUB = [
  '/*',
  ` * ${REL} — 空の版（公開リポジトリから読み込んだとき用。scripts/sync_delegation_core.js が置いた）。`,
  ' *',
  ' * 「政令で定める」の委任先を引く照合は、Web アプリ「法令ひもとき」のコードで、このリポジトリ（MIT）には入れていない。',
  ' * この版では照合が無いので、委任先の機能（js/delegation.js）だけが働かない。ほかの機能はそのまま動く。',
  ' */',
  'window.egovExt = window.egovExt || {};',
  ''
].join('\n');

function parseArgs(argv) {
  const args = {};
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (m) args[m[1]] = m[2] === undefined ? true : m[2];
  }
  return args;
}

function git(src, args) {
  try {
    return execFileSync('git', ['-C', src, ...args], { encoding: 'utf8' }).trim();
  } catch (e) {
    return '';
  }
}

function isReal(code) {
  return code.includes(REAL_MARK);
}

function build(src) {
  const esbuildPath = path.join(src, 'node_modules', 'esbuild');
  if (!fs.existsSync(esbuildPath)) {
    throw new Error(`法令ひもときの esbuild が見つかりません（${esbuildPath}）。向こうで npm ci を済ませてください`);
  }
  const esbuild = require(esbuildPath);
  const entry = `export { ${EXPORTS.join(', ')} } from './delegation.ts';\n`;
  const result = esbuild.buildSync({
    stdin: { contents: entry, resolveDir: path.join(src, 'src', 'shared'), loader: 'ts', sourcefile: 'delegation_core_entry.ts' },
    bundle: true,
    absWorkingDir: src,
    format: 'iife',
    // いったん仮の名前で出し、下で window.egovExt.delegCore への代入に書き換える
    globalName: '__egovDelegCore',
    // 法令ひもときの Web アプリが配っている JS と同じく縮めた形にする（ストアの規約は縮めることを認めている。難読化はしない）
    minify: true,
    // 正規表現の後読み（(?<!その)）を使うので、それが動く版から。Firefox は manifest.firefox.json の strict_min_version
    target: ['chrome110', 'firefox140'],
    legalComments: 'none',
    charset: 'utf8',
    write: false
  });

  const commit = git(src, ['log', '-1', '--format=%H', '--', ...SOURCES]);
  const dirty = git(src, ['status', '--porcelain', '--', ...SOURCES]);
  const header = [
    '/*',
    ` * ${REL} — 生成物。手で直さない（scripts/sync_delegation_core.js で作り直す）。`,
    ' *',
    ...LICENSE_NOTE,
    ' *',
    ' * 「政令で定める」の委任先を引く照合。Web アプリ「法令ひもとき」の共通コードを束ねたもの:',
    ...SOURCES.map(s => ` *   ${s}`),
    ` * 元にしたコミット: ${commit || '（不明）'}${dirty ? '（未コミットの変更を含む）' : ''}`,
    ` * window.egovExt.delegCore に ${EXPORTS.join('・')} を載せる。`,
    ' */',
    ''
  ].join('\n');
  // content script の世界の egovExt に載せる（他の js/*.js と同じ置き場）。esbuild の `var 名前=(()=>…)()` のままだと、
  // 読み込み方によっては window の外の変数になる（jsdom の window.eval で起きた）ので、window.egovExt への代入にする。
  // 元にしたコミットは、委任先の控え（chrome.storage.local）の鍵に入れる——照合の決まりが変わったら、古い控えを使わない
  const body = result.outputFiles[0].text;
  const head = /^var __egovDelegCore\s*=\s*/m;
  if (!head.test(body)) throw new Error('esbuild の出力の形が想定と違います（var __egovDelegCore = …）');
  return header + 'window.egovExt = window.egovExt || {};\n' +
    body.replace(head, 'window.egovExt.delegCore=') +
    `${REAL_MARK} = ${JSON.stringify((commit || 'unknown').slice(0, 12) + (dirty ? '+' : ''))};\n`;
}

function sourceDir(args) {
  const given = args.src || process.env.HIMOTOKI_DIR;
  if (!given || given === true) return null;
  const src = path.resolve(ROOT, given);
  if (!fs.existsSync(path.join(src, 'src', 'shared', 'delegation.ts'))) {
    console.error(`法令ひもときの共通コードが見つかりません: ${src}`);
    process.exit(1);
  }
  return src;
}

function write(code) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, code);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : null;

  if (args['stub-if-missing']) {
    if (cur === null) {
      write(STUB);
      console.log(`${REL} が無いので、空の版を置きました（委任先の機能だけが働きません）`);
    }
    return;
  }

  const src = sourceDir(args);

  if (args.release) {
    if (src) {
      write(build(src));
      console.log(`${REL} を法令ひもときの共通コードから作り直しました`);
      return;
    }
    if (cur && isReal(cur)) {
      console.log(`${REL} は本物です（法令ひもときの場所を HIMOTOKI_DIR で渡すと、作り直してから包みます）`);
      return;
    }
    console.error(`${REL} が${cur ? '空の版' : '無い'}ので、配布用の ZIP を作れません。HIMOTOKI_DIR=<法令ひもときのフォルダ> を付けて実行してください`);
    process.exit(1);
  }

  if (!src) {
    console.error('法令ひもときのリポジトリのフォルダを --src=<フォルダ> か環境変数 HIMOTOKI_DIR で指定してください');
    process.exit(1);
  }
  const code = build(src);
  if (args.check) {
    if (cur === code) {
      console.log(`${REL} は法令ひもときの共通コードと同じです`);
      return;
    }
    console.error(`${REL} が法令ひもときの共通コードと食い違っています。npm run sync:delegation で作り直してください`);
    process.exit(1);
  }
  write(code);
  console.log(`${REL} を作り直しました（${(Buffer.byteLength(code) / 1024).toFixed(1)}KB）`);
}

main();
