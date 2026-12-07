/**
 * utils.js
 * 
 * 共通設定、非同期タスク制御、DOMユーティリティ、漢数字変換などの
 * 汎用ヘルパー関数および共有状態を管理するモジュール。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  /**
   * デバッグログを出力するかどうか。
   * 開発時は DevTools のコンソールで `window.egovExt.DEBUG = true` を実行すると有効になる。
   * @type {boolean}
   */
  ext.DEBUG = false;

  /**
   * ext.DEBUG が有効なときだけコンソールに出力するログ関数。
   * エラーは常に出したいので console.error をそのまま使うこと。
   * @param {...*} args
   */
  ext.log = function(...args) {
    if (ext.DEBUG) console.log('egov-ext:', ...args);
  };

  /**
   * グローバルな設定状態を保持するオブジェクト。
   * デフォルト値の定義は js/settings.js（ext.DEFAULT_SETTINGS）に一本化されている。
   * @type {Object<string, boolean>}
   */
  ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS);

  /**
   * 法令本文のメインコンテナを指すセレクタ。
   * closest() などに渡す際は、カンマ区切りの1回の呼び出しで祖先を1度だけ遡れる。
   * @type {string}
   */
  ext.LAW_CONTAINER_SELECTOR = '.LawBody, .main-content, .provisiontext, article.law';

  /**
   * 目次・サイドバーを指すセレクタ（変換対象から除外する領域）
   * @type {string}
   */
  ext.SIDEBAR_SELECTOR = '.sidebar, #sidebar, .toc';

  /**
   * 拡張機能自身が挿入した自作UI要素を指すセレクタ
   * @type {string}
   */
  ext.SELF_UI_SELECTOR = '.egov-ext-tip, .egov-ext-header-container, #egov-ext-jump-container, #egov-ext-fav-btn, #egov-ext-quick-toggles, #egov-ext-himotoki-btn, #egov-ext-search-btn, #egov-ext-settings-btn, .egov-ext-citation-btn, .egov-ext-backref-btn, .egov-ext-note-flag, .egov-ext-mk-toolbar, .egov-ext-mk-card, .egov-ext-return, #egov-ext-return';

  /**
   * プレビュー見出し要素（ArticleTitle / ParagraphNum / ItemTitle）内のテキストノードへ変換を適用し、
   * 子要素（ruby や span 等）を破壊せずに末尾の全角スペースを1つに揃える。
   * @param {HTMLElement} el
   * @param {Function|null} converter
   */
  function formatInlineHeading(el, converter) {
    if (!el) return;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null, false);
    const textNodes = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parentTag = node.parentNode && node.parentNode.tagName ? node.parentNode.tagName.toUpperCase() : '';
      if (parentTag === 'RT' || parentTag === 'RP') continue;
      if (converter && node.nodeValue) {
        const converted = converter(node.nodeValue);
        if (converted !== node.nodeValue) {
          node.nodeValue = converted;
        }
      }
      textNodes.push(node);
    }
    if (!textNodes.some(n => n.nodeValue.trim().length > 0)) return;
    for (let i = textNodes.length - 1; i >= 0; i--) {
      const node = textNodes[i];
      const trimmed = node.nodeValue.replace(/[　 ]+$/, '');
      if (trimmed !== node.nodeValue) {
        node.nodeValue = trimmed;
      }
      if (trimmed.length > 0) break;
    }
    if (el.lastChild && el.lastChild.nodeType === Node.TEXT_NODE) {
      el.lastChild.nodeValue += '　';
    } else {
      el.appendChild(document.createTextNode('　'));
    }
  }

  /**
   * アラビア数字（半角・全角）を漢数字に変換する。非数字文字（すでに漢数字の部分等）はそのまま残す。
   * @param {string|number} input
   * @returns {string}
   */
  ext.arabicToKanji = function(input) {
    if (input === null || input === undefined) return '';
    const str = ext.toHalfWidthArabic ? ext.toHalfWidthArabic(String(input)) : String(input);
    return str.replace(/[0-9]+/g, (numStr) => {
      if (numStr.length > 16) return numStr;
      let n = parseInt(numStr, 10);
      if (isNaN(n) || !Number.isSafeInteger(n)) return numStr;
      if (n === 0) return '〇';
      const digits = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
      const smallUnits = ['', '十', '百', '千'];
      const largeUnits = ['', '万', '億', '兆'];
      let result = '';
      let largeIdx = 0;
      while (n > 0 && largeIdx < largeUnits.length) {
        const chunk = n % 10000;
        if (chunk > 0) {
          let chunkStr = '';
          let c = chunk;
          for (let u = 0; u < 4 && c > 0; u++) {
            const d = c % 10;
            if (d > 0) {
              const dStr = (d === 1 && u > 0 && !(u === 3 && largeIdx > 0)) ? '' : digits[d];
              chunkStr = dStr + smallUnits[u] + chunkStr;
            }
            c = Math.floor(c / 10);
          }
          result = chunkStr + largeUnits[largeIdx] + result;
        }
        n = Math.floor(n / 10000);
        largeIdx++;
      }
      return n > 0 ? numStr : result;
    });
  };
  ext.toKanjiNumber = ext.arabicToKanji;

  /**
   * 非同期実行タスクの追跡管理オブジェクト（多重起動防止およびキャンセル排他制御用）
   * @type {Object<string, Object|null>}
   */
  ext.activeTasks = {
    horizontal_leaf: null,
    horizontal_side: null,
    horizontal_item: null,
    horizontal_para: null,
    dim: null,
    conjunction: null,
    delegation: null,
    definitionExtract: null,
    definitionHighlight: null
  };

  /**
   * 目次（TOC）操作状態の管理用グローバル変数
   * @type {boolean}
   */
  ext.isTOCInteracting = false;

  /**
   * 目次操作サスペンド解除用のタイマーID
   * @type {number|null}
   */
  ext.tocInteractionTimeout = null;

  /**
   * 定義語キャッシュマップ
   * @type {Map<string, Object>}
   */
  ext.definitionMap = new Map();

  /**
   * 変更が加えられたDOM要素のセット
   * @type {Set<HTMLElement>}
   */
  ext.modifiedElements = ext.modifiedElements || new Set();

  const ORIGINAL_HTML_TARGET_SELECTOR = [
    '._div_ParagraphSentence', '.ParagraphSentence',
    '._div_ItemSentence', '.ItemSentence',
    '._div_SubitemSentence', '.SubitemSentence',
    '._div_ParagraphNum', '.ParagraphNum',
    '._div_ItemTitle', '.ItemTitle',
    '._div_ArticleTitle', '.ArticleTitle',
    '._div_ArticleCaption', '.ArticleCaption'
  ].join(', ');

  /**
   * 対象要素の元のHTMLを保存する関数
   * @param {HTMLElement} element
   */
  ext.saveOriginalHTML = function(element) {
    if (!element) return;

    // 高速パス: この要素自身が既に退避済みなら、祖先セレクタ探索を丸ごとスキップする
    if (element._egov_originalHTML !== undefined) {
      return;
    }

    // 自作UIおよび目次（サイドバー）の要素は対象外とする
    if (element.closest && (element.closest(ext.SIDEBAR_SELECTOR) || element.closest(ext.SELF_UI_SELECTOR))) {
      return;
    }

    // 親子要素の二重管理・復元競合（親による子の復元上書き）を防ぐため、
    // 互いに包含関係を持たない末端の行・文ブロックコンテナを特定して退避する
    const target = element.closest ? element.closest(ORIGINAL_HTML_TARGET_SELECTOR) : null;
    const actualElement = target || element;

    if (actualElement._egov_originalHTML === undefined) {
      // innerHTML は1回だけ読み取り、'egov-ext-' を含む場合のみ自作UI除去のためのクローンを行う
      // （SELF_UI_SELECTOR はすべて .egov-ext-* / #egov-ext-* のため、含まなければ querySelector は不要）
      const rawHTML = actualElement.innerHTML;
      if (actualElement.firstElementChild && rawHTML.indexOf('egov-ext-') !== -1 &&
          actualElement.querySelector && actualElement.querySelector(ext.SELF_UI_SELECTOR)) {
        const clone = actualElement.cloneNode(true);
        const selfUIs = clone.querySelectorAll(ext.SELF_UI_SELECTOR);
        for (let i = 0; i < selfUIs.length; i++) {
          selfUIs[i].remove();
        }
        actualElement._egov_originalHTML = clone.innerHTML;
      } else {
        actualElement._egov_originalHTML = rawHTML;
      }
      ext.modifiedElements.add(actualElement);
    }
  };

  /**
   * 保存されたすべての要素のHTMLを元に戻す関数
   */
  ext.restoreAllOriginalHTML = function() {
    if (ext.invalidateLeafBlocksCache) ext.invalidateLeafBlocksCache();
    if (ext.modifiedElements) {
      ext.modifiedElements.forEach(element => {
        if (element.isConnected && element._egov_originalHTML !== undefined) {
          element.innerHTML = element._egov_originalHTML;
        }
        delete element._egov_originalHTML;
        delete element._egov_horizDone;
        delete element._egov_itemDone;
        delete element._egov_paraDone;
        delete element._egov_dimDone;
        delete element._egov_conjDone;
        delete element._egov_defGen;
        delete element._egov_defText;
      });
      ext.modifiedElements.clear();
    }
  };

  /**
   * ページ内に Shadow Root が存在するかどうかのフラグ。
   * false の場合は Shadow DOM を考慮した重い探索をすべて省略できる（高速化の要）。
   * @type {boolean}
   */
  ext.hasShadowRoots = false;

  /**
   * Shadow Root の初回全走査が完了したかどうかのフラグ。
   * 完了後は、Shadow Root が1つも無かった場合に再走査をスキップする。
   * @type {boolean}
   */
  ext.shadowScanCompleted = false;

  /**
   * グローバルなDOM監視用Observer（content.jsで実体化）
   * @type {MutationObserver|null}
   */
  ext.globalDOMObserver = null;

  /**
   * 特定の非同期タスクを中断する関数
   * @param {string} name - タスク識別名
   */
  ext.cancelTask = function(name) {
    if (ext.activeTasks[name]) {
      ext.activeTasks[name].cancelled = true;
      ext.activeTasks[name] = null;
    }
  };

  /**
   * すべての非同期タスクを中断する関数（除外タスク指定可能）
   * @param {string[]|string} [excludeNames=[]] - 中断対象外とするタスク名
   */
  ext.cancelAllTasks = function(excludeNames = []) {
    const excludeSet = new Set(Array.isArray(excludeNames) ? excludeNames : [excludeNames]);
    for (const name in ext.activeTasks) {
      if (excludeSet.has(name)) continue;
      ext.cancelTask(name);
    }
  };

  /**
   * 本文の書き換えに使う DocumentFragment を、画面に出していない作業用の文書の上に作る。
   *
   * Chrome はアクセシビリティ機能が働いているとき（macOS で入力メソッド・パスワード管理・
   * ウィンドウ管理などのアプリがアクセシビリティ API を使うと自動で働く）、画面の文書に
   * 要素が入るたびに重い処理（地方税法の大きさで 1 要素あたり約 30µs）を挟む。
   * 画面の文書で作った DocumentFragment に span を入れると、そこで 1 回、本文へ移すときに
   * もう 1 回払うことになるため、フラグメントだけ別の文書に置いて本文へ入る 1 回だけにする。
   * （span などの要素そのものは、これまでどおり document.createElement で作ってよい）
   * @returns {DocumentFragment}
   */
  let fragmentBuilderDoc = null;
  ext.createDetachedFragment = function() {
    if (!fragmentBuilderDoc) {
      try {
        fragmentBuilderDoc = document.implementation.createHTMLDocument('');
      } catch (e) {
        fragmentBuilderDoc = document;
      }
    }
    return fragmentBuilderDoc.createDocumentFragment();
  };

  // =====================================================================
  // 本文の文字に、DOM を変えずに色を付ける層（CSS Custom Highlight API）
  //
  // 括弧の薄字化・虹色カッコ・接続詞の色分けは、span を入れずに StaticRange を Highlight に登録して色を付ける。
  // span を入れる方式は、Chrome のアクセシビリティ機能が働いていると 1 要素ごとに約 30µs かかり、
  // 地方税法では括弧と接続詞だけで約 3 秒かかっていた。
  //
  // 注意（実測にもとづく）:
  // - Chrome は Highlight のどれかが変わるたびに、登録してある全範囲を検証し直す（1 範囲あたり約 1.5µs。
  //   地方税法の括弧と接続詞で約 7 万範囲 → 1 回約 100ms）。そこで変更はためておき、まとめて反映する
  //   （最初の 1 回は即時。以降は範囲の数に応じた間隔を空ける）。
  // - StaticRange は DOM が変わっても追従しない。横書き変換で文字数が変わったり、定義語の印でテキストノードが
  //   差し替わったりしたブロックは、MutationObserver で見つけて引き直す。
  // - 本文から切り離されたブロック（e-Gov の描き直し）の範囲は、反映のたびに捨てる。
  // =====================================================================

  /**
   * 範囲の変更をまとめて反映する最短の間隔（ミリ秒）
   * @type {number}
   */
  const TEXT_HIGHLIGHT_MIN_FLUSH_INTERVAL_MS = 300;

  /**
   * 反映の間隔を範囲の数から決める係数（範囲数 ÷ この値 = 間隔ミリ秒）。
   * 7 万範囲で約 0.7 秒おきにし、検証に使う時間をおおむね 1 割台に抑える
   * @type {number}
   */
  const TEXT_HIGHLIGHT_RANGES_PER_MS = 100;

  /** @type {Set<Object>} 作成済みの層 */
  const textHighlightLayers = new Set();
  let textHighlightFlushQueued = false;
  let textHighlightFlushTimer = null;
  let textHighlightLastFlushAt = -Infinity;
  let textHighlightObserver = null;
  let textHighlightObservedRoot = null;

  const highlightNow = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

  /**
   * この環境で CSS Custom Highlight API（StaticRange を含む）が使えるか
   * @returns {boolean}
   */
  ext.supportsTextHighlights = function() {
    try {
      return typeof CSS !== 'undefined' && !!CSS && !!CSS.highlights && typeof CSS.highlights.set === 'function' &&
        typeof Highlight === 'function' && typeof StaticRange === 'function';
    } catch (e) {
      return false;
    }
  };

  function countTextHighlightRanges() {
    let total = 0;
    textHighlightLayers.forEach(layer => { total += layer._rangeCount(); });
    return total;
  }

  function runTextHighlightFlush() {
    textHighlightFlushQueued = false;
    if (textHighlightFlushTimer !== null) {
      clearTimeout(textHighlightFlushTimer);
      textHighlightFlushTimer = null;
    }
    textHighlightLastFlushAt = highlightNow();
    textHighlightLayers.forEach(layer => {
      try {
        layer._flush();
      } catch (e) {
        console.error('egov-ext: Failed to apply text highlights:', e);
      }
    });
  }

  /**
   * 画面に出ているあたりで範囲を付けたブロック（中身が変わって引き直すときも、すぐ反映する）
   * @type {WeakSet<Element>}
   */
  let nearViewportBlocks = new WeakSet();
  let textHighlightUrgentQueued = false;

  /**
   * 範囲の変更を反映する。urgent のとき（画面に出ているあたりの変更）は間隔を待たずに、
   * いまの処理の塊が終わったところ（マイクロタスク）で反映する
   * @param {boolean} [urgent=false]
   */
  function scheduleTextHighlightFlush(urgent = false) {
    if (urgent) {
      if (textHighlightUrgentQueued) return;
      textHighlightUrgentQueued = true;
      textHighlightFlushQueued = true;
      const run = () => {
        textHighlightUrgentQueued = false;
        if (textHighlightFlushQueued) runTextHighlightFlush();
      };
      if (typeof queueMicrotask === 'function') queueMicrotask(run);
      else Promise.resolve().then(run);
      return;
    }
    if (textHighlightFlushQueued) return;
    textHighlightFlushQueued = true;
    const interval = Math.max(TEXT_HIGHLIGHT_MIN_FLUSH_INTERVAL_MS, countTextHighlightRanges() / TEXT_HIGHLIGHT_RANGES_PER_MS);
    const wait = textHighlightLastFlushAt + interval - highlightNow();
    if (wait <= 0) {
      // 間が空いていれば、いま処理している塊（画面に出ている所）を待たせずに出す。
      // 同じターンで処理した括弧と接続詞をまとめて 1 回にするため、マイクロタスクで反映する
      const run = () => { if (textHighlightFlushQueued) runTextHighlightFlush(); };
      if (typeof queueMicrotask === 'function') queueMicrotask(run);
      else Promise.resolve().then(run);
    } else {
      textHighlightFlushTimer = setTimeout(runTextHighlightFlush, wait);
    }
  }

  /**
   * 範囲を付けたブロックの中の DOM が変わったら、そのブロックを引き直す
   * @param {MutationRecord[]} records
   */
  function onTextHighlightMutations(records) {
    if (textHighlightLayers.size === 0) return;
    const touched = new Set();
    for (let i = 0; i < records.length; i++) {
      let n = records[i].target;
      if (n && n.nodeType !== 1) n = n.parentNode;
      for (; n && n.nodeType === 1; n = n.parentNode) {
        let tracked = false;
        textHighlightLayers.forEach(layer => { if (!tracked && layer.hasBlock(n)) tracked = true; });
        if (tracked) {
          touched.add(n);
          break;
        }
        if (n === textHighlightObservedRoot) break;
      }
    }
    if (touched.size === 0) return;
    touched.forEach(block => {
      textHighlightLayers.forEach(layer => {
        if (!layer.hasBlock(block)) return;
        try {
          layer._recompute(block);
        } catch (e) {
          console.error('egov-ext: Failed to recompute text highlights:', e);
        }
      });
    });
  }

  /**
   * 範囲を付ける本文の枠を見張る（ブロックの中身が変わったら引き直すため）
   * @param {Node} root
   */
  ext.watchTextHighlightRoot = function(root) {
    if (!root || typeof MutationObserver === 'undefined') return;
    if (textHighlightObserver && textHighlightObservedRoot === root) return;
    if (!textHighlightObserver) textHighlightObserver = new MutationObserver(onTextHighlightMutations);
    textHighlightObserver.disconnect();
    textHighlightObservedRoot = root;
    try {
      textHighlightObserver.observe(root, { childList: true, characterData: true, subtree: true });
    } catch (e) {
      textHighlightObservedRoot = null;
    }
  };

  function stopWatchingIfIdle() {
    let any = false;
    textHighlightLayers.forEach(layer => { if (layer._active()) any = true; });
    if (any || !textHighlightObserver) return;
    // まだ届いていない記録は、消した後の範囲に対するものなので捨てる
    textHighlightObserver.takeRecords();
    textHighlightObserver.disconnect();
    textHighlightObservedRoot = null;
  }

  // ---------------------------------------------------------------------
  // 描かれている条の範囲だけを Highlight に登録する
  //
  // Chrome は Highlight の範囲が多いほど、スクロールで新しい条が描かれるたびに重くなる
  // （地方税法の約 10 万範囲で、スクロール中に 50ms を超えるフレームが 25 回前後。色を切るとほぼ 0 回）。
  // 高速レンダリング（content-visibility:auto）が効いていると、画面外の条はそもそも描かれていないので、
  // その範囲は登録しておかず、条が描かれ始めたとき（contentvisibilityautostatechange）に付ける。
  // 範囲の計算は全部済ませて手元に持っておくので、付け外しは Highlight への出し入れだけで済む。
  // 高速レンダリングがオフ・このイベントが無いブラウザ・印刷中は、全部登録する。
  // ---------------------------------------------------------------------

  /**
   * 高速レンダリングを掛ける要素（style.css の「7. レンダリングの高速化」と同じ並び。js/fastrender.js も使う）
   * @type {string}
   */
  ext.FASTRENDER_TARGET_SELECTOR = [
    '._div_Article', '.Article', 'article.article',
    '._div_SupplProvision', '.SupplProvision', 'section.supplprovision',
    '.AppdxTable', '._div_AppdxTable', '.TableStruct', '._div_TableStruct',
    '.AppdxFig', '._div_AppdxFig', '.AppdxNote', '._div_AppdxNote',
    '.Preamble', '._div_Preamble', '.EnactStatement', '._div_EnactStatement'
  ].join(', ');

  /** 条（高速レンダリングの対象）→ いま描かれているか（イベントで更新。分からないときは checkVisibility で調べる） */
  let renderedTargets = new WeakMap();
  /** ブロック → それを含むいちばん内側の高速レンダリングの対象（無ければ null） */
  let blockFastRenderTarget = new WeakMap();
  let textHighlightPrinting = false;

  /**
   * 描かれている条の分だけ登録する扱いが働いているか
   * @returns {boolean}
   */
  function renderGateActive() {
    if (textHighlightPrinting) return false;
    if (typeof window === 'undefined' || !('ContentVisibilityAutoStateChangeEvent' in window)) return false;
    return Boolean(document.body && document.body.classList.contains('egov-fastrender-enabled'));
  }

  /**
   * ブロックを含むいちばん内側の高速レンダリングの対象
   * @param {Element} block
   * @returns {Element|null}
   */
  function fastRenderTargetOf(block) {
    let t = blockFastRenderTarget.get(block);
    if (t === undefined || (t && !t.contains(block))) {
      t = block.closest ? block.closest(ext.FASTRENDER_TARGET_SELECTOR) : null;
      blockFastRenderTarget.set(block, t);
    }
    return t;
  }

  /**
   * 条がいま描かれているか
   * @param {Element} target
   * @returns {boolean}
   */
  function isTargetRendered(target) {
    let rendered = renderedTargets.get(target);
    if (rendered === undefined) {
      rendered = typeof target.checkVisibility !== 'function' || target.checkVisibility({ contentVisibilityAuto: true });
      renderedTargets.set(target, rendered);
    }
    return rendered;
  }

  /**
   * ブロックの範囲を Highlight に登録しておくべきか
   * @param {Element} block
   * @returns {boolean}
   */
  function shouldAttachBlock(block) {
    if (!renderGateActive()) return true;
    const target = fastRenderTargetOf(block);
    return !target || isTargetRendered(target);
  }

  // 条が描かれ始めた・描かれなくなったら、その条（と中の条）のブロックの範囲を付け外しする
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('contentvisibilityautostatechange', (e) => {
      const target = e.target;
      if (!target || target.nodeType !== 1 || textHighlightLayers.size === 0) return;
      const affected = [target];
      if (target.querySelectorAll) {
        const inner = target.querySelectorAll(ext.FASTRENDER_TARGET_SELECTOR);
        for (let i = 0; i < inner.length; i++) {
          renderedTargets.delete(inner[i]);
          affected.push(inner[i]);
        }
      }
      renderedTargets.set(target, !e.skipped);
      textHighlightLayers.forEach(layer => layer._reconcileTargets(affected));
    }, true);
  }

  /**
   * 高速レンダリングのオン・オフを切り替えた後に、登録する範囲を合わせ直す（content.js が呼ぶ）
   */
  ext.refreshTextHighlightGate = function() {
    renderedTargets = new WeakMap();
    textHighlightLayers.forEach(layer => layer._reconcileAll());
  };

  /**
   * 本文の文字に色を付ける層を作る。
   * @param {Object} config
   * @param {Object<string, number>} config.names - Highlight の名前 → 優先度（マーカー・メモの 0 より下にする）
   * @param {(block: Element) => void} config.recompute - ブロックの中身が変わったときに、範囲を作り直す処理
   * @param {string[]} [config.hideWhenPrinting] - 印刷のときは外す Highlight の名前
   * @returns {{setBlock: Function, hasBlock: Function, clear: Function, isEnabled: Function}}
   */
  ext.createTextHighlightLayer = function(config) {
    const names = config.names || {};
    const blocks = new Map();   // block -> [[name, StaticRange], ...]（反映済み。Highlight に登録しているとは限らない）
    const attached = new Set(); // Highlight に登録しているブロック（描かれている条のもの）
    const blocksByTarget = new Map(); // 高速レンダリングの対象 -> その中のブロック
    const pending = new Map();  // block -> entries | null（未反映。null は削除）
    let highlights = null;      // name -> Highlight
    let rangeCount = 0;         // Highlight に登録している範囲の数
    let printing = false;
    const hideWhenPrinting = config.hideWhenPrinting || [];

    const register = () => {
      if (highlights) return;
      highlights = {};
      Object.keys(names).forEach(name => {
        const h = new Highlight();
        try { h.priority = names[name]; } catch (e) {}
        highlights[name] = h;
        if (!(printing && hideWhenPrinting.includes(name))) CSS.highlights.set(name, h);
      });
    };

    const addEntries = (entries) => {
      for (let i = 0; i < entries.length; i++) {
        const h = highlights[entries[i][0]];
        if (h) h.add(entries[i][1]);
      }
      rangeCount += entries.length;
    };

    const removeEntries = (entries) => {
      for (let i = 0; i < entries.length; i++) {
        const h = highlights && highlights[entries[i][0]];
        if (h) h.delete(entries[i][1]);
      }
      rangeCount -= entries.length;
    };

    const indexBlock = (block) => {
      const t = fastRenderTargetOf(block);
      if (!t) return;
      let set = blocksByTarget.get(t);
      if (!set) blocksByTarget.set(t, set = new Set());
      set.add(block);
    };

    const unindexBlock = (block) => {
      const t = blockFastRenderTarget.get(block);
      if (!t) return;
      const set = blocksByTarget.get(t);
      if (set) {
        set.delete(block);
        if (set.size === 0) blocksByTarget.delete(t);
      }
    };

    /** 1 ブロックの登録を、いまあるべき状態に合わせる */
    const reconcileBlock = (block) => {
      const entries = blocks.get(block);
      if (!entries) return;
      const want = shouldAttachBlock(block);
      if (want && !attached.has(block)) {
        register();
        addEntries(entries);
        attached.add(block);
      } else if (!want && attached.has(block)) {
        removeEntries(entries);
        attached.delete(block);
      }
    };

    const layer = {
      /** この環境で使えるか */
      isEnabled() {
        return ext.supportsTextHighlights();
      },
      /**
       * ブロックの範囲を差し替える（反映はまとめて行う）
       * @param {Element} block
       * @param {Array<[string, StaticRange]>|null} entries
       */
      setBlock(block, entries) {
        if (!entries || entries.length === 0) {
          if (!blocks.has(block) && !pending.has(block)) return;
          pending.set(block, null);
        } else {
          pending.set(block, entries);
        }
        if (ext.processingNearViewport) nearViewportBlocks.add(block);
        // 画面に出ているあたりのブロックと、いま描かれている条のブロック（高速レンダリング中）の変更はすぐ反映する
        scheduleTextHighlightFlush(nearViewportBlocks.has(block) || (attached.has(block) && renderGateActive()));
      },
      /** このブロックに範囲を付けている（付ける予定がある）か */
      hasBlock(block) {
        return blocks.has(block) || (pending.has(block) && pending.get(block) !== null);
      },
      /** すべての範囲を外し、Highlight の登録を解く */
      clear() {
        pending.clear();
        blocks.clear();
        attached.clear();
        blocksByTarget.clear();
        rangeCount = 0;
        if (highlights) {
          Object.keys(highlights).forEach(name => {
            if (CSS.highlights.get(name) === highlights[name]) CSS.highlights.delete(name);
          });
          highlights = null;
        }
        stopWatchingIfIdle();
      },
      _active() {
        return blocks.size > 0 || pending.size > 0;
      },
      _rangeCount() {
        return rangeCount;
      },
      /** Highlight に登録している範囲の数（テスト・計測用） */
      _attachedBlockCount() {
        return attached.size;
      },
      _recompute(block) {
        config.recompute(block);
      },
      _flush() {
        // 本文から切り離されたブロック（e-Gov の描き直し）の範囲は捨てる
        if (blocks.size > 0) {
          blocks.forEach((entries, block) => {
            if (!block.isConnected && !pending.has(block)) pending.set(block, null);
          });
        }
        if (pending.size === 0) return;
        register();
        pending.forEach((entries, block) => {
          const old = blocks.get(block);
          if (old && attached.has(block)) removeEntries(old);
          attached.delete(block);
          if (entries && block.isConnected) {
            blocks.set(block, entries);
            indexBlock(block);
            // 画面に出ているあたりのブロックは、条が描かれたかの判定（読み込み直後はまだ）を待たずに登録する。
            // 画面の外へ出て描かれなくなったら、そのイベントで外れる
            if (shouldAttachBlock(block) || nearViewportBlocks.has(block)) {
              addEntries(entries);
              attached.add(block);
            }
          } else {
            blocks.delete(block);
            unindexBlock(block);
          }
        });
        pending.clear();
      },
      /** 条が描かれ始めた・描かれなくなったとき、その条のブロックの登録を合わせる */
      _reconcileTargets(targets) {
        if (blocks.size === 0) return;
        for (let i = 0; i < targets.length; i++) {
          const set = blocksByTarget.get(targets[i]);
          if (set) set.forEach(reconcileBlock);
        }
      },
      /** すべてのブロックの登録を合わせ直す */
      _reconcileAll() {
        blocks.forEach((entries, block) => reconcileBlock(block));
      },
      _setPrinting(on) {
        printing = on;
        if (!highlights) return;
        hideWhenPrinting.forEach(name => {
          const h = highlights[name];
          if (!h) return;
          if (on) {
            if (CSS.highlights.get(name) === h) CSS.highlights.delete(name);
          } else {
            CSS.highlights.set(name, h);
          }
        });
      }
    };
    textHighlightLayers.add(layer);
    return layer;
  };

  // 印刷するときは、薄字化など印刷に向かない色を外す（印刷用スタイルの span 方式と同じ見た目にする）。
  // 印刷では画面外の条も描かれるので、描かれている条の分だけでなく全部の範囲を登録する
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('beforeprint', () => {
      textHighlightPrinting = true;
      textHighlightLayers.forEach(layer => { layer._setPrinting(true); layer._reconcileAll(); });
    });
    window.addEventListener('afterprint', () => {
      textHighlightPrinting = false;
      renderedTargets = new WeakMap();
      textHighlightLayers.forEach(layer => { layer._setPrinting(false); layer._reconcileAll(); });
    });
  }

  /**
   * ポップアップに出す複製（cloneNode した本文）にも、括弧の薄字化・接続詞の色分けを付ける。
   * 本文の色は Highlight で付けており複製には写らないので、複製には従来の span 方式で付ける（小さいので軽い）
   * @param {Element} root - 複製した本文
   */
  ext.decorateClonedLawText = function(root) {
    if (!root || !ext.settings || !ext.settings.global) return;
    if (ext.settings.dim && ext.enableDimParentheses) {
      try {
        ext.enableDimParentheses(root, { spans: true, preview: true });
      } catch (e) {
        console.error('egov-ext: Failed to dim parentheses in preview:', e);
      }
    }
    if (ext.settings.conjunction && ext.enableConjunctionHighlight) {
      try {
        ext.enableConjunctionHighlight(root, { spans: true, preview: true });
      } catch (e) {
        console.error('egov-ext: Failed to highlight conjunctions in preview:', e);
      }
    }
  };

  /**
   * 指定ノードの子孫要素数を数える。ただし limit に達した時点で打ち切る。
   * querySelectorAll('*').length と違い、巨大なサブツリーでも全要素を列挙しない。
   * @param {Node} node - 起点ノード
   * @param {number} limit - 数え上げの上限
   * @returns {number} 子孫要素数（limit で打ち切られた場合は limit）
   */
  ext.countDescendantsUpTo = function(node, limit) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return 0;

    let count = 0;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode()) {
      count++;
      if (count >= limit) return limit;
    }
    return count;
  };

  /**
   * 法令本文のメインコンテナ要素を取得する。
   * `.LawBody` → `.main-content` → `.provisiontext` → `article.law` の優先順で探し、
   * 見つからない場合は document.body を返す（Shadow DOM 対応）。
   * @param {HTMLElement} [root=document.body] - 探索の起点
   * @returns {HTMLElement} メインコンテナ、または document.body
   */
  ext.getLawContainer = function(root) {
    const scope = root || document.body;
    // 内側のコンテナを優先したいので、まとめて1回のクエリにはせず優先順に探す
    const PRIORITY = ['.LawBody', '.main-content', '.provisiontext', 'article.law'];
    for (let i = 0; i < PRIORITY.length; i++) {
      const found = ext.deepQuerySelectorAll(scope, PRIORITY[i])[0];
      if (found) return found;
    }
    return document.body;
  };

  /**
   * URLから法令ID（例: 322AC0000000067）を抽出する。
   * @param {string} urlString - 解析対象のURL
   * @returns {string|null} 抽出された法令ID（大文字）、見つからない場合は null
   */
  function parseUrlSafely(urlString) {
    if (!urlString) return null;
    try {
      return new URL(urlString);
    } catch (_) {
      const base = (typeof window !== 'undefined' && window.location && window.location.origin && window.location.origin !== 'null')
        ? window.location.origin
        : 'https://laws.e-gov.go.jp';
      return new URL(urlString, base);
    }
  }

  ext.getLawIdFromUrl = function(urlString) {
    if (!urlString) return null;
    try {
      const url = parseUrlSafely(urlString);

      // 1. /law/[法令ID] パスから抽出
      const pathMatch = url.pathname.match(/\/law\/([0-9A-Z]+)/i);
      if (pathMatch) return pathMatch[1].toUpperCase();

      // 2. ?lawId= / ?lawid= クエリから抽出（e-Gov 側で表記が揺れるため両方を見る）
      const lawIdParam = url.searchParams.get('lawId') || url.searchParams.get('lawid');
      if (lawIdParam) return lawIdParam.toUpperCase();

      // 3. パス中に含まれる一般的な法令IDパターン (例: /document/322AC0000000067)
      const generalMatch = url.pathname.match(/\/([0-9]{3}[A-Z]{2}[0-9]+)/i);
      if (generalMatch) return generalMatch[1].toUpperCase();
    } catch (e) {
      // 相対パスなど URL として解釈できない場合のフォールバック
      const pathMatch = urlString.match(/\/law\/([0-9A-Z]+)/i);
      if (pathMatch) return pathMatch[1].toUpperCase();
      const queryMatch = urlString.match(/[?&]lawid=([0-9A-Z_]+)/i);
      if (queryMatch) return queryMatch[1].toUpperCase();
    }
    return null;
  };

  /**
   * 現在の法令ページを一意に識別するキーを取得する（法令ID・履歴バージョン・クエリパラメータを含む）
   * （SPA遷移で法令IDが同じまま改正バージョン違いのページに切り替わったケースを検知するため、ハッシュは除外）
   * @param {string} [urlString]
   * @returns {string}
   */
  ext.getLawPageKey = function (urlString) {
    const target = urlString || (typeof window !== 'undefined' && window.location ? window.location.href : '');
    const lawId = ext.getLawIdFromUrl ? ext.getLawIdFromUrl(target) : null;
    if (!lawId) return '';
    try {
      const parsed = parseUrlSafely(target);
      const pathname = parsed.pathname.replace(/\/+$/, '');
      if (pathname.startsWith('/law/') || pathname === '/document') {
        return pathname + parsed.search;
      }
    } catch (_) {
      // URL解析失敗時は lawId にフォールバック
    }
    return lawId;
  };

  /**
   * テキスト変換の対象となるブロック要素のセレクタ
   * @type {string}
   */
  ext.BLOCK_SELECTOR = 'div, p, h1, h2, h3, h4, h5, h6, li, td, th';

  /**
   * テキスト変換（薄字化・定義語ハイライト等）の対象から除外する要素のセレクタ。
   * 見出し・法令名・条番号・目次など、書き換えても意味がない or 壊れる領域を列挙する。
   * @type {string}
   */
  ext.EXCLUDED_SELECTORS = [
    '[class*="ArticleCaption"]',
    '[class*="PartTitle"]',
    '[class*="ChapterTitle"]',
    '[class*="SectionTitle"]',
    '[class*="SubsectionTitle"]',
    '[class*="DivisionTitle"]',
    '[class*="SupplProvisionLabel"]',
    '[class*="revisionamendinglawtitle"]',
    '[class*="timebar"]',
    '[class*="openingtocitems"]',
    '[class*="lawdetaillawtitle"]',
    '[class*="title-law"]',
    '[class*="lawtitle"]',
    '[class*="LawTitle"]',
    '[class*="law-title"]',
    '[class*="Law-Title"]',
    '[class*="appid"]',
    '[class*="ItemTitle"]',
    '[class*="itemtitle"]',
    '[class*="ParagraphNum"]',
    '[class*="paragraphtitle"]'
  ].join(', ');

  /**
   * テキスト変換の対象とする「末端ブロック要素」を収集する。
   * ブロック要素のうち、自身がさらにブロック要素を内包していないものだけを返す
   * （親子で二重に変換して壊すのを防ぐため）。サイドバー・タイトルバー・
   * EXCLUDED_SELECTORS に該当する領域はここで除外される。
   *
   * @param {HTMLElement} container - 探索の起点
   * @param {HTMLElement|null} [selfCandidate=null] - container 自身も候補に含める場合に渡す
   *   （MutationObserver で追加された単一ノードを処理するケース）
   * @returns {HTMLElement[]} 変換対象の末端ブロック要素の配列
   */
  const SKIP_SELECTOR = ext.SIDEBAR_SELECTOR + ', ' + ext.EXCLUDED_SELECTORS + ', ' + ext.SELF_UI_SELECTOR;

  /**
   * EXCLUDED_SELECTORS の全 [class*="..."] 条件と厳密に等価な高速正規表現。
   * 38連セレクタの el.matches() を避けるため collectLeafBlocks / dim / conjunction で共有する。
   */
  ext.EXCLUDED_CLASS_RE = /ArticleCaption|PartTitle|ChapterTitle|SectionTitle|SubsectionTitle|DivisionTitle|SupplProvisionLabel|revisionamendinglawtitle|timebar|openingtocitems|lawdetaillawtitle|title-law|lawtitle|LawTitle|law-title|Law-Title|appid|ItemTitle|itemtitle|ParagraphNum|paragraphtitle/;

  /**
   * 同一ターン（handleDynamicContent / MutationObserver の1パス）内で collectLeafBlocks の結果を共有する短期キャッシュ。
   * horizontal / dim / conjunction / definition が連続して同じコンテナを走査する際の多重クエリを防ぐ。
   */
  let leafBlocksCacheContainer = null;
  let leafBlocksCacheResult = null;
  let selfLeafBlocksCacheContainer = null;
  let selfLeafBlocksCacheResult = null;
  let leafBlocksCacheClearScheduled = false;

  ext.invalidateLeafBlocksCache = function() {
    leafBlocksCacheContainer = null;
    leafBlocksCacheResult = null;
    selfLeafBlocksCacheContainer = null;
    selfLeafBlocksCacheResult = null;
  };

  function scheduleLeafBlocksCacheClear() {
    if (leafBlocksCacheClearScheduled) return;
    leafBlocksCacheClearScheduled = true;
    const clear = () => {
      leafBlocksCacheClearScheduled = false;
      leafBlocksCacheContainer = null;
      leafBlocksCacheResult = null;
      selfLeafBlocksCacheContainer = null;
      selfLeafBlocksCacheResult = null;
    };
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(clear);
    } else {
      Promise.resolve().then(clear);
    }
  }

  const SIDEBAR_OR_SELF_CLASS_HINT_RE = /sidebar|\btoc\b|egov-ext-/;

  ext.collectLeafBlocks = function(container, selfCandidate = null) {
    if (!container) return [];

    // 全体走査（selfCandidate なし）かつ同一ターン内のキャッシュが有効なら再利用
    if (!selfCandidate && leafBlocksCacheContainer === container && leafBlocksCacheResult) {
      let allConnected = true;
      for (let i = 0; i < leafBlocksCacheResult.length; i++) {
        if (!leafBlocksCacheResult[i].isConnected) {
          allConnected = false;
          break;
        }
      }
      if (allConnected) {
        return leafBlocksCacheResult.slice();
      }
    }

    // 単一ノード同期走査（selfCandidate === container）の同一ターンキャッシュ
    if (selfCandidate && selfCandidate === container &&
        selfLeafBlocksCacheContainer === container && selfLeafBlocksCacheResult) {
      let allConnected = true;
      for (let i = 0; i < selfLeafBlocksCacheResult.length; i++) {
        if (!selfLeafBlocksCacheResult[i].isConnected) {
          allConnected = false;
          break;
        }
      }
      if (allConnected) {
        return selfLeafBlocksCacheResult.slice();
      }
    }

    const found = ext.deepQuerySelectorAll(container, ext.BLOCK_SELECTOR);
    const titlebar = document.getElementById('titlebar');
    const hasShadows = Boolean(ext.hasShadowRoots);
    const skipMemo = new WeakMap();
    const results = [];

    const isNodeSkipped = (el) => {
      if (titlebar && el === titlebar) return true;
      const id = el.id || '';
      if (id === 'sidebar' || id.startsWith('egov-ext-')) {
        return Boolean(el.matches && el.matches(SKIP_SELECTOR));
      }
      const cls = typeof el.className === 'string' ? el.className : '';
      if (!cls) return false;
      if (ext.EXCLUDED_CLASS_RE.test(cls)) return true;
      if (!SIDEBAR_OR_SELF_CLASS_HINT_RE.test(cls)) return false;
      return Boolean(el.matches && el.matches(SKIP_SELECTOR));
    };

    const isSubtreeSkipped = (el) => {
      const chain = [];
      let cur = el;
      let skipped = false;
      while (cur && cur.nodeType === 1) {
        if (skipMemo.has(cur)) {
          skipped = skipMemo.get(cur);
          break;
        }
        chain.push(cur);
        if (isNodeSkipped(cur)) {
          skipped = true;
          break;
        }
        if (cur === document.body) break;
        const nextParent = cur.parentElement || (hasShadows && cur.getRootNode ? cur.getRootNode().host : null);
        cur = nextParent;
      }
      for (let k = 0; k < chain.length; k++) {
        skipMemo.set(chain[k], skipped);
      }
      return skipped;
    };

    if (selfCandidate && selfCandidate.matches && selfCandidate.matches(ext.BLOCK_SELECTOR)) {
      if (!selfCandidate.querySelector(ext.BLOCK_SELECTOR) && !isSubtreeSkipped(selfCandidate)) {
        results.push(selfCandidate);
      }
    }

    if (!hasShadows) {
      // 文書順（深さ優先前順）の前提のもとでは、連続する next 要素が内側にあれば el は親ブロック（非末端）
      for (let i = 0; i < found.length; i++) {
        const el = found[i];
        const next = found[i + 1];
        if (next && el.firstElementChild && el.contains(next)) continue;
        if (isSubtreeSkipped(el)) continue;
        results.push(el);
      }
    } else {
      for (let i = 0; i < found.length; i++) {
        const el = found[i];
        if (el.firstElementChild && el.querySelector(ext.BLOCK_SELECTOR)) continue;
        if (isSubtreeSkipped(el)) continue;
        results.push(el);
      }
    }

    if (!selfCandidate) {
      leafBlocksCacheContainer = container;
      leafBlocksCacheResult = results;
      scheduleLeafBlocksCacheClear();
    } else if (selfCandidate === container) {
      selfLeafBlocksCacheContainer = container;
      selfLeafBlocksCacheResult = results;
      scheduleLeafBlocksCacheClear();
    }

    return results;
  };

  /**
   * 非同期チャンク実行時の1チャンクあたりの最大実行時間予算（ミリ秒）。
   * 60fps（16.6ms）フレーム内でスタイル再計算・描画の余白を残すため 10ms に抑える。
   * @type {number}
   */
  const CHUNK_TIME_BUDGET_MS = 10;

  /**
   * 同一イベントループターン内で複数タスクが同時起動された場合に共有する合計実行予算（ミリ秒）。
   * horizontal / dim / conjunction / backref が同時に開始されても 5×16ms の同期フリーズを起こさない。
   * @type {number}
   */
  const SHARED_TURN_BUDGET_MS = 14;
  let sharedTurnDeadline = 0;
  let sharedTurnResetQueued = false;

  function acquireSharedTurnDeadline(getNow) {
    if (!sharedTurnResetQueued) {
      sharedTurnResetQueued = true;
      sharedTurnDeadline = getNow() + SHARED_TURN_BUDGET_MS;
      const reset = () => {
        sharedTurnResetQueued = false;
        sharedTurnDeadline = 0;
      };
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(reset);
      } else {
        Promise.resolve().then(reset);
      }
    }
    return sharedTurnDeadline;
  }

  /**
   * viewportFirst で順番を組み替えるのは、この件数を超える大きな法令のときだけ（小さい法令は頭から一気に終わる）
   * @type {number}
   */
  const VIEWPORT_FIRST_MIN_ITEMS = 400;

  /**
   * 画面の上端より少し上から始める件数（見出しのすぐ下の段落なども先に済ませる）
   * @type {number}
   */
  const VIEWPORT_FIRST_LEAD_ITEMS = 6;

  /**
   * スクロール中に処理の起点を求め直す間隔の下限（ミリ秒）。求め直しは位置の読み取り（レイアウト）を伴う
   * @type {number}
   */
  const VIEWPORT_REFOCUS_INTERVAL_MS = 150;

  /**
   * 起点（画面の上端あたり）から何件目までを「画面に出ているあたり」とみなすか。
   * 1 画面に出るブロック（文・号）は多くても数十なので、余裕をみた数にする
   * @type {number}
   */
  const VIEWPORT_NEAR_ITEMS = 120;

  /**
   * deferWhile で後回しにしている間、また進めてよいかを確かめる間隔（ミリ秒）
   * @type {number}
   */
  const DEFER_POLL_MS = 50;

  /**
   * deferWhile で後回しにする時間の上限（ミリ秒）。先の処理が止まっていても、いずれ必ず進める
   * @type {number}
   */
  const DEFER_MAX_MS = 6000;

  /**
   * 本文の文字を書き換える処理・定義語の抽出が走っているか。括弧・接続詞の画面外の分はこれが終わるまで待つ
   * （括弧・接続詞の範囲は書き換え後の文字で作りたい。定義語の抽出は算用数字化を待ってから始まるので、
   *   これらを先に終えると画面内の定義語の印が早く付く）
   * @returns {boolean}
   */
  ext.isTextRewriteOrExtractRunning = function() {
    const t = ext.activeTasks || {};
    return Boolean(t.horizontal_leaf || t.horizontal_item || t.horizontal_para || t.definitionExtract ||
      (ext.definitionExtractionPromise && !ext.definitionExtractionCompleted));
  };

  /**
   * 文書順の本文ブロック items を「いま画面に出ているあたり → その下 → 文書の頭から残り」の順に取り出す。
   * 地方税法のように加工に数秒かかる法令で、条項付きの URL で途中に着地したときやスクロールした先が、
   * 頭からの処理を待たずにすぐ加工されるようにする。どの順で取り出しても、全件を1回ずつ処理する。
   * @param {ArrayLike<Element>} items
   * @param {() => number} getNow
   * @returns {{takeNext: () => number, refocusIfNeeded: () => void, dispose: () => void}}
   */
  function createViewportFirstOrder(items, getNow) {
    const n = items.length;
    const done = new Uint8Array(n);
    let cursor = 0;
    let low = 0;
    let dirty = true;
    let lastRefocusAt = -Infinity;
    // 起点を決めてから取り出した件数（画面に出ているあたりを処理しているかの目安）
    let sinceRefocus = 0;
    let focused = false;

    const onScroll = () => { dirty = true; };
    const listenerOptions = { capture: true, passive: true };
    let listening = false;
    try {
      window.addEventListener('scroll', onScroll, listenerOptions);
      listening = true;
    } catch (e) {}

    /**
     * 文書順の items の中で、el と同じ位置か el より後ろにある最初の要素の番号（el の祖先なら el の中の最初の要素）
     * @param {Node} el
     * @returns {number}
     */
    const lowerBoundByDocumentOrder = (el) => {
      let lo = 0;
      let hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const it = items[mid];
        if (it === el || it.contains(el)) return mid;
        const pos = it.compareDocumentPosition(el);
        if (pos & Node.DOCUMENT_POSITION_DISCONNECTED) return -1;
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      return lo;
    };

    // いま見えている本文の位置を、画面上の点にある要素から求める。
    // 位置（getBoundingClientRect）による二分探索は、折り畳まれた改正附則などの非表示ブロックが多いと外れるため使わない
    const refocus = () => {
      dirty = false;
      lastRefocusAt = getNow();
      if (typeof document.elementFromPoint !== 'function') return;
      const container = ext.getLawContainer ? ext.getLawContainer() : null;
      if (!container || !container.getBoundingClientRect) return;
      // 本文の枠（左の改正履歴・目次の欄を含まない、スクロールしている枠）の中に点を置く
      const scroller = ext.getLawScrollContainer ? ext.getLawScrollContainer() : null;
      const useScroller = scroller && scroller.getBoundingClientRect &&
        !(ext.isDocumentScroller && ext.isDocumentScroller(scroller));
      const rect = (useScroller ? scroller : container).getBoundingClientRect();
      const viewH = window.innerHeight || document.documentElement.clientHeight || 0;
      const left = Math.max(rect.left, 0);
      const right = Math.min(rect.right, window.innerWidth || rect.right);
      if (right <= left || viewH <= 0) return;
      const x = left + Math.min((right - left) / 2, 240);
      const top = Math.max(rect.top, 0);
      for (const ratio of [0.2, 0.5, 0.8]) {
        const y = top + (viewH - top) * ratio;
        let el = null;
        try {
          el = document.elementFromPoint(x, y);
        } catch (e) {
          return;
        }
        if (!el || !container.contains(el)) continue;
        const idx = lowerBoundByDocumentOrder(el);
        if (idx < 0 || idx >= n) continue;
        cursor = Math.max(0, idx - VIEWPORT_FIRST_LEAD_ITEMS);
        sinceRefocus = 0;
        focused = true;
        return;
      }
    };

    return {
      takeNext() {
        let c = cursor;
        while (c < n && done[c]) c++;
        if (c >= n) {
          // 画面から下を終えたら、文書の頭から残りを拾う
          while (low < n && done[low]) low++;
          c = low;
        }
        done[c] = 1;
        cursor = c + 1;
        sinceRefocus++;
        return c;
      },
      /** いま取り出した要素が、画面に出ているあたりのものか */
      isNearViewport() {
        return focused && sinceRefocus <= VIEWPORT_NEAR_ITEMS;
      },
      /** 次に取り出す要素が、画面に出ているあたりのものか（スクロールで起点を求め直す前も、求め直す必要があれば true） */
      nextIsNearViewport() {
        return dirty || (focused && sinceRefocus < VIEWPORT_NEAR_ITEMS);
      },
      refocusIfNeeded() {
        if (!dirty) return;
        if (getNow() - lastRefocusAt < VIEWPORT_REFOCUS_INTERVAL_MS) return;
        refocus();
      },
      dispose() {
        if (!listening) return;
        listening = false;
        try {
          window.removeEventListener('scroll', onScroll, listenerOptions);
        } catch (e) {}
      }
    };
  }

  /**
   * 要素配列を指定サイズのチャンクに分割し、非同期かつ非ブロッキングで処理を実行する
   * @param {string} taskName - タスク識別名
   * @param {Array<HTMLElement>} items - 処理対象の要素配列
   * @param {Function} processFunc - 各要素に適用する個別処理関数
   * @param {number} chunkSize - 1チャンク内の処理要素数
   * @param {Function|null} onComplete - 完了時のコールバック
   * @param {{readOnly?: boolean, viewportFirst?: boolean, deferWhile?: () => boolean}|null} [options=null]
   *   readOnly=true のとき MutationObserver の着脱を省略。
   *   viewportFirst=true のとき、画面に出ているあたりの要素から先に処理する（items は文書順の本文ブロックであること）。
   *   deferWhile を渡すと（viewportFirst のときだけ）、画面に出ているあたりを済ませた後、これが true を返す間は
   *   画面外の分を後回しにする（算用数字化・定義語の抽出など、先に済ませたい処理に譲る）
   * @returns {Object} キャンセル検知用の状態オブジェクト
   */
  ext.runTaskInChunks = function(taskName, items, processFunc, chunkSize = 150, onComplete = null, options = null) {
    ext.cancelTask(taskName);

    const readOnly = Boolean(options && options.readOnly);
    const state = { cancelled: false };
    // 終わった（または取り消された）ことを待てるようにする（ext.waitForTasks）
    state.done = new Promise(resolve => { state.resolveDone = resolve; });
    ext.activeTasks[taskName] = state;

    const getNow = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    // 処理済みの件数（viewportFirst のときは処理する順番が items の順と異なる）
    let index = 0;
    const order = (options && options.viewportFirst && items.length > VIEWPORT_FIRST_MIN_ITEMS)
      ? createViewportFirstOrder(items, getNow)
      : null;
    const finishOrder = () => {
      if (order) order.dispose();
    };
    let deferStartedAt = null;
    function scheduleNextChunk() {
      const scheduleNext = () => runNextChunk(false);
      if ('scheduler' in window && window.scheduler && typeof window.scheduler.yield === 'function') {
        try {
          window.scheduler.yield().then(scheduleNext, () => setTimeout(scheduleNext, 0));
        } catch (e) {
          setTimeout(scheduleNext, 0);
        }
      } else if (window.requestIdleCallback) {
        window.requestIdleCallback(scheduleNext, { timeout: 50 });
      } else {
        setTimeout(scheduleNext, 0);
      }
    }

    function runNextChunk(isFirst = false) {
      if (state.cancelled) {
        finishOrder();
        state.resolveDone();
        if (onComplete) onComplete(state);
        return;
      }

      // 画面がスクロールされていたら、いま見えているあたりから処理を続ける
      if (order) order.refocusIfNeeded();

      // 画面外の分は、先に済ませたい処理が走っている間は後回しにする（待つのは合わせて DEFER_MAX_MS まで）
      if (order && !isFirst && options && typeof options.deferWhile === 'function' &&
          !order.nextIsNearViewport() && options.deferWhile()) {
        const nowDefer = getNow();
        if (deferStartedAt === null) deferStartedAt = nowDefer;
        if (nowDefer - deferStartedAt < DEFER_MAX_MS) {
          setTimeout(() => runNextChunk(false), DEFER_POLL_MS);
          return;
        }
      }

      const enforceBudgetInFirstChunk = items.length > chunkSize;
      const now = getNow();
      const turnDeadline = acquireSharedTurnDeadline(getNow);
      const deadline = Math.min(now + CHUNK_TIME_BUDGET_MS, turnDeadline);

      // 画面に出ているあたりから処理する最初の回は、画面内の分（VIEWPORT_NEAR_ITEMS まで）を時間に関係なく済ませる。
      // 同じ回で他の処理が予算を使い切っていても、画面内の色などを次の回へ回さない（次の回の前に重い処理が入ると遅れる）
      const finishNearFirst = Boolean(isFirst && order && order.nextIsNearViewport());

      // 大規模配列の初回起動時、すでに同ターン内で他タスクが予算を使い切っていれば即座に譲る
      if (isFirst && enforceBudgetInFirstChunk && !finishNearFirst && now >= deadline) {
        scheduleNextChunk();
        return;
      }

      // 自らのDOM変更によるMutationObserverの無限ループを防ぐため、書き込みチャンク中のみ一時的に監視を解除
      const wasObserving = !readOnly && ext.globalDOMObserver !== null && ext.globalDOMObserver !== undefined;
      if (wasObserving) {
        ext.globalDOMObserver.disconnect();
      }

      // 譲る相手が走っている間は、塊の途中でも画面外の分に入ったところで止める（次の塊の頭で後回しにする）
      const shouldPauseForDefer = (order && options && typeof options.deferWhile === 'function')
        ? () => !order.nextIsNearViewport() && (deferStartedAt === null || getNow() - deferStartedAt < DEFER_MAX_MS) && options.deferWhile()
        : null;
      let pausedForDefer = false;

      try {
        do {
          const end = Math.min(index + chunkSize, items.length);
          let i = index;
          for (; i < end; i++) {
            if (shouldPauseForDefer && shouldPauseForDefer()) {
              pausedForDefer = true;
              break;
            }
            if (order) {
              const idx = order.takeNext();
              // 画面に出ているあたりの要素を処理している間は、色の範囲をすぐ画面に反映させる（scheduleTextHighlightFlush）
              ext.processingNearViewport = order.isNearViewport();
              processFunc(items[idx]);
            } else {
              processFunc(items[i]);
            }
            if (state.cancelled) {
              i++;
              break;
            }
            if (finishNearFirst) {
              // 画面内の分を済ませたら、この回は終える
              if (!order.nextIsNearViewport()) { i++; break; }
              continue;
            }
            if ((!isFirst || enforceBudgetInFirstChunk) && (i - index + 1) % 16 === 0 && getNow() >= deadline) {
              i++;
              break;
            }
          }
          index = i;
        } while (!isFirst && !pausedForDefer && index < items.length && !state.cancelled && getNow() < deadline);
      } catch (err) {
        if (ext.activeTasks[taskName] === state) {
          ext.activeTasks[taskName] = null;
        }
        state.cancelled = true;
        finishOrder();
        state.resolveDone();
        throw err;
      } finally {
        ext.processingNearViewport = false;
        // チャンク処理終了後に監視を再開
        if (wasObserving && ext.reconnectDOMObserver) {
          ext.reconnectDOMObserver();
        }
      }

      if (index < items.length) {
        scheduleNextChunk();
      } else {
        if (ext.activeTasks[taskName] === state) {
          ext.activeTasks[taskName] = null;
        }
        finishOrder();
        state.resolveDone();
        if (onComplete) onComplete(state);
      }
    }

    runNextChunk(true);
    return state;
  };

  /**
   * チャンク分割処理を Promise でラップした関数（async/await 順序制御用）
   * @param {string} taskName - タスク識別名
   * @param {Array<HTMLElement>} items - 処理対象の要素配列
   * @param {Function} processFunc - 各要素に適用する個別処理関数
   * @param {number} chunkSize - 1チャンク内の処理要素数
   * @returns {Promise<Object>} キャンセル検知用の状態オブジェクト
   */
  /**
   * 指定した分割処理が走っていれば、終わるまで待つ（途中で同じ名前の処理が始め直されたら、それも待つ）。
   * 待つのは timeoutMs まで。分割処理は画面が空いたときに少しずつ進むので、地方税法のような
   * 大きな法令では 30 秒以上かかり、待ち続けると後の処理がいつまでも始まらない
   * @param {string[]} taskNames
   * @param {number} [timeoutMs=4000]
   * @returns {Promise<void>}
   */
  ext.waitForTasks = async function(taskNames, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    for (let guard = 0; guard < 20; guard++) {
      const pending = taskNames.map(n => ext.activeTasks[n]).filter(st => st && st.done);
      const rest = deadline - Date.now();
      if (!pending.length || rest <= 0) return;
      let timer = null;
      try {
        await Promise.race([
          Promise.all(pending.map(st => st.done)),
          new Promise(resolve => { timer = setTimeout(resolve, rest); })
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
  };

  ext.runTaskInChunksPromise = function(taskName, items, processFunc, chunkSize = 150, options = null) {
    return new Promise((resolve) => {
      ext.runTaskInChunks(taskName, items, processFunc, chunkSize, (state) => {
        resolve(state);
      }, options);
    });
  };

  /**
   * HTML特殊文字をエスケープしてXSSを予防する汎用関数
   * @param {string} str - エスケープ対象の文字列
   * @returns {string} エスケープ済みの文字列
   */
  ext.escapeHTML = function(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  };

  /**
   * イベントの伝播経路（Shadow DOM を含む）を走査して、指定のセレクタにマッチする要素を見つける
   * @param {Event} event - ブラウザのイベントオブジェクト
   * @param {string} selector - 検索対象のCSSセレクタ
   * @returns {HTMLElement|null} マッチした最も近い要素、見つからない場合は null
   */
  ext.getComposedTarget = function(event, selector) {
    // 高速化パス: ページに Shadow Root が無いなら composedPath() の走査は不要。
    // mouseover のたびに呼ばれるホットパスなので、この分岐の効果は大きい。
    if (!ext.hasShadowRoots) {
      return event.target && event.target.closest ? event.target.closest(selector) : null;
    }

    if (typeof event.composedPath === 'function') {
      const path = event.composedPath();
      for (let i = 0; i < path.length; i++) {
        const el = path[i];
        if (el && el.closest) {
          const found = el.closest(selector);
          if (found) return found;
        }
      }
    }
    return event.target && event.target.closest ? event.target.closest(selector) : null;
  };

  /**
   * Shadow DOM の境界を超えて親要素を遡り、指定のセレクタにマッチする要素を見つける
   * @param {HTMLElement} element - 探索の起点となるDOM要素
   * @param {string} selector - 検索対象のCSSセレクタ
   * @returns {HTMLElement|null} マッチした要素、見つからない場合は null
   */
  ext.deepClosest = function(element, selector) {
    let curr = element;
    while (curr) {
      if (curr.closest) {
        const found = curr.closest(selector);
        if (found) return found;
      }
      const root = curr.getRootNode ? curr.getRootNode() : null;
      if (root && root.host) {
        curr = root.host;
      } else {
        break;
      }
    }
    return null;
  };

  /**
   * Shadow DOM の境界を越えて、すべての要素を再帰的に検索するディープクエリ関数 (カプセル化対策 - 高速化版)
   * @param {HTMLElement} root - 探索開始ノード
   * @param {string} selector - CSSセレクタ
   * @returns {HTMLElement[]} マッチした要素の配列
   */
  ext.deepQuerySelectorAll = function(root, selector) {
    const results = [];
    if (!root) return results;

    /** 通常の querySelectorAll だけで済ませる高速パス */
    const shallowQuery = () => {
      if (root.querySelectorAll) {
        try {
          return Array.from(root.querySelectorAll(selector));
        } catch (e) {}
      }
      return results;
    };

    // 高速化パス1: ページ内に Shadow Root が見つかっていない場合は再帰探索が不要。
    // isMainOrSidebar の判定（祖先を何度も遡る）より先に評価することで無駄な走査を避ける。
    if (!ext.hasShadowRoots) return shallowQuery();

    // 高速化パス2: 検索元が法令本文やサイドバー配下であることが明確なら、その内部に Shadow Root は無い
    if (root.closest && root.closest(ext.LAW_CONTAINER_SELECTOR + ', ' + ext.SIDEBAR_SELECTOR)) {
      return shallowQuery();
    }

    // 従来の再帰的探索フォールバック（Shadow DOM が存在する可能性のあるエリア用）
    if (root.querySelectorAll) {
      try {
        const matches = root.querySelectorAll(selector);
        for (let i = 0; i < matches.length; i++) {
          results.push(matches[i]);
        }
      } catch (e) {}
    }
    
    function findShadows(node) {
      if (!node) return;
      
      if (node.shadowRoot) {
        try {
          const matches = node.shadowRoot.querySelectorAll(selector);
          for (let i = 0; i < matches.length; i++) {
            if (!results.includes(matches[i])) {
              results.push(matches[i]);
            }
          }
        } catch (e) {}
        findShadows(node.shadowRoot);
      }
      
      let child = node.firstElementChild;
      while (child) {
        findShadows(child);
        child = child.nextElementSibling;
      }
    }
    
    findShadows(root);
    return results;
  };

  /**
   * 現在表示されているページが法令本文表示ページであるかを判定する関数。
   * トップページや検索結果一覧（/result）など、条文表示以外のページは確実に false を返す。
   * @returns {boolean} 法令表示ページの場合は true、それ以外は false
   */
  ext.checkIfLawPage = function() {
    const pathname = window.location.pathname || '';

    // 1. トップページや検索結果一覧（/result）など、明確に非条文ページであるURLは即座に除外
    if (pathname === '/' || pathname === '' || pathname === '/result' || pathname.startsWith('/result/') || pathname.startsWith('/result?')) {
      return false;
    }

    // 2. URLに /law/ または /document/ が含まれている場合は条文ページ
    const isUrlMatch = pathname.includes('/law/') || pathname.includes('/document');
    if (isUrlMatch) return true;

    // 3. クエリパラメータに lawId / lawid が含まれている場合も条文ページ
    try {
      const searchParams = new URLSearchParams(window.location.search);
      if (searchParams.has('lawId') || searchParams.has('lawid')) {
        return true;
      }
    } catch (e) {}

    // 4. URL判定から漏れた場合でも、DOMに法令本文を示す主要クラスが存在していれば法令ページとみなす
    // （※p.sentence は検索結果一覧等にも紛れ込むため除外し、条文構造固有の要素に限定）
    const hasLawDOM = ext.deepQuerySelectorAll(document.body, '.LawBody, .provisiontext, article.law, ._div_Article, .Article, ._div_ParagraphSentence, .ParagraphSentence, ._div_ArticleTitle, .ArticleTitle');
    return hasLawDOM.length > 0;
  };

  /**
   * 漢数字の文字列をアラビア数字の数値文字列に変換する関数
   * 例: "百二十三" -> "123", "二〇二六" -> "2026"
   * @param {string} kanjiStr - 対象の漢数字文字列
   * @returns {string} 置換後のアラビア数値文字列
   */
  ext.kanjiToArabic = function(kanjiStr) {
    if (!kanjiStr) return '';
    
    const kanjiMap = {
      '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4,
      '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
      '０': 0, '１': 1, '２': 2, '３': 3, '４': 4,
      '５': 5, '６': 6, '７': 7, '８': 8, '９': 9
    };
    
    const units = {
      '十': 10,
      '百': 100,
      '千': 1000
    };
    
    const largeUnits = {
      '万': 10000,
      '億': 100000000,
      '兆': 1000000000000
    };

    // 桁区切り単位（十、百、千、万等）が含まれているかチェック
    let hasUnit = false;
    for (let key in units) {
      if (kanjiStr.includes(key)) hasUnit = true;
    }
    for (let key in largeUnits) {
      if (kanjiStr.includes(key)) hasUnit = true;
    }

    // 単位なし（単なる数字の羅列、例: 年号「二〇二六」や枝番「一二」など）
    if (!hasUnit) {
      let result = '';
      for (let i = 0; i < kanjiStr.length; i++) {
        const char = kanjiStr[i];
        if (kanjiMap[char] !== undefined) {
          result += kanjiMap[char];
        } else {
          result += char;
        }
      }
      return result;
    }

    // 単位あり（例: 百二十三, 二万五千など）の解析
    let total = 0;
    let currentSection = 0; // 万、億などの単位で区切られた現在の区間
    let currentNum = 0;
    let hasDigit = false;
    let hasSection = false;

    for (let i = 0; i < kanjiStr.length; i++) {
      const char = kanjiStr[i];
      if (kanjiMap[char] !== undefined) {
        currentNum = currentNum * 10 + kanjiMap[char];
        hasDigit = true;
      } else if (units[char] !== undefined) {
        const unitVal = units[char];
        if (!hasDigit) {
          currentNum = 1; // "十"は"一十"の意味 ("〇十"は0のまま)
        }
        currentSection += currentNum * unitVal;
        currentNum = 0;
        hasDigit = false;
        hasSection = true;
      } else if (largeUnits[char] !== undefined) {
        const largeUnitVal = largeUnits[char];
        if (hasDigit) {
          currentSection += currentNum;
        }
        if (!hasSection && !hasDigit) {
          currentSection = 1;
        }
        total += currentSection * largeUnitVal;
        currentSection = 0;
        currentNum = 0;
        hasDigit = false;
        hasSection = false;
      }
    }

    if (hasDigit) {
      currentSection += currentNum;
    }
    total += currentSection;

    return total.toString();
  };

  /**
   * 半角アラビア数字を全角アラビア数字に変換する関数
   * 例: "123" -> "１２３"
   * @param {string|number} numStr - 置換前の半角文字列または数値
   * @returns {string} 全角数値文字列
   */
  ext.toFullWidthArabic = function(numStr) {
    if (!numStr) return '';
    return numStr.toString().replace(/[0-9]/g, function(s) {
      return String.fromCharCode(s.charCodeAt(0) + 0xFEE0);
    });
  };

  /**
   * 全角アラビア数字を半角アラビア数字に変換する関数
   * 例: "１２３" -> "123"
   * @param {string|number} numStr - 置換前の全角文字列
   * @returns {string} 半角数値文字列
   */
  ext.toHalfWidthArabic = function(numStr) {
    if (!numStr) return '';
    return numStr.toString().replace(/[０-９]/g, function(s) {
      return String.fromCharCode(s.charCodeAt(0) - 0xFEE0);
    });
  };

  /**
   * 漢数字の文字列を全角アラビア数字の数値文字列に変換するヘルパー関数
   * 例: "百二十三" -> "１２３"
   * @param {string} kanjiStr - 漢数字文字列
   * @returns {string} 全角アラビア数値文字列
   */
  ext.kanjiToFullWidthArabic = function(kanjiStr) {
    const arabic = ext.kanjiToArabic(kanjiStr);
    return ext.toFullWidthArabic(arabic);
  };

  /**
   * ヘッダーコンテナ（右上の切り替えボタン・お気に入りボタン・条文ジャンプ検索ボックスを格納する親要素）を取得または作成する関数
   * @returns {HTMLElement} ヘッダーのコンテナDIV要素
   */
  ext.getOrCreateHeaderContainer = function() {
    let container = document.getElementById('egov-ext-header-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'egov-ext-header-container';
      container.className = 'egov-ext-header-container';
      document.body.appendChild(container);
    }
    return container;
  };

  /**
   * 空になったヘッダーコンテナをDOMから削除する関数
   */
  ext.checkAndRemoveHeaderContainer = function() {
    const container = document.getElementById('egov-ext-header-container');
    if (container && container.children.length === 0) {
      container.remove();
    }
  };

  /**
   * 本文の枠がページの中でスクロールしているときの、枠の上端からの余白（px）。
   * 枠の中には固定ヘッダーが無いので、前の号の末尾が数行見える 72px は要らない。
   * 大きく空けると、号を指すリンクで一つ前の号が先に目に入り「違う号に飛んだ」と読める
   * @type {number}
   */
  const INNER_SCROLL_OFFSET = 12;

  /**
   * スクロールしているのが文書全体（window）かどうか
   * @param {Element} scroller
   * @returns {boolean}
   */
  function isDocumentScroller(scroller) {
    return !scroller || scroller === document.scrollingElement || scroller === document.documentElement || scroller === document.body;
  }

  /**
   * 要素を縦にスクロールさせている祖先を返す。
   * e-Gov の条文ページは、ページ全体ではなく本文の枠（section#revision）がスクロールする
   * （ヘッダーと目次は枠の外にある）。window.scrollBy で位置を直しても本文は動かないので、
   * スクロール位置を直す処理は必ずここで枠を求めてから行う。
   * @param {Element} el
   * @returns {Element} スクロールしている要素（無ければ document.scrollingElement）
   */
  ext.getScrollContainer = function(el) {
    const docScroller = document.scrollingElement || document.documentElement;
    if (!el || typeof window.getComputedStyle !== 'function') return docScroller;
    let p = el.parentElement;
    while (p && p !== document.body && p !== document.documentElement) {
      const oy = window.getComputedStyle(p).overflowY;
      if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && p.scrollHeight > p.clientHeight + 1) {
        return p;
      }
      p = p.parentElement;
    }
    return docScroller;
  };

  /**
   * 文書順に並んだ要素群から、rect.bottom > threshold を満たす最初の可視要素のインデックスを二分探索で求める。
   * 折り畳み改正附則など display: none（width===0 && height===0）の領域が混在しても単調性破綻を防ぐ。
   * @param {ArrayLike<Element>} list
   * @param {number} threshold
   * @returns {{lo: number, hi: number, fallbackLinear: boolean}}
   */
  ext.binarySearchFirstVisibleAfter = function(list, threshold) {
    let lo = 0;
    let hi = list.length;
    const isHiddenRect = (r) => r.width === 0 && r.height === 0;

    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const rect = list[mid].getBoundingClientRect();
      if (isHiddenRect(rect)) {
        let probe = -1;
        let probeRect = null;
        for (let step = 1; step <= 32 && (mid - step >= lo || mid + step < hi); step++) {
          if (mid - step >= lo) {
            const r = list[mid - step].getBoundingClientRect();
            if (!isHiddenRect(r)) { probe = mid - step; probeRect = r; break; }
          }
          if (mid + step < hi) {
            const r = list[mid + step].getBoundingClientRect();
            if (!isHiddenRect(r)) { probe = mid + step; probeRect = r; break; }
          }
        }
        if (probe === -1) {
          const loVis = !isHiddenRect(list[lo].getBoundingClientRect());
          const hiVis = !isHiddenRect(list[hi - 1].getBoundingClientRect());
          if (loVis && !hiVis) {
            hi = mid;
            continue;
          }
          if (!loVis && hiVis) {
            lo = mid + 1;
            continue;
          }
          if (!loVis && !hiVis) {
            return { lo, hi, fallbackLinear: false };
          }
          return { lo: 0, hi: list.length, fallbackLinear: true };
        }
        if (probeRect.bottom > threshold) {
          hi = probe;
        } else {
          lo = probe + 1;
        }
        continue;
      }
      if (rect.bottom > threshold) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    return { lo, hi, fallbackLinear: false };
  };

  /**
   * 要素の上端が、スクロール枠の上端から何 px 下にあるか
   * @param {Element} el
   * @param {Element} scroller
   * @returns {number}
   */
  function topWithinScroller(el, scroller) {
    const base = isDocumentScroller(scroller) ? 0 : scroller.getBoundingClientRect().top;
    return el.getBoundingClientRect().top - base;
  }

  /**
   * スクロール枠を delta px だけ瞬時に動かす
   * @param {Element} scroller
   * @param {number} delta
   */
  function scrollScrollerBy(scroller, delta) {
    if (isDocumentScroller(scroller)) {
      if (typeof window.scrollBy === 'function') {
        try { window.scrollBy(0, delta); } catch (e) {}
      }
    } else {
      scroller.scrollTop += delta;
    }
  }

  /**
   * 要素が、まだ描かれていない content-visibility:auto の中にあるか。
   * そうした要素の getBoundingClientRect() は描かれる前の古い位置を返す
   * （実測：個人情報保護法の附則第一条が実際には 71,496px 下にあるのに -157px と出た）。
   * 位置を測る前に scrollIntoView で描かせる必要がある
   * @param {Element} el
   * @returns {boolean}
   */
  function isSkippedByContentVisibility(el) {
    return typeof el.checkVisibility === 'function' && !el.checkVisibility({ contentVisibilityAuto: true });
  }

  /**
   * 要素を枠の上端へ瞬時に寄せる（scroll-margin-top に従う）。描かれていない要素も描かせてから寄せる
   * @param {Element} el
   */
  function scrollIntoViewInstant(el) {
    if (typeof el.scrollIntoView !== 'function') return;
    try {
      el.scrollIntoView({ block: 'start', behavior: 'instant' });
    } catch (e) {
      el.scrollIntoView(true);
    }
  }

  /**
   * スクロール枠の現在位置
   * @param {Element} scroller
   * @returns {number}
   */
  function scrollPosition(scroller) {
    return isDocumentScroller(scroller) ? (window.pageYOffset || 0) : scroller.scrollTop;
  }

  /**
   * 法令本文をスクロールさせている枠（e-Gov の現行画面では section#revision）。
   * 本文の中の要素から求める。getLawContainer() が返す .main-content は枠の外側にあり、
   * そこから上をたどっても枠に当たらない
   * @returns {Element|null}
   */
  ext.getLawScrollContainer = function() {
    const probe = document.getElementById('MainProvision') ||
                  document.querySelector('.LawBody, .provisiontext, [id^="Mp-"], [id*="-Sp-"]') ||
                  (ext.getLawContainer ? ext.getLawContainer() : null);
    return probe && probe !== document.body ? ext.getScrollContainer(probe) : null;
  };

  /** 要素の上端がスクロール枠の上端から何 px 下にあるか（jump.js の「元の位置へ戻る」でも使う） */
  ext.topWithinScroller = function(el, scroller) {
    return topWithinScroller(el, scroller);
  };

  /** スクロールしているのが文書全体（window）かどうか */
  ext.isDocumentScroller = function(scroller) {
    return isDocumentScroller(scroller);
  };

  /**
   * 条文へ移動したときに、目的の要素を枠の上端からどれだけ下に置くか（px）を求め、
   * CSS変数 --egov-header-offset（scroll-margin-top。e-Gov 自身の目次移動もこれに従う）を更新する。
   * 本文が枠の中でスクロールする e-Gov の現行画面では小さな余白、
   * ページ全体がスクロールする場合は固定ヘッダーの高さ＋余白。
   * @param {Element} [scroller] - スクロール枠（省略時は本文から求める）
   * @returns {number}
   */
  let lastHeaderOffsetStr = null;

  ext.updateHeaderOffset = function(scroller) {
    if (typeof document === 'undefined') return 72;
    const sc = scroller || ext.getLawScrollContainer();
    let offset;
    if (sc && !isDocumentScroller(sc)) {
      offset = INNER_SCROLL_OFFSET;
    } else {
      let headerHeight = 0;
      const titlebar = document.getElementById('titlebar');
      if (titlebar && window.getComputedStyle) {
        const tbStyle = window.getComputedStyle(titlebar);
        if (tbStyle.position === 'fixed' || tbStyle.position === 'sticky') {
          headerHeight = Math.max(headerHeight, titlebar.offsetHeight || 0);
        }
      }
      offset = Math.max(72, headerHeight + 20);
    }
    const valStr = `${offset}px`;
    if (document.documentElement && document.documentElement.style &&
        (lastHeaderOffsetStr !== valStr || document.documentElement.style.getPropertyValue('--egov-header-offset') !== valStr)) {
      lastHeaderOffsetStr = valStr;
      document.documentElement.style.setProperty('--egov-header-offset', valStr);
    }
    return offset;
  };

  /**
   * e-Gov の要素 id から、編・章・節・款・目の段を取り除いた形にする。
   * 本文の id は「Mp-Ch_1-At_2-Pr_1-It_14」のように所属する章・節を挟むが、
   * URL や他の法令からのリンクは「Mp-At_2-Pr_1-It_14」と条から書く。
   * @param {string} id
   * @returns {string}
   */
  function stripHierarchy(id) {
    return id.replace(/-(?:Pa|Ch|Se|Ss|Di)_[0-9]+(?:_[0-9]+)*(?=-|$)/g, '');
  }
  ext.stripHierarchyFromId = stripHierarchy;

  /**
   * 比較用に id をそろえる（区切りの表記揺れ「-」「_」をなくしてから段を取り除く）
   * @param {string} id
   * @returns {string}
   */
  function normalizeIdForMatch(id) {
    return id.replace(/-/g, '_').replace(/_(?:Pa|Ch|Se|Ss|Di)_[0-9]+(?:_[0-9]+)*(?=_[A-Za-z]|$)/g, '');
  }

  function buildPrefixLookup(prefix, escapeAttr, state) {
    const useDeep = Boolean(ext.hasShadowRoots && ext.deepQuerySelectorAll);
    let candidates;
    if (useDeep) {
      const selector = `[id^="${escapeAttr(prefix)}-"], [id^="${escapeAttr(prefix)}_"]`;
      candidates = ext.deepQuerySelectorAll(document.body, selector);
    } else {
      // [id] 全件一覧を状態内に1回だけ保持し、[id^="..."], [id^="..."] の複合走査を繰り返さない（大規模附則に効く）
      if (!state.allIdElements || state.allIdDoc !== document) {
        state.allIdElements = document.querySelectorAll('[id]');
        state.allIdDoc = document;
        scheduleStateReset(state);
      }
      const pDash = prefix + '-';
      const pUnder = prefix + '_';
      candidates = [];
      const all = state.allIdElements;
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        const id = el.id;
        if (id && (id.startsWith(pDash) || id.startsWith(pUnder))) {
          candidates.push(el);
        }
      }
    }
    const byNorm = new Map();
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const norm = normalizeIdForMatch(el.id);
      if (!byNorm.has(norm)) {
        byNorm.set(norm, el);
      }
    }
    return { byNorm, candidates };
  }

  function getPrefixLookupFromStore(prefix, escapeAttr, state, onPopulate) {
    const store = state.prefixCache;
    let entry = store.get(prefix);
    if (entry) {
      // 先頭と末尾が DOM に接続されていればキャッシュ有効とみなす
      const len = entry.candidates.length;
      if (len === 0 || (entry.candidates[0].isConnected && entry.candidates[len - 1].isConnected)) {
        return entry;
      }
    }
    entry = buildPrefixLookup(prefix, escapeAttr, state);
    store.set(prefix, entry);
    if (onPopulate) onPopulate();
    return entry;
  }

  let resolveObserver = null;
  let resolveObservedRoot = null;
  let resolveHadMutation = false;
  let resolveObserverActive = false;

  function ensureResolveObserver() {
    if (typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
    const root = document.documentElement || document.body;
    if (!root) return;
    if (resolveObserverActive && resolveObserver && resolveObservedRoot === root) return;
    if (resolveObserver) {
      try { resolveObserver.disconnect(); } catch (e) {}
    }
    resolveObservedRoot = root;
    resolveHadMutation = false;
    try {
      if (!resolveObserver) {
        resolveObserver = new MutationObserver(() => {
          resolveHadMutation = true;
        });
      }
      resolveObserver.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['id', 'name']
      });
      resolveObserverActive = true;
    } catch (e) {
      resolveObserver = null;
      resolveObserverActive = false;
    }
  }

  function disconnectResolveObserver() {
    if (resolveObserver && resolveObserverActive) {
      try { resolveObserver.disconnect(); } catch (e) {}
    }
    resolveObserverActive = false;
    resolveHadMutation = false;
  }

  function consumeResolveMutations() {
    let changed = resolveHadMutation;
    resolveHadMutation = false;
    if (resolveObserver && resolveObserverActive && typeof resolveObserver.takeRecords === 'function') {
      try {
        const recs = resolveObserver.takeRecords();
        if (recs && recs.length > 0) changed = true;
      } catch (e) {}
    }
    return changed;
  }

  function getTailMatch(lookup, tail) {
    if (!lookup._byTail) {
      // 1回目の探索は O(1) 配列走査だけで済ませ、2回目以降に限り全サフィックス辞書を構築する
      if (!lookup._tailMissOnce) {
        lookup._tailMissOnce = true;
        const candidates = lookup.candidates;
        const tailLen = tail.length;
        for (let i = 0; i < candidates.length; i++) {
          const el = candidates[i];
          const id = el.id;
          if (id.length > tailLen && id.endsWith(tail)) {
            const sep = id[id.length - tailLen - 1];
            if (sep === '-' || sep === '_') {
              return el.isConnected ? el : null;
            }
          }
        }
        return null;
      }
      const byTail = new Map();
      const candidates = lookup.candidates;
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const id = el.id;
        for (let j = 0; j < id.length - 1; j++) {
          const ch = id[j];
          if (ch === '-' || ch === '_') {
            const sub = id.slice(j + 1);
            if (!byTail.has(sub)) {
              byTail.set(sub, el);
            }
          }
        }
      }
      lookup._byTail = byTail;
    }
    const hit = lookup._byTail.get(tail);
    return (hit && hit.isConnected) ? hit : null;
  }

  function makeResolverState(autoExpire) {
    return {
      autoExpire,
      prefixCache: new Map(),
      allIdElements: null,
      allIdDoc: null,
      nameCache: null,
      shadowCache: null,
      rebuiltPrefixes: new Set(),
      results: autoExpire ? null : new Map(),
      resetQueued: false
    };
  }

  const turnResolverState = makeResolverState(true);

  function scheduleStateReset(state) {
    if (!state.autoExpire || state.resetQueued) return;
    state.resetQueued = true;
    // キャッシュが生存する同一ターン中だけ軽量に監視し、マイクロタスク終了時に切断して常時監視負荷をゼロにする
    ensureResolveObserver();
    const clear = () => {
      state.resetQueued = false;
      state.prefixCache.clear();
      state.allIdElements = null;
      state.allIdDoc = null;
      state.nameCache = null;
      state.shadowCache = null;
      state.rebuiltPrefixes.clear();
      disconnectResolveObserver();
    };
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(clear);
    } else {
      Promise.resolve().then(clear);
    }
  }

  function getNameMapForState(state) {
    if (state.nameCache && state.nameCache.doc === document) {
      return state.nameCache.map;
    }
    const map = new Map();
    const named = document.querySelectorAll('[name]');
    for (let i = 0; i < named.length; i++) {
      const el = named[i];
      const name = el.getAttribute('name');
      if (name && !map.has(name)) {
        map.set(name, el);
      }
    }
    state.nameCache = { doc: document, map };
    scheduleStateReset(state);
    return map;
  }

  function getShadowFallbackForState(id, state) {
    if (!ext.hasShadowRoots || !ext.deepQuerySelectorAll) {
      return null;
    }
    if (!state.shadowCache || state.shadowCache.doc !== document) {
      const map = new Map();
      const all = ext.deepQuerySelectorAll(document.body, '[id], [name]');
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        if (el.id && !map.has(el.id)) map.set(el.id, el);
        const name = el.getAttribute && el.getAttribute('name');
        if (name && !map.has(name)) map.set(name, el);
      }
      state.shadowCache = { doc: document, map };
      scheduleStateReset(state);
    }
    const hit = state.shadowCache.map.get(id);
    return (hit && hit.isConnected) ? hit : null;
  }

  const ESCAPE_ATTR_RE = /["\\]/g;
  const escapeAttrFn = (s) => s.replace(ESCAPE_ATTR_RE, '\\$&');

  function resolveTargetWithState(targetId, state) {
    if (!targetId || typeof document === 'undefined') return null;
    targetId = String(targetId).replace(/^#/, '');
    try { targetId = decodeURIComponent(targetId); } catch (e) {}
    if (!targetId) return null;

    if (state.autoExpire) {
      if (state.resetQueued && consumeResolveMutations()) {
        state.prefixCache.clear();
        state.allIdElements = null;
        state.allIdDoc = null;
        state.nameCache = null;
        state.shadowCache = null;
        state.rebuiltPrefixes.clear();
      }
    } else if (state.results.has(targetId)) {
      const cached = state.results.get(targetId);
      if (cached === null || cached.isConnected) return cached;
      state.results.delete(targetId);
    }

    const remember = (res) => {
      if (state.results && (res === null || res.isConnected)) {
        state.results.set(targetId, res);
      }
      return res;
    };

    const findById = (id) => {
      const byId = document.getElementById(id);
      if (byId) return byId;
      const byName = getNameMapForState(state).get(id);
      if (byName && byName.isConnected) return byName;
      return getShadowFallbackForState(id, state);
    };

    let direct = findById(targetId);
    if (direct) return remember(direct);

    // 1. ハイフンとアンダースコアの表記揺れを相互変換して再検索
    let altId = null;
    if (targetId.includes('-')) {
      altId = targetId.replace(/-/g, '_');
    } else if (targetId.includes('_')) {
      altId = targetId.replace(/_/g, '-');
    }
    if (altId) {
      const alt = findById(altId);
      if (alt) return remember(alt);
    }

    const match = targetId.match(/^(Mp|Sp|[0-9A-Za-z]+-Sp)[-_](.+)$/);
    if (!match) {
      // 同一ターン内で name 要素が後から追加された場合の1回限りの安全再走査
      if (state.autoExpire && state.nameCache && !state.nameCache.rebuiltOnce) {
        state.nameCache = null;
        const freshMap = getNameMapForState(state);
        state.nameCache.rebuiltOnce = true;
        direct = freshMap.get(targetId) || (altId ? freshMap.get(altId) : null);
        if (direct && direct.isConnected) return remember(direct);
      }
      return remember(null);
    }

    const prefix = match[1];
    const wasCached = state.prefixCache.has(prefix);
    const onPop = () => scheduleStateReset(state);
    let lookup = getPrefixLookupFromStore(prefix, escapeAttrFn, state, onPop);

    // 2. 章・節を省いた短い形。段を取り除いた id が完全に一致するものだけを採る
    //    （後方一致だけで探すと「At_2」が別の段の「At_2」に当たりうる）
    const wanted = normalizeIdForMatch(targetId);
    // 段だけを指す id（Mp-Ch_3）は段を取ると何も残らず、どの要素とも一致してしまう
    if (wanted.length > prefix.length) {
      let hit = lookup.byNorm.get(wanted);
      if (hit && hit.isConnected) return remember(hit);
      if (state.autoExpire && wasCached && !state.rebuiltPrefixes.has(prefix)) {
        state.rebuiltPrefixes.add(prefix);
        scheduleStateReset(state);
        state.allIdElements = null;
        state.prefixCache.delete(prefix);
        lookup = getPrefixLookupFromStore(prefix, escapeAttrFn, state, onPop);
        hit = lookup.byNorm.get(wanted);
        if (hit && hit.isConnected) return remember(hit);
      }
    }

    // 3. 改正附則などの後方一致（区切りの直後から一致するものに限る）
    const tail = match[2];
    const tailHit = getTailMatch(lookup, tail);
    if (tailHit) return remember(tailHit);

    if (state.autoExpire && wasCached && !state.rebuiltPrefixes.has(prefix)) {
      state.rebuiltPrefixes.add(prefix);
      scheduleStateReset(state);
      state.allIdElements = null;
      state.prefixCache.delete(prefix);
      lookup = getPrefixLookupFromStore(prefix, escapeAttrFn, state, onPop);
      if (wanted.length > prefix.length) {
        const hit2 = lookup.byNorm.get(wanted);
        if (hit2 && hit2.isConnected) return remember(hit2);
      }
      const tailHit2 = getTailMatch(lookup, tail);
      if (tailHit2) return remember(tailHit2);
    }

    return remember(null);
  }

  /**
   * 複数チャンクをまたぐ一括処理（backref 等）向けの長期バッチ解決関数を生成する。
   * microtask ごとにプレフィックス辞書を破棄しないため、チャンク分割時も高速に解決できる。
   * @returns {function(string): (HTMLElement|null)}
   */
  ext.createTargetResolver = function() {
    const batchState = makeResolverState(false);
    return (targetId) => resolveTargetWithState(targetId, batchState);
  };

  /**
   * リンクの参照先 ID から、実際の対象要素を解決する共通関数。
   * 章・節を省いた短い形（Mp-At_2-Pr_1-It_14）、ハイフン／アンダースコアの表記揺れ
   * （Mp-At_ ⇄ Mp_At_）、改正附則の前方一致・後方一致に対応。
   *
   * @param {string} targetId - 要素IDまたはハッシュ
   * @returns {HTMLElement|null}
   */
  ext.resolveTargetElement = function(targetId) {
    return resolveTargetWithState(targetId, turnResolverState);
  };

  /**
   * 目的の要素から、実際にスクロールおよびハイライトすべき可視要素（項・号・見出し等）を解決する。
   * 空の <a> アンカータグの場合は直近の最小可視コンテナ（項・号・条・見出し）を特定。
   * すでに可視要素自身（項や号など）である場合は、親の Article に無暗に拡大せずそのまま返す。
   *
   * @param {HTMLElement} targetEl - 解決前の要素
   * @returns {HTMLElement} スクロール・ハイライト対象の要素
   */
  ext.resolveScrollTarget = function(targetEl) {
    if (!targetEl) return null;

    // 空のアンカー <a> の場合
    if (targetEl.tagName && targetEl.tagName.toLowerCase() === 'a' && targetEl.hasAttribute('name')) {
      // 1. 最小の可視ブロック親要素（項、号、条見出し、条文）があるか探索
      const closestBlock = targetEl.closest('._div_Paragraph, .Paragraph, ._div_Item, .Item, ._div_Subitem1, .Subitem1, ._div_ArticleTitle, .ArticleTitle, ._div_Article, Article');
      if (closestBlock) {
        return closestBlock;
      }

      // 2. 親コンテナがないフラット構造の場合、直後の可視要素を探索
      let sib = targetEl.nextElementSibling;
      while (sib) {
        if (sib.offsetHeight > 0 || (sib.textContent && sib.textContent.trim().length > 0)) {
          return sib;
        }
        sib = sib.nextElementSibling;
      }
      return targetEl;
    }

    // すでに可視要素（_div_Paragraph, _div_Item, _div_ArticleTitle 等）の場合はそのまま返す
    return targetEl;
  };

  /**
   * 実行中の位置保持（pinScrollTarget）
   * @type {{stop: Function, target: Element}|null}
   */
  let activePin = null;

  /** 実行中の位置保持を止める */
  ext.cancelScrollPin = function() {
    if (activePin) activePin.stop();
  };

  /**
   * 目的の要素を、スクロール枠の上端から offset の位置にしばらくとどめる。
   *
   * なぜ要るか：高速レンダリング（content-visibility:auto）は画面外の条を仮の高さ 350px で並べる。
   * 移動した直後に、目的の条より上にある条が実寸で描かれて縮む（または伸びる）と、
   * ブラウザのスクロールアンカリングでは補われず、目的の条が画面の外へ押し出される
   * （実測：憲法第九条へのリンクで 1,239px、建築基準法第二条第十四号で 280px 上にずれ、
   * 画面には第十八号が出ていた）。横書き変換や引用ボタンの挿入も同じ時期に高さを変える。
   * そこで、ずれが落ち着くまで毎フレーム位置を測って戻す。
   * 利用者が自分でスクロールし始めたら（ホイール・タッチ・キー・マウスボタン）すぐ手を離す。
   *
   * @param {Element} target
   * @param {Object} [opts]
   * @param {number} [opts.offset] - 枠の上端からの位置（省略時は updateHeaderOffset）
   * @param {number} [opts.minDuration=1500] - 少なくともこの時間は見張る（ms）
   * @param {number} [opts.settle=1000] - この時間ずれが出なければ終える（ms）
   * @param {number} [opts.maxDuration=8000] - 最長の見張り時間（ms）
   * @returns {{stop: Function}|null}
   */
  ext.pinScrollTarget = function(target, opts = {}) {
    ext.cancelScrollPin();
    if (!target || typeof target.getBoundingClientRect !== 'function') return null;

    const scroller = opts.scroller || ext.getScrollContainer(target);
    const offset = typeof opts.offset === 'number' ? opts.offset : ext.updateHeaderOffset(scroller);
    const minDuration = typeof opts.minDuration === 'number' ? opts.minDuration : 1500;
    const settle = typeof opts.settle === 'number' ? opts.settle : 1000;
    const maxDuration = typeof opts.maxDuration === 'number' ? opts.maxDuration : 8000;

    const raf = typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : (fn) => setTimeout(fn, 16);
    const caf = typeof window.cancelAnimationFrame === 'function'
      ? window.cancelAnimationFrame.bind(window)
      : clearTimeout;
    const now = () => (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    // 時間は最初のフレームから数える。裏のタブで開いたページでは rAF が止まっており、
    // 開いた時刻から数えると、表に出したときにはもう見張りが終わっている
    let start = null;
    let lastMove = 0;
    let frame = null;
    let stopped = false;

    const USER_EVENTS = ['wheel', 'touchstart', 'keydown', 'mousedown'];
    const onUserInput = () => pin.stop();

    const pin = {
      target,
      stop() {
        if (stopped) return;
        stopped = true;
        if (frame !== null) caf(frame);
        USER_EVENTS.forEach(type => window.removeEventListener(type, onUserInput, true));
        if (activePin === pin) activePin = null;
      }
    };

    const place = () => {
      const delta = Math.round(topWithinScroller(target, scroller) - offset);
      if (Math.abs(delta) < 1) return;
      const before = scrollPosition(scroller);
      scrollScrollerBy(scroller, delta);
      // 端まで来て動けないときは「動いた」に数えない（数えると最長時間まで回り続ける）
      if (Math.abs(scrollPosition(scroller) - before) >= 1) lastMove = now();
    };

    const loop = () => {
      frame = null;
      if (stopped) return;
      // 外された・隠された要素は位置が測れないのでやめる
      if (!target.isConnected || (typeof target.checkVisibility === 'function' && !target.checkVisibility())) {
        pin.stop();
        return;
      }
      const t = now();
      if (start === null) { start = t; lastMove = t; }
      place();
      const elapsed = t - start;
      if (elapsed >= maxDuration || (elapsed >= minDuration && t - lastMove >= settle)) {
        pin.stop();
        return;
      }
      frame = raf(loop);
    };

    USER_EVENTS.forEach(type => window.addEventListener(type, onUserInput, { capture: true, passive: true }));
    activePin = pin;
    if (isSkippedByContentVisibility(target)) {
      // 位置を測れないので、まずブラウザに描かせて寄せる（測って直すのは次のフレームから）
      scrollIntoViewInstant(target);
    } else {
      place();
    }
    frame = raf(loop);
    return pin;
  };

  /**
   * 着地した要素を一時的にハイライトする（どの項・号に来たかを目で確かめられるように）
   * @param {Element} el
   */
  ext.flashJumpTarget = function(el) {
    if (!el || !el.classList) return;
    el.classList.remove('egov-ext-jump-target');
    if (ext._flashTimers) ext._flashTimers.forEach(t => clearTimeout(t));
    ext._flashTimers = [];
    ext._flashTimers.push(setTimeout(() => {
      el.classList.add('egov-ext-jump-target');
      ext._flashTimers.push(setTimeout(() => el.classList.remove('egov-ext-jump-target'), 2500));
    }, 10));
  };

  /**
   * 条文の中の要素へ移動する（条文ジャンプ・ポップアップの「ジャンプ」ボタン）。
   *
   * 近い移動だけ滑らかに動かし、遠い移動は瞬時に飛ぶ。遠くまで smooth で動かすと、
   * 途中の条が仮の高さから実寸に変わるたびに行き先がずれ、着いたあとで大きく跳ねる。
   * どちらも着いたあとは pinScrollTarget で位置を保つ。
   *
   * @param {HTMLElement} target - スクロール先の要素
   * @param {Object} [opts]
   * @param {Element} [opts.flashTarget] - 着いたあと光らせる要素（省略時は target）
   * @param {boolean} [opts.remember=true] - 移動の前に読んでいた位置を控える（「元の位置へ戻る」用）
   */
  ext.fastSmoothScroll = function(target, opts = {}) {
    if (!target) return;

    const scrollTarget = ext.resolveScrollTarget ? ext.resolveScrollTarget(target) : target;
    if (!scrollTarget || typeof scrollTarget.getBoundingClientRect !== 'function') return;

    ext.cancelScrollPin();
    if (ext._pendingSmoothScroll) ext._pendingSmoothScroll();

    const scroller = ext.getScrollContainer(scrollTarget);
    const offset = ext.updateHeaderOffset(scroller);
    const viewHeight = isDocumentScroller(scroller) ? (window.innerHeight || 800) : (scroller.clientHeight || 800);
    // 描かれていない要素は位置が当てにならないので、遠いものとして扱う
    const delta = isSkippedByContentVisibility(scrollTarget)
      ? Infinity
      : Math.round(topWithinScroller(scrollTarget, scroller) - offset);

    // 画面の半分より遠くへ動くときは、読んでいた位置を控えておく（右下の「戻る」ボタンで戻れる）
    if (opts.remember !== false && Math.abs(delta) > viewHeight / 2 && ext.rememberReadingPosition) {
      ext.rememberReadingPosition(scroller);
    }

    const reduceMotion = typeof window.matchMedia === 'function' &&
                         window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const scrollApi = isDocumentScroller(scroller) ? window : scroller;

    if (Math.abs(delta) <= viewHeight * 1.5 && !reduceMotion && typeof scrollApi.scrollBy === 'function') {
      try {
        scrollApi.scrollBy({ top: delta, behavior: 'smooth' });
      } catch (e) {
        scrollScrollerBy(scroller, delta);
      }
      // 滑らかに動いている間は位置を直さない（直すと動きと取り合う）。止まってから保つ
      const eventTarget = isDocumentScroller(scroller) ? window : scroller;
      let timer = null;
      const startPin = () => {
        eventTarget.removeEventListener('scrollend', startPin);
        clearTimeout(timer);
        ext._pendingSmoothScroll = null;
        ext.pinScrollTarget(scrollTarget, { scroller, offset });
      };
      eventTarget.addEventListener('scrollend', startPin, { once: true });
      timer = setTimeout(startPin, 700);
      ext._pendingSmoothScroll = () => {
        eventTarget.removeEventListener('scrollend', startPin);
        clearTimeout(timer);
        ext._pendingSmoothScroll = null;
      };
    } else {
      // 遠い移動はブラウザの scrollIntoView で寄せる（途中の条の描き直しも含めて一度で済む）
      scrollIntoViewInstant(scrollTarget);
      ext.pinScrollTarget(scrollTarget, { scroller, offset });
    }

    ext.flashJumpTarget(opts.flashTarget || scrollTarget);
  };
  /**
   * 参照条文ポップアップや定義語ツールチップ用のDOMを整形する共通関数
   * 条番号、項番号、号番号、各カラムをインライン配置し、余計な改行を除去して
   * 原文法令通りの自然な横並び・全角スペース区切りレイアウトを構築する。
   * @param {HTMLElement} container - ポップアップの本文要素
   */
  ext.formatInlinePreview = function(container) {
    if (!container) return;

    // ポップアップ・プレビュー内に混入した引用ボタンなどの自作UI要素を確実に除去
    const unwantedElements = container.querySelectorAll('.egov-ext-citation-btn, [class*="citation-btn"], .egov-ext-backref-btn, .egov-ext-note-flag');
    unwantedElements.forEach(el => el.remove());

    const isHorizontalOn = !ext.settings || ext.settings.horizontal !== false;

    // 0. 要素間の改行・インデントのみで構成された不要な空白テキストノードを除去
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    const toRemove = [];
    const textNodes = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (/^[\r\n\t ]+$/.test(node.nodeValue)) {
        toRemove.push(node);
      } else {
        textNodes.push(node);
      }
    }
    toRemove.forEach(n => n.remove());

    // 各テキストノードの先頭・末尾にある余計な改行やインデントを除去し、空になったノードはDOMから完全除去
    textNodes.forEach(n => {
      n.nodeValue = n.nodeValue.replace(/^[\r\n\t ]+/, '').replace(/[\r\n\t ]+$/, '');
      if (!n.nodeValue) {
        n.remove();
      }
    });

    // 1. 条タイトル (ArticleTitle) のインライン化 & 直後第1項 (Paragraph) のインライン化
    const articleTitles = container.querySelectorAll('._div_ArticleTitle, .ArticleTitle');
    articleTitles.forEach(t => {
      t.classList.add('egov-ext-inline');
      Array.from(t.children).forEach(child => {
        if (child.tagName.toLowerCase() === 'div') {
          child.classList.add('egov-ext-inline');
        }
      });
      // 末尾を整理し、厳密に1つの全角スペースで終わるように正規化
      formatInlineHeading(t, isHorizontalOn ? ext.convertLawTextToHorizontal : null);

      // 条タイトルの直後にある第1項（Paragraph）をインライン化して横並びにする
      let nextPara = t.nextElementSibling;
      while (nextPara && !nextPara.matches('._div_Paragraph, .Paragraph, .paragraph')) {
        if (nextPara.matches('._div_ArticleTitle, .ArticleTitle')) {
          nextPara = null;
          break;
        }
        nextPara = nextPara.nextElementSibling;
      }
      if (!nextPara) {
        const parentArticle = t.closest('._div_Article, .Article, article');
        if (parentArticle) {
          nextPara = parentArticle.querySelector('._div_Paragraph, .Paragraph, .paragraph');
        }
      }
      if (nextPara) {
        nextPara.classList.add('egov-ext-inline');
        Array.from(nextPara.children).forEach(child => {
          if (child.tagName.toLowerCase() === 'div') {
            child.classList.add('egov-ext-inline');
          }
        });
        // nextPara の先頭にある余計な全角・半角スペースを除去して二重空白を防止
        const nextTextNodes = [];
        const nextWalker = document.createTreeWalker(nextPara, NodeFilter.SHOW_TEXT, null);
        while (nextWalker.nextNode()) {
          nextTextNodes.push(nextWalker.currentNode);
        }
        for (let i = 0; i < nextTextNodes.length; i++) {
          const tNode = nextTextNodes[i];
          tNode.nodeValue = tNode.nodeValue.replace(/^[　 \t\r\n]+/, '');
          if (!tNode.nodeValue) {
            tNode.remove();
          } else {
            break;
          }
        }
      }
    });

    // 2. 項番号 (ParagraphNum) / 条タイトル (paragraphtitle) のインライン化 & 算用数字変換
    const paraNums = container.querySelectorAll('._div_ParagraphNum, .ParagraphNum, .paragraphtitle');
    paraNums.forEach(pn => {
      pn.classList.add('egov-ext-inline');
      const pnConverter = isHorizontalOn
        ? ((/第[〇一二三四五六七八九十百千0-9０-９]+[条條]/.test(pn.textContent) && ext.convertLawTextToHorizontal)
          ? ext.convertLawTextToHorizontal
          : (ext.convertParagraphNumToHorizontal || null))
        : null;
      formatInlineHeading(pn, pnConverter);

      // 直後の後続要素（sentence等）の先頭にある余計な全角・半角スペースを除去して二重空白を防止
      const nextElem = pn.nextElementSibling;
      if (nextElem) {
        const nextTextNodes = [];
        const nextWalker = document.createTreeWalker(nextElem, NodeFilter.SHOW_TEXT, null);
        while (nextWalker.nextNode()) {
          nextTextNodes.push(nextWalker.currentNode);
        }
        for (let i = 0; i < nextTextNodes.length; i++) {
          const tNode = nextTextNodes[i];
          tNode.nodeValue = tNode.nodeValue.replace(/^[　 \t\r\n]+/, '');
          if (!tNode.nodeValue) {
            tNode.remove();
          } else {
            break;
          }
        }
      }
    });

    // 3. 号番号 (ItemTitle) のインライン化 & 算用数字(1)化
    const itemTitles = container.querySelectorAll('._div_ItemTitle, .ItemTitle, .itemtitle, .egov-ext-preview-item-title, [class*="ItemTitle"]');
    itemTitles.forEach(it => {
      it.classList.add('egov-ext-inline');
      formatInlineHeading(it, isHorizontalOn ? ext.convertItemTitleToHorizontal : null);

      // 直後の後続要素（ItemSentence等）の先頭にある余計な全角・半角スペースを除去して二重空白を防止
      const nextElem = it.nextElementSibling;
      if (nextElem) {
        const nextTextNodes = [];
        const nextWalker = document.createTreeWalker(nextElem, NodeFilter.SHOW_TEXT, null);
        while (nextWalker.nextNode()) {
          nextTextNodes.push(nextWalker.currentNode);
        }
        for (let i = 0; i < nextTextNodes.length; i++) {
          const tNode = nextTextNodes[i];
          tNode.nodeValue = tNode.nodeValue.replace(/^[　 \t\r\n]+/, '');
          if (!tNode.nodeValue) {
            tNode.remove();
          } else {
            break;
          }
        }
      }
    });

    // 4. カラム (Column) のインライン化 & カラム間全角スペース補完
    const columns = container.querySelectorAll('._div_Column, .Column, .column, [class*="Column"]');
    columns.forEach(col => {
      col.classList.add('egov-ext-inline');
      Array.from(col.children).forEach(child => {
        if (child.tagName.toLowerCase() === 'div') {
          child.classList.add('egov-ext-inline');
        }
      });
      const next = col.nextElementSibling;
      if (next && next.matches('._div_Column, .Column, .column, [class*="Column"]')) {
        // 1. col の末尾にある全角・半角スペース（および空テキストノード）を逆順走査で確実に除去
        const colTextNodes = [];
        const colWalker = document.createTreeWalker(col, NodeFilter.SHOW_TEXT, null);
        while (colWalker.nextNode()) {
          colTextNodes.push(colWalker.currentNode);
        }
        for (let i = colTextNodes.length - 1; i >= 0; i--) {
          const tNode = colTextNodes[i];
          tNode.nodeValue = tNode.nodeValue.replace(/[　 \t\r\n]+$/, '');
          if (!tNode.nodeValue) {
            tNode.remove();
          } else {
            break;
          }
        }

        // 2. next の先頭にある全角・半角スペース（および空テキストノード）を順方向走査で確実に除去
        const nextTextNodes = [];
        const nextWalker = document.createTreeWalker(next, NodeFilter.SHOW_TEXT, null);
        while (nextWalker.nextNode()) {
          nextTextNodes.push(nextWalker.currentNode);
        }
        for (let i = 0; i < nextTextNodes.length; i++) {
          const tNode = nextTextNodes[i];
          tNode.nodeValue = tNode.nodeValue.replace(/^[　 \t\r\n]+/, '');
          if (!tNode.nodeValue) {
            tNode.remove();
          } else {
            break;
          }
        }

        // 3. col と next の間にある既存の余計な空白テキストノードを除去
        let sib = col.nextSibling;
        while (sib && sib !== next) {
          const nextSib = sib.nextSibling;
          if (sib.nodeType === Node.TEXT_NODE) {
            sib.remove();
          }
          sib = nextSib;
        }

        // 4. カラム間に厳密に1つの全角スペースを挿入
        col.insertAdjacentText('afterend', '　');
      }
    });

    // 5. 段落・号・文コンテナのインライン化と余計な改行の除去
    const sentences = container.querySelectorAll('._div_ParagraphSentence, .ParagraphSentence, ._div_ItemSentence, .ItemSentence, ._div_Sentence, .Sentence, .sentence, ._div_Item, .Item, .item');
    sentences.forEach(s => {
      s.classList.add('egov-ext-inline');
      s.querySelectorAll('br').forEach(br => br.remove());
    });

    // 6. 重複全角スペースの最終正規化（同一テキストノード内集約＋要素境界をまたぐ二重空白の根絶）
    container.normalize();
    const finalWalker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    let prevTextNode = null;
    while (finalWalker.nextNode()) {
      const node = finalWalker.currentNode;
      // 単一テキストノード内の連続全角スペースを集約
      if (node.nodeValue.includes('　　')) {
        node.nodeValue = node.nodeValue.replace(/　{2,}/g, '　');
      }
      // 要素境界をまたぐ二重空白（前のノード末尾が全角空白、かつ現在のノード先頭も全角空白）を正規化
      if (prevTextNode && /[　 ]+$/.test(prevTextNode.nodeValue) && /^[　 ]+/.test(node.nodeValue)) {
        node.nodeValue = node.nodeValue.replace(/^[　 ]+/, '');
      }
      if (node.nodeValue) {
        prevTextNode = node;
      }
    }
  };

  /**
   * ツールチップ・プレビューヘッダー用のコンパクトなアクションボタンを生成する共通関数
   * @param {Object} options
   * @param {'open'|'jump'} options.icon - アイコン種類
   * @param {string} options.label - ボタンのテキスト
   * @param {string} options.title - title / aria-label 属性
   * @param {string} [options.url] - 展開先URL（別タブで開く場合）
   * @param {string} [options.targetId] - スクロール先要素ID（ジャンプの場合）
   * @param {Function} [options.onClick] - クリック時のコールバック
   * @returns {HTMLButtonElement}
   */
  ext.createTipActionButton = function(options) {
    const { icon = 'open', label = '開く', title = '', url = '', targetId = '', onClick } = options || {};
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `egov-ext-tip-action-btn egov-ext-btn-${icon}`;
    btn.dataset.action = icon;
    if (url) btn.dataset.url = url;
    if (targetId) btn.dataset.targetId = targetId;

    if (title) {
      btn.title = title;
      btn.setAttribute('aria-label', title);
    }

    const svgNS = 'http://www.w3.org/2000/svg';
    if (icon === 'open' || icon === 'jump') {
      const svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('width', '11');
      svg.setAttribute('height', '11');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2.2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      if (icon === 'open') {
        // 外部リンクアイコン（別タブで開く ↗）
        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6');
        const poly = document.createElementNS(svgNS, 'polyline');
        poly.setAttribute('points', '15 3 21 3 21 9');
        const line = document.createElementNS(svgNS, 'line');
        line.setAttribute('x1', '10');
        line.setAttribute('y1', '14');
        line.setAttribute('x2', '21');
        line.setAttribute('y2', '3');
        svg.appendChild(path);
        svg.appendChild(poly);
        svg.appendChild(line);
      } else {
        // 下向きジャンプ矢印アイコン（この条文へジャンプ ↓）
        const line = document.createElementNS(svgNS, 'line');
        line.setAttribute('x1', '12');
        line.setAttribute('y1', '5');
        line.setAttribute('x2', '12');
        line.setAttribute('y2', '19');
        const poly = document.createElementNS(svgNS, 'polyline');
        poly.setAttribute('points', '19 12 12 19 5 12');
        svg.appendChild(line);
        svg.appendChild(poly);
      }
      btn.appendChild(svg);
    }

    const labelSpan = document.createElement('span');
    labelSpan.textContent = label == null ? '' : String(label);
    btn.appendChild(labelSpan);

    // 直接のクリックリスナーもバインド（クローンされない状況での高速即時実行）
    if (typeof onClick === 'function' || (icon === 'open' && url)) {
      btn._egovDirectClick = true;
    }
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof onClick === 'function') {
        onClick(e);
      } else if (icon === 'open' && url) {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    });

    return btn;
  };

  /**
   * ツールチップ内アクションボタン用グローバルイベントデリゲーション
   * （DOMが cloneNode(true) されて個別の addEventListener が消滅した場合でも確実に動作を保証）
   */
  if (typeof document !== 'undefined') {
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('.egov-ext-tip-action-btn') : null;
      if (!btn) return;
      // 直接リスナーが生きているオリジナルボタンではそちらに処理を委ねる
      if (btn._egovDirectClick) return;

      const action = btn.dataset.action;
      const url = btn.dataset.url;
      const targetId = btn.dataset.targetId;

      if (action === 'open' && url) {
        e.preventDefault();
        e.stopPropagation();
        window.open(url, '_blank', 'noopener,noreferrer');
      } else if (action === 'jump' && btn.dataset.defIndex !== undefined && ext.jumpToDefinition) {
        // 定義語ポップアップの「定義へ」
        e.preventDefault();
        e.stopPropagation();
        ext.jumpToDefinition(Number(btn.dataset.defIndex));
      } else if (action === 'jump' && targetId) {
        e.preventDefault();
        e.stopPropagation();
        if (ext.referenceTooltip) {
          ext.referenceTooltip.hide(true);
        }
        const targetEl = ext.resolveTargetElement ? ext.resolveTargetElement(targetId) : (document.getElementById(targetId) || document.querySelector(`[name="${targetId}"]`));
        if (targetEl && ext.fastSmoothScroll) {
          ext.fastSmoothScroll(targetEl);
        }
      }
    }, true);
  }

})(window.egovExt);

