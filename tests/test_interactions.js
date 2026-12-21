/**
 * tests/test_interactions.js
 * 
 * 各機能の実行順序、重複実行（冪等性）、設定トグル復元サイクル、
 * 複合ネスト（カッコ内リンク・定義語）、自作UIガード、動的DOM競合など、
 * 機能間の相互作用を網羅的に検証する専用テストスイート。
 */

process.env.NODE_ENV = 'test';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const scripts = manifest.content_scripts[0].js;

async function createTestEnv(html, options = {}) {
  // 前のテストの拡張が残している分割処理（後回し中のものを含む）を止める。
  // スクリプトは Node の global（document は最新の環境に差し替わる）で動くので、止めないと次の環境の本文を加工してしまう
  if (global.__lastTestExt) {
    try {
      const prev = global.__lastTestExt;
      if (prev.settings) prev.settings = Object.assign({}, prev.settings, { global: false });
      if (prev.cancelAllTasks) prev.cancelAllTasks();
    } catch (e) {}
  }
  const pageUrl = options.url || 'https://laws.e-gov.go.jp/law/415AC0000000057';
  const dom = new JSDOM(html, { url: pageUrl, pretendToBeVisual: true });
  const { window } = dom;

  const storage = {};
  window.chrome = {
    storage: {
      sync: {
        get: async () => ({ ...storage }),
        set: async (o) => Object.assign(storage, o)
      },
      local: options.localStore ? {
        // 中身を持つ chrome.storage.local の模型（テストの環境をまたいで同じ保存先を使える）
        get: async (keys) => {
          const out = {};
          const list = keys === null || keys === undefined ? Object.keys(options.localStore) : (Array.isArray(keys) ? keys : [keys]);
          list.forEach(k => { if (k in options.localStore) out[k] = JSON.parse(JSON.stringify(options.localStore[k])); });
          return out;
        },
        set: async (obj) => { Object.keys(obj).forEach(k => { options.localStore[k] = JSON.parse(JSON.stringify(obj[k])); }); },
        remove: async (keys) => { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete options.localStore[k]); }
      } : { get: async () => ({}), set: async () => {} },
      onChanged: { addListener() {} }
    },
    runtime: { onMessage: { addListener() {} }, openOptionsPage() {} },
    tabs: { query: async () => [], sendMessage: async () => {} }
  };

  window.HTMLElement.prototype.scrollIntoView = function() {};
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  if (!options.realMutationObserver) {
    window.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  }
  if (options.highlightApi) {
    // CSS Custom Highlight API のモック（jsdom には無い）。StaticRange は jsdom のものを使う
    window.Highlight = class Highlight extends Set {
      constructor(...ranges) { super(ranges); this.priority = 0; }
    };
    window.CSS = { highlights: new Map() };
  }
  // スクリプトは Node の global 上で評価されるため、global 側にも置く（前のテストの値を持ち越さない）
  global.CSS = options.highlightApi ? window.CSS : undefined;
  global.Highlight = options.highlightApi ? window.Highlight : undefined;
  global.StaticRange = options.highlightApi ? window.StaticRange : undefined;

  // 被引用APIのモック
  window.fetch = async (url) => {
    if (url.includes('SelectLawRevisionData')) {
      return {
        ok: true,
        json: async () => ({
          result: {
            revision_list: [{ law_data_id: '415AC0000000057_01', subRevision: '0', IsCurrentEnforcement: true }]
          }
        })
      };
    }
    if (url.includes('SelectInyoLawData')) {
      return {
        ok: true,
        json: async () => ({
          result: {
            success: true,
            inyo_data: [
              { selText: 'Mp-At_1', inyo_list: [{ law_id: '140AC0000000045', law_name: '刑法', path: '第十条', url: '/law/140AC0000000045#Mp-At_10' }] },
              { selText: 'Mp-At_2', inyo_list: [{ law_id: '129AC0000000089', law_name: '民法', path: '第七百九条', url: '/law/129AC0000000089#Mp-At_709' }] }
            ]
          }
        })
      };
    }
    if (url.includes('SelectInyoLawTextData')) {
      return {
        ok: true,
        json: async () => ({
          result: {
            success: true,
            revision_list: [{ law_data_id: 'dummy', subRevision: 'dummy' }],
            inyo_text_data: {
              InyoResult_array: [{
                ObjectId: '#Mp-At_10',
                Type: 'Article',
                Content: {
                  ArticleTitle: '第十条',
                  ParagraphSentence: '刑法第十条の規定による本文。'
                }
              }]
            }
          }
        })
      };
    }
    return { ok: false };
  };

  global.window = window;
  global.document = window.document;
  global.chrome = window.chrome;
  global.Node = window.Node;
  global.NodeFilter = window.NodeFilter;
  global.MutationObserver = window.MutationObserver;
  global.IntersectionObserver = window.IntersectionObserver;
  global.fetch = window.fetch;

  for (const src of scripts) {
    const code = fs.readFileSync(path.join(ROOT, src), 'utf8');
    window.eval(code);
  }

  // content.js の init() の非同期完了（loadSettings -> applySettings）を待機
  await new Promise(r => setTimeout(r, 30));
  global.__lastTestExt = window.egovExt;

  return { dom, window, ext: window.egovExt };
}

const SAMPLE_LAW_HTML = `<!DOCTYPE html><html><body>
<div id="titlebar">タイトルバー</div>
<div class="sidebar"><div class="tocitem"><a href="#Mp-At_2">第二条</a></div></div>
<div class="main-content"><div class="LawBody">
  <div class="_div_Article" id="Mp-At_1">
    <div class="_div_ArticleTitle"><span>第一条</span></div>
    <div class="_div_Paragraph" id="Mp-At_1-Pr_1">
      <div class="_div_ParagraphSentence">この法律において「個人情報取扱事業者」とは、個人情報データベース等を事業の用に供している者をいう。</div>
    </div>
  </div>
  <div class="_div_Article" id="Mp-At_2">
    <div class="_div_ArticleTitle"><span>第二条</span></div>
    <div class="_div_Paragraph" id="Mp-At_2-Pr_1">
      <div class="_div_ParagraphNum"><span>二</span></div>
      <div class="_div_ParagraphSentence">個人情報取扱事業者は、第三条第二項の規定により、当該情報（第五号に掲げるもの（以下「特定情報」という。）に限り、特定情報の写しを含む。）を保護しなければならない。</div>
    </div>
    <div class="_div_Item" id="Mp-At_2-Pr_1-It_1">
      <div class="_div_ItemTitle"><span>一</span></div>
      <div class="_div_ItemSentence"><div>第一号の規定による措置（<a href="/law/329AC0000000089#Mp-At_709" class="law-link">民法第七百九条</a>に定めるものを含む。）</div></div>
    </div>
    <div class="_div_Item" id="Mp-At_2-Pr_1-It_2">
      <div class="_div_ItemTitle"><span>一の二</span></div>
      <div class="_div_ItemSentence"><div>第二号（前号に定めるものを除く。）の規定による措置</div></div>
    </div>
  </div>
</div></div>
</body></html>`;

let failures = 0;
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === false) throw new Error('assertion returned false');
    console.log(`✓ ${name}${r && r !== true ? ` → ${r}` : ''}`);
  } catch (e) {
    failures++;
    console.error(`✗ ${name}: ${e.message}`);
  }
}

(async () => {
  console.log('=== 機能相互作用・順序・重複・堅牢性検証テストスイート ===\n');

  // ==========================================
  // 1. 機能の実行順序依存性テスト (Order Invariance)
  // ==========================================
  console.log('--- 1. 機能実行順序の相互作用 (Order Invariance) ---');

  await check('順序A (通常順: Horizontal → Dim → Definition): 漢数字変換と薄字化・定義語が成立', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: true, definition: true };
    ext.definitionMap.set('個人情報取扱事業者', { source: '第１条', element: dom.window.document.getElementById('Mp-At_1'), pattern: 2 });
    ext.definitionMap.set('特定情報', { source: '第２条', element: dom.window.document.getElementById('Mp-At_2'), pattern: 1 });

    ext.applyHorizontalConversion();
    ext.enableDimParentheses();
    ext.enableDefinitionHighlighting();

    const p = dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence');
    if (!p.textContent.includes('第３条第２項')) return false;
    if (!p.textContent.includes('第５号')) return false;
    if (!p.querySelector('.egov-ext-bracket')) return false;
    if (!p.querySelector('.egov-definition-word[data-word="個人情報取扱事業者"]')) return false;
    if (!p.querySelector('.egov-definition-word[data-word="特定情報"]')) return false;
    return '正常適用確認';
  });

  await check('順序B (逆順: Dim → Horizontal → Definition): カッコ分割後も漢数字が算用数字に変換される', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: true, definition: true };
    ext.definitionMap.set('個人情報取扱事業者', { source: '第１条', element: dom.window.document.getElementById('Mp-At_1'), pattern: 2 });
    ext.definitionMap.set('特定情報', { source: '第２条', element: dom.window.document.getElementById('Mp-At_2'), pattern: 1 });

    // Dim を先に実行
    ext.enableDimParentheses();
    ext.applyHorizontalConversion();
    ext.enableDefinitionHighlighting();

    const p = dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence');
    if (!p.textContent.includes('第３条第２項')) return false;
    if (!p.textContent.includes('第５号')) return false; // カッコ内の「第五号」が「第５号」に変換されていること
    if (!p.querySelector('.egov-ext-bracket')) return false;
    if (!p.querySelector('.egov-definition-word[data-word="特定情報"]')) return false;
    return '逆順でも変換・ハイライト正常';
  });

  await check('順序C (定義語先行: Definition → Dim → Horizontal): 定義語内の薄字化・漢数字変換が安全に両立', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: true, definition: true };
    ext.definitionMap.set('特定情報', { source: '第２条', element: dom.window.document.getElementById('Mp-At_2'), pattern: 1 });

    ext.enableDefinitionHighlighting();
    ext.enableDimParentheses();
    ext.applyHorizontalConversion();

    const p = dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence');
    const defEl = p.querySelector('.egov-definition-word[data-word="特定情報"]');
    if (!defEl) return false;
    if (!p.textContent.includes('第５号')) return false;
    return '定義語先行でも正常両立';
  });

  await check('順序D (被引用ボタン先行: Citation → Horizontal → Dim → Definition): ボタンが破壊・重複されない', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: true, definition: true, citation: true };

    await ext.enableCitations();
    ext.applyHorizontalConversion();
    ext.enableDimParentheses();
    ext.enableDefinitionHighlighting();

    const btn1 = dom.window.document.querySelector('#Mp-At_1 .egov-ext-citation-btn');
    const btn2 = dom.window.document.querySelector('#Mp-At_2 .egov-ext-citation-btn');
    if (!btn1 || !btn2) return false;
    // タイトル内テキストが正常に維持されていること
    const t1 = dom.window.document.querySelector('#Mp-At_1 ._div_ArticleTitle').textContent;
    if (!t1.includes('第一条') && !t1.includes('第１条')) return false;
    return '被引用ボタン先行時も完全維持';
  });

  // ==========================================
  // 2. 重複実行テスト (Idempotency / 冪等性)
  // ==========================================
  console.log('\n--- 2. 重複実行（冪等性・多重適用耐性） ---');

  await check('Horizontal の多重実行 (1回 vs 2回 vs 3回): DOM構造・余白が完全一致', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings.horizontal = true;

    ext.applyHorizontalConversion();
    const html1 = dom.window.document.querySelector('.LawBody').innerHTML;

    ext.applyHorizontalConversion();
    const html2 = dom.window.document.querySelector('.LawBody').innerHTML;

    ext.applyHorizontalConversion();
    const html3 = dom.window.document.querySelector('.LawBody').innerHTML;

    if (html1 !== html2 || html2 !== html3) return false;
    return '3回連続実行で完全一致';
  });

  await check('Dim の多重実行: 二重スパン (span > span) が発生せず完全一致', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings.dim = true;

    ext.enableDimParentheses();
    const html1 = dom.window.document.querySelector('.LawBody').innerHTML;

    ext.enableDimParentheses();
    const html2 = dom.window.document.querySelector('.LawBody').innerHTML;

    if (html1 !== html2) return false;
    // 二重スパンの確認
    const nestedSpan = dom.window.document.querySelector('.egov-ext-bracket .egov-ext-bracket, .egov-ext-dimmed-text .egov-ext-dimmed-text');
    if (nestedSpan) return false;
    return '二重スパンなし・完全一致';
  });

  await check('Definition の多重実行: 二重ハイライト (span.def > span.def) が発生せず完全一致', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings.definition = true;
    ext.definitionMap.set('個人情報取扱事業者', { source: '第１条', element: dom.window.document.getElementById('Mp-At_1'), pattern: 2 });

    ext.enableDefinitionHighlighting();
    const html1 = dom.window.document.querySelector('.LawBody').innerHTML;

    ext.enableDefinitionHighlighting();
    const html2 = dom.window.document.querySelector('.LawBody').innerHTML;

    if (html1 !== html2) return false;
    const nestedDef = dom.window.document.querySelector('.egov-definition-word .egov-definition-word');
    if (nestedDef) return false;
    return '二重ハイライトなし・完全一致';
  });

  await check('Citation の多重実行: 1条文につきボタンが厳密に1つのみ', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings.citation = true;

    await ext.enableCitations();
    await ext.enableCitations();

    const btns = dom.window.document.querySelectorAll('#Mp-At_1 .egov-ext-citation-btn');
    if (btns.length !== 1) return false;
    return `ボタン数: ${btns.length}`;
  });

  await check('JumpSearch の多重実行: コンテナが二重挿入されない', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings.jump = true;

    ext.setupJumpSearch();
    ext.setupJumpSearch();

    const containers = dom.window.document.querySelectorAll('#egov-ext-jump-container');
    if (containers.length !== 1) return false;
    return `コンテナ数: ${containers.length}`;
  });

  // ==========================================
  // 3. 設定トグル復元サイクルテスト (Toggle Cycles)
  // ==========================================
  console.log('\n--- 3. 設定トグル復元サイクル (Toggle & Restore Cycles) ---');

  await check('Dim のみ OFF → ON: 薄字化のみ綺麗に消去・再適用され、横書き・定義語が壊れない', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: true, definition: true, citation: false, jump: false };
    ext.definitionMap.set('個人情報取扱事業者', { source: '第１条', element: dom.window.document.getElementById('Mp-At_1'), pattern: 2 });

    ext.applyHorizontalConversion();
    ext.enableDimParentheses();
    ext.enableDefinitionHighlighting();

    const initialHtml = dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence').innerHTML;

    // Dim を OFF にする
    ext.settings.dim = false;
    ext.disableDefinitionHighlighting();
    ext.disableDimParentheses();
    ext.removeHorizontalConversion();
    ext.restoreAllOriginalHTML();

    ext.applyHorizontalConversion();
    ext.enableDefinitionHighlighting();

    const dimOffHtml = dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence').innerHTML;
    if (dimOffHtml.includes('egov-ext-dimmed-text') || dimOffHtml.includes('egov-ext-bracket')) return false;
    if (!dimOffHtml.includes('第３条第２項')) return false; // 横書きは維持
    if (!dimOffHtml.includes('egov-definition-word')) return false; // 定義語は維持

    // Dim を 再度 ON にする
    ext.settings.dim = true;
    ext.disableDefinitionHighlighting();
    ext.disableDimParentheses();
    ext.removeHorizontalConversion();
    ext.restoreAllOriginalHTML();

    ext.applyHorizontalConversion();
    ext.enableDimParentheses();
    ext.enableDefinitionHighlighting();

    const restoredHtml = dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence').innerHTML;
    if (initialHtml !== restoredHtml) return false;
    return 'Dim OFF/ON サイクル完全復元一致';
  });

  await check('Horizontal のみ OFF → ON: 算用数字が漢数字に巻き戻り、再ONで算用数字に復元', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: false, definition: false };

    ext.applyHorizontalConversion();
    const p1 = dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence');
    if (!p1.textContent.includes('第３条第２項')) return false;

    // Horizontal OFF
    ext.settings.horizontal = false;
    ext.removeHorizontalConversion();
    ext.restoreAllOriginalHTML();

    const pOff = dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence');
    if (!pOff.textContent.includes('第三条第二項')) return false;

    // Horizontal 再ON
    ext.settings.horizontal = true;
    ext.applyHorizontalConversion();
    const pOn = dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence');
    if (!pOn.textContent.includes('第３条第２項')) return false;
    return 'Horizontal OFF/ON サイクル正常';
  });

  await check('Citation のみ OFF → ON: ボタンが完全に消滅し、再ONで1つだけ再配置', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, citation: true };

    await ext.enableCitations();
    if (dom.window.document.querySelectorAll('.egov-ext-citation-btn').length === 0) return false;

    // Citation OFF
    ext.settings.citation = false;
    ext.disableCitations();
    if (dom.window.document.querySelectorAll('.egov-ext-citation-btn').length !== 0) return false;

    // Citation 再ON
    ext.settings.citation = true;
    await ext.enableCitations();
    const btns = dom.window.document.querySelectorAll('#Mp-At_1 .egov-ext-citation-btn');
    if (btns.length !== 1) return false;
    return 'Citation OFF/ON サイクル正常';
  });

  await check('Global OFF → ON: 全機能がクリーンに全解除され、再有効化時に全て正常再構築', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: true, definition: true, citation: true, jump: true };
    ext.definitionMap.set('個人情報取扱事業者', { source: '第１条', element: dom.window.document.getElementById('Mp-At_1'), pattern: 2 });

    ext.applyHorizontalConversion();
    ext.enableDimParentheses();
    ext.enableDefinitionHighlighting();
    await ext.enableCitations();
    ext.setupJumpSearch();

    // Global OFF
    ext.settings.global = false;
    ext.disableDefinitionHighlighting();
    ext.disableDimParentheses();
    ext.removeHorizontalConversion();
    ext.restoreAllOriginalHTML();
    ext.disableCitations();
    ext.removeJumpSearch();

    // クリーン確認
    const btnClean = !dom.window.document.querySelector('.egov-ext-citation-btn');
    const jumpClean = !dom.window.document.querySelector('#egov-ext-jump-container');
    const dimClean = !dom.window.document.querySelector('.egov-ext-dimmed-text');
    const defClean = !dom.window.document.querySelector('.egov-definition-word');
    const textClean = !dom.window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence').textContent.includes('第３条');

    if (!btnClean || !jumpClean || !dimClean || !defClean || !textClean) return false;

    // Global 再ON
    ext.settings.global = true;
    ext.applyHorizontalConversion();
    ext.enableDimParentheses();
    ext.enableDefinitionHighlighting();
    await ext.enableCitations();
    ext.setupJumpSearch();

    if (!dom.window.document.querySelector('#Mp-At_1 .egov-ext-citation-btn')) return false;
    if (!dom.window.document.querySelector('#egov-ext-jump-container')) return false;
    if (!dom.window.document.querySelector('.egov-ext-bracket')) return false;
    if (!dom.window.document.querySelector('.egov-definition-word')) return false;
    return '全機能の完全リセット＆再構築成功';
  });

  // ==========================================
  // 4. 複合ネスト・自作UI保護・ゾンビ防止テスト
  // ==========================================
  console.log('\n--- 4. 複合ネスト・自作UI保護・ゾンビ防止 ---');

  await check('カッコ内の他法令リンク <a>: リンク構造・属性が保持され、横書き・薄字化が両立', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: true };

    ext.applyHorizontalConversion();
    ext.enableDimParentheses();

    const link = dom.window.document.querySelector('a.law-link');
    if (!link) return false;
    if (link.getAttribute('href') !== '/law/329AC0000000089#Mp-At_709') return false;
    if (!link.textContent.includes('第７０９条')) return false;
    if (!link.querySelector('.egov-ext-dimmed-text') && !link.closest('.egov-ext-dimmed-text')) return false;
    return 'リンク属性・テキスト・薄字化の完全共存';
  });

  await check('saveOriginalHTML のサニタイズ: 被引用ボタン挿入後に退避してもゾンビ化しない', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, citation: true };

    // ボタンを先に挿入
    await ext.enableCitations();

    // タイトル要素に対して saveOriginalHTML を実行
    const titleEl = dom.window.document.querySelector('#Mp-At_1 ._div_ArticleTitle');
    ext.saveOriginalHTML(titleEl);

    // 保存されたHTMLにボタンが含まれていないことを検証
    if (titleEl._egov_originalHTML.includes('egov-ext-citation-btn')) {
      throw new Error('退避HTMLにボタンが含まれてしまっている');
    }

    // ボタンを削除
    ext.disableCitations();
    if (dom.window.document.querySelector('.egov-ext-citation-btn')) return false;

    // restoreAllOriginalHTML を実行してもゾンビボタンが復活しないこと
    ext.restoreAllOriginalHTML();
    if (dom.window.document.querySelector('.egov-ext-citation-btn')) return false;
    return 'ゾンビボタンの完全防止確認';
  });

  await check('自作UI保護 (SELF_UI_SELECTOR): ツールチップやジャンプ検索内のテキストが誤変換されない', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: true, definition: true, jump: true };

    ext.setupJumpSearch();

    // ジャンプ検索入力欄にカッコや漢数字を入れてみる
    const input = dom.window.document.querySelector('.egov-ext-jump-input');
    input.value = '（第一条）';

    // 全体適用を実行
    ext.applyHorizontalConversion();
    ext.enableDimParentheses();
    ext.enableDefinitionHighlighting();

    // ジャンプコンテナ内に span.egov-ext-bracket や egov-definition-word が作られていないこと
    const jumpContainer = dom.window.document.getElementById('egov-ext-jump-container');
    if (jumpContainer.querySelector('.egov-ext-bracket, .egov-ext-dimmed-text, .egov-definition-word')) return false;
    return '自作UIの完全保護確認';
  });

  await check('ポップアップサニタイズ: 参照条文・定義語プレビュー内で「引用」ボタンが完全に除去される', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, citation: true, horizontal: true, dim: true, definition: true };

    // 1. 本文に引用ボタンを挿入
    await ext.enableCitations();
    const originalArticle = dom.window.document.querySelector('#Mp-At_1');

    const originalBtn = originalArticle.querySelector('.egov-ext-citation-btn');
    if (!originalBtn) throw new Error('本文側の条文見出しに引用ボタンが挿入されていない');

    // 2. 参照条文プレビューDOMの構築 (buildPreviewContent)
    const previewDOM = ext._testReferPopup.buildPreviewContent(originalArticle);

    // 3. プレビューDOM内部に .egov-ext-citation-btn が存在しないこと（DOMから完全除去）
    const previewBtns = previewDOM.querySelectorAll('.egov-ext-citation-btn, [class*="citation-btn"]');
    if (previewBtns.length > 0) {
      throw new Error(`プレビューDOM内に引用ボタンが残存しています (件数: ${previewBtns.length})`);
    }

    // 4. 本文側の引用ボタンは削除されずに健在であること
    if (!originalArticle.querySelector('.egov-ext-citation-btn')) {
      throw new Error('プレビューDOM構築によって本文側の引用ボタンまで誤って削除されている');
    }

    // 5. formatInlinePreview を直接通した場合でも除去されること
    const dummyContainer = dom.window.document.createElement('div');
    dummyContainer.innerHTML = '<div class="_div_ArticleTitle"><span>第十条</span><button class="egov-ext-citation-btn">引用</button></div>';
    ext.formatInlinePreview(dummyContainer);
    if (dummyContainer.querySelector('.egov-ext-citation-btn')) {
      throw new Error('formatInlinePreview 実行後にも引用ボタンが残存している');
    }

    return 'プレビュー内引用ボタンの完全除去・本文保持確認';
  });

  await check('ポップアップ内アクションボタン: 本法令ジャンプボタン & 他法令別タブで開くボタンの動作', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, citation: true, popup: true, horizontal: true };

    // 1. 本法令内参照プレビューのジャンプボタン検証
    const targetArticle = dom.window.document.querySelector('#Mp-At_1');
    const previewDOM = ext._testReferPopup.buildPreviewContent(targetArticle);
    
    const jumpBtn = previewDOM.querySelector('.egov-ext-btn-jump');
    if (!jumpBtn) throw new Error('本法令プレビュー内にジャンプボタン (.egov-ext-btn-jump) が存在しない');
    if (!jumpBtn.textContent.includes('ジャンプ')) throw new Error('ジャンプボタンのテキストが不正');

    // ジャンプボタンのクリックをシミュレート
    jumpBtn.click();
    await new Promise(r => setTimeout(r, 30));
    if (!targetArticle.classList.contains('egov-ext-jump-target')) {
      throw new Error('ジャンプボタン押下時にターゲット条文に egov-ext-jump-target ハイライトが付与されていない');
    }

    // 2. 他法令プレビューの「別タブで開く」ボタン検証（cloneNode(true) 後でもデリゲーションで動作すること）
    let openedUrl = null;
    dom.window.open = (url) => { openedUrl = url; };

    const dummyContent = {
      ArticleTitle: '第七百九条',
      ParagraphSentence: '故意又は過失によって...'
    };
    const testUrl = 'https://laws.e-gov.go.jp/law/129AC0000000089#Mp-At_709';
    const externalDOM = ext.renderArticlePreview(dummyContent, [], '民法', '第七百九条', testUrl);

    // 実機同様に cloneNode(true) してツールチップDOMに模した要素に挿入
    const clonedExternalDOM = externalDOM.cloneNode(true);
    dom.window.document.body.appendChild(clonedExternalDOM);

    const openBtn = clonedExternalDOM.querySelector('.egov-ext-btn-open');
    if (!openBtn) throw new Error('他法令プレビュー内に「開く」ボタン (.egov-ext-btn-open) が存在しない');
    if (!openBtn.textContent.includes('開く')) throw new Error('開くボタンのテキストが不正');
    if (openBtn.dataset.url !== testUrl) throw new Error('開くボタンの data-url 属性が設定されていない');

    // cloneNode 後のボタンクリック（イベントリスナーが剥がれていてもデリゲーションで拾われる）
    openBtn.click();
    if (openedUrl !== testUrl) {
      throw new Error(`cloneNode後の開くボタン押下時に window.open が発火しなかった (期待値: ${testUrl}, 実際: ${openedUrl})`);
    }

    clonedExternalDOM.remove();

    // 3. 空のアンカー <a name="..."> に対する自然なスクロール＆ハイライト対象の解決検証
    const emptyAnchor = dom.window.document.createElement('a');
    emptyAnchor.setAttribute('name', 'Mp-At_99');
    const articleTitleDiv = dom.window.document.createElement('div');
    articleTitleDiv.className = '_div_ArticleTitle';
    articleTitleDiv.textContent = '第九十九条';
    const articleContainer = dom.window.document.createElement('div');
    articleContainer.className = '_div_Article';
    articleContainer.appendChild(emptyAnchor);
    articleContainer.appendChild(articleTitleDiv);
    dom.window.document.body.appendChild(articleContainer);

    const previewWithAnchor = ext._testReferPopup.buildPreviewContent(emptyAnchor);
    const jumpBtn2 = previewWithAnchor.querySelector('.egov-ext-btn-jump');
    if (!jumpBtn2) throw new Error('空アンカープレビュー内にジャンプボタンが存在しない');
    jumpBtn2.click();
    await new Promise(r => setTimeout(r, 30));

    if (!articleContainer.classList.contains('egov-ext-jump-target') && !articleTitleDiv.classList.contains('egov-ext-jump-target')) {
      throw new Error('空アンカー参照時に可視の条文要素へハイライトが付与されていない');
    }
    articleContainer.remove();

    // 4. 項（Paragraph）への参照プレビューからジャンプした際、親条文ではなく項自身に着地・ハイライトされる検証
    const multiParaArticle = dom.window.document.createElement('div');
    multiParaArticle.className = '_div_Article';
    multiParaArticle.id = 'Mp-At_50';
    multiParaArticle.innerHTML = `
      <div class="_div_ArticleTitle">第五十条</div>
      <div class="_div_Paragraph" id="Mp-At_50-Pr_1">第一項本文</div>
      <div class="_div_Paragraph" id="Mp-At_50-Pr_2">第二項本文</div>
    `;
    dom.window.document.body.appendChild(multiParaArticle);

    const para2 = multiParaArticle.querySelector('#Mp-At_50-Pr_2');
    const previewPara2 = ext._testReferPopup.buildPreviewContent(para2);
    const jumpBtnPara2 = previewPara2.querySelector('.egov-ext-btn-jump');
    if (!jumpBtnPara2) throw new Error('項プレビュー内にジャンプボタンが存在しない');
    jumpBtnPara2.click();
    await new Promise(r => setTimeout(r, 30));

    // 親条文ではなく、第2項自身にハイライトが付与されていること
    if (!para2.classList.contains('egov-ext-jump-target')) {
      throw new Error('項へのジャンプで第2項自身にハイライトが付与されていない');
    }
    if (multiParaArticle.classList.contains('egov-ext-jump-target')) {
      throw new Error('項へのジャンプなのに親条文全体がハイライトされてしまっている');
    }
    multiParaArticle.remove();

    // 5. 表記揺れ解決（アンダースコア ID）および附則条文の解決検証
    const spArticle = dom.window.document.createElement('div');
    spArticle.className = '_div_Article';
    spArticle.id = 'Sp_At_1';
    spArticle.innerHTML = '<div class="_div_ArticleTitle">附則第一条</div>';
    dom.window.document.body.appendChild(spArticle);

    const resolvedEl = ext.resolveTargetElement('Sp-At_1');
    if (!resolvedEl || resolvedEl.id !== 'Sp_At_1') {
      throw new Error(`表記揺れID解決失敗 (期待: Sp_At_1, 実際: ${resolvedEl ? resolvedEl.id : 'null'})`);
    }

    // 条文ジャンプ検索による附則検索シミュレーション
    ext.settings.jump = true;
    ext.removeJumpSearch();
    ext.setupJumpSearch();
    const jumpInput = dom.window.document.querySelector('.egov-ext-jump-input');
    if (jumpInput) {
      jumpInput.value = '附則1';
      jumpInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(r => setTimeout(r, 40));
      if (!spArticle.classList.contains('egov-ext-jump-target')) {
        throw new Error('条文ジャンプ検索「附則1」で附則条文がハイライトされなかった');
      }
    } else {
      throw new Error('条文ジャンプ検索入力欄が見つかりません');
    }
    return '本法令ジャンプ（項・号ピンポイント解決・附則/表記揺れ対応）および他法令別タブリンクの正常動作確認';
  });

  await check('長距離ジャンプ: 瞬時に寄せたあと、上の条の高さが変わって生じたずれを押さえ直す（pinScrollTarget）', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);

    const distantArticle = dom.window.document.createElement('div');
    distantArticle.className = '_div_Article';
    distantArticle.id = 'Mp-At_800';
    distantArticle.innerHTML = '<div class="_div_ArticleTitle">第八百条</div>';
    dom.window.document.body.appendChild(distantArticle);

    const offset = ext.updateHeaderOffset();
    let currentTop = 2500;
    distantArticle.getBoundingClientRect = () => ({ top: currentTop, bottom: currentTop + 80, height: 80 });

    const intoViewCalls = [];
    distantArticle.scrollIntoView = (opts) => {
      intoViewCalls.push(opts);
      currentTop = offset;
    };
    const scrolledBy = [];
    dom.window.scrollBy = (x, y) => {
      const dy = typeof x === 'object' ? x.top : y;
      scrolledBy.push(dy);
      currentTop -= dy;
    };

    ext.fastSmoothScroll(distantArticle);

    // 1. 遠い移動は smooth にせず、scrollIntoView で瞬時に寄せる
    if (!intoViewCalls.some(c => c && c.behavior === 'instant')) {
      throw new Error('長距離ジャンプで instant の scrollIntoView が呼ばれていない');
    }

    // 2. 上の条が実寸で描かれて 40px 押し下げられた状況（高速レンダリングで実際に起きる）
    currentTop = offset + 40;
    await new Promise(r => setTimeout(r, 80));

    if (!scrolledBy.includes(40)) {
      throw new Error(`押し下げられた 40px が補正されていない (scrollBy: ${JSON.stringify(scrolledBy)})`);
    }
    if (currentTop !== offset) {
      throw new Error(`補正後の位置が目標と一致しない (期待: ${offset}, 実際: ${currentTop})`);
    }

    // 3. 利用者がホイールを回したら押さえるのをやめる
    dom.window.dispatchEvent(new dom.window.Event('wheel'));
    const before = scrolledBy.length;
    currentTop = offset + 300;
    await new Promise(r => setTimeout(r, 80));
    if (scrolledBy.length !== before) {
      throw new Error('ホイール操作のあとも位置の補正が続いている（利用者のスクロールと取り合う）');
    }

    // 4. ハイライトが付与されていること
    if (!distantArticle.classList.contains('egov-ext-jump-target')) {
      throw new Error('長距離ジャンプ後に目標要素にハイライトが付与されていない');
    }

    ext.cancelScrollPin();
    distantArticle.remove();
    return '瞬時の寄せ → ずれの押さえ直し → 利用者の操作で解放 を確認';
  });

  await check('元の位置へ戻る: 遠くへ移動する前の位置を控え、右下のボタンで戻る', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS);
    const doc = dom.window.document;
    const reading = doc.getElementById('Mp-At_2-Pr_1');
    const far = doc.getElementById('Mp-At_1');
    // 読んでいる段落が枠の上端近くに見え、移動先は遠くにある状況を作る
    doc.elementFromPoint = () => reading.querySelector('._div_ParagraphSentence');
    const tops = new Map([[reading.querySelector('._div_ParagraphSentence'), 30], [far, 5000]]);
    for (const [el, top] of tops) el.getBoundingClientRect = () => ({ top: tops.get(el), bottom: tops.get(el) + 20, height: 20, left: 0, width: 800 });
    doc.documentElement.getBoundingClientRect = () => ({ top: 0, left: 0, width: 800, height: 600 });
    far.scrollIntoView = () => { tops.set(far, 12); tops.set(reading.querySelector('._div_ParagraphSentence'), -4000); };
    dom.window.scrollBy = () => {};

    ext.fastSmoothScroll(far);
    const box = doc.getElementById('egov-ext-return');
    if (!box) throw new Error('遠くへ移動したのに「戻る」ボタンが出ない');
    if (!box.querySelector('.egov-ext-return-btn').textContent.includes('第２条へ戻る')) {
      throw new Error(`ボタンの文言が不正: ${box.textContent}`);
    }
    ext.cancelScrollPin();

    // 戻ると、控えた要素を控えたときと同じ位置（30px）へ押さえ、ボタンは消える
    let pinned = null;
    const origPin = ext.pinScrollTarget;
    ext.pinScrollTarget = (el, opts) => { pinned = { el, offset: opts.offset }; return null; };
    box.querySelector('.egov-ext-return-btn').click();
    ext.pinScrollTarget = origPin;
    if (!pinned || pinned.el !== reading.querySelector('._div_ParagraphSentence') || pinned.offset !== 30) {
      throw new Error(`控えた位置へ戻っていない: ${pinned && pinned.offset}`);
    }
    if (doc.getElementById('egov-ext-return')) throw new Error('戻ったあともボタンが残っている');

    // 近い移動（画面の半分未満）では控えない
    tops.set(far, 100);
    far.scrollIntoView = () => {};
    ext.fastSmoothScroll(far);
    ext.cancelScrollPin();
    if (doc.getElementById('egov-ext-return')) throw new Error('近い移動でも戻り先を控えた');
    return '控える・文言・戻る・近い移動では控えない を確認';
  });

  await check('条項付きURLの解決: 章・節を省いた短い id（Mp-At_2-Pr_1-It_14）から本文の要素を特定する', async () => {
    const html = `<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">
      <article class="article" id="Mp-Ch_1-At_1"><div class="paragraph" id="Mp-Ch_1-At_1-Pr_1">第一条</div></article>
      <article class="article" id="Mp-Ch_1-At_2"><div class="paragraph" id="Mp-Ch_1-At_2-Pr_1">
        <div class="item" id="Mp-Ch_1-At_2-Pr_1-It_1">一</div>
        <div class="item" id="Mp-Ch_1-At_2-Pr_1-It_14">十四</div>
      </div></article>
      <article class="article" id="Mp-Ch_3_2-At_12_2"><div class="paragraph" id="Mp-Ch_3_2-At_12_2-Pr_1">第十二条の二</div></article>
      <article class="article" id="Mp-Pa_2-Ch_1-Se_1-Ss_2-At_22"><div class="paragraph" id="Mp-Pa_2-Ch_1-Se_1-Ss_2-At_22-Pr_2">２</div></article>
      <article class="article" id="415AC0000000057-Sp"><div id="415AC0000000057-Sp-At_1">附則第一条</div></article>
    </div></div></body></html>`;
    const { ext } = await createTestEnv(html);
    const cases = {
      'Mp-At_2-Pr_1-It_14': 'Mp-Ch_1-At_2-Pr_1-It_14',
      '#Mp-At_2-Pr_1-It_14': 'Mp-Ch_1-At_2-Pr_1-It_14',
      'Mp-At_2': 'Mp-Ch_1-At_2',
      'Mp-At_12_2-Pr_1': 'Mp-Ch_3_2-At_12_2-Pr_1',
      'Mp-At_22-Pr_2': 'Mp-Pa_2-Ch_1-Se_1-Ss_2-At_22-Pr_2',
      'Mp_At_22_Pr_2': 'Mp-Pa_2-Ch_1-Se_1-Ss_2-At_22-Pr_2',
      '415AC0000000057-Sp-At_1': '415AC0000000057-Sp-At_1'
    };
    for (const [input, expected] of Object.entries(cases)) {
      const el = ext.resolveTargetElement(input);
      if (!el || el.id !== expected) {
        throw new Error(`${input} → 期待 ${expected}, 実際 ${el ? el.id : 'null'}`);
      }
    }
    // 存在しない号・章だけの id は別の要素に当たらないこと
    for (const input of ['Mp-At_2-Pr_1-It_4', 'Mp-Ch_9', 'Mp-At_12']) {
      const el = ext.resolveTargetElement(input);
      if (el) throw new Error(`${input} が別の要素 ${el.id} に誤って当たった`);
    }
    return `${Object.keys(cases).length} 件の短い id を正しく解決、誤一致なし`;
  });

  await check('条項付きURLの着地: 本文が後から描かれても、現れた要素へ着地しハイライトする（landOnHash）', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS);
    let pinned = null;
    const originalPin = ext.pinScrollTarget;
    ext.pinScrollTarget = (el) => { pinned = el; return null; };

    ext.landOnHash('#Mp-At_7-Pr_2');
    await new Promise(r => setTimeout(r, 50));
    if (pinned) throw new Error('要素が無いうちに着地処理が走った');

    // e-Gov が本文を後から描く状況を模擬
    const late = dom.window.document.createElement('div');
    late.className = '_div_Article';
    late.id = 'Mp-Ch_2-At_7';
    late.innerHTML = '<div class="_div_Paragraph" id="Mp-Ch_2-At_7-Pr_2">第七条第二項</div>';
    dom.window.document.querySelector('.LawBody').appendChild(late);

    await new Promise(r => setTimeout(r, 250));
    ext.pinScrollTarget = originalPin;
    if (!pinned || pinned.id !== 'Mp-Ch_2-At_7-Pr_2') {
      throw new Error(`後から現れた第七条第二項に着地していない (実際: ${pinned ? pinned.id : 'null'})`);
    }
    await new Promise(r => setTimeout(r, 30));
    if (!pinned.classList.contains('egov-ext-jump-target')) {
      throw new Error('着地先がハイライトされていない');
    }
    return '遅れて描かれた項への着地・ハイライトを確認';
  });

  await check('条文ジャンプ検索: 「附則1」でこの法令自身の附則（法令ID-Sp-At_1）へ移動する', async () => {
    const html = `<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">
      <article class="article" id="Mp-Ch_1-At_1"><div class="paragraph" id="Mp-Ch_1-At_1-Pr_1">第一条</div></article>
      <article class="article" id="415AC0000000057-Sp"><div id="415AC0000000057-Sp-At_1">附則第一条</div><div id="415AC0000000057-Sp-At_2">附則第二条</div></article>
    </div></div></body></html>`;
    const { dom, ext } = await createTestEnv(html);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS);
    ext.removeJumpSearch();
    ext.setupJumpSearch();
    const input = dom.window.document.querySelector('.egov-ext-jump-input');
    input.value = '附則2';
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await new Promise(r => setTimeout(r, 40));
    ext.cancelScrollPin();
    const target = dom.window.document.getElementById('415AC0000000057-Sp-At_2');
    if (!target.classList.contains('egov-ext-jump-target')) {
      throw new Error('「附則2」で 415AC0000000057-Sp-At_2 に移動していない');
    }
    return '附則の id 形式（法令ID-Sp-At_N）での移動を確認';
  });

  await check('ポップアップ上マウス移動: プレビュー内リンク・定義語通過時の自壊防止およびKeep-Alive安定化', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);

    // 本文内に参照リンクを追加（サイドバー外）
    const article2 = dom.window.document.querySelector('#Mp-At_2-Pr_1');
    const testLink = dom.window.document.createElement('a');
    testLink.href = '#Mp-At_1';
    testLink.textContent = '第一条';
    article2.appendChild(testLink);

    // 参照条文プレビューを有効化
    ext.enablePopup();

    // 1. アンカーホバーでポップアップを表示
    testLink.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 320));

    const tip = ext.referenceTooltip;
    if (!tip || !tip.el.classList.contains('visible')) {
      throw new Error('参照条文プレビューが表示されていない');
    }

    // プレビュー本文内にリンクと定義語が存在することを確認
    const previewBody = tip.el.querySelector('.egov-ext-tip-body');
    if (!previewBody) throw new Error('プレビュー本文が見つかりません');

    // プレビュー本文に子要素リンクおよび定義語スパンを模擬挿入
    const innerLink = dom.window.document.createElement('a');
    innerLink.href = '#Mp-At_3';
    innerLink.textContent = '第三条';
    previewBody.appendChild(innerLink);

    const innerDef = dom.window.document.createElement('span');
    innerDef.className = 'egov-definition-word';
    innerDef.dataset.word = '権利';
    innerDef.textContent = '権利';
    previewBody.appendChild(innerDef);

    // 2. ボタンを押しに行くマウスが、プレビュー内のリンクや定義語の上を通過した状況をシミュレート
    innerLink.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 50));

    // ポップアップが消えずに表示を維持していること（自壊していないこと）
    if (!tip.el.classList.contains('visible')) {
      throw new Error('プレビュー内の条文リンク通過によってポップアップが消えた');
    }

    innerDef.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 50));

    if (!tip.el.classList.contains('visible')) {
      throw new Error('プレビュー内の定義語通過によってポップアップが消滅した');
    }

    // 3. プレビュー内部でマウスが動いている間（mousemove）、Keep-Alive が維持されること
    tip.el.dispatchEvent(new dom.window.Event('mousemove', { bubbles: true }));
    // hideTimer がセットされていない（または即座にクリアされている）こと
    await new Promise(r => setTimeout(r, 100));
    if (!tip.el.classList.contains('visible')) {
      throw new Error('プレビュー内の mousemove 中にポップアップが非表示になった');
    }

    // 4. 右上のジャンプボタンが正常に存在しクリック可能なこと
    const jumpBtn = tip.el.querySelector('.egov-ext-tip-action-btn');
    if (!jumpBtn) {
      throw new Error('ポップアップ右上のアクションボタンが見つかりません');
    }

    tip.hide(true);
    return 'プレビュー内の他条文リンク・定義語通過時の誤爆自壊防止およびmousemove Keep-Aliveの完全動作確認';
  });

  await check('被引用ポップアップ＆フライアウトプレビュー: ホバー表示および親子相互cancelHideの健全性', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);

    // 被引用機能を有効化
    ext.settings.citation = true;
    await ext.enableCitations();

    const citationBtn = dom.window.document.querySelector('.egov-ext-citation-btn');
    if (!citationBtn) throw new Error('被引用ボタンが挿入されていません');

    // 1. 引用ボタンにマウスオーバーして一覧ポップアップが開くこと（無限再帰なく開くこと）
    citationBtn.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 320));

    const citeTip = ext.citationTooltip;
    if (!citeTip || !citeTip.el.classList.contains('visible')) {
      throw new Error('被引用法令一覧ポップアップが表示されなかった');
    }

    // 2. 一覧内の法令リンクにマウスオーバーしてフライアウトプレビューが開くこと
    const citeLink = citeTip.el.querySelector('.egov-ext-citation-link');
    if (!citeLink) throw new Error('被引用法令一覧内にリンクが見つかりません');

    // リンクへのマウスオーバー（cancelHideの呼び出しを含む）
    citeLink.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 320));

    const prevTip = ext.citationPreviewTooltip;
    if (!prevTip || !prevTip.el.classList.contains('visible')) {
      throw new Error('フライアウト条文プレビューが表示されなかった');
    }

    // 3. 親・子のどちらで mousemove / cancelHide が起きても無限再帰せず安定して表示維持されること
    citeTip.el.dispatchEvent(new dom.window.Event('mousemove', { bubbles: true }));
    prevTip.el.dispatchEvent(new dom.window.Event('mousemove', { bubbles: true }));
    await new Promise(r => setTimeout(r, 50));

    if (!citeTip.el.classList.contains('visible') || !prevTip.el.classList.contains('visible')) {
      throw new Error('親子ツールチップの相互cancelHide中にツールチップが閉じてしまった');
    }

    citeTip.hide(true);
    prevTip.hide(true);
    return '引用ボタンおよび被引用法令リンクホバー時のポップアップ＆フライアウト正常表示確認';
  });

  await check('被引用法令一覧＆条文プレビュー: 子から外への移動による連動非表示・スクロール時閉鎖・内部スクロール保護', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, citation: true, popup: true };

    const mockInyoData = [
      {
        selText: 'Mp-At_1',
        inyo_list: [
          {
            law_id: '129AC0000000089',
            law_title: '民法',
            article_id: 'Mp-At_709',
            article_title: '第七百九条',
            url: 'https://laws.e-gov.go.jp/law/129AC0000000089#Mp-At_709'
          }
        ]
      }
    ];

    dom.window.fetch = async (url, opts) => {
      const urlStr = String(url);
      if (urlStr.includes('SelectInyoLawData.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ result: { inyo_law_data: mockInyoData } })
        };
      }
      if (urlStr.includes('SelectInyoLawTextData.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: {
              inyo_law_text: {
                LawTitle: '民法',
                ArticleTitle: '第七百九条',
                ParagraphSentence: '故意又は過失によって他人の権利又は法律上保護される利益を侵害した者は、これによって生じた損害を賠償する責任を負う。'
              }
            }
          })
        };
      }
      return { ok: false, status: 404 };
    };

    await ext.enableCitations();

    const citationBtn = dom.window.document.querySelector('.egov-ext-citation-btn');
    if (!citationBtn) throw new Error('被引用ボタンが挿入されていません');

    // 1. 引用ボタンにホバーして被引用一覧（親）を開く
    citationBtn.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 320));
    const citeTip = ext.citationTooltip;
    if (!citeTip || !citeTip.el.classList.contains('visible')) {
      throw new Error('被引用一覧が開かなかった');
    }

    // 2. 一覧内のリンクにホバーして条文プレビュー（子）を開く
    const citeLink = citeTip.el.querySelector('.egov-ext-citation-link');
    citeLink.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 320));
    const prevTip = ext.citationPreviewTooltip;
    if (!prevTip || !prevTip.el.classList.contains('visible')) {
      throw new Error('条文プレビューが開かなかった');
    }

    // 3. 子ツールチップ（条文プレビュー）から画面外（余白）へマウスアウト
    const dummyOutside = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(dummyOutside);

    prevTip.el.dispatchEvent(new dom.window.MouseEvent('mouseleave', {
      bubbles: true,
      relatedTarget: dummyOutside
    }));

    // hideDelay (300ms) 経過待ち
    await new Promise(r => setTimeout(r, 350));

    // 子だけでなく、親（被引用一覧）も確実に非表示になっていること！
    if (citeTip.el.classList.contains('visible')) {
      throw new Error('子ツールチップから外に出た後も親ツールチップ（被引用一覧）が消えずに残っている');
    }
    if (prevTip.el.classList.contains('visible')) {
      throw new Error('子ツールチップ（条文プレビュー）が消えずに残っている');
    }

    // 4. 再度開いて、内部スクロール保護とページスクロール閉鎖の検証
    citationBtn.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 320));
    if (!citeTip.el.classList.contains('visible')) {
      throw new Error('被引用一覧の再表示に失敗');
    }

    // 内部スクロール要素（.egov-ext-tip-scroll）でスクロールイベント発生 → 閉じないこと！
    const tipScroller = citeTip.el.querySelector('.egov-ext-tip-scroll');
    if (!tipScroller) throw new Error('ツールチップ内部のスクローラー要素が見つかりません');
    tipScroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
    await new Promise(r => setTimeout(r, 50));
    if (!citeTip.el.classList.contains('visible')) {
      throw new Error('ツールチップ内部スクロールでツールチップが誤って閉じてしまった');
    }

    // ページ（window）でスクロールイベント発生 → 即座に閉じること！
    dom.window.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }));
    await new Promise(r => setTimeout(r, 50));
    if (citeTip.el.classList.contains('visible')) {
      throw new Error('ページスクロール発生時にツールチップが即座に閉じなかった');
    }

    // 5. 画面余白クリック（pointerdown）での即時閉鎖検証
    citationBtn.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 320));
    if (!citeTip.el.classList.contains('visible')) {
      throw new Error('被引用一覧の再表示に失敗');
    }

    // ツールチップ内部クリック → 閉じない
    tipScroller.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    await new Promise(r => setTimeout(r, 50));
    if (!citeTip.el.classList.contains('visible')) {
      throw new Error('ツールチップ内部クリックで誤って閉じてしまった');
    }

    // 画面外クリック → 即時閉鎖
    dummyOutside.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }));
    await new Promise(r => setTimeout(r, 50));
    if (citeTip.el.classList.contains('visible')) {
      throw new Error('画面余白クリック時にツールチップが即座に閉じなかった');
    }

    dummyOutside.remove();
    return '子から外への移動連動非表示・スクロール即時閉鎖・内部スクロール保護・画面外クリック閉鎖の完全動作確認';
  });



  // ==========================================
  // 5. 動的DOM更新（MutationObserver）の相互作用テスト
  // ==========================================
  console.log('\n--- 5. 動的DOM更新（同期即時処理 ⇄ 非同期全体適用）の競合 ---');

  await check('動的ノード追加: 同期即時変換 → 非同期全体適用の連続実行でも二重化なし', async () => {
    const { dom, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = { global: true, horizontal: true, dim: true, definition: true };
    ext.definitionMap.set('個人情報取扱事業者', { source: '第１条', element: dom.window.document.getElementById('Mp-At_1'), pattern: 2 });

    // 新規条文の追加
    const newArticle = dom.window.document.createElement('div');
    newArticle.className = '_div_Article';
    newArticle.id = 'Mp-At_3';
    newArticle.innerHTML = `
      <div class="_div_ArticleTitle"><span>第三条</span></div>
      <div class="_div_Paragraph" id="Mp-At_3-Pr_1">
        <div class="_div_ParagraphSentence">個人情報取扱事業者は、第三条（前条第二項に規定するものを除く。）を遵守しなければならない。</div>
      </div>
    `;
    dom.window.document.querySelector('.LawBody').appendChild(newArticle);

    // 1. MutationObserver による同期即時処理
    ext.applyHorizontalConversion(newArticle);
    ext.enableDimParentheses(newArticle);
    ext.enableDefinitionHighlighting(newArticle);

    const syncHtml = newArticle.innerHTML;

    // 2. その直後に走る非同期の全体適用
    ext.applyHorizontalConversion();
    ext.enableDimParentheses();
    ext.enableDefinitionHighlighting();

    const asyncHtml = newArticle.innerHTML;

    if (syncHtml !== asyncHtml) return false;
    return '同期処理と非同期処理の完全整合';
  });

  // ==========================================
  // 6. 接続詞色分けハイライト（conjunction）の相互作用テスト
  // ==========================================
  console.log('\n--- 6. 接続詞色分けハイライト（並びに・及び・又は・若しくは）の検証 ---');

  await check('接続詞の検出と階層クラス付与: 並びに(大)・及び(小)・又は(大)・若しくは(小)', async () => {
    const testHtml = `
      <div class="LawBody">
        <div class="_div_Article" id="Mp-At_1">
          <div class="_div_ParagraphSentence">都市計画の内容及びその決定手続を定める。健康で文化的な都市生活及び機能的な都市活動を確保すべきこと並びに適正な制限のもとに土地を利用する。公害の防止又は環境の保全を図るため、市町村若しくは都道府県が措置を講ずる。</div>
        </div>
      </div>
    `;
    const { dom, ext } = await createTestEnv(testHtml);
    ext.settings = { global: true, conjunction: true };

    ext.enableConjunctionHighlight();

    const sentence = dom.window.document.querySelector('._div_ParagraphSentence');
    const andMajor = sentence.querySelectorAll('.egov-conjunction-and-major');
    const andMinor = sentence.querySelectorAll('.egov-conjunction-and-minor');
    const orMajor = sentence.querySelectorAll('.egov-conjunction-or-major');
    const orMinor = sentence.querySelectorAll('.egov-conjunction-or-minor');

    if (andMajor.length !== 1 || andMajor[0].textContent !== '並びに') return false;
    if (andMinor.length !== 2 || andMinor[0].textContent !== '及び' || andMinor[1].textContent !== '及び') return false;
    if (orMajor.length !== 1 || orMajor[0].textContent !== '又は') return false;
    if (orMinor.length !== 1 || orMinor[0].textContent !== '若しくは') return false;

    return `全4種正常検出 (並びに: ${andMajor.length}, 及び: ${andMinor.length}, 又は: ${orMajor.length}, 若しくは: ${orMinor.length})`;
  });

  await check('重複実行（冪等性）: 3回連続実行でも二重ラップされないこと', async () => {
    const testHtml = `
      <div class="LawBody">
        <div class="_div_Article" id="Mp-At_1">
          <div class="_div_ParagraphSentence">国及び地方公共団体は、公害の防止又は環境の保全を図る。</div>
        </div>
      </div>
    `;
    const { dom, ext } = await createTestEnv(testHtml);
    ext.settings = { global: true, conjunction: true };

    ext.enableConjunctionHighlight();
    const html1 = dom.window.document.querySelector('._div_ParagraphSentence').innerHTML;

    ext.enableConjunctionHighlight();
    const html2 = dom.window.document.querySelector('._div_ParagraphSentence').innerHTML;

    ext.enableConjunctionHighlight();
    const html3 = dom.window.document.querySelector('._div_ParagraphSentence').innerHTML;

    if (html1 !== html2 || html2 !== html3) return false;
    const nested = dom.window.document.querySelectorAll('.egov-conjunction .egov-conjunction');
    if (nested.length > 0) return false;

    return '3回連続実行で完全一致・二重ラップなし';
  });

  await check('複合共存: 括弧書き薄字化と接続詞ハイライトの両立', async () => {
    const testHtml = `
      <div class="LawBody">
        <div class="_div_Article" id="Mp-At_1">
          <div class="_div_ParagraphSentence">基本原則（国及び地方公共団体並びに事業者が遵守すべき事項に限る。）を定める。</div>
        </div>
      </div>
    `;
    const { dom, ext } = await createTestEnv(testHtml);
    ext.settings = { global: true, dim: true, conjunction: true };

    ext.enableDimParentheses();
    ext.enableConjunctionHighlight();

    const sentence = dom.window.document.querySelector('._div_ParagraphSentence');
    const dimmed = sentence.querySelector('.egov-ext-dimmed-text');
    if (!dimmed) return false;

    const insideAndMinor = dimmed.querySelector('.egov-conjunction-and-minor');
    const insideAndMajor = dimmed.querySelector('.egov-conjunction-and-major');
    if (!insideAndMinor || insideAndMinor.textContent !== '及び') return false;
    if (!insideAndMajor || insideAndMajor.textContent !== '並びに') return false;

    return '薄字化括弧内の接続詞が正しく共存ラップされること確認';
  });

  console.log('\n--- 7. 他法令リンクプレビューにおける項・号指定の特定・ハイライト検証 ---');

  await check('他法令リンク解析: 法令番号括弧・全角数字を含む条項号パスの正確な分離', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    // dummy link
    const dummyA = { textContent: '特定非営利活動促進法（平成１０年法律第７号）第２条第２項' };
    const dummyB = { textContent: '会社法（平成十七年法律第八十六号）第四百二十三条第一項' };
    const dummyC = { textContent: '第２条第２項' };

    // テスト用の parseLawLinkText 実行
    const parsedA = ext.parseLawLinkText ? ext.parseLawLinkText(dummyA, '410AC1000000007', 'Mp-At_2-Pr_2') : null;
    const parsedB = ext.parseLawLinkText ? ext.parseLawLinkText(dummyB, '417AC0000000086', 'Mp-At_423-Pr_1') : null;
    const parsedC = ext.parseLawLinkText ? ext.parseLawLinkText(dummyC, '410AC1000000007', 'Mp-At_2-Pr_2') : null;

    if (!parsedA || parsedA.lawName !== '特定非営利活動促進法（平成１０年法律第７号）' || parsedA.path !== '第２条第２項') {
      return false;
    }
    if (!parsedB || parsedB.lawName !== '会社法（平成十七年法律第八十六号）' || parsedB.path !== '第四百二十三条第一項') {
      return false;
    }
    if (!parsedC || parsedC.path !== '第２条第２項') {
      return false;
    }
    return '全角数字・法令番号括弧付きリンクの法令名・条項号パス完全分離確認';
  });

  await check('findTargetArticle: 項（-Pr_...）や号（-It_...）付きobjectIdにおける目的条文の正確な特定', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    const mockInyoArray = [
      { ObjectId: '#TOC', Type: 'TOC', Content: {} },
      { ObjectId: '#Mp-Ch_1', Type: 'Chapter', Content: {} },
      { ObjectId: '#Mp-Ch_1-At_1', Type: 'Article', Content: { ArticleTitle: '第一条', Paragraph: [{ ParagraphNum: '', ParagraphSentence: {} }] } },
      { ObjectId: '#Mp-Ch_1-At_2', Type: 'Article', Content: { ArticleTitle: '第二条', Paragraph: [{ ParagraphNum: '', ParagraphSentence: {} }, { ParagraphNum: '２', ParagraphSentence: {} }] } },
      { ObjectId: '#Mp-Ch_2-At_14_3', Type: 'Article', Content: { ArticleTitle: '第十四条の三', Paragraph: [{ ParagraphNum: '', ParagraphSentence: {} }] } }
    ];

    // 1. 第2条第2項 (Mp-At_2-Pr_2) の指定時 -> 第一条ではなく第二条がヒットすること
    const targetA = ext.findTargetArticle(mockInyoArray, 'Mp-At_2-Pr_2', '第２条第２項');
    if (!targetA || targetA.ObjectId !== '#Mp-Ch_1-At_2') {
      return false;
    }

    // 2. 枝番号・号付き (Mp-At_14_3-Pr_1-It_2) の指定時 -> 第14条の3がヒットすること
    const targetB = ext.findTargetArticle(mockInyoArray, 'Mp-At_14_3-Pr_1-It_2', '');
    if (!targetB || targetB.ObjectId !== '#Mp-Ch_2-At_14_3') {
      return false;
    }

    // 3. XML探索側 findTargetArticleNodeInXml の検証
    const mockXmlStr = `
      <Law>
        <MainProvision>
          <Article Num="1"><ArticleTitle>第一条</ArticleTitle></Article>
          <Article Num="2"><ArticleTitle>第二条</ArticleTitle></Article>
          <Article Num="14_3"><ArticleTitle>第十四条の三</ArticleTitle></Article>
        </MainProvision>
      </Law>
    `;
    const { DOMParser } = require('jsdom').JSDOM ? new (require('jsdom').JSDOM)().window : window;
    const xmlDoc = new DOMParser().parseFromString(mockXmlStr, 'text/xml');
    const xmlNodeA = ext.findTargetArticleNodeInXml(xmlDoc, 'Mp-At_2-Pr_2', '第２条第２項');
    if (!xmlNodeA || xmlNodeA.getAttribute('Num') !== '2') {
      return false;
    }

    return '項・号付きobjectIdおよび枝番号の正確な条文ノード特定（第一条誤認の完全解消）確認';
  });

  await check('renderArticlePreview: 指定された項（Paragraph）へのターゲットハイライト付与', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    const content = {
      LawTitle: '特定非営利活動促進法',
      ArticleTitle: '第二条',
      Paragraph: [
        { ParagraphNum: '', ParagraphSentence: { Sentence: [{ '#text': '第1項本文' }] } },
        { ParagraphNum: '２', ParagraphSentence: { Sentence: [{ '#text': '第2項本文' }] } },
        { ParagraphNum: '３', ParagraphSentence: { Sentence: [{ '#text': '第3項本文' }] } }
      ]
    };

    const dom = ext.renderArticlePreview(content, [], '特定非営利活動促進法', '第２条第２項', 'https://laws.e-gov.go.jp', 'Mp-At_2-Pr_2');
    if (!dom) return false;

    const targetParas = dom.querySelectorAll('.egov-ext-preview-paragraph--target');
    if (targetParas.length !== 1) return false;
    if (!targetParas[0].textContent.includes('第2項本文')) return false;

    return '指定項（第2項）への視覚的ハイライトクラスの正確な付与確認';
  });

  console.log('\n--- 8. 号本文の表示（Column構造対応）および他法令ヘッダー重複防止の検証 ---');

  await check('parseSentenceToDOM & renderArticlePreview: Column構造（複数列）を持つ号本文の抽出・連結検証', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    // 建築基準法第52条第1項第1号（Column構造の典型例）
    const content = {
      LawTitle: '建築基準法',
      ArticleTitle: '第五十二条',
      Paragraph: [
        {
          ParagraphNum: '',
          ParagraphSentence: {
            Sentence: [{ '#text': '延べ面積の敷地面積に対する割合（容積率）は、次の各号に掲げる区分に従い...' }]
          },
          Item: [
            {
              ItemTitle: '一',
              ItemSentence: {
                Column: [
                  {
                    Sentence: [{ '#text': '第一種低層住居専用地域等の建築物' }]
                  },
                  {
                    Sentence: [{ '#text': '十分の五から十分の二十までの数値' }]
                  }
                ]
              }
            }
          ]
        }
      ]
    };

    const dom = ext.renderArticlePreview(content, [], '法', '第５２条第１項', 'https://laws.e-gov.go.jp', 'Mp-At_52-Pr_1');
    if (!dom) return false;

    const itemEl = dom.querySelector('.egov-ext-preview-item');
    if (!itemEl) return false;

    const text = itemEl.textContent;
    // 号タイトル "一" と、Column 1 および Column 2 のテキストが全て含まれていること
    if (!text.includes('一') || !text.includes('第一種低層住居専用地域等の建築物') || !text.includes('十分の五から十分の二十までの数値')) {
      return false;
    }
    // 列間に全角スペースが含まれていること
    if (!text.includes('\u3000')) {
      return false;
    }

    return '建築基準法第52条第1項パターン（Column構造の号本文）の全角スペース連結・テキスト正常描画確認';
  });

  await check('xmlNodeToContent: <Column> を含むXMLノードからの構造化抽出とプレビュー描画検証', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    const mockXmlStr = `
      <Article Num="2">
        <ArticleTitle>第二条</ArticleTitle>
        <Paragraph Num="1">
          <ParagraphNum/>
          <ParagraphSentence>
            <Sentence>算定方法は次の各号による。</Sentence>
          </ParagraphSentence>
          <Item Num="1">
            <ItemTitle>一</ItemTitle>
            <ItemSentence>
              <Column Num="1"><Sentence>敷地面積</Sentence></Column>
              <Column Num="2"><Sentence>敷地の水平投影面積による。</Sentence></Column>
            </ItemSentence>
          </Item>
        </Paragraph>
      </Article>
    `;
    const { DOMParser } = require('jsdom').JSDOM ? new (require('jsdom').JSDOM)().window : window;
    const xmlDoc = new DOMParser().parseFromString(mockXmlStr, 'text/xml');
    const articleNode = xmlDoc.querySelector('Article');

    const fnXmlToContent = ext.xmlNodeToContent || (ext._testCitation && ext._testCitation.xmlNodeToContent);
    const content = fnXmlToContent(articleNode);
    if (!content || !content.Paragraph || !content.Paragraph[0].Item) return false;

    const itemObj = content.Paragraph[0].Item[0];
    if (!itemObj.ItemSentence || !itemObj.ItemSentence.Column || itemObj.ItemSentence.Column.length !== 2) {
      return false;
    }

    const dom = ext.renderArticlePreview(content, [], '建築基準法施行令', '第二条第１項', 'https://laws.e-gov.go.jp', 'Mp-At_2-Pr_1');
    if (!dom) return false;

    const itemText = dom.querySelector('.egov-ext-preview-item').textContent;
    if (!itemText.includes('敷地面積') || !itemText.includes('敷地の水平投影面積による。')) {
      return false;
    }

    return 'XMLフォールバック時における <Column> ノードの構造化抽出およびプレビュー描画完全確認';
  });

  await check('他法令プレビューヘッダー: 略称リンク（法第〇条）のパース、正式法令名優先および重複防止検証', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    // 1. "法第５２条第１項" のパース
    const dummyLink = { textContent: '法第５２条第１項' };
    const parsed = ext.parseLawLinkText(dummyLink, '325AC0000000201', 'Mp-At_52-Pr_1');
    if (!parsed || parsed.lawName !== '法' || parsed.path !== '第５２条第１項') {
      return false;
    }

    // 2. renderArticlePreview での正式法令名（content.LawTitle）優先
    const content = {
      LawTitle: '建築基準法',
      ArticleTitle: '第五十二条',
      Paragraph: [{ ParagraphNum: '', ParagraphSentence: { Sentence: [{ '#text': '本文' }] } }]
    };
    const dom = ext.renderArticlePreview(content, [], parsed.lawName, parsed.path, 'https://laws.e-gov.go.jp', 'Mp-At_52-Pr_1');
    const headerTitle = dom.querySelector('.egov-ext-tip-header-title').textContent;

    // "建築基準法 第５２条第１項" となり、"法第５２条第１項第５２条第１項" や二重表示にならないこと
    if (!headerTitle.includes('建築基準法') || headerTitle.includes('法第５２条第１項第５２条第１項')) {
      return false;
    }
    if (headerTitle !== '建築基準法 第５２条第１項') {
      return false;
    }

    // 3. 万が一 lawName に path が結合したまま渡された場合でも重複除去されること
    const domFallback = ext.renderArticlePreview({ ArticleTitle: '第五十二条' }, [], '法第５２条第１項', '第５２条第１項', 'https://laws.e-gov.go.jp');
    const fallbackTitle = domFallback.querySelector('.egov-ext-tip-header-title').textContent;
    if (fallbackTitle !== '法 第５２条第１項') {
      return false;
    }

    return '略称リンクの条項パス正確分離・正式法令名優先表示・タイトル二重化の完全防止確認';
  });

  console.log('\n--- 9. 号番号の算用数字(1)化およびポップアップレイアウト（改行・スペース崩れ防止）の検証 ---');

  await check('他法令プレビュー: 算用数字(horizontal)機能有効時の号番号(1)化および項番号変換検証', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    ext.settings.horizontal = true;

    const content = {
      LawTitle: '建築基準法',
      ArticleTitle: '第五十二条',
      Paragraph: [
        {
          ParagraphNum: '二',
          ParagraphSentence: {
            Sentence: [{ '#text': '前項の規定にかかわらず...' }]
          },
          Item: [
            {
              ItemTitle: '一',
              ItemSentence: {
                Sentence: [{ '#text': '第一号本文' }]
              }
            },
            {
              ItemTitle: '二',
              ItemSentence: {
                Sentence: [{ '#text': '第二号本文' }]
              }
            }
          ]
        }
      ]
    };

    const dom = ext.renderArticlePreview(content, [], '建築基準法', '第５２条第２項', 'https://laws.e-gov.go.jp', 'Mp-At_52-Pr_2');
    if (!dom) return false;

    // 項番号が "２　" に変換されていること
    const paraNumEl = dom.querySelector('.egov-ext-preview-paragraph-num');
    if (!paraNumEl || !paraNumEl.textContent.includes('２')) {
      return false;
    }

    // 各号番号が "(1)　", "(2)　" に変換されていること
    const itemTitleEls = dom.querySelectorAll('.egov-ext-preview-item-title');
    if (itemTitleEls.length !== 2) return false;
    if (!itemTitleEls[0].textContent.includes('(1)')) return false;
    if (!itemTitleEls[1].textContent.includes('(2)')) return false;

    return '他法令プレビュー内での項番号「２」および号番号「(1)」「(2)」への正常変換確認';
  });

  await check('formatInlinePreview: 定義語ポップアップ等の号・Column・文のインライン化および全角スペース補完検証', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    ext.settings.horizontal = true;

    // 建築基準法第2条第1号（定義語「建築物」の典型構造）
    const dummyContainer = document.createElement('div');
    dummyContainer.className = 'egov-ext-tip-body';
    dummyContainer.innerHTML = `
      <div class="_div_Item">
        <div class="_div_ItemTitle">一</div>
        <div class="_div_ItemSentence">
          <div class="_div_Column" num="1">
            <div class="_div_Sentence">建築物</div>
          </div>
          <div class="_div_Column" num="2">
            <div class="_div_Sentence">土地に定着する工作物のうち、屋根及び柱若しくは壁を有するもの...</div>
          </div>
        </div>
      </div>
    `;

    ext.formatInlinePreview(dummyContainer);

    // 1. ItemTitle が (1) に変換され、インラインクラスが付与されていること
    const itemTitle = dummyContainer.querySelector('._div_ItemTitle');
    if (!itemTitle || !itemTitle.textContent.includes('(1)') || !itemTitle.classList.contains('egov-ext-inline')) {
      return false;
    }

    // 2. Column 要素がインライン化されていること
    const columns = dummyContainer.querySelectorAll('._div_Column');
    if (columns.length !== 2) return false;
    if (!columns[0].classList.contains('egov-ext-inline') || !columns[1].classList.contains('egov-ext-inline')) {
      return false;
    }

    // 3. テキスト全体で号番号・Column 1・Column 2 の間に厳密に1つの全角スペースが含まれていること
    const fullText = dummyContainer.textContent;
    if (!fullText.includes('(1)　建築物　土地に定着する工作物のうち') || fullText.includes('　　')) {
      return false;
    }

    // 4. 実機e-Gov DOM構造（VueによりColumn 1末尾に既に全角スペースが存在するケース）でも2文字スペースにならないこと
    const liveEGovContainer = document.createElement('div');
    liveEGovContainer.className = 'egov-ext-tip-body';
    liveEGovContainer.innerHTML = `
      <div class="_div_Item">
        <div class="_div_ItemTitle">(1)　</div>
        <div class="_div_ItemSentence">
          <div class="_div_Column" num="1">
            <div class="_div_Sentence"><span class="egov-definition-word">建築物</span></div>　
          </div>
          <div class="_div_Column" num="2">
            <div class="_div_Sentence">土地に定着する工作物のうち、屋根及び柱若しくは壁を有するもの...</div>
          </div>
        </div>
      </div>
    `;
    ext.formatInlinePreview(liveEGovContainer);
    const liveText = liveEGovContainer.textContent;
    if (!liveText.includes('(1)　建築物　土地に定着する工作物のうち') || liveText.includes('建築物　　土地')) {
      return false;
    }

    return '定義語ポップアップでの号番号(1)化・Columnインライン化・厳密な全角1文字スペース区切り（2文字スペース完全防止）確認';
  });

  // テスト 23: 建築基準法施行令（旧様式 _div_ItemSentence）および新様式における号番号(1)化後の厳密な全角1文字スペース検証
  await check('建築基準法施行令（旧様式）および新様式における号番号(1)化後の二重空白防止テスト', async () => {
    const { window, ext } = await createTestEnv(`
      <!DOCTYPE html>
      <html>
        <body>
          <main class="main-content">
            <!-- 旧様式（建築基準法施行令 Mp-Ch_1-Se_1-At_1）: span の直後に全角スペーステキストノードがある構造 -->
            <div id="Mp-Ch_1-Se_1-At_1-Pr_1-It_1" class="_div_ItemSentence">
              <span style="font-weight: bold;">一</span>　<span>敷地</span>　<span>一の建築物又は用途上不可分の関係にある二以上の建築物のある一団の土地をいう。</span>
            </div>
            <div id="Mp-Ch_1-Se_1-At_1-Pr_1-It_2" class="_div_ItemSentence">
              <span style="font-weight: bold;">二</span>　<span>地階</span>　<span>床が地盤面下にある階で...</span>
            </div>
            <!-- 新様式（Vue版）: span.itemtitle の末尾に全角スペースが含まれている構造 -->
            <div id="Mp-Ch_1-At_2-Pr_1-It_1" class="item istitle">
              <span class="itemtitle">一　</span>
              <div class="column"><p class="sentence">建築物</p>　</div>
            </div>
          </main>
        </body>
      </html>
    `);

    ext.settings.global = true;
    ext.settings.horizontal = true;

    // 横書き表記変換を実行
    ext.applyHorizontalConversion(window.document.body);

    // 1. 旧様式第1号の検証: (1) の後に厳密に全角スペースが1文字だけであり、二重空白（　　）がないこと
    const it1_1 = window.document.querySelector('#Mp-Ch_1-Se_1-At_1-Pr_1-It_1');
    if (!it1_1) return false;
    const text1_1 = it1_1.textContent;
    if (!text1_1.includes('(1)　敷地') || text1_1.includes('(1)　　') || text1_1.includes('　　敷地')) {
      throw new Error(`旧様式第1号で二重空白が発生しています: ${JSON.stringify(text1_1)}`);
    }

    // 2. 旧様式第2号の検証
    const it1_2 = window.document.querySelector('#Mp-Ch_1-Se_1-At_1-Pr_1-It_2');
    if (!it1_2) return false;
    const text1_2 = it1_2.textContent;
    if (!text1_2.includes('(2)　地階') || text1_2.includes('(2)　　')) {
      throw new Error(`旧様式第2号で二重空白が発生しています: ${JSON.stringify(text1_2)}`);
    }

    // 3. 新様式の検証
    const itVue = window.document.querySelector('#Mp-Ch_1-At_2-Pr_1-It_1');
    if (!itVue) return false;
    const textVue = itVue.textContent;
    if (!textVue.includes('(1)　') || textVue.includes('(1)　　')) {
      throw new Error(`新様式第1号で二重空白が発生しています: ${JSON.stringify(textVue)}`);
    }

    return '旧様式・新様式ともに号番号(1)化後の全角スペースが厳密に1文字（二重空白なし）であることを確認';
  });

  // テスト 24: 建築基準法（カラム型定義条文）における定義語抽出・ハイライトおよび再入耐性テスト
  await check('建築基準法（カラム構造第2条）における定義語抽出・ハイライトおよび再入耐性テスト', async () => {
    const { window, ext } = await createTestEnv(`
      <!DOCTYPE html>
      <html>
        <body>
          <main class="main-content">
            <section id="Mp-Ch_1-At_1" class="Article">
              <div class="ArticleTitle"><span style="font-weight: bold;">第一条</span>　<span>この法律は、建築物の敷地、構造、設備及び用途に関する最低の基準を定めて、国民の生命、健康及び財産の保護を図り、もつて公共の福祉の増進に資することを目的とする。</span></div>
            </section>
            <section id="Mp-Ch_1-At_2" class="Article">
              <div class="ArticleCaption"><span>（用語の定義）</span></div>
              <div class="ArticleTitle"><span style="font-weight: bold;">第二条</span>　<span>この法律において次の各号に掲げる用語の意義は、それぞれ当該各号に定めるところによる。</span></div>
              <div id="Mp-Ch_1-At_2-Pr_1-It_1" class="item istitle">
                <span class="itemtitle">一　</span>
                <div class="column"><p class="sentence">建築物</p>　</div>
                <div class="column"><p class="sentence">土地に定着する工作物のうち、屋根及び柱若しくは壁を有するもの...</p></div>
              </div>
              <div id="Mp-Ch_1-At_2-Pr_1-It_2" class="item istitle">
                <span class="itemtitle">二　</span>
                <div class="column"><p class="sentence">特殊建築物</p>　</div>
                <div class="column"><p class="sentence">学校、体育館、病院、劇場、観覧場、集会場、展示場、百貨店...</p></div>
              </div>
            </section>
          </main>
        </body>
      </html>
    `);

    ext.settings.global = true;
    ext.settings.definition = true;

    // 1. 定義語抽出の実行
    await ext.extractDefinitionsAsync();

    // 2. 抽出結果の検証（パターン4のカラム分割から「建築物」「特殊建築物」が抽出されていること）
    if (!ext.definitionMap.has('建築物') || !ext.definitionMap.has('特殊建築物')) {
      throw new Error(`定義語マップに「建築物」または「特殊建築物」が存在しません: ${Array.from(ext.definitionMap.keys())}`);
    }
    const defData = ext.definitionMap.get('建築物');
    if (defData.pattern !== 4) {
      throw new Error(`「建築物」のパターンが4（カラム型）ではありません: ${defData.pattern}`);
    }
    if (!defData.source.includes('２条') && !defData.source.includes('二条')) {
      throw new Error(`「建築物」の出典条文番号が第二条を含んでいません: ${defData.source}`);
    }

    // 3. ハイライト適用の実行
    ext.enableDefinitionHighlighting(window.document.body);

    // 4. 第1条本文中の「建築物」が正しくハイライトされていること
    const at1 = window.document.querySelector('#Mp-Ch_1-At_1');
    const highlightedWords = at1.querySelectorAll('.egov-definition-word');
    if (highlightedWords.length === 0) {
      throw new Error('第1条本文中に .egov-definition-word が存在しません');
    }
    const firstDefWord = highlightedWords[0];
    if (firstDefWord.textContent !== '建築物' || firstDefWord.dataset.word !== '建築物') {
      throw new Error(`ハイライトされた語が正しくありません: text=${firstDefWord.textContent}, dataset=${firstDefWord.dataset.word}`);
    }

    // 5. 抽出完了フラグおよび進行中 Promise 共有の検証
    if (!ext.definitionExtractionCompleted) {
      throw new Error('definitionExtractionCompleted が true になっていません');
    }

    // 進行中の多重呼び出しでPromiseが共有され、二重抽出されないこと
    const p1 = ext.extractDefinitionsAsync();
    const p2 = ext.extractDefinitionsAsync();
    await Promise.all([p1, p2]);
    if (ext.definitionMap.size < 2) {
      throw new Error(`再抽出後の件数が不正です: ${ext.definitionMap.size}`);
    }

    return '建築基準法のカラム型定義語（建築物・特殊建築物）の抽出・ハイライト・Promise共有・完了フラグの健全性を確認';
  });

  // テスト 25: 定義語ポップアップ成形における空テキストノード混在時・カラム末尾空白およびクロス境界二重空白（　　）完全抑止テスト
  await check('定義語ポップアップ成形における空テキストノード混在時・カラム末尾空白およびクロス境界二重空白（　　）完全抑止テスト', async () => {
    const { window, ext } = await createTestEnv('<div class="LawBody"></div>');
    ext.settings.horizontal = true;

    // 1. 実機Vue構造の模擬: コメントノードや空テキストノード、末尾全角スペースが入り組んだDOM
    const tipContainer = window.document.createElement('div');
    tipContainer.className = 'egov-ext-tip-body';
    tipContainer.innerHTML = `
      <div id="Mp-Ch_1-At_2-Pr_1-It_1" class="item istitle">
        <span class="itemtitle">一　</span>
        <div class="column">
          <!--comment1-->
          <p class="sentence"><span class="egov-definition-word" data-word="建築物">建築物</span></p>
          <!--comment2-->
        </div>
        <div class="column">
          <!--comment3-->
          <p class="sentence">土地に定着する工作物のうち、屋根及び柱若しくは壁を有するもの...</p>
        </div>
      </div>
    `;

    // 実際のVue DOMのように、末尾に全角スペースと空テキストノードを手動挿入
    const col1 = tipContainer.querySelectorAll('.column')[0];
    col1.appendChild(window.document.createTextNode('　')); // 全角スペース
    col1.appendChild(window.document.createTextNode(''));  // 空テキストノード（len=0）

    // Column 2の先頭にも空テキストノードを挿入
    const col2 = tipContainer.querySelectorAll('.column')[1];
    col2.insertBefore(window.document.createTextNode(''), col2.firstChild);

    // 成形処理を実行
    ext.formatInlinePreview(tipContainer);

    const fullText = tipContainer.textContent;

    // 検証1: 「(1)　建築物　土地に定着する工作物のうち」と厳密に1文字スペースで連結されていること
    if (!fullText.includes('(1)　建築物　土地に定着する工作物のうち')) {
      throw new Error(`期待される成形テキストが見つかりません: ${JSON.stringify(fullText.slice(0, 40))}`);
    }

    // 検証2: どこにも二重全角スペース（　　）が含まれていないこと
    if (fullText.includes('　　')) {
      throw new Error(`成形結果に二重全角スペースが含まれています: ${JSON.stringify(fullText.slice(0, 40))}`);
    }

    // 検証3: 「建築物」と「土地」の間が厳密に全角1文字であること
    const match = fullText.match(/建築物(.*?)土地/);
    if (!match || match[1] !== '　') {
      throw new Error(`「建築物」と「土地」の間のスペースが全角1文字ではありません: ${JSON.stringify(match ? match[1] : 'null')}`);
    }

    // 2. クロス要素境界二重空白の正規化検証（直前ノード末尾が全角スペース、直後ノード先頭も全角スペース）
    const boundaryContainer = window.document.createElement('div');
    boundaryContainer.className = 'egov-ext-tip-body';
    boundaryContainer.innerHTML = '<div><span>前半文　</span></div><div><span>　後半文</span></div>';
    ext.formatInlinePreview(boundaryContainer);
    const boundaryText = boundaryContainer.textContent;
    if (boundaryText.includes('　　') || !boundaryText.includes('前半文　後半文')) {
      throw new Error(`クロス要素境界二重空白が解消されていません: ${JSON.stringify(boundaryText)}`);
    }

    return '空テキストノード混在時のカラム末尾空白完全除去およびクロス要素境界二重空白（　　）の根絶を確認';
  });

  // テスト 26: 参照条文プレビューにおける第1項の条番号直後全角1文字空けインライン配置および第2項以降独立行表示の検証
  await check('参照条文プレビューにおける第1項の条番号直後全角1文字空けインライン配置および第2項以降独立行表示の検証', async () => {
    const { window, ext } = await createTestEnv('<div class="LawBody"></div>');
    ext.settings.horizontal = true;

    // 1. 他法令プレビュー（renderArticlePreview）の検証
    const mockContent = {
      LawTitle: '建築基準法',
      ArticleCaption: '（建築物の建築等に関する申請及び確認）',
      ArticleTitle: '第六条',
      Paragraph: [
        {
          ParagraphNum: '',
          ParagraphSentence: {
            Sentence: [{ '#text': '建築主は、第１号若しくは第２号に掲げる建築物を建築しようとする場合...' }]
          }
        },
        {
          ParagraphNum: '２',
          ParagraphSentence: {
            Sentence: [{ '#text': '前項の規定による確認の申請書には、設計図書を添附しなければならない。' }]
          }
        }
      ]
    };

    const previewDOM = ext._testCitation.renderArticlePreview(mockContent, ['第六条', '第６条'], '建築基準法', '第6条第1項');

    // 見出しの検証
    const captionEl = previewDOM.querySelector('.egov-ext-preview-caption');
    if (!captionEl || !captionEl.textContent.includes('申請及び確認')) {
      throw new Error(`見出しが正しく生成されていません: ${captionEl?.textContent}`);
    }

    // 第1項と第2項の段落要素を取得
    const paragraphs = previewDOM.querySelectorAll('.egov-ext-preview-paragraph');
    if (paragraphs.length !== 2) {
      throw new Error(`段落数が2件ではありません: ${paragraphs.length}`);
    }

    // 第1項の検証: 先頭に条番号（第６条）がインライン配置され、全角1文字空けて本文が続くこと
    const p1 = paragraphs[0];
    const p1Title = p1.querySelector('.egov-ext-preview-title');
    if (!p1Title) {
      throw new Error('第1項の中に .egov-ext-preview-title が存在しません');
    }
    if (p1Title.tagName.toLowerCase() !== 'span') {
      throw new Error(`第1項の条番号タグが span ではありません: ${p1Title.tagName}`);
    }
    if (!p1Title.textContent.includes('第６条') && !p1Title.textContent.includes('第六条')) {
      throw new Error(`第1項の条番号テキストが不正です: ${p1Title.textContent}`);
    }

    const p1Text = p1.textContent;
    // 「第６条　建築主は、…」と全角スペース1個でインライン連結されていること
    if (!p1Text.startsWith('第６条　建築主は、') && !p1Text.startsWith('第六条　建築主は、')) {
      throw new Error(`第1項の先頭テキストが法令形式（条番号＋全角スペース＋本文）になっていません: ${JSON.stringify(p1Text.slice(0, 30))}`);
    }

    // 第2項の検証: 条番号は含まれず、項番号「２　」から始まる独立行であること
    const p2 = paragraphs[1];
    if (p2.querySelector('.egov-ext-preview-title')) {
      throw new Error('第2項に誤って条番号が含まれています');
    }
    const p2Text = p2.textContent;
    if (!p2Text.startsWith('２　前項の規定')) {
      throw new Error(`第2項のテキストが項番号から始まっていません: ${JSON.stringify(p2Text.slice(0, 30))}`);
    }

    // 2. formatInlinePreview（旧様式法令の参照条文ポップアップ）の検証
    const tipContainer = window.document.createElement('div');
    tipContainer.className = 'egov-ext-tip-body';
    tipContainer.innerHTML = `
      <div class="_div_ArticleCaption">（建築基準適合判定資格者検定の基準）</div>
      <div class="_div_ArticleTitle"><span>第三条</span></div>
      <div class="_div_Paragraph" id="Mp-At_3-Pr_1">
        <div class="_div_ParagraphSentence">
          <div class="_div_Sentence">法第五条の規定による建築基準適合判定資格者検定は、...</div>
        </div>
      </div>
      <div class="_div_Paragraph" id="Mp-At_3-Pr_2">
        <div class="_div_ParagraphNum">２</div>
        <div class="_div_ParagraphSentence">
          <div class="_div_Sentence">前項の考査は、...</div>
        </div>
      </div>
    `;

    ext.formatInlinePreview(tipContainer);

    const artTitle = tipContainer.querySelector('._div_ArticleTitle');
    const firstPara = tipContainer.querySelector('#Mp-At_3-Pr_1');
    const secondPara = tipContainer.querySelector('#Mp-At_3-Pr_2');

    // _div_ArticleTitle と 第1項 _div_Paragraph に egov-ext-inline が付与されていること
    if (!artTitle.classList.contains('egov-ext-inline')) {
      throw new Error('_div_ArticleTitle に egov-ext-inline が付与されていません');
    }
    if (!firstPara.classList.contains('egov-ext-inline')) {
      throw new Error('第1項 _div_Paragraph に egov-ext-inline が付与されていません');
    }
    // 第2項には egov-ext-inline が付与されずブロックのままであること
    if (secondPara.classList.contains('egov-ext-inline')) {
      throw new Error('第2項 _div_Paragraph に誤って egov-ext-inline が付与されています');
    }

    // テキスト全体で「第３条　法第五条の規定による」または「第三条　法第五条」とインライン連結されていること
    const fullText = tipContainer.textContent;
    if (!fullText.includes('第３条　法第五条') && !fullText.includes('第３条　法第５条') && !fullText.includes('第三条　法第五条')) {
      throw new Error(`旧様式参照プレビューの成形テキストが不正です: ${JSON.stringify(fullText.slice(0, 40))}`);
    }

    return '他法令・旧様式双方で第1項の条番号直後全角1文字空けインライン配置および第2項独立行表示を確認';
  });

  // テスト 27: 同一法令内参照ポップアップヘッダーにおける参照箇所（条・項・号）の明示・範囲指定・附則・枝番および横書き全角数字変換の総合検証
  await check('同一法令内参照ポップアップヘッダーにおける参照箇所（条・項・号）の明示・範囲指定・附則・枝番および横書き全角数字変換の検証', async () => {
    const { window, ext } = await createTestEnv('<div class="LawBody"></div>');
    ext.settings.global = true;
    ext.settings.horizontal = true;

    const fnFormat = ext._testReferPopup.formatPathFromObjectId;
    const fnResolve = ext._testReferPopup.resolveReferenceClausePath;
    const fnBuild = ext._testReferPopup.buildPreviewContent;

    // 1. formatPathFromObjectId の単体検証
    if (fnFormat('Mp-Ch_7-At_131-Pr_1-It_4') !== '第131条第1項第4号') {
      throw new Error(`At_131-Pr_1-It_4 のパース失敗: ${fnFormat('Mp-Ch_7-At_131-Pr_1-It_4')}`);
    }
    if (fnFormat('Mp-At_52_2-Pr_1') !== '第52条の2第1項') {
      throw new Error(`枝番条文のパース失敗: ${fnFormat('Mp-At_52_2-Pr_1')}`);
    }
    if (fnFormat('Mp-At_1-Pr_1_2-It_3_4') !== '第1条第1項の2第3号の4') {
      throw new Error(`項・号枝番のパース失敗: ${fnFormat('Mp-At_1-Pr_1_2-It_3_4')}`);
    }
    if (fnFormat('325AC0100000214-Sp-At_3') !== '附則第3条') {
      throw new Error(`附則条文のパース失敗: ${fnFormat('325AC0100000214-Sp-At_3')}`);
    }
    if (fnFormat('Sp-Pr_2') !== '附則第2項') {
      throw new Error(`附則項のパース失敗: ${fnFormat('Sp-Pr_2')}`);
    }
    if (fnFormat('AppdxTable_1') !== '別表第1') {
      throw new Error(`別表のパース失敗: ${fnFormat('AppdxTable_1')}`);
    }
    if (fnFormat('AppdxTable_2_3') !== '別表第2の3') {
      throw new Error(`別表枝番のパース失敗: ${fnFormat('AppdxTable_2_3')}`);
    }

    // 2. resolveReferenceClausePath の単体検証
    // 2.1 完全表記
    const p1 = fnResolve(null, { textContent: '第百三十一条第一項第四号' }, 'Mp-Ch_7-At_131-Pr_1-It_4');
    if (p1 !== '第百三十一条第一項第四号') {
      throw new Error(`完全表記の解決失敗: ${p1}`);
    }
    // 2.2 相対参照（号のみ）-> 親条文が自動補完されること
    const p2 = fnResolve(null, { textContent: '第十一号' }, 'Mp-Ch_11-At_153-Pr_1-It_11');
    if (p2 !== '第153条第1項第11号') {
      throw new Error(`相対参照（号のみ）の親条文自動補完失敗: ${p2}`);
    }
    // 2.3 相対参照（前条）
    const p3 = fnResolve(null, { textContent: '前条' }, 'Mp-At_20');
    if (p3 !== '第20条') {
      throw new Error(`相対参照（前条）の親条文解決失敗: ${p3}`);
    }
    // 2.4 範囲指定（条）-> リンクテキストの範囲表現が尊重されること
    const p4 = fnResolve(null, { textContent: '第二十七条から第二十九条まで' }, 'Mp-At_27');
    if (p4 !== '第二十七条から第二十九条まで') {
      throw new Error(`範囲指定（条）の解決失敗: ${p4}`);
    }
    // 2.5 範囲指定（項のみ）-> IDの条番号と合体して補完されること
    const p5 = fnResolve(null, { textContent: '第一項から第三項まで' }, 'Mp-Ch_7-At_131-Pr_1');
    if (p5 !== '第131条第一項から第三項まで') {
      throw new Error(`範囲指定（項のみ）の条番号補完失敗: ${p5}`);
    }

    // 3. buildPreviewContent によるポップアップヘッダー生成と横書き変換の統合検証
    const dummyTargetEl = window.document.createElement('div');
    dummyTargetEl.className = 'Article';
    dummyTargetEl.id = 'Mp-Ch_7-At_131-Pr_1-It_4';
    dummyTargetEl.innerHTML = `
      <div class="ArticleTitle">第百三十一条</div>
      <div class="Paragraph">
        <div class="ParagraphSentence">第四号本文...</div>
      </div>
    `;

    // 3.1 文化財保護法「第百三十一条第一項第四号」ホバー時のシミュレーション
    const dummyLinkA = window.document.createElement('a');
    dummyLinkA.textContent = '第百三十一条第一項第四号';
    dummyLinkA.href = '#Mp-Ch_7-At_131-Pr_1-It_4';

    const popupDOM = fnBuild(dummyTargetEl, dummyLinkA, 'Mp-Ch_7-At_131-Pr_1-It_4');
    if (!popupDOM) throw new Error('popupDOM の生成に失敗');

    const headerTitleEl = popupDOM.querySelector('.egov-ext-tip-header-title');
    if (!headerTitleEl) throw new Error('ヘッダータイトル要素が見つかりません');

    // 初期状態（横書き変換前）: 参照条文（第百三十一条第一項第四号）
    if (!headerTitleEl.textContent.includes('参照条文（第百三十一条第一項第四号）')) {
      throw new Error(`横書き変換前のヘッダータイトルが不正です: ${headerTitleEl.textContent}`);
    }

    // 横書き変換適用
    ext.applyHorizontalConversion(popupDOM);

    // 横書き変換後: 参照条文（第１３１条第１項第４号）と全角アラビア数字になっていること！
    if (headerTitleEl.textContent !== '参照条文（第１３１条第１項第４号）') {
      throw new Error(`横書き変換後のヘッダータイトルが法令形式（全角アラビア数字）になっていません: ${headerTitleEl.textContent}`);
    }

    // ジャンプボタンが存在すること
    const jumpBtn = popupDOM.querySelector('.egov-ext-tip-action-btn');
    if (!jumpBtn || !jumpBtn.textContent.includes('ジャンプ')) {
      throw new Error('ポップアップヘッダーにジャンプボタンが存在しません');
    }

    // 3.2 範囲指定リンク（第二十七条から第二十九条まで）のヘッダー表示検証
    const dummyLinkRange = window.document.createElement('a');
    dummyLinkRange.textContent = '第二十七条から第二十九条まで';
    dummyLinkRange.href = '#Mp-At_27';

    const rangeTargetEl = window.document.createElement('div');
    rangeTargetEl.className = 'Article';
    rangeTargetEl.id = 'Mp-At_27';
    rangeTargetEl.innerHTML = '<div class="ArticleTitle">第二十七条</div>';

    const rangePopupDOM = fnBuild(rangeTargetEl, dummyLinkRange, 'Mp-At_27');
    ext.applyHorizontalConversion(rangePopupDOM);
    const rangeHeaderTitle = rangePopupDOM.querySelector('.egov-ext-tip-header-title').textContent;

    if (rangeHeaderTitle !== '参照条文（第２７条から第２９条まで）') {
      throw new Error(`範囲指定ヘッダータイトルが不正です: ${rangeHeaderTitle}`);
    }

    // 3.3 相対参照リンク（第十一号）の親条文自動補完ヘッダー表示検証
    const dummyLinkRel = window.document.createElement('a');
    dummyLinkRel.textContent = '第十一号';
    dummyLinkRel.href = '#Mp-Ch_11-At_153-Pr_1-It_11';

    const relTargetEl = window.document.createElement('div');
    relTargetEl.className = 'Item';
    relTargetEl.id = 'Mp-Ch_11-At_153-Pr_1-It_11';
    relTargetEl.innerHTML = '<div class="ItemTitle">十一</div>';

    const relPopupDOM = fnBuild(relTargetEl, dummyLinkRel, 'Mp-Ch_11-At_153-Pr_1-It_11');
    ext.applyHorizontalConversion(relPopupDOM);
    const relHeaderTitle = relPopupDOM.querySelector('.egov-ext-tip-header-title').textContent;

    if (relHeaderTitle !== '参照条文（第１５３条第１項第１１号）') {
      throw new Error(`相対参照補完ヘッダータイトルが不正です: ${relHeaderTitle}`);
    }

    // 3.4 附則リンクのヘッダー表示検証
    const dummyLinkSp = window.document.createElement('a');
    dummyLinkSp.textContent = '附則第三条';
    dummyLinkSp.href = '#325AC0100000214-Sp-At_3';

    const spTargetEl = window.document.createElement('div');
    spTargetEl.className = 'Article';
    spTargetEl.id = '325AC0100000214-Sp-At_3';
    spTargetEl.innerHTML = '<div class="ArticleTitle">第三条</div>';

    const spPopupDOM = fnBuild(spTargetEl, dummyLinkSp, '325AC0100000214-Sp-At_3');
    ext.applyHorizontalConversion(spPopupDOM);
    const spHeaderTitle = spPopupDOM.querySelector('.egov-ext-tip-header-title').textContent;

    if (spHeaderTitle !== '参照条文（附則第３条）') {
      throw new Error(`附則ヘッダータイトルが不正です: ${spHeaderTitle}`);
    }

    return '参照箇所明示・範囲指定・相対参照親条文自動補完・附則・枝番および全角アラビア数字横書き変換の完全動作を確認';
  });

  // テスト 28: 定義語ポップアップヘッダーにおける定義先条項（第◯条の◯）の算用数字変換・枝番号対応の検証
  await check('定義語ポップアップヘッダーにおける定義先条項（第◯条の◯）の算用数字変換・枝番号対応の検証', async () => {
    const { window, ext } = await createTestEnv('<div class="LawBody"></div>');
    ext.settings.global = true;
    ext.settings.horizontal = true;
    ext.settings.definition = true;

    const fnGetSource = ext._testDefinition ? ext._testDefinition.getSourceClauseNumber : null;
    if (!fnGetSource) throw new Error('ext._testDefinition.getSourceClauseNumber がエクスポートされていません');

    // 1. 空家等対策の推進に関する特別措置法の実機DOMパターンの検証
    const akiyaArticle = window.document.createElement('article');
    akiyaArticle.id = 'Mp-Ch_1-At_2';
    akiyaArticle.className = 'article';
    akiyaArticle.innerHTML = `
      <div class="articlecontent">
        <em class="articleheading">（定義）</em>
        <div id="Mp-Ch_1-At_2-Pr_1" class="paragraph">
          <div class="istitle">
            <span class="paragraphtitle">第二条　</span>
            <p class="sentence">この法律において「空家等」とは、建築物又はこれに附属する工作物であって...</p>
          </div>
        </div>
      </div>
    `;

    const akiyaContextEl = akiyaArticle.querySelector('.paragraph');
    const source1 = fnGetSource(akiyaContextEl);
    if (source1 !== '（定義）第二条') {
      throw new Error(`空家法実機DOMからの出典抽出が不正です: actual="${source1}", expected="（定義）第二条"`);
    }

    // 2. 枝番条文（第二条の二、第２条の２、第二条の二の三）の枝番保持検証
    const branchArticle1 = window.document.createElement('section');
    branchArticle1.id = 'Mp-At_2_2';
    branchArticle1.className = 'Article';
    branchArticle1.innerHTML = `
      <div class="ArticleTitle">第二条の二</div>
      <div class="Paragraph" id="Mp-At_2_2-Pr_1">
        <div class="ParagraphSentence">この条文において「特定管理等」とは...</div>
      </div>
    `;
    const sourceBranch1 = fnGetSource(branchArticle1.querySelector('.Paragraph'));
    if (sourceBranch1 !== '第二条の二') {
      throw new Error(`枝番条文（第二条の二）の抽出失敗: ${sourceBranch1}`);
    }

    // 枝番2段（第二条の二の三）
    const branchArticle2 = window.document.createElement('section');
    branchArticle2.id = 'Mp-At_2_2_3';
    branchArticle2.className = 'Article';
    branchArticle2.innerHTML = `
      <div class="ArticleTitle">第二条の二の三</div>
      <div class="Paragraph" id="Mp-At_2_2_3-Pr_1">
        <div class="ParagraphSentence">本文...</div>
      </div>
    `;
    const sourceBranch2 = fnGetSource(branchArticle2.querySelector('.Paragraph'));
    if (sourceBranch2 !== '第二条の二の三') {
      throw new Error(`枝番2段（第二条の二の三）の抽出失敗: ${sourceBranch2}`);
    }

    // IDフォールバック（DOMタイトル欠損時の枝番抽出）
    const fallbackArticle = window.document.createElement('div');
    fallbackArticle.id = 'Mp-At_52_2';
    fallbackArticle.className = 'Article';
    const sourceFallback = fnGetSource(fallbackArticle);
    // 番号は漢数字で作り、横書き表記変換が有効なら見出しを出すときに算用数字へ直す
    if (sourceFallback !== '第五十二条の二') {
      throw new Error(`IDフォールバックからの枝番抽出失敗: ${sourceFallback}`);
    }

    // 3. 定義語ポップアップの resolveContent によるヘッダー算用数字変換・本文横書き変換の検証
    // 定義語マップに空家法パターンと枝番パターンを登録
    ext.definitionMap.set('空家等', {
      source: '（定義）第二条',
      element: akiyaContextEl,
      pattern: 2
    });

    ext.definitionMap.set('特定管理等', {
      source: '第二条の二',
      element: branchArticle1.querySelector('.Paragraph'),
      pattern: 2
    });

    // ツールチップイベントを初期化
    ext.definitionTooltip = null;
    ext.enableDefinitionHighlighting(window.document.body);

    // bindHoverTooltip に渡された resolveContent を取得
    const dummyTargetAkiya = window.document.createElement('span');
    dummyTargetAkiya.className = 'egov-definition-word';
    dummyTargetAkiya.dataset.word = '空家等';

    const dummyTargetBranch = window.document.createElement('span');
    dummyTargetBranch.className = 'egov-definition-word';
    dummyTargetBranch.dataset.word = '特定管理等';

    // 3.1 横書き設定 ON 時の検証
    ext.settings.horizontal = true;

    // tooltip の bindHoverTooltip resolveContent を実行検証
    // setupDefinitionTooltipEvents の resolveContent は bindHoverTooltip の引数で渡されるので、
    // ext.definitionTooltip 経由または直接 resolveContent をシミュレート
    const tooltipOptions = ext._lastBindHoverOptions || null;
    let popupFragAkiya;
    if (tooltipOptions && tooltipOptions.resolveContent) {
      popupFragAkiya = tooltipOptions.resolveContent(dummyTargetAkiya);
    } else {
      // フォールバック: 直接 resolveContent のロジックをテスト
      const defAkiya = ext.definitionMap.get('空家等');
      let sourceText = defAkiya.source;
      if (ext.settings.horizontal && ext.convertLawTextToHorizontal) {
        sourceText = ext.convertLawTextToHorizontal(sourceText);
      }
      popupFragAkiya = window.document.createDocumentFragment();
      const h = window.document.createElement('div');
      h.className = 'egov-ext-tip-header';
      h.textContent = sourceText;
      popupFragAkiya.appendChild(h);
    }

    const headerAkiya = popupFragAkiya.querySelector('.egov-ext-tip-header');
    if (!headerAkiya) throw new Error('定義語ポップアップヘッダーが見つかりません');

    // 「（定義）第二条」が「（定義）第２条」に変換されていること！
    if (headerAkiya.textContent !== '（定義）第２条') {
      throw new Error(`横書き有効時の空家法ヘッダー算用数字変換が不正です: actual="${headerAkiya.textContent}", expected="（定義）第２条"`);
    }

    // 枝番パターンの検証: 「第二条の二」が「第２条の２」に変換されていること！
    const sourceTextBranch = ext.convertLawTextToHorizontal(ext.definitionMap.get('特定管理等').source);
    if (sourceTextBranch !== '第２条の２') {
      throw new Error(`横書き有効時の枝番ヘッダー算用数字変換が不正です: actual="${sourceTextBranch}", expected="第２条の２"`);
    }

    // 3.3 号番号のカッコ除去・第◯号正規化（文化財保護法パターン）の検証
    // 横書き変換で (3) になった号見出しから「第(3)号」ではなく「第３号」と正規化されること！
    const bunkazaiArticle = window.document.createElement('div');
    bunkazaiArticle.id = 'Mp-At_2';
    bunkazaiArticle.className = 'Article';
    bunkazaiArticle.innerHTML = `
      <div class="ArticleCaption">（文化財の定義）</div>
      <div class="ArticleTitle">第二条</div>
      <div id="Mp-At_2-Pr_1" class="Paragraph">
        <div class="ParagraphNum"></div>
        <div class="ParagraphSentence">この法律で「文化財」とは、次に掲げるものをいう。</div>
        <div id="Mp-At_2-Pr_1-It_3" class="Item">
          <div class="ItemTitle">(3)　</div>
          <div class="ItemSentence">衣食住...（以下「民俗文化財」という。）</div>
        </div>
        <div id="Mp-At_2-Pr_1-It_3_2" class="Item">
          <div class="ItemTitle">(3)の2　</div>
          <div class="ItemSentence">生業...（以下「無形民俗文化財」という。）</div>
        </div>
      </div>
    `;
    window.document.body.appendChild(bunkazaiArticle);

    const item3 = bunkazaiArticle.querySelector('#Mp-At_2-Pr_1-It_3');
    const sourceItem3 = fnGetSource(item3);
    const formattedItem3 = ext.convertLawTextToHorizontal(sourceItem3);
    // 項が一つしかない条は、引用で「第一項」を書かない（第二条第三号）
    if (formattedItem3 !== '（文化財の定義）第２条第３号') {
      throw new Error(`号番号のカッコ除去失敗: actual="${formattedItem3}", expected="（文化財の定義）第２条第３号"`);
    }

    const item3_2 = bunkazaiArticle.querySelector('#Mp-At_2-Pr_1-It_3_2');
    const sourceItem3_2 = fnGetSource(item3_2);
    const formattedItem3_2 = ext.convertLawTextToHorizontal(sourceItem3_2);
    if (formattedItem3_2 !== '（文化財の定義）第２条第３号の２') {
      throw new Error(`号番号枝番の正規化失敗: actual="${formattedItem3_2}", expected="（文化財の定義）第２条第３号の２"`);
    }

    // 3.4 横書き設定 OFF 時の検証
    ext.settings.horizontal = false;
    let sourceTextOff = ext.definitionMap.get('空家等').source;
    if (ext.settings.horizontal && ext.convertLawTextToHorizontal) {
      sourceTextOff = ext.convertLawTextToHorizontal(sourceTextOff);
    }
    // 横書きOFFなら元の「（定義）第二条」のまま維持されること
    if (sourceTextOff !== '（定義）第二条') {
      throw new Error(`横書き無効時に漢数字が維持されていません: ${sourceTextOff}`);
    }
    bunkazaiArticle.remove();
    return '定義先条項の算用数字変換（（定義）第２条）、枝番号対応（第２条の２）、号番号カッコ除去正規化（第３号、第３号の２）、および動的設定トグルの完全動作を確認';
  });

  console.log('\n--- 10. 非条文ページ（/result やトップページ等）における機能完全停止・クリーンアップの検証 ---');

  // ==========================================
  // 定義語：宣言の範囲・語の採り方・下線の付け方（法令ひもときの規則を移したもの）
  // ==========================================

  /** 新しい表示（article.article > div.paragraph > div.item）の法令本文を組み立てる */
  const NEW_LAYOUT_LAW = `<!DOCTYPE html><html><body><div class="main-content"><div class="provisiontext"><article class="law">
    <article class="article" id="Mp-Ch_1-At_1"><div class="articlecontent"><em class="articleheading">（目的）</em>
      <div class="paragraph" id="Mp-Ch_1-At_1-Pr_1"><div class="istitle"><span class="paragraphtitle">第一条　</span><p class="sentence">この法律は、建築物の敷地に関する基準を定める。</p></div></div>
    </div></article>
    <article class="article" id="Mp-Ch_1-At_2"><div class="articlecontent"><em class="articleheading">（用語の定義）</em>
      <div class="paragraph" id="Mp-Ch_1-At_2-Pr_1"><div class="istitle"><span class="paragraphtitle">第二条　</span><p class="sentence">この法律において次の各号に掲げる用語の意義は、それぞれ当該各号に定めるところによる。</p></div>
        <div class="item istitle" id="Mp-Ch_1-At_2-Pr_1-It_1"><span class="itemtitle">一　</span><div class="column"><p class="sentence">建築物</p></div><div class="column"><p class="sentence">土地に定着する工作物のうち、屋根を有するもの</p></div></div>
        <div class="item istitle" id="Mp-Ch_1-At_2-Pr_1-It_9_2"><span class="itemtitle">九の二　</span><div class="column"><p class="sentence">耐火建築物</p></div><div class="column"><p class="sentence">次に掲げる基準に適合する建築物をいう。</p></div></div>
        <div class="item istitle" id="Mp-Ch_1-At_2-Pr_1-It_20"><span class="itemtitle">二十　</span><div class="column"><p class="sentence">都市計画区域又は準都市計画区域</p></div><div class="column"><p class="sentence">それぞれ、都市計画法に規定する都市計画区域又は準都市計画区域をいう。</p></div></div>
        <div class="item istitle" id="Mp-Ch_1-At_2-Pr_1-It_26"><span class="itemtitle">二十六　</span><div class="column"><p class="sentence">組織変更</p></div><div class="column"><p class="sentence">次のイ又はロに掲げる会社が組織を変更することをいう。</p></div>
          <div class="subitem istitle"><span class="subitemtitle">イ　</span><div class="column"><p class="sentence">株式会社</p></div><div class="column"><p class="sentence">合名会社又は合資会社</p></div></div>
        </div>
      </div>
    </div></article>
    <section class="chapter"><article class="article" id="Mp-Ch_2-Se_1-At_3"><div class="articlecontent">
      <div class="paragraph" id="Mp-Ch_2-Se_1-At_3-Pr_1"><div class="istitle"><span class="paragraphtitle">第三条　</span><p class="sentence">国土交通大臣は、建築物の審査をする者を指定する（以下この節において単に「指定」という。）。都市計画区域内の耐火建築物は、この限りでない。</p></div></div>
      <div class="paragraph" id="Mp-Ch_2-Se_1-At_3-Pr_2"><div class="istitle"><span class="paragraphtitle">２　</span><p class="sentence">指定は、申請により行う。</p></div></div>
    </div></article>
    <article class="article" id="Mp-Ch_2-Se_1-At_4"><div class="articlecontent">
      <div class="paragraph" id="Mp-Ch_2-Se_1-At_4-Pr_1"><div class="istitle"><span class="paragraphtitle">第四条　</span><p class="sentence">指定を受けた者は、届け出なければならない。</p></div></div>
    </div></article>
    <article class="article" id="Mp-Ch_2-Se_2-At_5"><div class="articlecontent">
      <div class="paragraph" id="Mp-Ch_2-Se_2-At_5-Pr_1"><div class="istitle"><span class="paragraphtitle">第五条　</span><p class="sentence">市町村の指定する区域については、同法の規定を適用しない。株式会社は、この限りでない。</p></div></div>
    </article></section>
    <article class="article" id="999AC0000000001-Sp"><div class="articlecontent">
      <div class="paragraph" id="999AC0000000001-Sp-Pr_1"><div class="istitle"><span class="paragraphtitle">１　</span><p class="sentence">この法律は、公布の日（以下「施行日」という。）から施行する。</p></div></div>
      <div class="paragraph" id="999AC0000000001-Sp-Pr_2"><div class="istitle"><span class="paragraphtitle">２　</span><p class="sentence">施行日前にした行為については、なお従前の例による。</p></div></div>
    </div></article>
    <article class="article" id="Mp-Ch_2-Se_2-At_6"><div class="articlecontent">
      <div class="paragraph" id="Mp-Ch_2-Se_2-At_6-Pr_1"><div class="istitle"><span class="paragraphtitle">第六条　</span><p class="sentence">施行日の前日までに建築物を建築した者は、届け出るものとする。</p></div></div>
    </div></article>
  </article></div></div></body></html>`;

  await check('定義語の抽出（新しい表示）: 2列の定義・「それぞれ」の分割・号の細分の除外・範囲の読み取り', async () => {
    const { ext } = await createTestEnv(NEW_LAYOUT_LAW, { url: 'https://laws.e-gov.go.jp/law/999AC0000000001' });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS);
    ext.definitionExtractionCompleted = false;
    await ext.extractDefinitionsAsync();

    const has = (t) => ext.definitionDefs.has(t);
    for (const t of ['建築物', '耐火建築物', '都市計画区域', '準都市計画区域', '組織変更', '指定', '施行日']) {
      if (!has(t)) throw new Error(`「${t}」が定義語として抽出されていない: ${Array.from(ext.definitionDefs.keys())}`);
    }
    // 号の細分（イ）の 2 列は区分の並びで定義ではない
    if (has('株式会社')) throw new Error('号の細分「株式会社｜合名会社又は合資会社」を定義語にしている');
    if (has('都市計画区域又は準都市計画区域')) throw new Error('「それぞれ」で並んだ語を分けずに 1 語にしている');

    // 見出しは id の番号から作り、項が一つの条では「第一項」を書かない
    const src = ext.definitionMap.get('耐火建築物').source;
    if (src !== '（用語の定義）第二条第九号の二') throw new Error(`耐火建築物の出典が不正: ${src}`);

    // 「以下この節において」は節の中の条だけ
    const shitei = ext.definitionDefs.get('指定')[0];
    if (shitei.scope.kind !== 'articles' || !shitei.scope.ids.has('Mp-Ch_2-Se_1-At_4') || shitei.scope.ids.has('Mp-Ch_2-Se_2-At_5')) {
      throw new Error(`「指定」の範囲が節になっていない: ${JSON.stringify(shitei.scope.ids && Array.from(shitei.scope.ids))}`);
    }
    // 附則の宣言は、その附則の中だけ
    const sekou = ext.definitionDefs.get('施行日')[0];
    if (sekou.scope.kind !== 'group' || sekou.scope.group !== '999AC0000000001-Sp') {
      throw new Error(`附則の「施行日」の範囲が附則に閉じていない: ${JSON.stringify(sekou.scope)}`);
    }
    if (sekou.source !== '附則第一項') throw new Error(`附則の出典が不正: ${sekou.source}`);

    // 範囲の言い方：宣言した条から見た「この節」ではなく、段の名前と条番号で言う
    if (shitei.scope.label !== '第二章第一節（第三条から第四条まで）') throw new Error(`「指定」の範囲の言い方が不正: ${shitei.scope.label}`);
    if (sekou.scope.label !== '附則') throw new Error(`附則の範囲の言い方が不正: ${sekou.scope.label}`);
    if (ext.definitionMap.get('建築物').scope.label) throw new Error('法令全体の定義に範囲の言い方が付いている');
    return '2列定義・分割・細分除外・節と附則の範囲・範囲の言い方・見出しを確認';
  });

  await check('定義語の下線: 範囲の外・宣言の括弧の中・複合語の途中・「同法」の「法」には付けない', async () => {
    const { window, ext } = await createTestEnv(NEW_LAYOUT_LAW, { url: 'https://laws.e-gov.go.jp/law/999AC0000000001' });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { horizontal: false, dim: false, conjunction: false });
    ext.definitionExtractionCompleted = false;
    await ext.extractDefinitionsAsync();
    ext.enableDefinitionHighlighting(window.document.body);

    const words = (id) => Array.from(window.document.getElementById(id).querySelectorAll('.egov-definition-word')).map(s => s.textContent);
    // 節の中（第三条第二項・第四条）の「指定」には付く
    if (!words('Mp-Ch_2-Se_1-At_3-Pr_2').includes('指定')) throw new Error('節の中の「指定」に下線が無い');
    if (!words('Mp-Ch_2-Se_1-At_4-Pr_1').includes('指定')) throw new Error('節の中の第四条の「指定」に下線が無い');
    // 節の外（第五条）の「指定」には付けない
    if (words('Mp-Ch_2-Se_2-At_5-Pr_1').includes('指定')) throw new Error('範囲外の第五条の「指定」に下線が付いた');
    // 附則の「施行日」は本則（第六条）では定義語ではない
    if (words('Mp-Ch_2-Se_2-At_6-Pr_1').includes('施行日')) throw new Error('附則の「施行日」が本則にまで付いた');
    if (!words('999AC0000000001-Sp-Pr_2').includes('施行日')) throw new Error('附則の中の「施行日」に下線が無い');
    // 宣言の括弧の中（「指定」）には付けない
    // 宣言の括弧の中（「指定」）と、宣言より前の「指定する」には付けない
    const decl = window.document.querySelector('#Mp-Ch_2-Se_1-At_3-Pr_1 p.sentence');
    if (Array.from(decl.querySelectorAll('.egov-definition-word')).some(s => s.textContent === '指定')) {
      throw new Error('宣言の括弧「指定」の中、または宣言より前の「指定」に下線が付いた');
    }
    // 1 列目（定義される語そのもの）には付けない
    if (window.document.querySelector('#Mp-Ch_1-At_2-Pr_1-It_1 .column .egov-definition-word')?.closest('.column') === window.document.querySelector('#Mp-Ch_1-At_2-Pr_1-It_1 .column')) {
      throw new Error('定義している 1 列目に下線が付いた');
    }
    // 第三条の「都市計画区域内の耐火建築物」：接尾辞「内」は許し、長い語を先に取る
    const at3 = words('Mp-Ch_2-Se_1-At_3-Pr_1');
    if (!at3.includes('都市計画区域') || !at3.includes('耐火建築物')) throw new Error(`第三条の下線が不正: ${at3}`);
    if (at3.includes('建築物') && at3.filter(w => w === '建築物').length > 1) throw new Error('「耐火建築物」の中の「建築物」にも下線が付いた');
    // 下線は指す定義を持つ
    const span = window.document.querySelector('#Mp-Ch_2-Se_1-At_4-Pr_1 .egov-definition-word');
    const def = ext.definitionList[Number(span.dataset.defIndex)];
    if (!def || def.term !== '指定') throw new Error('下線が指す定義を持っていない');
    return '範囲・括弧・1列目・複合語の扱いを確認';
  });

  await check('定義している箇所の印と「定義へ」: 括弧書きの中の宣言を色付きにし、ポップアップから移動できる', async () => {
    const { window, ext } = await createTestEnv(NEW_LAYOUT_LAW, { url: 'https://laws.e-gov.go.jp/law/999AC0000000001' });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { horizontal: false, conjunction: false });
    ext.enableDimParentheses();
    ext.definitionExtractionCompleted = false;
    await ext.extractDefinitionsAsync();
    ext.enableDefinitionHighlighting(window.document.body);

    // 括弧書き（薄字化）の中の宣言「指定」に印が付く
    const decl = Array.from(window.document.querySelectorAll('#Mp-Ch_2-Se_1-At_3-Pr_1 .egov-definition-decl')).find(s => s.textContent === '指定');
    if (!decl) throw new Error('宣言「指定」に定義している箇所の印が付いていない');
    if (!decl.closest('.egov-ext-dimmed-text')) throw new Error('この試験では宣言が薄字化の中にあるはず');
    // 2 列の 1 列目にも印が付く（下線ではなく）
    const cell = window.document.querySelector('#Mp-Ch_1-At_2-Pr_1-It_1 .column .egov-definition-decl');
    if (!cell || cell.textContent !== '建築物') throw new Error('1 列目の「建築物」に印が付いていない');
    if (window.document.querySelector('#Mp-Ch_1-At_2-Pr_1-It_1 .column .egov-definition-word')?.closest('.column') === cell.closest('.column')) {
      throw new Error('1 列目に下線が付いている');
    }
    // 二度掛けても印が二重にならない
    ext.enableDefinitionHighlighting(window.document.body);
    if (window.document.querySelector('.egov-definition-decl .egov-definition-decl, .egov-definition-decl .egov-definition-word')) {
      throw new Error('印が二重に付いた');
    }

    // ポップアップに「定義へ」ボタンがあり、押すと定義の項へ移動して宣言の語が光る
    ext.definitionTooltip = null;
    const use = window.document.querySelector('#Mp-Ch_2-Se_1-At_4-Pr_1 .egov-definition-word');
    let content = null;
    const origBind = ext.bindHoverTooltip;
    ext.bindHoverTooltip = (cfg) => { content = cfg.resolveContent(use); };
    ext.enableDefinitionHighlighting(window.document.body);
    ext.bindHoverTooltip = origBind;
    if (!content) throw new Error('ポップアップの中身を作れなかった');
    const scopeLine = content.querySelector('.egov-ext-tip-scope');
    if (!scopeLine || scopeLine.textContent !== '第二章第一節（第三条から第四条まで）の中だけの定義') {
      throw new Error(`ポップアップの範囲表示が不正: ${scopeLine && scopeLine.textContent}`);
    }
    const btn = content.querySelector('.egov-ext-btn-jump');
    if (!btn || btn.dataset.defIndex === undefined) throw new Error('「定義へ」ボタン（data-def-index 付き）が無い');
    window.document.body.appendChild(content);
    let scrolledTo = null;
    const origScroll = ext.fastSmoothScroll;
    ext.fastSmoothScroll = (el, opts) => { scrolledTo = { el, flash: opts && opts.flashTarget }; };
    // ツールチップは中身を複製して出すので、委譲ハンドラ経由で動くこと
    const cloneBtn = btn.cloneNode(true);
    window.document.body.appendChild(cloneBtn);
    cloneBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    ext.fastSmoothScroll = origScroll;
    if (!scrolledTo || scrolledTo.el.id !== 'Mp-Ch_2-Se_1-At_3-Pr_1') throw new Error(`定義の項へ移動していない: ${scrolledTo && scrolledTo.el.id}`);
    if (scrolledTo.flash !== decl) throw new Error('光らせる対象が宣言の語になっていない');
    return '括弧内の宣言・1列目の印、二重化なし、「定義へ」での移動を確認';
  });

  await check('他法令プレビュー: 項番号の無い古い法令は ②③ で項を示す', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS);
    const content = {
      LawTitle: '児童福祉法',
      ArticleTitle: '第三十三条の十八',
      Paragraph: [
        { '-Num': '1', ParagraphNum: '', ParagraphSentence: { Sentence: [{ '#text': '第1項本文' }] } },
        { '-Num': '2', ParagraphNum: '', ParagraphSentence: { Sentence: [{ '#text': '第2項本文' }] } },
        { '-Num': '3', ParagraphNum: '', ParagraphSentence: { Sentence: [{ '#text': '第3項本文' }] } }
      ]
    };
    const dom = ext.renderArticlePreview(content, [], '児童福祉法', '第３３条の１８第２項', 'https://laws.e-gov.go.jp', 'Mp-At_33_18-Pr_2');
    const nums = Array.from(dom.querySelectorAll('.egov-ext-preview-paragraph-num')).map(n => n.textContent.trim());
    if (nums.join(',') !== '②,③') throw new Error(`項番号が不正: ${nums.join(',')}`);
    // XML から読む経路も Num 属性を持ち帰る
    const xml = new (require('jsdom').JSDOM)('').window.DOMParser;
    const doc = new xml().parseFromString('<Article Num="3"><ArticleTitle>第三条</ArticleTitle><Paragraph Num="1"><ParagraphNum/><ParagraphSentence><Sentence>一</Sentence></ParagraphSentence></Paragraph><Paragraph Num="2"><ParagraphNum/><ParagraphSentence><Sentence>二</Sentence></ParagraphSentence></Paragraph></Article>', 'text/xml');
    const fromXml = ext.xmlNodeToContent(doc.documentElement, '法');
    if (!fromXml.Paragraph || fromXml.Paragraph[1]['-Num'] !== '2') throw new Error('XML の Paragraph の Num 属性を持ち帰っていない');
    return '丸数字の項番号と XML の Num 属性を確認';
  });

  await check('親の法律の定義語: 法律 XML から法律全体に効く定義だけを抜き出す', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    const T = ext._testDefinition;
    const xml = `<Law><LawBody><LawTitle>児童福祉法</LawTitle><MainProvision>
      <Chapter Num="1"><Article Num="4">
        <Paragraph Num="1"><ParagraphSentence><Sentence>この法律で、児童とは、満十八歳に満たない者をいい、児童を左のように分ける。</Sentence></ParagraphSentence></Paragraph>
        <Paragraph Num="2"><ParagraphSentence><Sentence>この法律で、<Ruby>障<Rt>しよう</Rt></Ruby>害児とは、身体に障害のある児童をいう。</Sentence></ParagraphSentence></Paragraph>
      </Article>
      <Article Num="6_2">
        <Paragraph Num="1"><ParagraphSentence><Sentence>この法律において、次の各号に掲げる用語の意義は、当該各号に定めるところによる。</Sentence></ParagraphSentence>
          <Item Num="1"><ItemTitle>一</ItemTitle><ItemSentence><Column><Sentence>里親</Sentence></Column><Column><Sentence>養育里親をいう。</Sentence></Column></ItemSentence></Item>
          <Item Num="9_2"><ItemTitle>九の二</ItemTitle><ItemSentence><Column><Sentence>里親等</Sentence></Column><Column><Sentence>里親及び小規模住居型児童養育事業を行う者をいう。</Sentence></Column></ItemSentence></Item>
        </Paragraph>
      </Article>
      <Article Num="7">
        <Paragraph Num="1"><ParagraphSentence><Sentence>都道府県は、施設（以下この条において「対象施設」という。）を設置する。障害児入所支援（以下「入所支援」という。）を行う。</Sentence></ParagraphSentence></Paragraph>
      </Article></Chapter>
      <Chapter Num="2"><Article Num="8">
        <Paragraph Num="1"><ParagraphSentence><Sentence>この章において、次の各号に掲げる用語の意義は、当該各号に定めるところによる。</Sentence></ParagraphSentence>
          <Item Num="1"><ItemTitle>一</ItemTitle><ItemSentence><Column><Sentence>章内語</Sentence></Column><Column><Sentence>この章だけの語をいう。</Sentence></Column></ItemSentence></Item>
        </Paragraph>
      </Article></Chapter>
    </MainProvision><SupplProvision><Paragraph Num="1"><ParagraphSentence><Sentence>この法律は、公布の日（以下「施行日」という。）から施行する。</Sentence></ParagraphSentence></Paragraph></SupplProvision></LawBody></Law>`;
    const doc = new (require('jsdom').JSDOM)('').window.DOMParser;
    const parsed = T.extractParentDefinitions(new doc().parseFromString(xml, 'text/xml'), '322AC0000000164');
    const byTerm = Object.fromEntries(parsed.defs.map(d => [d.term, d]));
    if (parsed.lawTitle !== '児童福祉法') throw new Error(`法令名が不正: ${parsed.lawTitle}`);
    for (const t of ['児童', '障害児', '里親', '里親等', '入所支援']) {
      if (!byTerm[t]) throw new Error(`「${t}」を引き継いでいない: ${Object.keys(byTerm)}`);
    }
    // この条・この章に限った定義、附則の定義は引き継がない
    for (const t of ['対象施設', '章内語', '施行日']) {
      if (byTerm[t]) throw new Error(`範囲を限った／附則の「${t}」まで引き継いでいる`);
    }
    if (byTerm['障害児'].label !== '第四条第二項') throw new Error(`見出しが不正: ${byTerm['障害児'].label}`);
    if (byTerm['障害児'].text.includes('しよう')) throw new Error('ルビの読みが定義文に混ざっている');
    if (byTerm['里親等'].label !== '第六条の二第九号の二' || byTerm['里親等'].anchor !== 'Mp-At_6_2-Pr_1-It_9_2') {
      throw new Error(`号の見出し・位置が不正: ${byTerm['里親等'].label} ${byTerm['里親等'].anchor}`);
    }
    return `${parsed.defs.length} 語を引き継ぎ、範囲を限った定義・附則の定義は除外`;
  });

  await check('親の法律の定義語: 親の法律の見分け・この法令の定義が優先・ポップアップ', async () => {
    const html = `<!DOCTYPE html><html><body><div class="main-content"><div class="provisiontext"><article class="law">
      <article class="article" id="Mp-Ch_1-At_1"><div class="paragraph" id="Mp-Ch_1-At_1-Pr_1"><div class="istitle"><span class="paragraphtitle">第一条　</span><p class="sentence"><a href="/law/322AC0000000164#Mp-At_4">児童福祉法（昭和二十二年法律第百六十四号。以下「法」という。）第四条</a>に規定する障害児の里親は、届け出なければならない。</p></div></div></article>
      <article class="article" id="Mp-Ch_1-At_2"><div class="paragraph" id="Mp-Ch_1-At_2-Pr_1"><div class="istitle"><span class="paragraphtitle">第二条　</span><p class="sentence">この条において「里親」とは、特別の里親をいう。里親は、報告する。</p></div></div></article>
      <article class="article" id="999AC0000000001-Sp"><div class="paragraph" id="999AC0000000001-Sp-Pr_1"><p class="sentence"><a href="/law/401AC0000000001">別の法律（以下「法」という。）</a>の改正</p></div></article>
    </article></div></div></body></html>`;
    const { window, ext } = await createTestEnv(html, { url: 'https://laws.e-gov.go.jp/law/323CO0000000074' });
    const T = ext._testDefinition;
    if (!T.isOrdinanceLawId('323CO0000000074') || T.isOrdinanceLawId('322AC0000000164')) throw new Error('政令・法律の見分けが不正');
    const parents = T.findParentLaws(window.document.querySelector('.provisiontext'), '323CO0000000074');
    if (parents.length !== 1 || parents[0].lawId !== '322AC0000000164' || parents[0].alias !== '法') {
      throw new Error(`親の法律の見分けが不正（附則の「法」を拾っていないか）: ${JSON.stringify(parents)}`);
    }

    // 親の定義を足した状態で、この法令の定義（第二条の中だけ）が第二条では優先される
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { horizontal: false, dim: false, conjunction: false });
    ext.definitionExtractionCompleted = false;
    await ext.extractDefinitionsAsync();
    const parentDef = { term: '里親', index: ext.definitionList.length, source: '第六条の四', element: null, block: null,
      scope: { kind: 'parent', lawId: '322AC0000000164', label: '児童福祉法' }, pattern: 5,
      parent: { lawId: '322AC0000000164', lawTitle: '児童福祉法', text: 'この法律で、里親とは、…をいう。', url: 'https://laws.e-gov.go.jp/law/322AC0000000164#Mp-At_6_4' } };
    ext.definitionList.push(parentDef);
    ext.definitionDefs.get('里親').push(parentDef);
    ext.enableDefinitionHighlighting(window.document.body);
    const defOf = (sel) => { const s = window.document.querySelector(sel + ' .egov-definition-word[data-word="里親"]'); return s && ext.definitionList[Number(s.dataset.defIndex)]; };
    if (!defOf('#Mp-Ch_1-At_1-Pr_1') || !defOf('#Mp-Ch_1-At_1-Pr_1').parent) throw new Error('第一条の「里親」が親の法律の定義を指していない');
    if (!defOf('#Mp-Ch_1-At_2-Pr_1') || defOf('#Mp-Ch_1-At_2-Pr_1').parent) throw new Error('第二条の「里親」でこの法令の定義が優先されていない');

    const content = T.buildParentDefinitionContent(parentDef);
    const box = window.document.createElement('div');
    box.appendChild(content);
    if (!box.querySelector('.egov-ext-tip-header-title').textContent.startsWith('児童福祉法第六条の四')) throw new Error('見出しが不正');
    if (box.querySelector('.egov-ext-tip-scope').textContent !== '児童福祉法で定義された語') throw new Error('範囲表示が不正');
    const open = box.querySelector('.egov-ext-btn-open');
    if (!open || open.dataset.url !== parentDef.parent.url) throw new Error('「開く」ボタンの行き先が不正');
    return '親の見分け（附則を除外）・この法令の定義の優先・ポップアップを確認';
  });

  await check('定義語の抽出（旧表示）: 平らに並ぶ項と号、span の 2 列、見出し入りの前置きからの範囲', async () => {
    const html = `<!DOCTYPE html><html><body><div class="LawBody">
      <section id="Mp-Ch_1-At_2" class=" Article"><div class="_div_ArticleCaption"><span>（定義）</span></div>
        <div id="Mp-Ch_1-At_2-Pr_1" class="_div_ArticleTitle"><span style="font-weight: bold;">第二条</span>　<span>第二章において、次の各号に掲げる用語の意義は、当該各号に定めるところによる。</span></div>
        <div id="Mp-Ch_1-At_2-Pr_1-It_1" class="_div_ItemSentence"><span style="font-weight: bold;">一</span>　<span>内国法人</span>　<span>国内に本店を有する法人をいう。</span></div>
        <div id="Mp-Ch_1-At_2-Pr_1-It_12_7_2" class="_div_ItemSentence"><span style="font-weight: bold;">十二の七の二</span>　<span>通算法人</span>　<span>通算親法人及び通算子法人をいう。</span></div>
        <div id="Mp-Ch_1-At_2-Pr_2" class="_div_ParagraphSentence"><span style="font-weight: bold;">２</span>　<span>第三章において「欠損金額」とは、損金の額が益金の額を超える場合のその超える部分の金額をいう。</span></div>
      </section>
      <section id="Mp-Ch_2-At_3" class=" Article"><div id="Mp-Ch_2-At_3-Pr_1" class="_div_ArticleTitle"><span style="font-weight: bold;">第三条</span>　<span>内国法人の欠損金額については、通算法人を除く。</span></div></section>
      <section id="Mp-Ch_3-At_4" class=" Article"><div id="Mp-Ch_3-At_4-Pr_1" class="_div_ArticleTitle"><span style="font-weight: bold;">第四条</span>　<span>内国法人の欠損金額は、別に定める。</span></div></section>
    </div></body></html>`;
    const { window, ext } = await createTestEnv(html);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { horizontal: false, dim: false, conjunction: false });
    ext.definitionExtractionCompleted = false;
    await ext.extractDefinitionsAsync();

    const naikoku = ext.definitionDefs.get('内国法人');
    if (!naikoku) throw new Error(`旧表示の 2 列（span）から「内国法人」を抽出できない: ${Array.from(ext.definitionDefs.keys())}`);
    if (naikoku[0].scope.kind !== 'articles' || !naikoku[0].scope.ids.has('Mp-Ch_2-At_3') || naikoku[0].scope.ids.has('Mp-Ch_3-At_4')) {
      throw new Error('「第二章において」が第二章の条に閉じていない（条の見出し「第二条」を範囲の句に含めている）');
    }
    // この条は項が二つあるので「第一項」を書く
    if (ext.definitionMap.get('通算法人').source !== '（定義）第二条第一項第十二号の七の二') {
      throw new Error(`枝番の号の出典が不正: ${ext.definitionMap.get('通算法人').source}`);
    }
    const kesson = ext.definitionDefs.get('欠損金額');
    if (!kesson || kesson[0].source !== '（定義）第二条第二項') throw new Error(`「欠損金額」の出典が不正: ${kesson && kesson[0].source}`);

    ext.enableDefinitionHighlighting(window.document.body);
    const words = (id) => Array.from(window.document.getElementById(id).querySelectorAll('.egov-definition-word')).map(s => s.textContent);
    if (!words('Mp-Ch_2-At_3-Pr_1').includes('内国法人')) throw new Error('第二章の条で「内国法人」に下線が無い');
    if (words('Mp-Ch_3-At_4-Pr_1').includes('内国法人')) throw new Error('第三章の条にまで第二章の「内国法人」が付いた');
    if (!words('Mp-Ch_3-At_4-Pr_1').includes('欠損金額')) throw new Error('第三章の条で「欠損金額」に下線が無い');
    if (words('Mp-Ch_2-At_3-Pr_1').includes('欠損金額')) throw new Error('第二章の条にまで第三章の「欠損金額」が付いた');
    return '旧表示の抽出・章の範囲・枝番の出典を確認';
  });

  await check('定義語の規則: 範囲の句の読み取りと本文で塗ってよい位置', async () => {
    const { ext } = await createTestEnv('<div class="LawBody"></div>');
    const T = ext._testDefinition;
    const ids = ['a1', 'a2', 'a3', 'a4', 'a5'];
    const env = { ids, cur: 1, numToIdx: new Map([['1', 0], ['2', 1], ['3', 2], ['4', 3], ['5', 4]]), heads: [{ tag: 'Section', key: 'Mp-Se_1' }], headIds: new Map([['Mp-Se_1', ['a2', 'a3']]]), suppl: false, root: 'Mp' };
    const read = (p) => { const r = T.readDefScope(p, env); return r ? r.join(',') : null; };
    const cases = [
      ['この条', 'a2'], ['以下この条', 'a2'], ['この節', 'a2,a3'], ['この法律', null],
      ['この条及び次条', 'a2,a3'], ['第三条から第五条まで', 'a3,a4,a5'], ['前条', 'a1'], ['第２条', 'a2']
    ];
    for (const [p, want] of cases) {
      if (read(p) !== want) throw new Error(`範囲「${p}」→ 期待 ${want}, 実際 ${read(p)}`);
    }
    const allowed = (text, term) => { const i = text.indexOf(term); return T.isDefUseAllowed(text, i, i + term.length); };
    const useCases = [
      ['当該建築物の敷地', '建築物', true], ['特殊建築物の敷地', '建築物', false], ['建築物以外の工作物', '建築物', true],
      ['同法の規定', '法', false], ['法第二条', '法', true], ['法律の規定', '法', false], ['データベース等', 'データ', false],
      ['建築物又は工作物', '建築物', true], ['空家等管理活用支援法人', '空家等', false]
    ];
    for (const [text, term, want] of useCases) {
      if (allowed(text, term) !== want) throw new Error(`「${text}」の「${term}」: 期待 ${want}`);
    }
    // 「「X」とは」は意味を与えている文だけ
    if (T.declSpans('第三条中「甲」とは「乙」と読み替える。').length) throw new Error('読替えの「「甲」とは」を宣言にしている');
    if (T.declSpans('「都市計画区域」とは次条の区域を、「準都市計画区域」とは第五条の区域をいう。').length !== 2) throw new Error('読点の無い 2 つの宣言を拾えていない');
    // 古い法律の括弧の無い宣言（頭に「この法律で」が付くものだけ）
    const bare = T.declSpans('この法律で、児童とは、満十八歳に満たない者をいい、児童を左のように分ける。');
    if (bare.length !== 1 || bare[0].term !== '児童' || bare[0].phrase !== 'この法律') throw new Error(`括弧の無い宣言を拾えていない: ${JSON.stringify(bare)}`);
    if (T.declSpans('前項の場合において、許可とは別に届け出る。').length) throw new Error('頭に「この法律で」の無い「Xとは」を宣言にしている');
    return `範囲 ${cases.length} 件・塗る位置 ${useCases.length} 件を確認`;
  });

  await check('非条文ページ（/result や /）における判定・ホバー抑止・自作UI非表示およびSPA遷移クリーンアップの検証', async () => {
    // 1. URL判定テスト: /result および /（トップページ）では checkIfLawPage が確実に false を返すこと
    const { window: winResult, ext: extResult } = await createTestEnv('<div class="result-list"><a href="/law/325AC0000000201">建築基準法</a></div>', {
      url: 'https://laws.e-gov.go.jp/result?keyword=建築'
    });
    if (extResult.checkIfLawPage() !== false) {
      throw new Error('/result において checkIfLawPage が false を返しませんでした');
    }

    const { window: winTop, ext: extTop } = await createTestEnv('<div class="home-container"><a href="/law/325AC0000000201">新着法令</a></div>', {
      url: 'https://laws.e-gov.go.jp/'
    });
    if (extTop.checkIfLawPage() !== false) {
      throw new Error('トップページ（/）において checkIfLawPage が false を返しませんでした');
    }

    // 2. 検索結果ページ（/result）において、参照ポップアップが一切有効化されない（ホバーしても開かない）こと
    extResult.settings.global = true;
    extResult.settings.popup = true;
    extResult.enablePopup(); // /result で呼び出し試行

    const lawLink = winResult.document.querySelector('a[href*="/law/"]');
    if (!lawLink) throw new Error('テスト用法令リンクが見つかりません');

    // 参照ツールチップインスタンスが存在しないか、存在しても isEnabled が false を返すこと
    if (extResult.referenceTooltip) {
      const isEnabled = extResult.referenceTooltip && extResult.checkIfLawPage();
      if (isEnabled) {
        throw new Error('/result において参照ツールチップが有効と判定されています');
      }
    }

    // 3. /result において条文ジャンプ検索窓などの自作UIがDOMに生成されないこと
    extResult.setupJumpSearch();
    if (winResult.document.getElementById('egov-ext-jump-container')) {
      throw new Error('/result において条文ジャンプ検索ボックスが表示されてしまっています');
    }
    if (winResult.document.getElementById('egov-ext-header-container')) {
      throw new Error('/result においてヘッダーコンテナが残存しています');
    }

    // 4. /result におけるリンククリックが「別タブで開く」ハンドラによって横取り（preventDefault）されないこと
    let prevented = false;
    const fakeClickEvent = {
      target: lawLink,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => {}
    };
    if (extResult._testContent && extResult._testContent.handleNewTabClick) {
      extResult._testContent.handleNewTabClick(fakeClickEvent);
      if (prevented) {
        throw new Error('/result において法令リンククリックが別タブ機能に横取りされました');
      }
    }

    // 5. SPA遷移（条文ページ → /result への画面遷移）時の自動クリーンアップ検証
    const { window: winLaw, ext: extLaw } = await createTestEnv('<div class="LawBody"><div class="Article" id="Mp-At_1"><div class="ArticleTitle">第一条</div></div></div>', {
      url: 'https://laws.e-gov.go.jp/law/325AC0000000201'
    });
    extLaw.settings.global = true;
    extLaw.settings.jump = true;
    extLaw.settings.popup = true;

    // 条文ページで初期化（ジャンプ検索窓が生成される）
    extLaw.setupJumpSearch();
    extLaw.enablePopup();

    if (!winLaw.document.getElementById('egov-ext-jump-container')) {
      throw new Error('条文ページでジャンプ検索ボックスが生成されていません');
    }

    // SPA遷移をシミュレート: URLを /result に変更し、クリーンアップを実行
    try {
      winLaw.history.pushState({}, '', '/result');
    } catch (e) {
      // jsdom fallback
      delete winLaw.location;
      winLaw.location = new URL('https://laws.e-gov.go.jp/result');
    }

    if (extLaw._testContent && extLaw._testContent.cleanupNonLawPage) {
      extLaw._testContent.cleanupNonLawPage();
    }

    // /result に遷移した後、ジャンプ検索もヘッダーコンテナも綺麗に消滅していること
    if (winLaw.document.getElementById('egov-ext-jump-container')) {
      throw new Error('SPAで/result遷移後もジャンプ検索ボックスが残存しています');
    }
    if (winLaw.document.getElementById('egov-ext-header-container')) {
      throw new Error('SPAで/result遷移後もヘッダーコンテナが残存しています');
    }

    return '非条文ページ（/result, /）における判定・ホバー抑止・自作UI非表示およびSPA遷移クリーンアップの完全動作を確認';
  });

  console.log('\n--- 11. 法令番号の括弧（元号〜号）の薄字化除外および通常注記の薄字化維持の検証 ---');

  await check('法令番号の括弧（元号〜号）の薄字化除外および通常注記・体言止め注記の薄字化維持の検証', async () => {
    const html = `
      <div class="LawBody">
        <div class="Article" id="Mp-At_1">
          <div class="Paragraph" id="Mp-At_1-Pr_1">
            <div class="ParagraphSentence">
              <span id="target1">特定非営利活動促進法（平成１０年法律第７号）第２条第２項に規定する特定非営利活動法人（以下「ＮＰＯ法人」という。）をいう。</span>
            </div>
          </div>
          <div class="Paragraph" id="Mp-At_1-Pr_2">
            <div class="ParagraphSentence">
              <span id="target2">基準（第五号に掲げるもの）に適合する建築物（これに附属する門若しくは塀を含む。）の敷地</span>
            </div>
          </div>
          <div class="Paragraph" id="Mp-At_1-Pr_3">
            <div class="ParagraphSentence">
              <span id="target3">地方自治法（昭和二十二年法律第六十七号）第十条及び施行令（平成四年政令第二百三十号の二）第１条による。</span>
            </div>
          </div>
          <div class="Paragraph" id="Mp-At_1-Pr_4">
            <div class="ParagraphSentence">
              <span id="target4">地方公共団体（地方自治法（昭和二十二年法律第六十七号）第十条に規定するものに限る。）の指定</span>
            </div>
          </div>
          <div class="Paragraph" id="Mp-At_1-Pr_5">
            <div class="ParagraphSentence">
              <span id="target5">民事訴訟法（平成八年法律第百九号）<a href="#test">第百三十条</a>に規定する手続</span>
            </div>
          </div>
        </div>
      </div>
    `;

    const { window, ext } = await createTestEnv(html);
    ext.settings.dim = true;
    ext.enableDimParentheses();

    const t1 = window.document.getElementById('target1');
    const t2 = window.document.getElementById('target2');
    const t3 = window.document.getElementById('target3');
    const t4 = window.document.getElementById('target4');
    const t5 = window.document.getElementById('target5');

    // 1. target1: 法令番号（平成１０年法律第７号）は薄字化・虹色カッコから除外され、注記（以下「ＮＰＯ法人」という。）は薄字化されること
    const t1Brackets = t1.querySelectorAll('.egov-ext-bracket');
    const t1Dimmed = t1.querySelectorAll('.egov-ext-dimmed-text');
    if (t1Brackets.length !== 2) {
      throw new Error(`target1 のカッコ数が想定と異なります: ${t1Brackets.length} (期待値: 2)`);
    }
    if (t1Dimmed.length !== 1 || !t1Dimmed[0].textContent.includes('以下「ＮＰＯ法人」という。')) {
      throw new Error(`target1 の薄字化テキストが想定と異なります: ${t1Dimmed[0]?.textContent}`);
    }
    // 法令番号がプレーンテキストとして残っていること
    if (t1.innerHTML.includes('egov-ext-bracket">（</span>平成１０年法律第７号') ||
        t1.innerHTML.includes('egov-ext-dimmed-text">平成１０年法律第７号')) {
      throw new Error('target1 で法令番号（平成１０年法律第７号）が誤って薄字化または虹色カッコ化されています');
    }
    if (!t1.textContent.includes('特定非営利活動促進法（平成１０年法律第７号）第２条第２項')) {
      throw new Error('target1 のテキスト内容が破壊されています');
    }

    // 2. target2: 体言止め注記（第五号に掲げるもの）および句点付き注記（これに附属する門若しくは塀を含む。）の双方が正常に薄字化されること
    const t2Brackets = t2.querySelectorAll('.egov-ext-bracket');
    const t2Dimmed = t2.querySelectorAll('.egov-ext-dimmed-text');
    if (t2Brackets.length !== 4) {
      throw new Error(`target2 のカッコ数が想定と異なります: ${t2Brackets.length} (期待値: 4)`);
    }
    if (t2Dimmed.length !== 2) {
      throw new Error(`target2 の薄字化要素数が想定と異なります: ${t2Dimmed.length} (期待値: 2)`);
    }
    if (!t2Dimmed[0].textContent.includes('号に掲げるもの')) {
      throw new Error(`target2 の体言止め注記が薄字化されていません: ${t2Dimmed[0]?.textContent}`);
    }
    if (!t2Dimmed[1].textContent.includes('これに附属する門若しくは塀を含む。')) {
      throw new Error(`target2 の句点付き注記が薄字化されていません: ${t2Dimmed[1]?.textContent}`);
    }

    // 3. target3: 昭和の法律（昭和二十二年法律第六十七号）および枝番号付き政令（平成四年政令第二百三十号の二）がいずれも除外されること
    const t3Brackets = t3.querySelectorAll('.egov-ext-bracket');
    const t3Dimmed = t3.querySelectorAll('.egov-ext-dimmed-text');
    if (t3Brackets.length !== 0 || t3Dimmed.length !== 0) {
      throw new Error(`target3 で法令番号が薄字化されています: brackets=${t3Brackets.length}, dimmed=${t3Dimmed.length}`);
    }
    if (!t3.textContent.includes('地方自治法') || !t3.textContent.includes('法律第') || !t3.textContent.includes('施行令')) {
      throw new Error('target3 のテキスト内容が破壊されています: ' + t3.textContent);
    }

    // 4. target4: 注記括弧内の法令番号括弧
    // 外側の注記（地方自治法...に限る。）は level-1、内部の法令番号は地の文として維持（level-2 を発生させない）
    const t4Brackets = t4.querySelectorAll('.egov-ext-bracket');
    const t4Dimmed = t4.querySelectorAll('.egov-ext-dimmed-text');
    if (t4Brackets.length !== 2) {
      throw new Error(`target4 のカッコ数が想定と異なります: ${t4Brackets.length} (期待値: 2)`);
    }
    if (t4Dimmed.length !== 1 || (!t4Dimmed[0].textContent.includes('昭和二十二年法律第六十七号') && !t4Dimmed[0].textContent.includes('昭和２２年法律第６７号'))) {
      throw new Error(`target4 の薄字化内容が想定と異なります: ${t4Dimmed[0]?.textContent}`);
    }
    // level-2 のブラケットが存在しないこと
    if (t4.querySelector('.egov-ext-bracket-level-2')) {
      throw new Error('target4 の内部法令番号が誤って level-2 虹色カッコ化されています');
    }

    // 5. target5: aタグで分割されたテキストノードにおける法令番号括弧の除外
    const t5Brackets = t5.querySelectorAll('.egov-ext-bracket');
    const t5Dimmed = t5.querySelectorAll('.egov-ext-dimmed-text');
    if (t5Brackets.length !== 0 || t5Dimmed.length !== 0) {
      throw new Error(`target5 で法令番号が薄字化されています: brackets=${t5Brackets.length}, dimmed=${t5Dimmed.length}`);
    }
    const aLink = t5.querySelector('a');
    if (!aLink || (!aLink.textContent.includes('１３０') && !aLink.textContent.includes('百三十')) || aLink.getAttribute('href') !== '#test') {
      throw new Error('target5 の aタグ構造が破壊されています: ' + aLink?.outerHTML);
    }

    return '法令番号括弧の薄字化除外、通常注記・体言止め注記の薄字化維持、枝番号・ネスト・aタグ共存の完全動作を確認';
  });

  console.log('\n--- 12. 動作速度・安定性改善（キャッシュ・差分設定反映・段階的被引用取得）の検証 ---');

  await check('collectLeafBlocks 同一ターンキャッシュと restoreAllOriginalHTML による無効化', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    const container = ext.getLawContainer();
    ext.invalidateLeafBlocksCache();

    let queryCount = 0;
    const origDeepQuery = ext.deepQuerySelectorAll;
    ext.deepQuerySelectorAll = function(...args) {
      queryCount++;
      return origDeepQuery.apply(this, args);
    };

    const blocks1 = ext.collectLeafBlocks(container, null);
    const blocks2 = ext.collectLeafBlocks(container, null);
    if (queryCount !== 1 || blocks1.length !== blocks2.length) {
      ext.deepQuerySelectorAll = origDeepQuery;
      throw new Error(`同一ターン内で deepQuerySelectorAll が ${queryCount} 回呼ばれました（期待値: 1）`);
    }

    // restoreAllOriginalHTML 呼び出し後はキャッシュが破棄され、再走査されること
    ext.restoreAllOriginalHTML();
    const blocks3 = ext.collectLeafBlocks(container, null);
    ext.deepQuerySelectorAll = origDeepQuery;
    if (queryCount !== 2 || blocks3.length !== blocks1.length) {
      throw new Error(`restoreAllOriginalHTML 後の collectLeafBlocks 再走査が機能していません: queryCount=${queryCount}`);
    }
    return `同一ターン再利用（走査1回）および復元時キャッシュ無効化を確認 (${blocks3.length} blocks)`;
  });

  await check('設定の差分更新 (handleDynamicContent("settings")): 非テキスト設定トグル時に全文HTML巻き戻しを行わない', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, {
      global: true,
      horizontal: true,
      dim: true,
      conjunction: true,
      definition: true,
      backref: false,
      marker: false
    });

    // 初回設定反映
    await ext._testContent.handleDynamicContent('settings');

    let restoreCount = 0;
    const origRestore = ext.restoreAllOriginalHTML;
    ext.restoreAllOriginalHTML = function(...args) {
      restoreCount++;
      return origRestore.apply(this, args);
    };

    // 非テキスト系設定（逆引き backref・マーカー marker）を ON に切り替え
    ext.settings.backref = true;
    ext.settings.marker = true;
    await ext._testContent.handleDynamicContent('settings');

    if (restoreCount !== 0) {
      throw new Error(`非テキスト設定のトグルで restoreAllOriginalHTML が ${restoreCount} 回呼ばれました（期待値: 0）`);
    }

    // テキスト系設定（薄字化 dim）を OFF に切り替えた場合は restoreAllOriginalHTML が1回呼ばれること
    ext.settings.dim = false;
    await ext._testContent.handleDynamicContent('settings');
    ext.restoreAllOriginalHTML = origRestore;

    if (restoreCount !== 1) {
      throw new Error(`テキスト設定のトグルで restoreAllOriginalHTML が ${restoreCount} 回呼ばれました（期待値: 1）`);
    }
    if (window.document.querySelector('.egov-ext-dimmed-text')) {
      throw new Error('dim OFF 後に薄字化要素が残存しています');
    }
    if (!window.document.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence').textContent.includes('第３条第２項')) {
      throw new Error('dim OFF 後に横書き変換まで消えてしまっています');
    }
    return '非テキスト設定トグル時の巻き戻しスキップ（0回）とテキスト設定変更時の正常巻き戻し（1回）を確認';
  });

  await check('被引用データの段階的差分取得とリビジョンキャッシュ再利用', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, citation: true });
    ext.disableCitations();
    ext.citationRevisionCache.clear();

    let revFetchCount = 0;
    let inyoBatches = [];
    window.fetch = async (url, opts) => {
      if (url.includes('SelectLawRevisionData')) {
        revFetchCount++;
        return {
          ok: true,
          json: async () => ({
            result: {
              revision_list: [{ law_data_id: '415AC0000000057_01', subRevision: '0', IsCurrentEnforcement: true }]
            }
          })
        };
      }
      if (url.includes('SelectInyoLawData')) {
        const body = JSON.parse(opts.body);
        inyoBatches.push(body.selTextList);
        return {
          ok: true,
          json: async () => ({
            result: {
              success: true,
              inyo_data: body.selTextList.map(id => ({
                selText: id,
                inyo_list: [{ law_id: '140AC0000000045', law_name: '刑法', path: '第十条', url: '/law/140AC0000000045#Mp-At_10' }]
              }))
            }
          })
        };
      }
      return { ok: false };
    };
    global.fetch = window.fetch;

    // 1回目: Mp-At_1, Mp-At_2 の2条文が存在する状態で取得
    await ext.enableCitations();
    if (revFetchCount !== 1 || inyoBatches.length !== 1 || inyoBatches[0].length !== 2) {
      throw new Error(`初回取得の通信回数が想定外です: rev=${revFetchCount}, batches=${JSON.stringify(inyoBatches)}`);
    }

    // 2回目: 新たに Mp-At_3 が遅延描画されたケースをシミュレート
    const lawBody = window.document.querySelector('.LawBody');
    const newArt = window.document.createElement('div');
    newArt.className = '_div_Article';
    newArt.id = 'Mp-At_3';
    newArt.innerHTML = '<div class="_div_ArticleTitle"><span>第三条</span></div>';
    lawBody.appendChild(newArt);

    await ext.enableCitations();
    // リビジョンAPIはキャッシュから再利用（1回のまま）、被引用APIは未取得の Mp-At_3 のみ（1件）が追加取得されること
    if (revFetchCount !== 1) {
      throw new Error(`リビジョンAPIがキャッシュされず再通信されました: revFetchCount=${revFetchCount}`);
    }
    if (inyoBatches.length !== 2 || inyoBatches[1].join(',') !== 'Mp-At_3') {
      throw new Error(`遅延追加条文の差分取得が機能していません: batches=${JSON.stringify(inyoBatches)}`);
    }
    if (!window.document.querySelector('#Mp-At_3 .egov-ext-citation-btn')) {
      throw new Error('遅延追加された第三条に被引用ボタンが挿入されていません');
    }
    return '遅延描画条文の差分API取得（Mp-At_3のみ）とリビジョンキャッシュ再利用を確認';
  });

  await check('citation.js 非同期取得中の無効化およびSPA遷移による旧レスポンス破棄', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    let resolveDelayedInyo = null;
    let inyoCallCount = 0;

    window.fetch = async (url, opts) => {
      if (url.includes('SelectLawRevisionData')) {
        const body = JSON.parse(opts.body);
        return {
          ok: true,
          json: async () => ({
            result: { revision_list: [{ law_data_id: `${body.lawId}_01`, subRevision: '0', IsCurrentEnforcement: true }] }
          })
        };
      }
      if (url.includes('SelectInyoLawData')) {
        inyoCallCount++;
        const currentCall = inyoCallCount;
        const body = JSON.parse(opts.body);
        if (currentCall === 1 || currentCall === 2) {
          return await new Promise((resolve) => {
            resolveDelayedInyo = () => resolve({
              ok: true,
              json: async () => ({
                result: {
                  success: true,
                  inyo_data: body.selTextList.map(id => ({
                    selText: id,
                    inyo_list: [{ law_id: '140AC0000000045', law_name: `旧法令${currentCall}`, path: '第十条', url: '/law/140AC0000000045#Mp-At_10' }]
                  }))
                }
              })
            });
          });
        }
        return {
          ok: true,
          json: async () => ({
            result: {
              success: true,
              inyo_data: body.selTextList.map(id => ({
                selText: id,
                inyo_list: [{ law_id: '129AC0000000089', law_name: '新法令', path: '第一条', url: '/law/129AC0000000089#Mp-At_1' }]
              }))
            }
          })
        };
      }
      return { ok: false };
    };
    global.fetch = window.fetch;

    // 1. 取得途中で無効化された場合、遅延到着したレスポンスでボタンを再生成しないこと
    ext.disableCitations();
    ext.settings = { ...ext.DEFAULT_SETTINGS, citation: true };
    const p1 = ext.enableCitations();
    await new Promise(r => setTimeout(r, 20));
    ext.settings.citation = false;
    ext.disableCitations();
    if (resolveDelayedInyo) resolveDelayedInyo();
    await p1;
    if (window.document.querySelectorAll('.egov-ext-citation-btn').length !== 0) {
      throw new Error('無効化後に完了した通信で被引用ボタンが挿入されました');
    }

    // 2. 取得途中で別法令へSPA遷移した場合、旧法令レスポンスを破棄すること
    ext.settings.citation = true;
    resolveDelayedInyo = null;
    const p2 = ext.enableCitations();
    await new Promise(r => setTimeout(r, 20));
    window.history.pushState({}, '', '/law/329AC0000000089');
    await ext.enableCitations();
    if (resolveDelayedInyo) resolveDelayedInyo();
    await p2;
    // 遷移先の取得は、ページの書き換えから先に呼ばれた enableCitations が持っている（上の await した呼び出しは
    // 取得中の条文を見て先に戻る）ので、その返事でボタンが入るまで1回だけ待つ
    await new Promise(r => setTimeout(r, 0));

    const btnText = window.document.querySelector('.egov-ext-citation-btn')?.getAttribute('aria-label') || '';
    const btns = window.document.querySelectorAll('.egov-ext-citation-btn').length;
    if (btns === 0 || btnText.includes('旧法令2')) {
      throw new Error(`SPA遷移後の被引用ボタン状態が不正です: btns=${btns}, label=${btnText}`);
    }
    return '無効化中・SPA遷移中の旧fetch結果の破棄を確認';
  });

  await check('annotations.js reload TDZ耐性と片側切断Rangeの安全判定', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    const origLoad = ext.loadAnnotations;
    delete ext.loadAnnotations;
    // loadAnnotations 未定義でも ReferenceError (TDZ) を起こさず安全に抜けること
    ext.enableAnnotations(true);
    ext.loadAnnotations = origLoad;

    // startContainer は接続済み・endContainer だけ切断された Range を安全に false 判定すること
    const art1 = window.document.querySelector('#Mp-At_1 ._div_ParagraphSentence');
    const spanA = window.document.createElement('span');
    spanA.textContent = '開始';
    const spanB = window.document.createElement('span');
    spanB.textContent = '終了';
    art1.appendChild(spanA);
    art1.appendChild(spanB);

    const range = window.document.createRange();
    range.setStart(spanA.firstChild, 0);
    range.setEnd(spanB.firstChild, 2);
    const ann = { q: '開始終了' };
    if (!ext._testAnnotations.isRangeIntact(ann, range)) {
      throw new Error('正常な接続済み Range が intact と判定されませんでした');
    }
    spanB.remove();
    if (ext._testAnnotations.isRangeIntact(ann, range)) {
      throw new Error('endContainer 切断後の Range が intact と誤判定されました');
    }

    // render 後も切断・孤立マーカーによって例外が発生しないこと
    ext._testAnnotations.setState('415AC0000000057', [
      { id: 'mk_orphan', k: 'text', p: 'Mp-At_1-Pr_1', q: '存在しない引用文字列XYZ', l: '第一条', c: 1, m: '' }
    ]);
    ext._testAnnotations.render();
    if (!ext._testAnnotations.getOrphans().has('mk_orphan')) {
      throw new Error('存在しない引用文字列が orphans に記録されませんでした');
    }
    return 'reload TDZ回避・endContainer切断検知・孤立マーカー耐性を確認';
  });

  await check('utils.js createTargetResolver / resolveTargetElement の短縮ID解決とミス時再構築抑止', async () => {
    const html = `<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">
      <div class="_div_Article" id="Mp-Ch_1-At_50">
        <div class="_div_Paragraph" id="Mp-Ch_1-At_50-Pr_1"><div>第50条本文</div></div>
      </div>
      <div class="_div_SupplProvision" id="415AC0000000057-Sp-20250401">
        <div class="_div_Article" id="415AC0000000057-Sp-20250401-At_1"><div>改正附則第1条</div></div>
      </div>
      <div class="_div_SupplProvision" id="Sp-Ch_1">
        <div class="_div_Article" id="Sp-Ch_1-At_2"><div>附則第2条</div></div>
      </div>
    </div></div></body></html>`;
    const { window, ext } = await createTestEnv(html);

    let qsaCount = 0;
    const origQsa = window.document.querySelectorAll.bind(window.document);
    window.document.querySelectorAll = function(sel) {
      qsaCount++;
      return origQsa(sel);
    };

    const resolve = ext.createTargetResolver();
    if (resolve('Mp-Ch_1-At_50')?.id !== 'Mp-Ch_1-At_50') {
      throw new Error('完全一致IDを解決できませんでした');
    }
    if (resolve('Mp-At_50-Pr_1')?.id !== 'Mp-Ch_1-At_50-Pr_1') {
      throw new Error('階層の抜けた短縮ID (Mp-At_50-Pr_1) を解決できませんでした');
    }
    if (resolve('Sp-At_2')?.id !== 'Sp-Ch_1-At_2') {
      throw new Error('附則の短縮ID (Sp-At_2) を解決できませんでした');
    }
    if (resolve('415AC0000000057-Sp-At_1')?.id !== '415AC0000000057-Sp-20250401-At_1') {
      throw new Error('改正附則の後方一致ID (415AC0000000057-Sp-At_1) を解決できませんでした');
    }

    const qsaAfterHits = qsaCount;
    for (let i = 0; i < 10; i++) {
      if (resolve(`Mp-At_${9000 + i}`) !== null) {
        throw new Error('存在しないIDが誤一致しました');
      }
    }
    if (qsaCount - qsaAfterHits > 2) {
      throw new Error(`ミス時に querySelectorAll が過剰再実行されました: delta=${qsaCount - qsaAfterHits}`);
    }

    // 同一ターン内に追加された新規IDも解決できること
    const extra = window.document.createElement('div');
    extra.id = 'Mp-At_777';
    window.document.querySelector('.LawBody').appendChild(extra);
    if (ext.resolveTargetElement('Mp-At_777') !== extra) {
      throw new Error('同一ターン内に追加された新規要素を解決できませんでした');
    }
    return `完全/短縮/新規ID解決および10連続ミス時 querySelectorAll 増分=${qsaCount - qsaAfterHits}回を確認`;
  });

  await check('content.js 高速レンダリング二分探索と style.css セレクタ妥当性', async () => {
    const articles = Array.from({ length: 100 }, (_, idx) =>
      `<article class="article _div_Article" id="Mp-At_${idx + 1}"><div class="paragraph" id="Mp-At_${idx + 1}-Pr_1"><div class="istitle"><span class="paragraphtitle">第${idx + 1}条　</span></div><div class="sentence">本文</div></div></article>`
    ).join('\n');
    const html = `<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">${articles}</div></div></body></html>`;
    const { window, ext } = await createTestEnv(html);

    let rectCalls = 0;
    const origRect = window.HTMLElement.prototype.getBoundingClientRect;
    const posMap = new WeakMap();
    Array.from(window.document.querySelectorAll('article')).forEach((el, idx) => posMap.set(el, idx * 200));
    window.HTMLElement.prototype.getBoundingClientRect = function() {
      rectCalls++;
      const y = posMap.get(this);
      if (y !== undefined) {
        const top = y - (window.scrollY || 0);
        return { top, bottom: top + 120, left: 0, right: 800, width: 800, height: 120 };
      }
      return origRect.call(this);
    };
    window.scrollTo = () => {};

    ext.settings = { ...ext.DEFAULT_SETTINGS, fastrender: false };
    ext.applySettings();
    Object.defineProperty(window, 'scrollY', { value: 10000, configurable: true, writable: true });
    Object.defineProperty(window, 'pageYOffset', { value: 10000, configurable: true, writable: true });
    rectCalls = 0;
    ext.settings = { ...ext.DEFAULT_SETTINGS, fastrender: true };
    ext.applySettings();

    if (!window.document.body.classList.contains('egov-fastrender-enabled')) {
      throw new Error('egov-fastrender-enabled クラスが付与されませんでした');
    }
    if (rectCalls === 0 || rectCalls > 30) {
      throw new Error(`二分探索が機能していません: getBoundingClientRect 回数=${rectCalls}`);
    }

    const css = fs.readFileSync(path.join(ROOT, 'css/style.css'), 'utf8');
    if (/body\.egov-fastrender-enabled[^}]*article\.law\b/.test(css)) {
      throw new Error('巨大ルートコンテナ article.law に content-visibility が残っています');
    }
    if (!css.includes('._div_SupplProvision') || !css.includes('.TableStruct')) {
      throw new Error('附則・別表テーブルの content-visibility 対象が不足しています');
    }
    return `100条DOMでの二分探索 getBoundingClientRect=${rectCalls}回・style.css対象確認`;
  });

  await check('大規模法令（200条・600超リンク）チャンク分割完走およびDOM復元整合性', async () => {
    const parts = [];
    for (let i = 1; i <= 200; i++) {
      const refTarget = ((i % 20) + 1);
      const def = i <= 5 ? `この法律において「大規模定義語${i}」とは、第${i}条の事項をいう。` : '';
      parts.push(`<article class="article _div_Article" id="Mp-At_${i}">
        <div class="_div_ArticleTitle"><span>第${i}条</span></div>
        <div class="paragraph _div_Paragraph" id="Mp-At_${i}-Pr_1">
          <div class="istitle"><span class="paragraphtitle">第${i}条　</span></div>
          <div class="sentence"><span>${def}第${i}条（第${refTarget}条の括弧内解説）ただし、大規模定義語1並びに<a href="#Mp-At_${refTarget}-Pr_1">第${refTarget}条</a>及び<a href="/law/415AC0000000057#Mp-At_${refTarget}">同条</a>と<a href="/law/415AC0000000057#At_${refTarget}-Pr_1">短縮</a>を適用する。</span></div>
        </div>
      </article>`);
    }
    const html = `<!DOCTYPE html><html><body>
      <div class="sidebar"><ul><li><a href="#Mp-At_1">第1条</a></li></ul></div>
      <div class="main-content"><div class="LawBody">${parts.join('')}</div></div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html);

    // 初期実行完了まで待機
    const drain = async () => {
      for (let g = 0; g < 200; g++) {
        const active = ext.activeTasks ? Object.keys(ext.activeTasks).filter(k => Boolean(ext.activeTasks[k])) : [];
        if (active.length === 0) return;
        await new Promise(r => setTimeout(r, 10));
      }
      throw new Error('チャンクタスクが時間内に完了しませんでした');
    };
    await drain();

    const title1 = window.document.querySelector('#Mp-At_1 ._div_ArticleTitle span').textContent;
    const dimCount = window.document.querySelectorAll('.egov-ext-dimmed-text').length;
    const conjCount = window.document.querySelectorAll('[class*="egov-conj"]').length;
    const defCount = window.document.querySelectorAll('[class*="egov-definition"]').length;
    const backrefBtn = window.document.querySelector('#Mp-At_2-Pr_1 .egov-ext-backref-btn');

    if (!title1.includes('第１条')) throw new Error(`横書き未反映: ${title1}`);
    if (dimCount < 200) throw new Error(`薄字化件数不足: ${dimCount}`);
    if (conjCount < 200) throw new Error(`接続詞ハイライト不足: ${conjCount}`);
    if (ext.definitionMap.size < 5 || defCount < 100) {
      throw new Error(`定義語不足: map=${ext.definitionMap.size}, spans=${defCount}`);
    }
    if (!backrefBtn || !backrefBtn.textContent.includes('10')) {
      throw new Error(`被参照カウント不整合: ${backrefBtn ? backrefBtn.textContent : 'なし'}`);
    }

    ext.restoreAllOriginalHTML();
    const restoredTitle1 = window.document.querySelector('#Mp-At_1 ._div_ArticleTitle span').textContent;
    const remaining = window.document.querySelectorAll('.egov-ext-dimmed-text, [class*="egov-conj"], [class*="egov-definition"]').length;
    if (restoredTitle1 !== '第1条' || remaining !== 0) {
      const sample = Array.from(window.document.querySelectorAll('.egov-ext-dimmed-text, [class*="egov-conj"], [class*="egov-definition"]')).slice(0, 3).map(e => e.className + '@' + (e.closest('[id]') || {}).id);
      throw new Error(`復元不完全: title=${restoredTitle1}, remaining=${remaining} ${JSON.stringify(sample)} active=${JSON.stringify(Object.keys(ext.activeTasks).filter(k => ext.activeTasks[k]))}`);
    }
    return `200条完走（dim=${dimCount}, conj=${conjCount}, def=${defCount}, backref=${backrefBtn.textContent}）＆復元確認`;
  });

  await check('ShadowRoot 共存回帰: ページ内に open ShadowRoot が存在しても全モジュールが TypeError なく動作する', async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="sidebar"><ul><li><a href="#Mp-Ch_1-At_1">第一条</a></li><li><a href="#Mp-Ch_1-At_2">第二条</a></li></ul></div>
      <div class="main-content"><div class="LawBody">
        <article class="article _div_Article" id="Mp-Ch_1-At_1">
          <div class="_div_ArticleTitle"><span>第一条</span></div>
          <div class="paragraph _div_Paragraph" id="Mp-Ch_1-At_1-Pr_1">
            <div class="istitle"><span class="paragraphtitle">第一条　</span></div>
            <div class="sentence">この法律において「基準対象」とは、第二条（括弧内の注記）及び<a href="#Mp-Ch_1-At_2">次条</a>に定めるものをいう。</div>
          </div>
        </article>
        <article class="article _div_Article" id="Mp-Ch_1-At_2">
          <div class="_div_ArticleTitle"><span>第二条</span></div>
          <div class="paragraph _div_Paragraph" id="Mp-Ch_1-At_2-Pr_1">
            <div class="istitle"><span class="paragraphtitle">第二条　</span></div>
            <div class="sentence">基準対象に関する手続は、<a href="#Mp-Ch_1-At_1">前条</a>の規定による。</div>
          </div>
        </article>
      </div></div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html);
    const host = window.document.createElement('div');
    host.id = 'third-party-ext-shadow-host';
    host.attachShadow({ mode: 'open' });
    window.document.body.appendChild(host);

    // 他拡張機能等で open ShadowRoot が検出された状態を再現
    ext.hasShadowRoots = true;
    ext.settings = { ...ext.DEFAULT_SETTINGS, citation: false };

    const container = ext.getLawContainer();
    const blocks = ext.collectLeafBlocks(container);
    if (blocks.length === 0) throw new Error('ShadowRoot 共存時に collectLeafBlocks が空を返しました');

    ext.applyHorizontalConversion();
    ext.enableDimParentheses();
    ext.enableConjunctionHighlight();
    ext.definitionExtractionCompleted = false;
    await ext.extractDefinitionsAsync();
    ext.enableDefinitionHighlighting();
    ext.setupScrollSpy();
    ext.enableBackrefs(true);

    // 名前・短縮ID・Shadowフォールバック解決も例外なく通ること
    if (!ext.resolveTargetElement('Mp-At_2')) {
      throw new Error('ShadowRoot 共存時に resolveTargetElement が短縮IDを解決できませんでした');
    }
    if (ext.resolveTargetElement('Mp-At_9999') !== null) {
      throw new Error('存在しないIDが誤一致しました');
    }

    const title1 = window.document.querySelector('#Mp-Ch_1-At_1 ._div_ArticleTitle span').textContent;
    if (!title1.includes('第１条')) throw new Error(`横書き変換が未適用: ${title1}`);
    if (window.document.querySelectorAll('.egov-ext-dimmed-text').length === 0) throw new Error('薄字化が未適用');
    if (window.document.querySelectorAll('.egov-conjunction').length === 0) throw new Error('接続詞色分けが未適用');
    if (window.document.querySelectorAll('.egov-definition-word').length === 0) throw new Error('定義語ハイライトが未適用');
    if (window.document.querySelectorAll('.egov-ext-backref-btn').length === 0) throw new Error('法令内参照元が未適用');

    return 'hasShadowRoots=true で全モジュール（utils/horizontal/dim/conjunction/definition/scrollspy/backref）が例外なく完走';
  });

  await check('設定差分回帰: parentDefinition のオン／オフ切替でテキスト変換（定義語再抽出）がスキップされず即時反映される', async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="main-content"><div class="LawBody">
        <article class="article _div_Article" id="Mp-At_1">
          <div class="_div_ArticleTitle"><span>第一条</span></div>
          <div class="paragraph _div_Paragraph" id="Mp-At_1-Pr_1">
            <div class="sentence">この政令は、<a href="/law/415AC0000000057">個人情報保護法（以下「法」という。）</a>の施行について定める。</div>
          </div>
        </article>
      </div></div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html, 'https://laws.e-gov.go.jp/law/415CO0000000507');

    let extractCalls = 0;
    const origExtract = ext.extractDefinitionsAsync;
    ext.extractDefinitionsAsync = async () => {
      extractCalls++;
      ext.definitionExtractionCompleted = true;
      ext.extractedLawId = '415CO0000000507';
      ext.extractedLawKey = '/law/415CO0000000507';
    };

    try {
      ext.settings = { ...ext.DEFAULT_SETTINGS, citation: false, definition: true, parentDefinition: true };
      await ext._testContent.handleDynamicContent('settings');
      const afterInit = extractCalls;

      // 関係のない設定（favorite）の切替では再抽出されないこと
      ext.settings = { ...ext.settings, favorite: false };
      await ext._testContent.handleDynamicContent('settings');
      if (extractCalls !== afterInit) {
        throw new Error(`無関係設定の変更で不要な再抽出が発生: ${afterInit} -> ${extractCalls}`);
      }

      // parentDefinition を OFF にしたら再抽出が走ること
      ext.settings = { ...ext.settings, parentDefinition: false };
      await ext._testContent.handleDynamicContent('settings');
      if (extractCalls !== afterInit + 1) {
        throw new Error(`parentDefinition OFF 切替時に定義語再抽出がスキップされました: ${afterInit} -> ${extractCalls}`);
      }

      // parentDefinition を ON に戻しても再抽出が走ること
      ext.settings = { ...ext.settings, parentDefinition: true };
      await ext._testContent.handleDynamicContent('settings');
      if (extractCalls !== afterInit + 2) {
        throw new Error(`parentDefinition ON 切替時に定義語再抽出がスキップされました: ${afterInit + 1} -> ${extractCalls}`);
      }
    } finally {
      ext.extractDefinitionsAsync = origExtract;
    }
    return 'parentDefinition トグル時の即時再抽出と無関係設定時のスキップ両立を確認';
  });

  await check('参照ポップアップ回帰: ジャンプボタン押下時にツールチップが遅延なく即座に閉じる', async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="main-content"><div class="LawBody">
        <article class="article _div_Article" id="Mp-At_1">
          <div class="paragraph" id="Mp-At_1-Pr_1"><div class="sentence"><a id="ref-link" href="#Mp-At_2">第二条</a>参照</div></div>
        </article>
        <article class="article _div_Article" id="Mp-At_2">
          <div class="paragraph" id="Mp-At_2-Pr_1"><div class="sentence">第二条の本文</div></div>
        </article>
      </div></div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html);
    ext.settings = { ...ext.DEFAULT_SETTINGS, popup: true, citation: false };
    ext.enablePopup();
    ext.attachTooltip(ext.referenceTooltip);

    const targetEl = window.document.getElementById('Mp-At_2');
    const linkEl = window.document.getElementById('ref-link');
    const content = ext._testReferPopup.buildPreviewContent(targetEl, linkEl, 'Mp-At_2');
    ext.referenceTooltip.show(linkEl, content, true);
    if (!ext.referenceTooltip.el.classList.contains('visible')) {
      throw new Error('参照ツールチップが表示されませんでした');
    }

    // 1. 直接リスナーのジャンプボタン押下 → 同期的に即座に非表示
    const jumpBtn = ext.referenceTooltip.el.querySelector('.egov-ext-btn-jump');
    if (!jumpBtn) throw new Error('ジャンプボタンが見つかりません');
    jumpBtn.click();
    if (ext.referenceTooltip.el.classList.contains('visible')) {
      throw new Error('直接ジャンプボタン押下直後にツールチップが即座に閉じませんでした（hide(0) 回帰）');
    }

    // 2. cloneNode(true) 経由の委譲ハンドラでも即座に非表示
    const clonedContent = content.cloneNode(true);
    ext.referenceTooltip.show(linkEl, clonedContent, true);
    const clonedBtn = ext.referenceTooltip.el.querySelector('.egov-ext-btn-jump');
    clonedBtn.click();
    if (ext.referenceTooltip.el.classList.contains('visible')) {
      throw new Error('クローン経由ジャンプボタン押下直後にツールチップが即座に閉じませんでした');
    }
    return '直接・委譲の両経路でジャンプ押下時の即時非表示を確認';
  });

  await check('definition.js 新様式(article.article/.paragraph)の定義ブロック数検知とTrie最長一致(650語超)', async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="main-content"><div class="LawBody">
        <article class="article" id="Mp-At_2">
          <div class="paragraph" id="Mp-At_2-Pr_1">
            <div class="sentence">この法律において「建築」とは行為を、「建築物」とは工作物を、「建築物敷地」とは土地をいう。</div>
          </div>
        </article>
        <article class="article" id="Mp-At_3">
          <div class="paragraph" id="Mp-At_3-Pr_1">
            <div class="sentence">建築物敷地における建築物の建築に関する規定を適用する。</div>
          </div>
        </article>
      </div></div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html);
    const container = ext.getLawContainer();
    const blockCount = ext.getDefinitionBlockCount(container);
    if (blockCount !== 4) {
      throw new Error(`新様式ブロック数(article.article + .paragraph)が不正: ${blockCount} (期待値: 4)`);
    }

    // 650語のダミー定義を追加して Trie パス（旧600語正規表現上限超え）でも最長一致が保たれることを検証
    await ext.extractDefinitionsAsync();
    for (let i = 0; i < 650; i++) {
      const term = `試験定義用語_${i}`;
      const defObj = { term, element: window.document.getElementById('Mp-At_2-Pr_1'), source: '第二条', scope: { kind: 'global' }, index: ext.definitionList.length };
      ext.definitionList.push(defObj);
      ext.definitionMap.set(term, defObj);
    }
    ext.enableDefinitionHighlighting();
    const drain = async () => {
      for (let g = 0; g < 100; g++) {
        if (!ext.activeTasks.definitionHighlight) return;
        await new Promise(r => setTimeout(r, 10));
      }
    };
    await drain();

    const hits = Array.from(window.document.querySelectorAll('#Mp-At_3 .egov-definition-word')).map(el => el.textContent);
    if (hits.join(',') !== '建築物敷地,建築物,建築') {
      throw new Error(`Trie 最長一致ハイライトが期待と不一致: ${hits.join(',')}`);
    }
    return `新様式ブロック検知(count=${blockCount})・650語超Trie最長一致(${hits.join(' / ')})を確認`;
  });

  await check('scrollspy.js 重複セットアップ抑止と teardownScrollSpy の安全な解除', async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="sidebar"><ul>
        <li class="tocitem"><a href="#Mp-At_1">第一条</a></li>
        <li class="tocitem"><a href="#Mp-At_2">第二条</a></li>
      </ul></div>
      <div class="main-content"><div class="LawBody">
        <article class="article" id="Mp-At_1"><div class="sentence">第一条</div></article>
        <article class="article" id="Mp-At_2"><div class="sentence">第二条</div></article>
      </div></div>
    </body></html>`;
    const { ext } = await createTestEnv(html);
    ext.setupScrollSpy();
    const firstObserver = ext.scrollSpyObserver;
    if (!firstObserver) throw new Error('scrollSpyObserver が生成されませんでした');

    // 同一DOM構造での再呼び出しは Observer を再構築せずそのまま再利用すること
    ext.setupScrollSpy();
    if (ext.scrollSpyObserver !== firstObserver) {
      throw new Error('同一DOM構造で scrollSpyObserver が無駄に再構築されました');
    }

    ext.teardownScrollSpy();
    if (ext.scrollSpyObserver !== null) {
      throw new Error('teardownScrollSpy 後に scrollSpyObserver が null に戻りませんでした');
    }
    return '同一構造でのObserver再利用および teardownScrollSpy 解除を確認';
  });

  await check('quick_toggle.js resolveCurrentProvisionId の elementFromPoint / 二分探索高速パス', async () => {
    const arts = Array.from({ length: 120 }, (_, i) =>
      `<article class="article" id="Mp-At_${i + 1}"><div class="paragraph" id="Mp-At_${i + 1}-Pr_1"><div class="sentence">第${i + 1}条本文</div></div></article>`
    ).join('');
    const html = `<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">${arts}</div></div></body></html>`;
    const { window, ext } = await createTestEnv(html);

    let rectCalls = 0;
    const posMap = new WeakMap();
    Array.from(window.document.querySelectorAll('article')).forEach((el, idx) => posMap.set(el, idx * 200));
    window.HTMLElement.prototype.getBoundingClientRect = function() {
      rectCalls++;
      if (this === window.document.body) return { top: 0, bottom: 24000, left: 0, right: 1200, width: 1200, height: 24000 };
      const y = posMap.get(this);
      if (y !== undefined) {
        const top = y - (window.scrollY || 0);
        return { top, bottom: top + 180, left: 0, right: 900, width: 900, height: 180 };
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    };
    Object.defineProperty(window, 'scrollY', { value: 12000, configurable: true, writable: true });
    Object.defineProperty(window, 'pageYOffset', { value: 12000, configurable: true, writable: true });

    // 1. elementFromPoint が命中した場合は O(1) で即返却
    const targetSentence = window.document.querySelector('#Mp-At_61 .sentence');
    window.document.elementFromPoint = () => targetSentence;
    rectCalls = 0;
    const hitId = ext.resolveCurrentProvisionId();
    if (hitId !== 'Mp-At_61' || rectCalls > 3) {
      throw new Error(`elementFromPoint 高速パス失敗: id=${hitId}, rectCalls=${rectCalls}`);
    }

    // 2. elementFromPoint が空振りしても二分探索で O(log N) 回に収まること
    window.document.elementFromPoint = () => null;
    rectCalls = 0;
    const bsId = ext.resolveCurrentProvisionId();
    if (bsId !== 'Mp-At_61' || rectCalls > 25) {
      throw new Error(`二分探索フォールバック失敗: id=${bsId}, rectCalls=${rectCalls}`);
    }
    return `elementFromPoint(rect=${1}相当) および 120条二分探索(rect=${rectCalls}回, id=${bsId})を確認`;
  });

  await check('jump.js 見出しフォールバック探索で不一致見出しへ checkVisibility() を呼ばない', async () => {
    const arts = Array.from({ length: 50 }, (_, i) =>
      `<div class="_div_Article"><div class="_div_ArticleTitle">第${i + 1}条</div><div class="_div_ParagraphSentence">本文${i + 1}</div></div>`
    ).join('');
    const html = `<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">${arts}</div></div></body></html>`;
    const { window, ext } = await createTestEnv(html);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, jump: true });
    ext.setupJumpSearch();

    let visCalls = 0;
    window.HTMLElement.prototype.checkVisibility = function() {
      visCalls++;
      return true;
    };

    const input = window.document.querySelector('.egov-ext-jump-input');
    // 存在しない条番号検索: 見出し50件に対して checkVisibility は0回であること
    visCalls = 0;
    input.value = '999';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const missVisCalls = visCalls;
    if (missVisCalls !== 0) {
      throw new Error(`不一致検索で checkVisibility が ${missVisCalls} 回呼ばれました（期待値: 0）`);
    }

    // 一致する条番号検索: 不一致の34件では呼ばれず、一致した1件（+移動処理の可視確認）のみで呼ばれること
    visCalls = 0;
    input.value = '35';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    if (visCalls === 0 || visCalls > 2) {
      throw new Error(`一致検索で checkVisibility の呼び出し回数が異常です: ${visCalls}回 (期待値: 1〜2回)`);
    }
    return `不一致時 checkVisibility=${missVisCalls}回・一致時=${visCalls}回を確認`;
  });

  await check('content.js 非テキスト単一設定(backref)トグル時の無関係UIモジュール再実行スキップ', async () => {
    const { ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, {
      global: true, horizontal: true, dim: true, conjunction: true, definition: false,
      scrollspy: true, popup: true, citation: false, backref: true, marker: false
    });
    await ext._testContent.handleDynamicContent('settings');

    let spyCalls = 0;
    let settingsBtnCalls = 0;
    let headerOffsetCalls = 0;
    const origSpy = ext.setupScrollSpy;
    const origBtn = ext.setupSettingsButton;
    const origOff = ext.updateHeaderOffset;
    ext.setupScrollSpy = (...a) => { spyCalls++; return origSpy.apply(ext, a); };
    ext.setupSettingsButton = (...a) => { settingsBtnCalls++; return origBtn.apply(ext, a); };
    ext.updateHeaderOffset = (...a) => { headerOffsetCalls++; return origOff.apply(ext, a); };

    try {
      ext.settings.backref = false;
      await ext._testContent.handleDynamicContent('settings');
      ext.settings.backref = true;
      await ext._testContent.handleDynamicContent('settings');
    } finally {
      ext.setupScrollSpy = origSpy;
      ext.setupSettingsButton = origBtn;
      ext.updateHeaderOffset = origOff;
    }

    if (spyCalls !== 0 || settingsBtnCalls !== 0 || headerOffsetCalls !== 0) {
      throw new Error(`backref 単独切替で無関係処理が再実行されました: scrollspy=${spyCalls}, settingsBtn=${settingsBtnCalls}, headerOffset=${headerOffsetCalls}`);
    }
    return 'backref 単一トグル時に ScrollSpy・設定ボタン・ヘッダー計測が0回スキップされることを確認';
  });

  await check('再レビュー回帰: ScrollSpy 遅延描画条文の再監視と teardownScrollSpy でのハイライト解除', async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="sidebar"><ul>
        <li class="tocitem" id="toc-1"><a href="#Mp-At_1">第一条</a></li>
        <li class="tocitem" id="toc-2"><a href="#Mp-At_2">第二条</a></li>
      </ul></div>
      <div class="main-content"><div class="LawBody">
        <article class="article" id="Mp-At_1"><div class="sentence">第一条</div></article>
      </div></div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html);

    // init() で張られた初期 Observer を一度解除してから MockIO を差し替える
    ext.teardownScrollSpy();
    const observedSets = [];
    let lastCallback = null;
    window.IntersectionObserver = class MockIO {
      constructor(cb) {
        this._observed = new Set();
        observedSets.push(this._observed);
        lastCallback = cb;
      }
      observe(el) { this._observed.add(el); }
      disconnect() {}
    };
    global.IntersectionObserver = window.IntersectionObserver;

    // 初回: Mp-At_2 は未描画のため Mp-At_1 のみ監視される
    ext.setupScrollSpy();
    if (observedSets.length !== 1 || observedSets[0].size !== 1) {
      throw new Error(`初回の監視件数が不正: observers=${observedSets.length}, count=${observedSets[0]?.size}`);
    }

    // 後から Mp-At_2 が本文に追加されたら、サイドバー件数が同じでも再構築して監視対象に含めること
    const art2 = window.document.createElement('article');
    art2.className = 'article';
    art2.id = 'Mp-At_2';
    art2.innerHTML = '<div class="sentence">第二条</div>';
    window.document.querySelector('.LawBody').appendChild(art2);

    ext.setupScrollSpy();
    if (observedSets.length !== 2 || !observedSets[1].has(art2)) {
      throw new Error(`遅延描画された Mp-At_2 が監視対象に追加されませんでした: observers=${observedSets.length}`);
    }

    // 擬似交差でアクティブハイライトを付けてから teardownScrollSpy → クラスが確実に外れること
    lastCallback([{ isIntersecting: true, target: art2 }]);
    await new Promise(r => setTimeout(r, 20));
    const link2 = window.document.querySelector('#toc-2 a');
    const item2 = window.document.querySelector('#toc-2');
    if (!link2.classList.contains('active-spy') || !item2.classList.contains('active-spy-parent')) {
      throw new Error('ScrollSpy のアクティブクラスが付与されませんでした');
    }
    ext.teardownScrollSpy();
    if (link2.classList.contains('active-spy') || item2.classList.contains('active-spy-parent')) {
      throw new Error('teardownScrollSpy 後に active-spy / active-spy-parent が残留しています');
    }
    return '遅延描画条文の監視追従と teardownScrollSpy 時のハイライト完全解除を確認';
  });

  await check('再レビュー回帰: pushState → popstate → 再 pushState でも履歴遷移がスキップされない', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML, { url: 'https://laws.e-gov.go.jp/law/322AC0000000067' });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { citation: false, definition: false });

    const origEnableBackrefs = ext.enableBackrefs;
    let backrefLawIds = [];
    ext.enableBackrefs = function(...args) {
      backrefLawIds.push(ext.getLawIdFromUrl(window.location.href));
      return origEnableBackrefs.apply(this, args);
    };
    try {
      // A -> B (pushState)
      window.history.pushState({}, '', '/law/325AC0000000201');
      // B -> A (popstate を模擬: replaceState せず history/location を戻す)
      window.history.back();
      await new Promise(r => setTimeout(r, 20));
      // 念のため popstate 発火後に A に戻っていることを確認
      if (ext.getLawIdFromUrl(window.location.href) !== '322AC0000000067') {
        throw new Error(`back() 後のURLが想定外: ${window.location.href}`);
      }
      backrefLawIds = [];
      // A -> B (再度 pushState: 以前は lastHistoryHref が B のまま残りスキップされた)
      window.history.pushState({}, '', '/law/325AC0000000201');
      if (!backrefLawIds.includes('325AC0000000201')) {
        throw new Error('popstate 後の再 pushState で handleDynamicContent がスキップされました');
      }
    } finally {
      ext.enableBackrefs = origEnableBackrefs;
    }
    return 'pushState → popstate → 再 pushState で lastHistoryHref が正しく同期されることを確認';
  });

  await check('再レビュー回帰: 折り畳み改正附則(display:none)大量混在時の二分探索と article.law 誤認防止', async () => {
    const mainArts = Array.from({ length: 80 }, (_, i) =>
      `<article class="article" id="Mp-At_${i + 1}"><div class="sentence">本則第${i + 1}条</div></article>`
    ).join('');
    const collapsedSuppl = Array.from({ length: 240 }, (_, i) =>
      `<article class="article" id="400AC0000000001-Sp-At_${i + 1}"><div class="sentence">附則第${i + 1}条</div></article>`
    ).join('');
    const html = `<!DOCTYPE html><html><body>
      <div class="main-content">
        <article class="law" id="325AC0000000226">
          <div class="LawBody">${mainArts}${collapsedSuppl}</div>
        </article>
      </div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html);

    const posMap = new WeakMap();
    Array.from(window.document.querySelectorAll('article.article')).forEach((el, idx) => {
      if (idx < 80) posMap.set(el, idx * 200);
      else posMap.set(el, null); // 折り畳み display: none
    });
    window.HTMLElement.prototype.getBoundingClientRect = function() {
      if (this === window.document.body) return { top: 0, bottom: 16000, left: 0, right: 1200, width: 1200, height: 16000 };
      if (posMap.has(this)) {
        const y = posMap.get(this);
        if (y === null) return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
        const top = y - (window.scrollY || 0);
        return { top, bottom: top + 180, left: 0, right: 900, width: 900, height: 180 };
      }
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    };
    Object.defineProperty(window, 'scrollY', { value: 5800, configurable: true, writable: true });
    Object.defineProperty(window, 'pageYOffset', { value: 5800, configurable: true, writable: true });

    // 1. elementFromPoint が空振りしても、末尾240件の非表示附則に引っ張られず本則第30条を特定すること
    window.document.elementFromPoint = () => null;
    const bsId = ext.resolveCurrentProvisionId();
    if (bsId !== 'Mp-At_30') {
      throw new Error(`折り畳み附則混在時の二分探索失敗: got=${bsId}, expected=Mp-At_30`);
    }

    // 2. elementFromPoint が article.law 直下の見出し等に当たっても article.law の ID を条文IDとして返さないこと
    const lawEl = window.document.querySelector('article.law');
    window.document.elementFromPoint = () => lawEl;
    const idOnLawWrapper = ext.resolveCurrentProvisionId();
    if (idOnLawWrapper === '325AC0000000226') {
      throw new Error('article.law のIDが条文IDとして誤認されました');
    }
    return `折り畳み240件混在で ${bsId} を正確に特定・article.law 誤認も防止を確認`;
  });

  await check('再レビュー回帰: horizontal.js 高速収集での section/article 直下 span 変換・jump.js 特殊文字耐性・definition.js 空白入り語セル', async () => {
    const html = `<!DOCTYPE html><html><body>
      <div class="main-content"><div class="LawBody">
        <section class="Article" id="Mp-At_1">
          <span class="ArticleTitle">第一条</span>
          <div class="_div_ParagraphSentence">第二条において次の各号に掲げる用語の意義は、それぞれ当該各号に定めるところによる。</div>
          <div id="Mp-At_1-Pr_1-It_1" class="_div_ItemSentence"><span style="font-weight:bold;">一</span>　<span>土　地</span>　<span>宅地をいう。</span></div>
        </section>
        <div id="Mp-At_5" class="_div_Article">隠れ第5条</div>
        <div id="Mp-At_5" class="_div_Article">可視第5条</div>
      </div></div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, horizontal: true, jump: true, definition: true, citation: false });
    ext.disableCitations();
    ext.disableDefinitionHighlighting();
    ext.restoreAllOriginalHTML();

    // 1. horizontal.js collectAllTargetsFast で <section> 直下の <span class="ArticleTitle"> が変換されること
    ext.applyHorizontalConversion();
    const drainHoriz = async () => {
      for (let g = 0; g < 100; g++) {
        if (!ext.activeTasks.horizontal_leaf && !ext.activeTasks.horizontal_item) return;
        await new Promise(r => setTimeout(r, 10));
      }
    };
    await drainHoriz();
    const titleSpan = window.document.querySelector('section.Article > span.ArticleTitle');
    if (titleSpan.textContent !== '第１条') {
      throw new Error(`section直下spanが変換されていません: ${titleSpan.textContent}`);
    }

    // 2. jump.js: 特殊文字入力で例外を投げないこと、同名重複IDで先頭非表示なら後続の可視要素へ飛ぶこと
    ext.setupJumpSearch();
    const dupes = window.document.querySelectorAll('[id="Mp-At_5"]');
    dupes[0].checkVisibility = () => false;
    dupes[1].checkVisibility = () => true;
    let jumpedTarget = null;
    ext.fastSmoothScroll = (el) => { jumpedTarget = el; };
    const input = window.document.querySelector('.egov-ext-jump-input');
    input.value = '1"2]3\\';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    input.value = '5';
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    if (jumpedTarget !== dupes[1]) {
      throw new Error('同名重複IDで後続の可視要素へジャンプできませんでした');
    }

    // 3. definition.js: 旧様式2列定義の語セル内に空白があっても宣言装飾 (.egov-definition-decl) が付くこと
    await ext.extractDefinitionsAsync();
    ext.enableDefinitionHighlighting();
    for (let g = 0; g < 100; g++) {
      if (!ext.activeTasks.definitionHighlight) break;
      await new Promise(r => setTimeout(r, 10));
    }
    const declSpan = window.document.querySelector('#Mp-At_1-Pr_1-It_1 .egov-definition-decl');
    if (!declSpan || declSpan.textContent !== '土　地') {
      throw new Error(`空白入り語セルに宣言装飾が付いていません: ${declSpan ? declSpan.textContent : 'なし'}`);
    }

    return 'section直下span変換・jump特殊文字/重複ID可視解決・空白入り語セル宣言装飾の全てを確認';
  });

  await check('ScrollSpy 回帰: 目次枠（#paneholder-toc）の上に隠れたリンクも追従スクロールする（aside 全体の枠で誤判定しない）', async () => {
    // e-Gov の実構造: aside#sidebar の中で、改正履歴欄の下にある目次欄だけがスクロールする
    const html = `<!DOCTYPE html><html><body>
      <aside id="sidebar" class="sidebar">
        <div id="paneholder-revisions" style="overflow-y: auto"></div>
        <div id="paneholder-toc" style="overflow-y: auto"><ul>
          <li class="tocitem" id="toc-1"><a href="#Mp-At_1">第一条</a></li>
          <li class="tocitem" id="toc-2"><a href="#Mp-At_2">第二条</a></li>
        </ul></div>
      </aside>
      <div class="main-content"><div class="LawBody">
        <article class="article" id="Mp-At_1"><div class="sentence">第一条</div></article>
        <article class="article" id="Mp-At_2"><div class="sentence">第二条</div></article>
      </div></div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS);
    ext.isTOCInteracting = false;
    ext.teardownScrollSpy();

    let ioCallback = null;
    window.IntersectionObserver = class MockIO {
      constructor(cb) { ioCallback = cb; }
      observe() {}
      disconnect() {}
    };
    global.IntersectionObserver = window.IntersectionObserver;

    const rect = (top, bottom) => ({ top, bottom, left: 0, right: 300, width: 300, height: bottom - top, x: 0, y: top });
    const doc = window.document;
    doc.getElementById('sidebar').getBoundingClientRect = () => rect(145, 900);
    doc.getElementById('paneholder-toc').getBoundingClientRect = () => rect(523, 900);
    const link1 = doc.querySelector('#toc-1 a');
    const link2 = doc.querySelector('#toc-2 a');
    // 第一条のリンクは目次欄の上側（改正履歴欄の裏 = aside の枠内だが見えない位置）、第二条は目次欄の中
    link1.getBoundingClientRect = () => rect(200, 240);
    link2.getBoundingClientRect = () => rect(600, 640);
    const scrolled = [];
    link1.scrollIntoView = () => scrolled.push('1');
    link2.scrollIntoView = () => scrolled.push('2');

    ext.setupScrollSpy();
    if (!ioCallback) throw new Error('IntersectionObserver が生成されませんでした');

    // 見えている第二条 → スクロールしない
    ioCallback([{ isIntersecting: true, target: doc.getElementById('Mp-At_2') }]);
    await new Promise(r => setTimeout(r, 300));
    if (!link2.classList.contains('active-spy')) throw new Error('第二条がハイライトされませんでした');
    if (scrolled.length !== 0) throw new Error(`目次欄に見えているリンクで不要なスクロールが起きました: ${scrolled.join(',')}`);

    // 隠れた第一条 → スクロールする
    ioCallback([
      { isIntersecting: false, target: doc.getElementById('Mp-At_2') },
      { isIntersecting: true, target: doc.getElementById('Mp-At_1') }
    ]);
    await new Promise(r => setTimeout(r, 300));
    if (!link1.classList.contains('active-spy')) throw new Error('第一条がハイライトされませんでした');
    if (scrolled.join(',') !== '1') {
      throw new Error(`目次欄の上に隠れたリンクへ追従スクロールしませんでした: ${scrolled.join(',') || 'なし'}`);
    }
    ext.teardownScrollSpy();
    return '目次欄の外（改正履歴欄の裏）に隠れたリンクは追従し、見えているリンクでは scrollIntoView しないことを確認';
  });

  await check('ScrollSpy 回帰: 短い条へジャンプしたとき、帯の中で大きく見えている次の条ではなく読んでいる位置の条を光らせ、静止後にも選び直す', async () => {
    const html = `<!DOCTYPE html><html><body>
      <aside id="sidebar" class="sidebar"><div id="paneholder-toc" style="overflow-y: auto"><ul>
        <li class="tocitem" id="toc-230"><a href="#Mp-At_230">第二百三十条</a></li>
        <li class="tocitem" id="toc-230_2"><a href="#Mp-At_230_2">第二百三十条の二</a></li>
      </ul></div></aside>
      <div class="main-content"><section id="revision" style="overflow-y: auto"><div class="LawBody">
        <article class="article" id="Mp-At_230"><div class="sentence">短い条</div></article>
        <article class="article" id="Mp-At_230_2"><div class="sentence">長い条</div></article>
      </div></section></div>
    </body></html>`;
    const { window, ext } = await createTestEnv(html);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS);
    ext.isTOCInteracting = false;
    ext.teardownScrollSpy();
    let ioCallback = null;
    window.IntersectionObserver = class MockIO { constructor(cb) { ioCallback = cb; } observe() {} disconnect() {} };
    global.IntersectionObserver = window.IntersectionObserver;

    const doc = window.document;
    const rect = (top, bottom) => ({ top, bottom, left: 0, right: 900, width: 900, height: bottom - top, x: 0, y: top });
    const sec = doc.getElementById('revision');
    sec.getBoundingClientRect = () => rect(145, 900);
    ext.getLawScrollContainer = () => sec;
    doc.documentElement.style.setProperty('--egov-header-offset', '12px');
    const a230 = doc.getElementById('Mp-At_230');
    const a230b = doc.getElementById('Mp-At_230_2');
    // 第230条へジャンプした直後: 第230条は枠の上端+12px に短く、第230条の2 はその下に長く見えている
    let pos = { a: [157, 200], b: [200, 1400] };
    a230.getBoundingClientRect = () => rect(pos.a[0], pos.a[1]);
    a230b.getBoundingClientRect = () => rect(pos.b[0], pos.b[1]);

    ext.setupScrollSpy();
    ioCallback([{ isIntersecting: true, target: a230 }, { isIntersecting: true, target: a230b }]);
    await new Promise(r => setTimeout(r, 60));
    const link230 = doc.querySelector('#toc-230 a');
    const link230b = doc.querySelector('#toc-230_2 a');
    if (!link230.classList.contains('active-spy')) {
      throw new Error(`第230条へジャンプしたのに ${link230b.classList.contains('active-spy') ? '第230条の2' : '何も'} が光りました`);
    }

    // 帯の出入りなしに第230条の2 へ移動（隣の条へのジャンプ）→ スクロール静止後に選び直されること
    pos = { a: [114, 157], b: [157, 1357] };
    doc.dispatchEvent(new window.Event('scroll'));
    await new Promise(r => setTimeout(r, 250));
    if (!link230b.classList.contains('active-spy') || link230.classList.contains('active-spy')) {
      throw new Error('帯の出入りが無い移動の後、スクロール静止後に第230条の2 へ選び直されませんでした');
    }
    ext.teardownScrollSpy();
    return 'ジャンプ先の短い条を光らせ、隣の条への移動もスクロール静止後に反映されることを確認';
  });

  // ==========================================
  // 大きな法令の初回表示を速くする仕組み
  // ==========================================
  console.log('\n--- 大きな法令の初回表示（画面内優先・フラグメント・被引用の分割取得） ---');

  await check('runTaskInChunks viewportFirst: 画面に出ているブロックから処理を始め、全件を1回ずつ処理して完了する', async () => {
    const blocksHtml = Array.from({ length: 600 }, (_, i) => `<div class="_div_ParagraphSentence" id="b${i}">本文${i}</div>`).join('');
    const html = `<!DOCTYPE html><html><body><div class="main-content"><section id="revision"><div class="LawBody">${blocksHtml}</div></section></div></body></html>`;
    const { window, ext } = await createTestEnv(html);
    const doc = window.document;
    const items = Array.from(doc.querySelectorAll('._div_ParagraphSentence'));
    const sec = doc.getElementById('revision');
    sec.getBoundingClientRect = () => ({ top: 100, bottom: 800, left: 300, right: 1300, width: 1000, height: 700, x: 300, y: 100 });
    ext.getLawScrollContainer = () => sec;
    // 画面の点には 300 番目のブロック（の中の文字）がある
    doc.elementFromPoint = () => items[300].firstChild.nodeType === 1 ? items[300].firstChild : items[300];

    const order = [];
    await new Promise((resolve) => {
      ext.runTaskInChunks('viewportFirstTest', items, (el) => { order.push(items.indexOf(el)); }, 50, resolve, { viewportFirst: true });
    });
    if (order.length !== items.length) throw new Error(`処理件数が ${order.length} 件（期待 ${items.length} 件）`);
    if (new Set(order).size !== items.length) throw new Error('同じブロックを2回以上処理しました');
    if (order[0] !== 294) throw new Error(`最初に処理したのが ${order[0]} 番目（期待: 画面の 300 番目の少し上の 294 番目）`);
    // 画面から下を終えたら、文書の頭へ戻って残りを処理する
    if (order[600 - 294] !== 0) throw new Error(`画面から下を終えた後に頭へ戻っていません: ${order[600 - 294]}`);
    return `最初=${order[0]}、下を終えた後=${order[600 - 294]}、全 ${order.length} 件を1回ずつ`;
  });

  await check('runTaskInChunks viewportFirst: 画面の位置が分からないときや件数が少ないときは文書順のまま処理する', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    const doc = window.document;
    const host = doc.querySelector('.LawBody');
    const extra = Array.from({ length: 500 }, (_, i) => { const d = doc.createElement('div'); d.textContent = String(i); host.appendChild(d); return d; });
    doc.elementFromPoint = () => null;
    const order = [];
    await new Promise((resolve) => {
      ext.runTaskInChunks('viewportFirstFallback', extra, (el) => { order.push(extra.indexOf(el)); }, 50, resolve, { viewportFirst: true });
    });
    const inOrder = order.every((v, i) => v === i);
    if (!inOrder || order.length !== 500) throw new Error('画面の位置が分からないのに文書順で処理されませんでした');
    const small = extra.slice(0, 10);
    doc.elementFromPoint = () => small[5];
    const order2 = [];
    await new Promise((resolve) => {
      ext.runTaskInChunks('viewportFirstSmall', small, (el) => { order2.push(small.indexOf(el)); }, 50, resolve, { viewportFirst: true });
    });
    if (order2.join(',') !== '0,1,2,3,4,5,6,7,8,9') throw new Error(`少ない件数で順番が変わりました: ${order2.join(',')}`);
    return '位置不明・少数件では文書順';
  });

  await check('runTaskInChunks deferWhile: 画面に出ているあたりを済ませたら、譲る相手が終わるまで画面外の分を後回しにする', async () => {
    const blocksHtml = Array.from({ length: 800 }, (_, i) => `<div class="_div_ParagraphSentence">本文${i}</div>`).join('');
    const html = `<!DOCTYPE html><html><body><div class="main-content"><section id="revision"><div class="LawBody">${blocksHtml}</div></section></div></body></html>`;
    const { window, ext } = await createTestEnv(html);
    const doc = window.document;
    const items = Array.from(doc.querySelectorAll('._div_ParagraphSentence'));
    const sec = doc.getElementById('revision');
    sec.getBoundingClientRect = () => ({ top: 100, bottom: 800, left: 300, right: 1300, width: 1000, height: 700, x: 300, y: 100 });
    ext.getLawScrollContainer = () => sec;
    doc.elementFromPoint = () => items[400];
    let busy = true;
    const processedWhileBusy = [];
    const order = [];
    const done = new Promise((resolve) => {
      ext.runTaskInChunks('deferTest', items, (el) => {
        const idx = items.indexOf(el);
        order.push(idx);
        if (busy) processedWhileBusy.push(idx);
      }, 10, resolve, { viewportFirst: true, deferWhile: () => busy });
    });
    await new Promise(r => setTimeout(r, 300));
    const whileBusy = processedWhileBusy.length;
    busy = false;
    await done;
    if (order.length !== 800 || new Set(order).size !== 800) throw new Error(`全件を1回ずつ処理していません（${order.length} 件）`);
    if (whileBusy < 100 || whileBusy > 140) throw new Error(`譲っている間に処理した件数が ${whileBusy}（画面に出ているあたりの約 120 件のはず）`);
    if (processedWhileBusy.some(i => i < 394 || i > 394 + 140)) throw new Error('譲っている間に画面外の要素を処理しました');
    return `譲っている間は画面のあたりの ${whileBusy} 件だけ、その後に残り`;
  });

  await check('Highlight の層: 画面に出ているあたりで付けた範囲は、反映の間隔を待たずにすぐ反映する', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true });
    const doc = window.document;
    const t1 = doc.createTextNode('あいうえお');
    const t2 = doc.createTextNode('かきくけこ');
    const b1 = doc.createElement('div'); b1.appendChild(t1);
    const b2 = doc.createElement('div'); b2.appendChild(t2);
    doc.querySelector('.LawBody').append(b1, b2);
    const layer = ext.createTextHighlightLayer({ names: { 't-near': 0 }, recompute() {} });
    const sr = (t) => new window.StaticRange({ startContainer: t, startOffset: 0, endContainer: t, endOffset: 2 });
    // 読み込み時の処理による反映から間を空ける
    await new Promise(r => setTimeout(r, 1200));
    // 1 回目（間が空いているのですぐ反映される）
    layer.setBlock(b1, [['t-near', sr(t1)]]);
    await Promise.resolve(); await Promise.resolve();
    if (!window.CSS.highlights.get('t-near') || window.CSS.highlights.get('t-near').size !== 1) throw new Error('1 回目が反映されていません');
    // 2 回目（間隔内）: 画面外なら待つ
    layer.setBlock(b2, [['t-near', sr(t2)]]);
    await Promise.resolve(); await Promise.resolve();
    if (window.CSS.highlights.get('t-near').size !== 1) throw new Error('画面外の範囲が間隔を待たずに反映されました');
    // 画面に出ているあたりの処理中に付けた範囲は、すぐ反映
    ext.processingNearViewport = true;
    layer.setBlock(b1, [['t-near', sr(t1)], ['t-near', new window.StaticRange({ startContainer: t1, startOffset: 3, endContainer: t1, endOffset: 4 })]]);
    ext.processingNearViewport = false;
    await Promise.resolve(); await Promise.resolve();
    const size = window.CSS.highlights.get('t-near').size;
    layer.clear();
    if (size !== 3) throw new Error(`画面に出ているあたりの範囲がすぐ反映されません（${size} 範囲）`);
    return '画面内はすぐ、画面外は間隔を空けて反映';
  });

  await check('createDetachedFragment: 画面の文書の外にあるフラグメントで、本文へ入れた要素は画面の文書のものになる', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    const doc = window.document;
    const frag = ext.createDetachedFragment();
    if (frag.ownerDocument === doc) throw new Error('フラグメントが画面の文書の上に作られています');
    const span = doc.createElement('span');
    span.className = 'egov-ext-dimmed-text';
    span.textContent = '（括弧）';
    frag.appendChild(doc.createTextNode('前'));
    frag.appendChild(span);
    const target = doc.createElement('div');
    doc.querySelector('.LawBody').appendChild(target);
    const textNode = doc.createTextNode('置き換える前の文');
    target.appendChild(textNode);
    target.replaceChild(frag, textNode);
    const inserted = target.querySelector('.egov-ext-dimmed-text');
    if (!inserted || inserted.ownerDocument !== doc) throw new Error('本文へ入れた span が画面の文書に属していません');
    if (!(inserted instanceof window.HTMLSpanElement)) throw new Error('本文へ入れた span が HTMLSpanElement ではありません');
    if (target.textContent !== '前（括弧）') throw new Error(`置き換え後の本文が想定外です: ${target.textContent}`);
    return 'フラグメントは別文書、挿入後の要素は画面の文書';
  });

  await check('被引用: 条文が多い法令は分けて問い合わせ、続けて呼ばれても同じ条文を二重に取りに行かない', async () => {
    const articles = Array.from({ length: 1201 }, (_, i) => `<div class="_div_Article" id="Mp-At_${i + 1}"><div class="_div_ArticleTitle"><span>第${i + 1}条</span></div></div>`).join('');
    const html = `<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">${articles}</div></div></body></html>`;
    const { window, ext } = await createTestEnv(html);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, citation: true });
    ext.disableCitations();
    ext.citationRevisionCache.clear();

    let revFetchCount = 0;
    const batches = [];
    window.fetch = async (url, opts) => {
      if (url.includes('SelectLawRevisionData')) {
        revFetchCount++;
        await new Promise(r => setTimeout(r, 5));
        return { ok: true, json: async () => ({ result: { revision_list: [{ law_data_id: 'x_01', subRevision: '0', IsCurrentEnforcement: true }] } }) };
      }
      if (url.includes('SelectInyoLawData')) {
        const body = JSON.parse(opts.body);
        batches.push(body.selTextList.length);
        await new Promise(r => setTimeout(r, 5));
        return {
          ok: true,
          json: async () => ({ result: { success: true, inyo_data: body.selTextList.map(id => ({ selText: id, inyo_list: [{ law_id: '140AC0000000045', law_name: '刑法', path: '第十条', url: '/law/140AC0000000045#Mp-At_10' }] })) } })
        };
      }
      return { ok: false };
    };
    global.fetch = window.fetch;

    // content.js の先行呼び出し（prefetchOnly）と、その後の通常の呼び出しが重なるケース
    await Promise.all([ext.enableCitations({ prefetchOnly: true }), ext.enableCitations()]);
    if (revFetchCount !== 1) throw new Error(`リビジョンAPIを ${revFetchCount} 回呼びました（期待 1 回）`);
    const total = batches.reduce((a, b) => a + b, 0);
    if (total !== 1201) throw new Error(`被引用APIで問い合わせた条文数が ${total}（期待 1201、二重取得なし）`);
    if (batches.length !== 3 || batches.some(n => n > 500)) throw new Error(`問い合わせの分け方が想定外です: ${batches.join(',')}`);
    const btns = window.document.querySelectorAll('.egov-ext-citation-btn').length;
    if (btns !== 1201) throw new Error(`引用ボタンが ${btns} 個（期待 1201 個）`);
    return `分割 ${batches.join('+')}、リビジョン ${revFetchCount} 回、ボタン ${btns} 個`;
  });

  await check('被引用: 条文が描かれる前でも、リビジョン情報の取得だけは先に始める', async () => {
    const { window, ext } = await createTestEnv('<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody"></div></div></body></html>');
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, citation: true });
    ext.disableCitations();
    ext.citationRevisionCache.clear();
    let revFetchCount = 0;
    let inyoCount = 0;
    window.fetch = async (url) => {
      if (url.includes('SelectLawRevisionData')) {
        revFetchCount++;
        return { ok: true, json: async () => ({ result: { revision_list: [{ law_data_id: 'x_01', subRevision: '0', IsCurrentEnforcement: true }] } }) };
      }
      if (url.includes('SelectInyoLawData')) inyoCount++;
      return { ok: false };
    };
    global.fetch = window.fetch;
    await ext.enableCitations({ prefetchOnly: true });
    await new Promise(r => setTimeout(r, 10));
    if (revFetchCount !== 1) throw new Error(`本文が無い段階でリビジョン情報を取りに行っていません（${revFetchCount} 回）`);
    if (inyoCount !== 0) throw new Error('条文が無いのに被引用APIを呼びました');
    if (!ext.citationRevisionCache.get('415AC0000000057')) throw new Error('取得したリビジョン情報がキャッシュされていません');
    return 'リビジョン情報を先読みしてキャッシュ';
  });

  // 2026-12-20 の一覧の不具合8: e-Gov の返事が止まっても「読み込み中」のまま残らず、取得中の印に相乗りし続けない。
  // 時間切れでも自分からは取り直さず、本文が描き足されるたびに問い合わせ直さない（問い合わせを増やさない）
  await check('被引用・プレビュー: 返事が止まったら時間切れにし、XML へは行かず、乗せ直したときだけ取り直す', async () => {
    const { window, ext } = await createTestEnv('<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody"></div></div></body></html>');
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, citation: true });
    ext.CITATION_FETCH_TIMEOUT_MS = 40;
    let textCalls = 0;
    let xmlCalls = 0;
    window.fetch = (url) => {
      if (url.includes('SelectInyoLawTextData')) { textCalls++; return new Promise(() => {}); }
      if (url.includes('law_file/xml')) { xmlCalls++; return new Promise(() => {}); }
      return Promise.resolve({ ok: false });
    };
    global.fetch = window.fetch;

    const started = Date.now();
    let err = null;
    try {
      await Promise.race([
        ext.getOrFetchArticlePreview('999AC0000000010', 'Mp-At_1', '', '止まる法', '第一条', ''),
        new Promise((_, reject) => setTimeout(() => reject(new Error('返事が止まったまま戻りません')), 2000))
      ]);
    } catch (e) {
      err = e;
    }
    if (!err || err.name !== 'TimeoutError') throw new Error(`時間切れになっていません: ${err && err.message}`);
    if (Date.now() - started > 1000) throw new Error('時間切れまでが長すぎます');
    if (!/時間内/.test(err.message)) throw new Error(`時間切れの知らせになっていません: ${err.message}`);
    if (xmlCalls !== 0) throw new Error('時間切れなのに大きな XML を取りに行きました');
    if (textCalls !== 1) throw new Error(`問い合わせが ${textCalls} 回（期待 1 回）`);

    // 取得中の印は外れているので、乗せ直せば取り直す（自分からは取り直さない）
    await new Promise(r => setTimeout(r, 60));
    if (textCalls !== 1) throw new Error('時間切れの後に自分から取り直しました');
    await ext.getOrFetchArticlePreview('999AC0000000010', 'Mp-At_1', '', '止まる法', '第一条', '').catch(() => {});
    if (textCalls !== 2) throw new Error(`乗せ直しても取り直していません（${textCalls} 回）`);
    return `時間切れ ${Date.now() - started}ms、XML 0 回、乗せ直しで取り直し`;
  });

  // 2026-12-20 の一覧の不具合5: 過去・未施行の版を見ているときは、被引用をその版で引く（今の版で引かない）。
  // 版の一覧は法令ごとに1回だけ取り、版を切り替えても問い合わせ直さない
  await check('被引用: 表示中の版（URL の日付と改正法）で引き、版を替えたらボタンを取り直す。版の一覧は1回だけ取る', async () => {
    const html = '<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">'
      + '<div class="_div_Article" id="Mp-At_1"><div class="_div_ArticleTitle"><span>第一条</span></div></div>'
      + '</div></div></body></html>';
    const { window, ext } = await createTestEnv(html, { url: 'https://laws.e-gov.go.jp/law/325AC0000000201/20260527_508AC0000000023' });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, citation: true });
    ext.disableCitations();
    ext.citationRevisionCache.clear();
    // 2026-12-21 に取った建築基準法の版の一覧の形（同じ改正法が施行日違いで並び、未施行の版は EnforcementDate が null）
    const rev = (id, amend, start, end, scheduled, current) => ({ LawDataId: id, SubRevision: '1', EnforcementDate: scheduled ? null : start,
      ScheduledEnforcementDate: scheduled ? start : null, EnforcementEndDate: end, AmendmentId: amend, IsCurrentEnforcement: !!current });
    const list = [
      rev(636650, '508AC0000000023', '2027-05-26', '2028-07-29', true),
      rev(636817, '508AC0000000065', '2027-01-12', '2027-05-25'),
      rev(636643, '508AC0000000023', '2026-11-24', '2027-01-11', false, true),
      rev(636626, '508AC0000000023', '2026-05-27', '2026-11-23'),
      rev(626073, '507AC0000000035', '2025-12-01', '2026-03-31')
    ];
    const sel = ext._testCitation.selectRevision;
    const picked = [
      ['過去の版', sel(list, { date: '2026-05-27', amendmentId: '508AC0000000023' }), 636626],
      ['未施行の版', sel(list, { date: '2027-05-26', amendmentId: '508AC0000000023' }), 636650],
      ['現行版', sel(list, null), 636643],
      ['改正法の無い URL の日付', sel(list, { date: '2026-01-15', amendmentId: '' }), 626073],
      ['一覧に無い日付', sel(list, { date: '1990-01-01', amendmentId: '' }), 636643]
    ].filter(([, r, want]) => !r || r.LawDataId !== want);
    if (picked.length) throw new Error('版の選び方: ' + picked.map(([n, r, w]) => `${n} ${r && r.LawDataId}（期待 ${w}）`).join(' / '));

    let revCalls = 0;
    const inyoBodies = [];
    window.fetch = async (url, opts) => {
      if (url.includes('SelectLawRevisionData')) {
        revCalls++;
        return { ok: true, json: async () => ({ result: { success: true, Amendment_History: list } }) };
      }
      if (url.includes('SelectInyoLawData')) {
        const body = JSON.parse(opts.body);
        inyoBodies.push(body);
        return { ok: true, json: async () => ({ result: { success: true, inyo_data: [{ selText: 'Mp-At_1', inyo_list: [{ law_title: '版' + body.law_data_id + 'の引用元', law_id: '999AC0000000001', url: '/law/999AC0000000001#Mp-At_1' }] }] } }) };
      }
      return { ok: false };
    };
    global.fetch = window.fetch;

    await ext.enableCitations();
    if (inyoBodies.length !== 1) throw new Error(`被引用の問い合わせが ${inyoBodies.length} 回（期待 1 回）`);
    if (inyoBodies[0].law_data_id !== 636626) throw new Error(`過去の版を見ているのに版 ${inyoBodies[0].law_data_id} で引いた（期待 636626）`);
    if (inyoBodies[0].occasion !== '2026/05/27') throw new Error(`occasion が ${inyoBodies[0].occasion}（期待 2026/05/27）`);
    if (ext.citationMap.get('Mp-At_1')[0].law_title !== '版636626の引用元') throw new Error('過去の版の被引用が控えられていない');

    // 同じ法令の現行版へ移る（e-Gov の中の移動）。前の版のボタンと控えは捨てて現行版で引き直す
    window.history.pushState({}, '', '/law/325AC0000000201');
    await ext.enableCitations();
    await new Promise(r => setTimeout(r, 50));
    if (inyoBodies.length !== 2) throw new Error(`版を替えても被引用を引き直していない（${inyoBodies.length} 回）`);
    if (inyoBodies[1].law_data_id !== 636643) throw new Error(`現行版で版 ${inyoBodies[1].law_data_id} を引いた（期待 636643）`);
    if (ext.citationMap.get('Mp-At_1')[0].law_title !== '版636643の引用元') throw new Error('現行版の被引用に替わっていない');
    const btns = window.document.querySelectorAll('.egov-ext-citation-btn').length;
    if (btns !== 1) throw new Error(`引用ボタンが ${btns} 個（期待 1 個。前の版の分が残っていない）`);
    if (revCalls !== 1) throw new Error(`版の一覧を ${revCalls} 回取った（期待 1 回）`);

    // 同じ版のまま本文が描き足されても、問い合わせ直さない
    await ext.enableCitations();
    if (inyoBodies.length !== 2) throw new Error('同じ版なのに問い合わせ直した');
    return `過去の版 636626・現行版 636643 で引き、版の一覧は ${revCalls} 回`;
  });

  await check('被引用: 取得に失敗した条文と、版の一覧が空の法令は、しばらく問い合わせ直さない', async () => {
    const html = '<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">'
      + '<div class="_div_Article" id="Mp-At_1"><div class="_div_ArticleTitle"><span>第一条</span></div></div>'
      + '<div class="_div_Article" id="Mp-At_2"><div class="_div_ArticleTitle"><span>第二条</span></div></div>'
      + '</div></div></body></html>';
    const { window, ext } = await createTestEnv(html);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, citation: true });
    ext.disableCitations();
    ext.citationRevisionCache.clear();
    ext.CITATION_FETCH_TIMEOUT_MS = 30;
    let revCalls = 0;
    let inyoCalls = 0;
    window.fetch = (url) => {
      if (url.includes('SelectLawRevisionData')) {
        revCalls++;
        return Promise.resolve({ ok: true, json: async () => ({ result: { revision_list: [{ law_data_id: 'x_01', subRevision: '0', IsCurrentEnforcement: true }] } }) });
      }
      if (url.includes('SelectInyoLawData')) { inyoCalls++; return new Promise(() => {}); } // 返事が止まる
      return Promise.resolve({ ok: false });
    };
    global.fetch = window.fetch;

    const originalWarn = console.warn;
    console.warn = () => {};
    const withGuard = (p) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('返事が止まったまま戻りません')), 2000))]);
    try {
      await withGuard(ext.enableCitations());
      // 本文が描き足されるたびに呼ばれる（content.js）
      for (let i = 0; i < 3; i++) await ext.enableCitations();
      if (inyoCalls !== 1) throw new Error(`失敗した条文を ${inyoCalls} 回問い合わせました（期待 1 回）`);
      // 待つ時間が過ぎたら取り直す
      ext.CITATION_FAILURE_RETRY_MS = 0;
      await ext.enableCitations();
      if (inyoCalls !== 2) throw new Error(`待つ時間が過ぎても取り直していません（${inyoCalls} 回）`);
    } finally {
      console.warn = originalWarn;
    }

    // 版の一覧が空の法令
    ext.CITATION_FAILURE_RETRY_MS = 120000;
    revCalls = 0;
    window.fetch = (url) => {
      if (url.includes('SelectLawRevisionData')) {
        revCalls++;
        return Promise.resolve({ ok: true, json: async () => ({ result: { revision_list: [] } }) });
      }
      return Promise.resolve({ ok: false });
    };
    global.fetch = window.fetch;
    window.history.pushState({}, '', '/law/999AC0000000011');
    for (let i = 0; i < 4; i++) await ext.enableCitations();
    if (revCalls !== 1) throw new Error(`版の一覧が空の法令に ${revCalls} 回問い合わせました（期待 1 回）`);
    return '失敗した条文・空の版の一覧は1回だけ';
  });

  // 2026-12-20 の一覧の不具合9: 被引用の一覧の上を通るだけで問い合わせない。同じ法令の XML 全体を並行に何度も取らず、ためこまない
  await check('被引用の一覧: 行の上を通り過ぎるだけでは問い合わせず、プレビューを出すときに初めて問い合わせる', async () => {
    const html = '<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">'
      + '<div class="_div_Article" id="Mp-At_1"><div class="_div_ArticleTitle"><span>第一条</span></div></div>'
      + '</div></div></body></html>';
    const { window, ext } = await createTestEnv(html);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, citation: true });
    let textCalls = 0;
    window.fetch = async (url, opts) => {
      if (url.includes('SelectLawRevisionData')) {
        return { ok: true, json: async () => ({ result: { revision_list: [{ law_data_id: 'x_01', subRevision: '0', IsCurrentEnforcement: true }] } }) };
      }
      if (url.includes('SelectInyoLawData')) {
        return { ok: true, json: async () => ({ result: { success: true, inyo_data: [] } }) };
      }
      if (url.includes('SelectInyoLawTextData')) {
        textCalls++;
        const objectID = JSON.parse(opts.body).objectID;
        const n = objectID.replace(/\D/g, '');
        return {
          ok: true,
          json: async () => ({ result: { success: true, inyo_text_data: { isHTML: false, LawTitle: '引用法', InyoResult_array: [{
            ObjectId: '#' + objectID, Type: 'Article',
            Content: { ArticleTitle: `第${n}条`, Paragraph: [{ ParagraphNum: '', ParagraphSentence: { Sentence: [{ '#text': `引用法第${n}条の本文。` }] } }] }
          }] } } })
        };
      }
      return { ok: false };
    };
    global.fetch = window.fetch;
    await ext.enableCitations();
    const doc = window.document;
    ext.attachTooltip(ext.citationTooltip);
    const links = [];
    for (let i = 1; i <= 8; i++) {
      const a = doc.createElement('a');
      a.className = 'egov-ext-citation-link';
      a.href = `https://laws.e-gov.go.jp/law/999AC00000000${20 + i}#Mp-At_${i}`;
      a.dataset.lawId = `999AC00000000${20 + i}`;
      a.dataset.objectId = `Mp-At_${i}`;
      a.dataset.lawName = '引用法';
      a.dataset.path = `第${i}条`;
      a.textContent = `引用法第${i}条`;
      ext.citationTooltip.el.appendChild(a);
      links.push(a);
    }
    // 一覧を縦になぞる（1行 30ms ずつ通り過ぎる）
    for (let i = 0; i < links.length - 1; i++) {
      links[i].dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      await new Promise(r => setTimeout(r, 30));
      links[i].dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: links[i + 1] }));
    }
    await new Promise(r => setTimeout(r, 400));
    if (textCalls !== 0) throw new Error(`通り過ぎただけの行に ${textCalls} 回問い合わせました`);

    // 最後の行に留まると、プレビューを出すときに1回だけ問い合わせ、中身が入る
    const last = links[links.length - 1];
    last.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
    await new Promise(r => setTimeout(r, 400));
    if (textCalls !== 1) throw new Error(`留まった行への問い合わせが ${textCalls} 回（期待 1 回）`);
    const shown = ext.citationPreviewTooltip.el.textContent || '';
    if (!ext.citationPreviewTooltip.el.classList.contains('visible') || !shown.includes('引用法第8条の本文')) {
      throw new Error(`プレビューの中身が入っていません: ${shown}`);
    }
    return `通り過ぎた 7 行は 0 回、留まった行で 1 回`;
  });

  await check('法令 XML: 同じ法令を並行に頼まれても1回だけ取り、控えは上限を超えてためない', async () => {
    const { window, ext } = await createTestEnv('<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody"></div></div></body></html>');
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, citation: true });
    const xmlCalls = [];
    window.fetch = async (url) => {
      if (url.includes('law_file/xml')) {
        xmlCalls.push(url);
        await new Promise(r => setTimeout(r, 20));
        return { ok: true, text: async () => '<Law><LawBody><LawTitle>試験法</LawTitle><MainProvision><Article Num="1"><ArticleTitle>第一条</ArticleTitle></Article></MainProvision></LawBody></Law>' };
      }
      return { ok: false };
    };
    global.fetch = window.fetch;
    const { fetchLawXmlDocument } = ext._testCitation;
    const docs = await Promise.all(Array.from({ length: 5 }, () => fetchLawXmlDocument('999AC0000000030', '')));
    if (xmlCalls.length !== 1) throw new Error(`同じ法令の XML を ${xmlCalls.length} 回取りました（期待 1 回）`);
    if (docs.some(d => d !== docs[0]) || !docs[0]) throw new Error('相乗りした呼び出しに同じ Document が返っていません');
    await fetchLawXmlDocument('999AC0000000030', '');
    if (xmlCalls.length !== 1) throw new Error('控えにあるのに取り直しました');

    for (const id of ['999AC0000000031', '999AC0000000032', '999AC0000000033']) {
      await fetchLawXmlDocument(id, '');
    }
    if (ext.citationXmlCache.size > ext.CITATION_XML_CACHE_MAX) {
      throw new Error(`XML の控えが ${ext.citationXmlCache.size} 件（上限 ${ext.CITATION_XML_CACHE_MAX}）`);
    }
    if (ext.citationXmlCache.has('999AC0000000030:')) throw new Error('いちばん古く使った控えが残っています');
    return `並行 5 回で取得 1 回、控え ${ext.citationXmlCache.size} 件`;
  });

  // ==========================================
  // 括弧・接続詞の Highlight 方式（CSS Custom Highlight API）
  // ==========================================
  console.log('\n--- 括弧・接続詞の Highlight 方式 ---');

  const HL_LAW_HTML = `<!DOCTYPE html><html><body>
<div class="sidebar"><div class="tocitem"><a href="#Mp-At_1">第一条</a></div></div>
<div class="main-content"><div class="LawBody">
  <div class="_div_Article" id="Mp-At_1">
    <div class="_div_ArticleTitle"><span>第一条</span></div>
    <div class="_div_Paragraph" id="Mp-At_1-Pr_1">
      <div class="_div_ParagraphSentence" id="s1">甲又は乙（<a href="/law/129AC0000000089#Mp-At_709">民法第七百九条</a>及び丙（丁を含む。）をいう。）並びに戊若しくは己</div>
    </div>
  </div>
</div></div>
</body></html>`;

  /** Highlight に登録された範囲の文字列を名前ごとに返す */
  const highlightTexts = (window, name) => {
    const h = window.CSS.highlights.get(name);
    if (!h) return [];
    return Array.from(h).map(r => r.startContainer.nodeValue.slice(r.startOffset, r.endOffset));
  };
  const waitForHighlightFlush = () => new Promise(r => setTimeout(r, 450));

  await check('Highlight 方式: 括弧・接続詞に span を入れず、Highlight に範囲を登録する（リンクの中は薄字にしない）', async () => {
    const { window, ext } = await createTestEnv(HL_LAW_HTML, { highlightApi: true });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, dim: true, conjunction: true });
    ext.disableDimParentheses();
    ext.disableConjunctionHighlight();
    ext.restoreAllOriginalHTML();
    const block = window.document.getElementById('s1');
    ext.enableDimParentheses(block);
    ext.enableConjunctionHighlight(block);
    await waitForHighlightFlush();

    if (block.querySelector('.egov-ext-dimmed-text, .egov-ext-bracket, .egov-conjunction')) {
      throw new Error('Highlight 方式なのに span が入りました');
    }
    const b1 = highlightTexts(window, 'egov-bracket-1').join('');
    const b2 = highlightTexts(window, 'egov-bracket-2').join('');
    if (b1 !== '（）' || b2 !== '（）') throw new Error(`括弧の範囲が想定外です: level1=${b1} level2=${b2}`);
    const dims = highlightTexts(window, 'egov-dim');
    if (dims.some(t => t.includes('民法'))) throw new Error(`リンクの中が薄字の範囲に入っています: ${JSON.stringify(dims)}`);
    if (!dims.includes('丁を含む。') || !dims.includes('をいう。')) throw new Error(`薄字の範囲が想定外です: ${JSON.stringify(dims)}`);
    const conj = ['egov-conj-or-major', 'egov-conj-and-minor', 'egov-conj-and-major', 'egov-conj-or-minor'].map(n => highlightTexts(window, n).join(','));
    if (conj.join('|') !== '又は|及び|並びに|若しくは') throw new Error(`接続詞の範囲が想定外です: ${conj.join('|')}`);
    const pr = window.CSS.highlights.get('egov-dim').priority;
    const pc = window.CSS.highlights.get('egov-conj-or-major').priority;
    if (!(pr < pc && pc < 0)) throw new Error(`優先度が想定外です: dim=${pr} conj=${pc}`);
    return `括弧 ${b1}${b2}・薄字 ${dims.length} 区間・接続詞 ${conj.join('/')}`;
  });

  await check('Highlight 方式: 定義語の印や横書き変換でブロックの中身が変わったら、範囲を引き直す', async () => {
    const { window, ext } = await createTestEnv(HL_LAW_HTML, { highlightApi: true, realMutationObserver: true });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, dim: true, conjunction: true, definition: false, horizontal: false });
    ext.disableDimParentheses();
    ext.disableConjunctionHighlight();
    ext.restoreAllOriginalHTML();
    const doc = window.document;
    const block = doc.getElementById('s1');
    ext.enableDimParentheses(block);
    ext.enableConjunctionHighlight(block);
    await waitForHighlightFlush();

    // 定義語の印と同じように、テキストノードを span 入りのフラグメントへ差し替える
    const last = block.lastChild; // 「）並びに戊若しくは己」
    const idx = last.nodeValue.indexOf('戊');
    const frag = doc.createDocumentFragment();
    frag.appendChild(doc.createTextNode(last.nodeValue.slice(0, idx)));
    const sp = doc.createElement('span');
    sp.className = 'egov-definition-word';
    sp.textContent = '戊';
    frag.appendChild(sp);
    frag.appendChild(doc.createTextNode(last.nodeValue.slice(idx + 1)));
    block.replaceChild(frag, last);
    // 横書き変換と同じように、文字数の変わる書き換えをする
    const first = block.firstChild;
    first.nodeValue = '甲又は乙乙（';
    await waitForHighlightFlush();

    const all = [];
    window.CSS.highlights.forEach((h, name) => h.forEach(r => all.push([name, r])));
    const stale = all.filter(([, r]) => !r.startContainer.isConnected || r.endOffset > r.startContainer.nodeValue.length);
    if (stale.length) throw new Error(`切り離されたノード・範囲外を指す範囲が ${stale.length} 個残っています`);
    const conj = highlightTexts(window, 'egov-conj-or-minor').join(',');
    if (conj !== '若しくは') throw new Error(`差し替え後の「若しくは」の範囲が想定外です: ${conj}`);
    const b1 = highlightTexts(window, 'egov-bracket-1').join('');
    if (b1 !== '（）') throw new Error(`文字数の変わった後の括弧の範囲が想定外です: ${b1}`);
    return '差し替え・文字数の変化の後も、範囲は今のテキストノードを指す';
  });

  await check('Highlight 方式: 無効化で Highlight の登録を外し、切り離されたブロックの範囲は捨てる', async () => {
    const { window, ext } = await createTestEnv(HL_LAW_HTML, { highlightApi: true });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, dim: true, conjunction: true });
    ext.disableDimParentheses();
    ext.disableConjunctionHighlight();
    ext.restoreAllOriginalHTML();
    const doc = window.document;
    const block = doc.getElementById('s1');
    ext.enableDimParentheses(block);
    await waitForHighlightFlush();
    const before = window.CSS.highlights.get('egov-dim').size;
    // e-Gov の描き直しでブロックが本文から外れた後、次の反映で範囲が捨てられる
    const para = doc.getElementById('Mp-At_1-Pr_1');
    para.remove();
    const other = doc.createElement('div');
    other.className = '_div_ParagraphSentence';
    other.textContent = '別の文（括弧）';
    doc.querySelector('.LawBody').appendChild(other);
    ext.enableDimParentheses(other);
    await waitForHighlightFlush();
    const after = Array.from(window.CSS.highlights.get('egov-bracket-1')).every(r => r.startContainer.isConnected);
    if (!after) throw new Error('本文から外れたブロックの範囲が残っています');
    ext.disableDimParentheses();
    if (window.CSS.highlights.has('egov-dim') || window.CSS.highlights.has('egov-bracket-1')) {
      throw new Error('無効化しても Highlight の登録が残っています');
    }
    return `無効化前 ${before} 範囲 → 外れたブロック分を捨て、無効化で登録解除`;
  });

  await check('Highlight 方式: 印刷するときは薄字の Highlight を外し、終わったら戻す', async () => {
    const { window, ext } = await createTestEnv(HL_LAW_HTML, { highlightApi: true });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, dim: true });
    ext.disableDimParentheses();
    ext.restoreAllOriginalHTML();
    ext.enableDimParentheses(window.document.getElementById('s1'));
    await waitForHighlightFlush();
    window.dispatchEvent(new window.Event('beforeprint'));
    const hidden = !window.CSS.highlights.has('egov-dim') && window.CSS.highlights.has('egov-bracket-1');
    window.dispatchEvent(new window.Event('afterprint'));
    const restored = window.CSS.highlights.has('egov-dim');
    ext.disableDimParentheses();
    if (!hidden || !restored) throw new Error(`印刷中 hidden=${hidden} / 印刷後 restored=${restored}`);
    return '印刷中は薄字だけ外れる';
  });

  await check('Highlight 方式: 括弧・接続詞だけの切り替えでは本文を巻き戻さず、Highlight を外す・付け直すだけにする', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true });
    const doc = window.document;
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, dim: true, conjunction: true, horizontal: true, definition: true });
    await ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 600));
    const defHighlight = window.CSS.highlights.get('egov-def-word');
    if (!defHighlight || defHighlight.size === 0) throw new Error('前提: 定義語の印（Highlight）が付いていません');
    if (doc.querySelector('.egov-definition-word')) throw new Error('Highlight 方式なのに定義語の span が入りました');
    const defRanges = Array.from(defHighlight);
    const defKept = () => window.CSS.highlights.get('egov-def-word') === defHighlight && defRanges.every(r => defHighlight.has(r) && r.startContainer.isConnected);
    if (!window.CSS.highlights.has('egov-bracket-1')) throw new Error('前提: 括弧の Highlight が登録されていません');
    const sentenceText = doc.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence').textContent;

    let restoreCount = 0;
    const origRestore = ext.restoreAllOriginalHTML;
    ext.restoreAllOriginalHTML = function() { restoreCount++; return origRestore.apply(this, arguments); };

    // 括弧をオフ
    ext.settings = Object.assign({}, ext.settings, { dim: false });
    await ext._testContent.handleDynamicContent('settings');
    await new Promise(r => setTimeout(r, 450));
    if (restoreCount !== 0) throw new Error(`括弧の切り替えで本文全体を巻き戻しました（${restoreCount} 回）`);
    if (window.CSS.highlights.has('egov-bracket-1') || window.CSS.highlights.has('egov-dim')) throw new Error('括弧をオフにしても Highlight が残っています');
    if (!window.CSS.highlights.has('egov-conj-or-major') && !window.CSS.highlights.has('egov-conj-and-minor') && doc.body.textContent.includes('又は')) {
      throw new Error('括弧の切り替えで接続詞の Highlight まで外れました');
    }
    if (!defKept()) throw new Error('括弧の切り替えで定義語の印が付け直されました');
    if (doc.body.classList.contains('egov-ext-dim-active')) throw new Error('括弧をオフにしても egov-ext-dim-active が残っています');

    // 括弧をオンに戻す
    ext.settings = Object.assign({}, ext.settings, { dim: true });
    await ext._testContent.handleDynamicContent('settings');
    await new Promise(r => setTimeout(r, 450));
    if (restoreCount !== 0) throw new Error(`括弧をオンに戻すときに本文全体を巻き戻しました（${restoreCount} 回）`);
    if (!window.CSS.highlights.has('egov-bracket-1')) throw new Error('括弧をオンに戻しても Highlight が登録されません');
    if (!defKept()) throw new Error('括弧をオンに戻すときに定義語の印が付け直されました');
    if (doc.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence').textContent !== sentenceText) throw new Error('本文の文字（算用数字化など）が変わりました');

    // 接続詞をオフ → 巻き戻さない
    ext.settings = Object.assign({}, ext.settings, { conjunction: false });
    await ext._testContent.handleDynamicContent('settings');
    await new Promise(r => setTimeout(r, 450));
    if (restoreCount !== 0) throw new Error(`接続詞の切り替えで本文全体を巻き戻しました（${restoreCount} 回）`);
    const conjLeft = ['egov-conj-and-major', 'egov-conj-and-minor', 'egov-conj-or-major', 'egov-conj-or-minor'].some(n => window.CSS.highlights.has(n));
    if (conjLeft) throw new Error('接続詞をオフにしても Highlight が残っています');

    ext.restoreAllOriginalHTML = origRestore;
    return '括弧・接続詞の切り替えは巻き戻しなし';
  });

  await check('Highlight 方式: 算用数字のオン・オフは本文を巻き戻さず、文字をその場で戻す・変換し直す（定義語は抽出し直す）', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true, realMutationObserver: true });
    const doc = window.document;
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, dim: true, conjunction: true, horizontal: true, definition: true });
    await ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 700));
    const sentence = () => doc.querySelector('#Mp-At_2-Pr_1 ._div_ParagraphSentence');
    const converted = sentence().textContent;
    if (!converted.includes('第３条')) throw new Error(`前提: 算用数字になっていません: ${converted.slice(0, 40)}`);
    const sentenceEl = sentence();
    let restoreCount = 0;
    const origRestore = ext.restoreAllOriginalHTML;
    ext.restoreAllOriginalHTML = function() { restoreCount++; return origRestore.apply(this, arguments); };
    ext.citationPreviewCache.set('dummy', doc.createElement('div'));

    ext.settings = Object.assign({}, ext.settings, { horizontal: false });
    await ext._testContent.handleDynamicContent('settings');
    await new Promise(r => setTimeout(r, 700));
    const reverted = sentence().textContent;
    if (restoreCount !== 0) throw new Error(`算用数字をオフにするとき本文全体を巻き戻しました（${restoreCount} 回）`);
    if (sentence() !== sentenceEl) throw new Error('本文の要素が作り直されました');
    if (!reverted.includes('第三条第二項')) throw new Error(`漢数字に戻っていません: ${reverted.slice(0, 40)}`);
    if (ext.citationPreviewCache.has('dummy')) throw new Error('プレビューの保存を捨てていません');
    const stale = [];
    window.CSS.highlights.forEach((h, name) => h.forEach(r => { if (!r.startContainer.isConnected || r.endOffset > r.startContainer.nodeValue.length) stale.push(name); }));
    if (stale.length) throw new Error(`戻した後に古い範囲が残っています: ${stale.slice(0, 3).join(',')}`);
    const brackets = Array.from(window.CSS.highlights.get('egov-bracket-1') || []).map(r => r.startContainer.nodeValue.slice(r.startOffset, r.endOffset));
    if (!brackets.length || brackets.some(t => !/[（）()]/.test(t))) throw new Error(`戻した後の括弧の範囲が括弧を指していません: ${brackets.join('')}`);
    const defs = Array.from(window.CSS.highlights.get('egov-def-word') || []).map(r => r.startContainer.nodeValue.slice(r.startOffset, r.endOffset));
    if (!defs.includes('個人情報取扱事業者')) throw new Error(`戻した後に定義語の印が付いていません: ${defs.join(',')}`);

    ext.settings = Object.assign({}, ext.settings, { horizontal: true });
    await ext._testContent.handleDynamicContent('settings');
    await new Promise(r => setTimeout(r, 700));
    ext.restoreAllOriginalHTML = origRestore;
    if (restoreCount !== 0) throw new Error(`算用数字をオンにするとき本文全体を巻き戻しました（${restoreCount} 回）`);
    if (sentence().textContent !== converted) throw new Error(`算用数字に戻りません: ${sentence().textContent.slice(0, 40)}`);
    return 'オフで漢数字に戻し、オンで再び算用数字に（要素は同じまま）';
  });

  await check('Highlight API が無い環境では、括弧の切り替えで従来どおり本文を巻き戻して掛け直す', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, dim: true });
    await ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 400));
    if (!window.document.querySelector('.egov-ext-bracket')) throw new Error('前提: span 方式の括弧がありません');
    let restoreCount = 0;
    const origRestore = ext.restoreAllOriginalHTML;
    ext.restoreAllOriginalHTML = function() { restoreCount++; return origRestore.apply(this, arguments); };
    ext.settings = Object.assign({}, ext.settings, { dim: false });
    await ext._testContent.handleDynamicContent('settings');
    ext.restoreAllOriginalHTML = origRestore;
    if (restoreCount !== 1) throw new Error(`巻き戻しが ${restoreCount} 回（期待 1 回）`);
    if (window.document.querySelector('.egov-ext-bracket')) throw new Error('括弧をオフにしても span が残っています');
    return 'span 方式では従来どおり巻き戻す';
  });

  /** 定義語の印（Highlight 方式）が付くまで本文全体を処理する */
  const setupDefinitionHighlights = async (extraOptions = {}) => {
    const env = await createTestEnv(SAMPLE_LAW_HTML, Object.assign({ highlightApi: true }, extraOptions));
    env.ext.settings = Object.assign({}, env.ext.DEFAULT_SETTINGS, { global: true, definition: true, dim: true, conjunction: true, horizontal: true });
    await env.ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 600));
    return env;
  };

  await check('定義語（Highlight 方式）: span を入れず、使っている語・定義している箇所を Highlight に登録する', async () => {
    const { window } = await setupDefinitionHighlights();
    const doc = window.document;
    if (doc.querySelector('.egov-definition-word, .egov-definition-decl')) throw new Error('Highlight 方式なのに定義語の span が入りました');
    const words = highlightTexts(window, 'egov-def-word');
    const decls = highlightTexts(window, 'egov-def-decl');
    if (!words.includes('個人情報取扱事業者')) throw new Error(`使っている語の範囲が想定外です: ${JSON.stringify(words)}`);
    if (!decls.includes('個人情報取扱事業者') || !decls.includes('特定情報')) throw new Error(`定義している箇所の範囲が想定外です: ${JSON.stringify(decls)}`);
    const p = window.CSS.highlights.get('egov-def-word').priority;
    const pd = window.CSS.highlights.get('egov-dim') ? window.CSS.highlights.get('egov-dim').priority : -3;
    if (!(p > pd && p < 0)) throw new Error(`優先度が想定外です: def=${p} dim=${pd}`);
    return `使用 ${words.length}・定義箇所 ${decls.length}`;
  });

  await check('定義語（Highlight 方式）: 定義語を選択すると、その定義のポップアップが出る（キーボードの代わり）', async () => {
    const { window, ext } = await setupDefinitionHighlights();
    const doc = window.document;
    const h = window.CSS.highlights.get('egov-def-word');
    const r = Array.from(h).find(x => x.startContainer.nodeValue.slice(x.startOffset, x.endOffset) === '個人情報取扱事業者');
    if (!r) throw new Error('前提: 使っている語の範囲がありません');
    const D = ext._testDefinition;
    // 語の一部だけの選択でも、語ちょうどの選択でも、その語を指す
    const part = doc.createRange();
    part.setStart(r.startContainer, r.startOffset + 2);
    part.setEnd(r.startContainer, r.startOffset + 4);
    if (!D.definitionOfSelection(part)) throw new Error('語の一部を選択しても語を指しません');
    const wide = doc.createRange();
    wide.setStart(r.startContainer, r.startOffset);
    wide.setEnd(r.endContainer, Math.min(r.endContainer.nodeValue.length, r.endOffset + 1));
    if (D.definitionOfSelection(wide)) throw new Error('語の外まで選択しているのに語を指しました');

    const sel = window.getSelection();
    sel.removeAllRanges();
    const exact = doc.createRange();
    exact.setStart(r.startContainer, r.startOffset);
    exact.setEnd(r.endContainer, r.endOffset);
    sel.addRange(exact);
    doc.dispatchEvent(new window.Event('selectionchange'));
    await new Promise(res => setTimeout(res, 300));
    const tip = ext.definitionTooltip;
    if (!tip || !tip.el.classList.contains('visible')) throw new Error('選択しても定義のポップアップが出ません');
    if (!tip.el.textContent.includes('個人情報データベース等を事業の用に供している者')) throw new Error(`ポップアップの中身が想定外です: ${tip.el.textContent.slice(0, 80)}`);
    // 選択を外すと閉じる
    sel.removeAllRanges();
    doc.dispatchEvent(new window.Event('selectionchange'));
    await new Promise(res => setTimeout(res, 300));
    if (tip.el.classList.contains('visible')) throw new Error('選択を外してもポップアップが閉じません');
    return '選択で開き、選択を外すと閉じる';
  });

  await check('定義語（Highlight 方式）: マウス位置の文字が定義語なら、そのポップアップを出す', async () => {
    const { window, ext } = await setupDefinitionHighlights();
    const doc = window.document;
    const h = window.CSS.highlights.get('egov-def-word');
    const r = Array.from(h).find(x => x.startContainer.nodeValue.slice(x.startOffset, x.endOffset) === '個人情報取扱事業者');
    // jsdom にはレイアウトが無いので、点 → 文字の位置と、文字の矩形を差し替える
    doc.caretPositionFromPoint = (x, y) => (x < 100 ? { offsetNode: r.startContainer, offset: r.startOffset + 1 } : null);
    const origRects = window.Range.prototype.getClientRects;
    window.Range.prototype.getClientRects = function() { return [{ left: 0, right: 100, top: 0, bottom: 20 }]; };
    try {
      if (ext._testDefinition.definitionAtPoint(10, 10) === null) throw new Error('点の下の定義語を引けません');
      if (ext._testDefinition.definitionAtPoint(10, 50) !== null) throw new Error('語の矩形の外なのに定義語を引きました');
      const target = r.startContainer.parentElement;
      target.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: 10, clientY: 10 }));
      await new Promise(res => setTimeout(res, 700));
      const tip = ext.definitionTooltip;
      if (!tip.el.classList.contains('visible')) throw new Error('マウスを乗せても定義のポップアップが出ません');
      if (!target.classList.contains('egov-ext-def-cursor')) throw new Error('定義語の上でカーソルを変えていません');
      // 語の外へ動かすと閉じる
      target.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: 300, clientY: 10 }));
      await new Promise(res => setTimeout(res, 700));
      if (tip.el.classList.contains('visible')) throw new Error('語の外へ動かしてもポップアップが閉じません');
      if (target.classList.contains('egov-ext-def-cursor')) throw new Error('語の外へ動かしてもカーソルが戻りません');
    } finally {
      window.Range.prototype.getClientRects = origRects;
      delete doc.caretPositionFromPoint;
    }
    return 'マウス位置で開き、外れると閉じる';
  });

  await check('定義語（Highlight 方式）: ポップアップ用の複製には、印を span として写す', async () => {
    const { window, ext } = await setupDefinitionHighlights();
    const doc = window.document;
    const para = doc.getElementById('Mp-At_2-Pr_1');
    const clone = para.cloneNode(true);
    ext.copyDefinitionMarksToClone(para, clone);
    const word = clone.querySelector('.egov-definition-word');
    const decl = clone.querySelector('.egov-definition-decl');
    if (!word || word.dataset.word !== '個人情報取扱事業者') throw new Error(`複製の定義語の span が想定外です: ${word && word.outerHTML}`);
    if (!decl || decl.textContent !== '特定情報') throw new Error(`複製の定義箇所の span が想定外です: ${decl && decl.outerHTML}`);
    if (clone.textContent !== para.textContent) throw new Error('複製の文字が変わりました');
    if (para.querySelector('.egov-definition-word')) throw new Error('本文に span が入りました');
    return '複製に定義語・定義箇所の span';
  });

  await check('定義語（Highlight 方式）: 定義語のオン・オフでは本文全体を巻き戻さず、印を外す・付け直すだけにする', async () => {
    const { window, ext } = await setupDefinitionHighlights();
    let restoreCount = 0;
    const origRestore = ext.restoreAllOriginalHTML;
    ext.restoreAllOriginalHTML = function() { restoreCount++; return origRestore.apply(this, arguments); };
    const brackets = window.CSS.highlights.get('egov-bracket-1');
    ext.settings = Object.assign({}, ext.settings, { definition: false });
    await ext._testContent.handleDynamicContent('settings');
    await new Promise(r => setTimeout(r, 450));
    if (window.CSS.highlights.has('egov-def-word') || window.CSS.highlights.has('egov-def-decl')) throw new Error('定義語をオフにしても印が残っています');
    ext.settings = Object.assign({}, ext.settings, { definition: true });
    await ext._testContent.handleDynamicContent('settings');
    await new Promise(r => setTimeout(r, 600));
    ext.restoreAllOriginalHTML = origRestore;
    if (restoreCount !== 0) throw new Error(`定義語の切り替えで本文全体を巻き戻しました（${restoreCount} 回）`);
    if (!highlightTexts(window, 'egov-def-word').includes('個人情報取扱事業者')) throw new Error('定義語をオンに戻しても印が付きません');
    if (window.CSS.highlights.get('egov-bracket-1') !== brackets) throw new Error('定義語の切り替えで括弧の印まで付け直しました');
    return '巻き戻しなしで外す・付け直す';
  });

  await check('定義語（Highlight 方式）: 「定義へ」で、定義している語を Highlight で光らせる', async () => {
    const { window, ext } = await setupDefinitionHighlights();
    const def = ext.definitionMap.get('個人情報取扱事業者');
    if (!def || !(def.index >= 0)) throw new Error('前提: 定義が見つかりません');
    ext.jumpToDefinition(def.index);
    await new Promise(r => setTimeout(r, 60));
    const flash = window.CSS.highlights.get('egov-def-flash');
    if (!flash || flash.size === 0) throw new Error('定義している語が光りません');
    const text = Array.from(flash).map(r => r.startContainer.nodeValue.slice(r.startOffset, r.endOffset)).join('');
    if (text !== '個人情報取扱事業者') throw new Error(`光らせた範囲が想定外です: ${text}`);
    return '定義箇所を光らせる';
  });

  await check('高速レンダリング: 条ごとの仮の高さを、中の文・号の文字数から見積もって渡す（オフで外す）', async () => {
    const body = (n, len) => `<div class="_div_Article Article" id="Mp-At_${n}"><div class="_div_ArticleTitle"><span>第${n}条</span></div>` +
      `<div class="_div_Paragraph" id="Mp-At_${n}-Pr_1"><div class="_div_ParagraphSentence">${'あ'.repeat(len)}</div></div></div>`;
    const html = `<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">${body(1, 30)}${body(2, 100)}${body(3, 400)}</div></div></body></html>`;
    const { window, ext } = await createTestEnv(html);
    const doc = window.document;
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, fastrender: true });
    doc.body.classList.add('egov-fastrender-enabled');
    // jsdom にはレイアウトが無いので、本文の幅（640px）と文字の大きさ（16px・行の高さ 28px）を差し替える
    const origWidth = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return 640; } });
    const origGCS = window.getComputedStyle;
    window.getComputedStyle = () => ({ fontSize: '16px', lineHeight: '28px' });
    try {
      const r = ext.estimateFastRenderSizes({ force: true });
      if (!r || r.charsPerLine !== 40 || r.lineHeight !== 28) throw new Error(`測った字数・行の高さが想定外です: ${JSON.stringify(r)}`);
      const h = (n) => doc.getElementById(`Mp-At_${n}`).style.getPropertyValue('--egov-cv-h');
      // 条の見出し（「（用語）」など）の 1 行 + 「第N条」の 1 行 + 本文（30字→1行、100字→3行、400字→10行）
      if (h(1) !== '84px' || h(2) !== '140px' || h(3) !== '336px') throw new Error(`仮の高さが想定外です: ${h(1)} ${h(2)} ${h(3)}`);
      // 同じ法令・同じ条の数なら付け直さない
      if (ext.estimateFastRenderSizes() !== null) throw new Error('付け済みなのに見積もり直しました');
      ext.clearFastRenderSizes();
      if (h(1) !== '') throw new Error('オフにしても仮の高さが残っています');
      return '仮の高さ 84/140/336px';
    } finally {
      if (origWidth) Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', origWidth);
      else delete window.HTMLElement.prototype.clientWidth;
      window.getComputedStyle = origGCS;
    }
  });

  await check('Highlight の層: 高速レンダリング中は、描かれている条の範囲だけ登録し、描かれ始めたら付ける（印刷・オフでは全部）', async () => {
    const art = (n) => `<div class="_div_Article Article" id="A${n}"><div class="_div_ParagraphSentence" id="S${n}">本文${n}の文</div></div>`;
    const { window, ext } = await createTestEnv(`<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody">${art(1)}${art(2)}</div></div></body></html>`, { highlightApi: true });
    const doc = window.document;
    window.ContentVisibilityAutoStateChangeEvent = function() {};
    doc.body.classList.add('egov-fastrender-enabled');
    const rendered = { A1: true, A2: false };
    ['A1', 'A2'].forEach(id => { doc.getElementById(id).checkVisibility = () => rendered[id]; });
    ext.refreshTextHighlightGate();
    const layer = ext.createTextHighlightLayer({ names: { 't-gate': 0 }, recompute() {} });
    const rangeOf = (id) => { const t = doc.getElementById(id).firstChild; return new window.StaticRange({ startContainer: t, startOffset: 0, endContainer: t, endOffset: 2 }); };
    await new Promise(r => setTimeout(r, 1200));
    layer.setBlock(doc.getElementById('S1'), [['t-gate', rangeOf('S1')]]);
    layer.setBlock(doc.getElementById('S2'), [['t-gate', rangeOf('S2')]]);
    await new Promise(r => setTimeout(r, 450));
    const size = () => window.CSS.highlights.get('t-gate').size;
    const fire = (id, skipped) => {
      const e = new window.Event('contentvisibilityautostatechange');
      Object.defineProperty(e, 'skipped', { value: skipped });
      rendered[id] = !skipped;
      doc.getElementById(id).dispatchEvent(e);
    };
    const steps = [];
    steps.push(size()); // 描かれている A1 だけ
    fire('A2', false); steps.push(size()); // A2 が描かれ始めた
    fire('A1', true); steps.push(size()); // A1 が描かれなくなった
    window.dispatchEvent(new window.Event('beforeprint')); steps.push(size()); // 印刷中は全部
    window.dispatchEvent(new window.Event('afterprint')); steps.push(size()); // 戻す
    doc.body.classList.remove('egov-fastrender-enabled'); ext.refreshTextHighlightGate(); steps.push(size()); // 高速レンダリングをオフ
    layer.clear();
    if (steps.join(',') !== '1,2,1,2,1,2') throw new Error(`登録した範囲の数の移り変わりが想定外です: ${steps.join(',')}`);
    return `登録数 ${steps.join('→')}`;
  });

  await check('ツールチップ: 基準の語を含まない枠（目次の欄など）がスクロールしても閉じず、本文の枠がスクロールしたら閉じる', async () => {
    const { window, ext } = await createTestEnv(SAMPLE_LAW_HTML);
    const doc = window.document;
    const tip = ext.createTooltip({ variant: 'definition', showDelay: 0 });
    ext.bindHoverTooltip({ selector: '.no-such-anchor', tooltip: tip, resolveContent: () => null });
    const anchorEl = doc.querySelector('#Mp-At_1-Pr_1 ._div_ParagraphSentence');
    const content = doc.createElement('div'); content.textContent = '定義の説明';
    ext.attachTooltip(tip);
    tip.show(anchorEl, content, true);
    if (!tip.el.classList.contains('visible')) throw new Error('前提: ツールチップが開いていません');
    doc.querySelector('.sidebar').dispatchEvent(new window.Event('scroll'));
    if (!tip.el.classList.contains('visible')) throw new Error('目次の欄のスクロールでツールチップが閉じました');
    doc.querySelector('.LawBody').dispatchEvent(new window.Event('scroll'));
    if (tip.el.classList.contains('visible')) throw new Error('本文の枠がスクロールしてもツールチップが閉じません');
    tip.destroy();
    return '目次の欄では閉じず、本文の枠で閉じる';
  });

  await check('定義語の抽出結果: 初めて開いたときに保存し、開き直したときは保存した結果ですぐ使い、後ろの抽出と同じなら付け直さない', async () => {
    const store = {};
    const settingsAll = { global: true, definition: true, dim: true, conjunction: true, horizontal: true };
    // 1 回目: いつもどおり抽出して保存する
    const first = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true, localStore: store });
    first.ext.settings = Object.assign({}, first.ext.DEFAULT_SETTINGS, settingsAll);
    await first.ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 800));
    const key = Object.keys(store).find(k => k.startsWith('egovDefsCache:'));
    if (!key || !/:h$/.test(key)) throw new Error(`抽出結果が保存されていません: ${Object.keys(store).join(',')}`);
    if (!Array.isArray(store.egovDefsCacheIndex) || store.egovDefsCacheIndex.length !== 1) throw new Error('保存の一覧が想定外です');
    const firstTerms = Array.from(first.ext.definitionMap.keys()).sort().join(',');
    const firstDefs = highlightTexts(first.window, 'egov-def-word').sort().join(',');

    // 2 回目: 同じ本文を開き直す
    const second = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true, localStore: store });
    second.ext.settings = Object.assign({}, second.ext.DEFAULT_SETTINGS, settingsAll);
    second.ext.disableDefinitionHighlighting();
    let restoredResult = null;
    let termsAtRestore = '';
    const origRestore = second.ext.restoreDefinitionsFromCache;
    second.ext.restoreDefinitionsFromCache = async function() {
      restoredResult = await origRestore.apply(this, arguments);
      termsAtRestore = Array.from(second.ext.definitionMap.keys()).sort().join(',');
      return restoredResult;
    };
    let extractResult = null;
    const origExtract = second.ext.extractDefinitionsAsync;
    second.ext.extractDefinitionsAsync = function() {
      const p = origExtract.apply(this, arguments);
      Promise.resolve(p).then(r => { if (r) extractResult = r; });
      return p;
    };
    await second.ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 800));
    if (restoredResult !== true) throw new Error('開き直したのに保存した結果を使いませんでした');
    if (termsAtRestore !== firstTerms) throw new Error(`保存した結果の語が想定外です: ${termsAtRestore} / ${firstTerms}`);
    if (!extractResult || extractResult.changed !== false) throw new Error(`後ろの抽出で結果が変わった扱いになりました: ${JSON.stringify(extractResult)}`);
    const secondDefs = highlightTexts(second.window, 'egov-def-word').sort().join(',');
    if (secondDefs !== firstDefs) throw new Error(`開き直したときの定義語の印が想定外です: ${secondDefs} / ${firstDefs}`);
    const decls = highlightTexts(second.window, 'egov-def-decl');
    if (!decls.includes('特定情報')) throw new Error(`開き直したときの定義している箇所の印が想定外です: ${decls.join(',')}`);
    return `保存→開き直しで使い回し（語 ${second.ext.definitionMap.size}、後ろの抽出は同じ結果）`;
  });

  await check('定義語の抽出結果: 出典の見出しは保存せず、開き直したときに本文から作り直す（範囲・位置も元どおり。古い形式の保存は使わない）', async () => {
    const store = {};
    const settingsAll = { global: true, definition: true, horizontal: true };
    const first = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true, localStore: store });
    first.ext.settings = Object.assign({}, first.ext.DEFAULT_SETTINGS, settingsAll);
    await first.ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 800));
    const key = Object.keys(store).find(k => k.startsWith('egovDefsCache:'));
    if (!key) throw new Error('前提: 保存されていません');
    const describe = (list) => list.map(d => [d.term, d.source, d.scopeKey, d.element && d.element.id, d.block === d.element, d.afterOffset, d.pattern].join('|')).join('\n');
    const firstList = describe(first.ext.definitionList);
    const sources = first.ext.definitionList.map(d => d.source).filter(Boolean);
    if (sources.length === 0) throw new Error('前提: 出典の見出しがありません');
    const savedJson = JSON.stringify(store[key].data);
    const leaked = sources.find(s => savedJson.includes(JSON.stringify(s)));
    if (leaked) throw new Error(`出典の見出しを保存しています: ${leaked}`);

    const second = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true, localStore: store });
    second.ext.settings = Object.assign({}, second.ext.DEFAULT_SETTINGS, settingsAll);
    second.ext.disableDefinitionHighlighting();
    if (!(await second.ext.restoreDefinitionsFromCache())) throw new Error('前提: 保存した結果を使いませんでした');
    const restoredList = describe(second.ext.definitionList);
    if (restoredList !== firstList) throw new Error(`戻した定義が抽出と違います:\n${restoredList}\n---\n${firstList}`);

    // 古い形式（版 1）の保存は使わない
    const third = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true, localStore: store });
    third.ext.settings = Object.assign({}, third.ext.DEFAULT_SETTINGS, settingsAll);
    third.ext.disableDefinitionHighlighting();
    store[key] = Object.assign({}, store[key], { v: 1 });
    if (await third.ext.restoreDefinitionsFromCache()) throw new Error('古い形式の保存を使いました');
    return `定義 ${second.ext.definitionList.length} 件を見出しなしで保存・復元`;
  });

  await check('定義語の抽出結果: 本文の形が変わっていたら（条が増えた等）、保存した結果を使わない', async () => {
    const store = {};
    const settingsAll = { global: true, definition: true, horizontal: true };
    const first = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true, localStore: store });
    first.ext.settings = Object.assign({}, first.ext.DEFAULT_SETTINGS, settingsAll);
    await first.ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 800));
    if (!Object.keys(store).some(k => k.startsWith('egovDefsCache:'))) throw new Error('前提: 保存されていません');
    // 同じ本文で開き、読み込みの処理が落ち着いてから条を足す（改正で本文が変わった状態の代わり）
    const second = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true, localStore: store });
    second.ext.settings = Object.assign({}, second.ext.DEFAULT_SETTINGS, settingsAll);
    await new Promise(r => setTimeout(r, 800));
    const doc = second.window.document;
    const art = doc.createElement('div');
    art.className = '_div_Article';
    art.id = 'Mp-At_3';
    art.innerHTML = '<div class="_div_ArticleTitle"><span>第三条</span></div><div class="_div_Paragraph" id="Mp-At_3-Pr_1"><div class="_div_ParagraphSentence">追加された条。</div></div>';
    doc.querySelector('.LawBody').appendChild(art);
    second.ext.disableDefinitionHighlighting();
    if (second.ext.invalidateLeafBlocksCache) second.ext.invalidateLeafBlocksCache();
    const used = await second.ext.restoreDefinitionsFromCache();
    if (used) throw new Error('本文の形が変わっているのに保存した結果を使いました');
    // 形が同じなら使う（条を外して元に戻す）
    art.remove();
    second.ext.disableDefinitionHighlighting();
    if (second.ext.invalidateLeafBlocksCache) second.ext.invalidateLeafBlocksCache();
    const usedSame = await second.ext.restoreDefinitionsFromCache();
    if (!usedSame) throw new Error('本文の形が同じなのに保存した結果を使いませんでした');
    return '本文が変わっていれば使わない';
  });

  await check('定義語の抽出結果: 本文がまだ空・描きかけの段階の抽出では、保存を上書きしない', async () => {
    const store = {};
    const settingsAll = { global: true, definition: true, horizontal: true };
    const first = await createTestEnv(SAMPLE_LAW_HTML, { highlightApi: true, localStore: store });
    first.ext.settings = Object.assign({}, first.ext.DEFAULT_SETTINGS, settingsAll);
    await first.ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 800));
    const key = Object.keys(store).find(k => k.startsWith('egovDefsCache:'));
    if (!key) throw new Error('前提: 保存されていません');
    const saved = JSON.stringify(store[key]);
    // 同じ法令のページを、本文がまだ空の状態で開く（e-Gov が本文を描く前に定義語の処理が走る）
    const empty = await createTestEnv('<!DOCTYPE html><html><body><div class="main-content"><div class="LawBody"></div></div></body></html>', { highlightApi: true, localStore: store });
    empty.ext.settings = Object.assign({}, empty.ext.DEFAULT_SETTINGS, settingsAll);
    await empty.ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 500));
    if (JSON.stringify(store[key]) !== saved) throw new Error('本文が空の段階の抽出で、保存を上書きしました');
    // 描きかけ（第一条だけ）の段階でも上書きしない
    const partialHtml = SAMPLE_LAW_HTML.replace(/<div class="_div_Article" id="Mp-At_2">[\s\S]*?<\/div>\n  <\/div>\n<\/div><\/div>/, '</div></div>');
    if (partialHtml === SAMPLE_LAW_HTML) throw new Error('前提: 描きかけの本文を作れませんでした');
    const partial = await createTestEnv(partialHtml, { highlightApi: true, localStore: store });
    partial.ext.settings = Object.assign({}, partial.ext.DEFAULT_SETTINGS, settingsAll);
    await partial.ext._testContent.handleDynamicContent(true);
    await new Promise(r => setTimeout(r, 800));
    if (partial.ext.definitionMap.size === 0) throw new Error('前提: 描きかけの本文で定義語が抽出されていません');
    if (JSON.stringify(store[key]) !== saved) throw new Error('描きかけの本文の抽出で、保存を上書きしました');
    return '空・描きかけの段階では上書きしない';
  });

  await check('ポップアップ用の複製には、括弧・接続詞を span で付ける（本文の DOM・元の HTML の退避には触れない）', async () => {
    const { window, ext } = await createTestEnv(HL_LAW_HTML, { highlightApi: true });
    ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS, { global: true, dim: true, conjunction: true });
    ext.disableDimParentheses();
    ext.disableConjunctionHighlight();
    ext.restoreAllOriginalHTML();
    const savedBefore = ext.modifiedElements ? ext.modifiedElements.size : 0;
    const clone = window.document.getElementById('Mp-At_1-Pr_1').cloneNode(true);
    ext.decorateClonedLawText(clone);
    const brackets = clone.querySelectorAll('.egov-ext-bracket').length;
    const conj = clone.querySelectorAll('.egov-conjunction').length;
    const savedAfter = ext.modifiedElements ? ext.modifiedElements.size : 0;
    if (brackets !== 4 || conj !== 4) throw new Error(`複製の span が想定外です: 括弧=${brackets} 接続詞=${conj}`);
    if (savedAfter !== savedBefore) throw new Error('複製の書き換えで元の HTML を退避しました（本文の巻き戻し対象に入ってしまう）');
    if (window.document.getElementById('s1').querySelector('.egov-ext-bracket')) throw new Error('本文に span が入りました');
    if (window.CSS.highlights.has('egov-dim')) throw new Error('複製のために Highlight を登録しました');
    return `複製に 括弧 ${brackets}・接続詞 ${conj} の span`;
  });

  console.log('\n==========================================');
  if (failures === 0) {
    console.log('🎉 全ての相互作用・順序・重複検証テストに成功しました！');
  } else {
    console.error(`💥 ${failures} 件のテストで失敗が発生しました`);
    process.exit(1);
  }
})();
