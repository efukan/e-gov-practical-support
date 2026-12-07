/**
 * content.js
 * 
 * オーケストレーター（監視およびイベント伝達）を担当するメインスクリプト。
 * 分割された各機能モジュール（utils, horizontal, dim, scrollspy, popup, jump, definition）
 * の呼び出し制御と、MutationObserverによる動的DOM監視を行います。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  /**
   * DOM更新の連続実行を遅延（デバウンス）させるためのタイマーID
   * @type {number|null}
   */
  let domUpdateTimer = null;

  /**
   * 前回の動的適用処理が実行されたタイムスタンプ（ミリ秒）
   * @type {number}
   */
  let lastExecutionTime = 0;

  /**
   * DOM更新適用をデバウンスする際の遅延時間（ミリ秒）
   * @type {number}
   */
  const DEBOUNCE_DELAY = 200;

  /**
   * DOM更新が頻発した際、最長で一度処理を強制適用する最大遅延（ミリ秒）
   * @type {number}
   */
  const MAX_DELAY = 1000;

  /**
   * MutationObserver で追加を検知したノードを「同期的に」変換する子孫要素数の上限。
   * これを超える大がかりなDOM入れ替えは、UIを固めないよう非同期の全体適用に委ねる。
   * @type {number}
   */
  const SYNC_PROCESS_LIMIT = 250;

  /**
   * 1回の MutationObserver バッチ内で同期的に処理する子孫要素数の累計上限。
   * e-Gov（Vue）が初期描画やスクロール時に小規模な条文ノードを数百個同時に追加した場合、
   * 個々のノードが SYNC_PROCESS_LIMIT 未満でも合計で数千要素に達しメインスレッドを凍結させるため、
   * 累計上限またはフレーム予算を超えた分は非同期チャンク処理へ引き継ぐ。
   * @type {number}
   */
  const SYNC_BATCH_DESCENDANT_LIMIT = 400;

  /**
   * 1回の MutationObserver バッチ内で同期処理に許容する最大経過時間（ミリ秒）
   * @type {number}
   */
  const SYNC_BATCH_TIME_BUDGET_MS = 12;

  /**
   * 重複監視およびメモリリークを防ぐための、MutationObserver監視対象Shadow Root/要素のセット
   * @type {Set<Node>}
   */
  let observedRootsSet = new Set();

  /**
   * 前回処理時のページのURL文字列（定義語抽出の再処理判定用）
   * @type {string}
   */
  let lastObservedUrl = '';

  /**
   * 前回処理時の法令ID（同一法令内でのタブ切り替え時に定義語抽出をスキップするため）
   * @type {string}
   */
  let lastObservedLawId = '';

  /**
   * 前回処理時の法令ページキー（履歴バージョン・時点指定・クエリ違いの同一法令遷移を検知）
   * @type {string}
   */
  let lastObservedLawKey = '';

  /**
   * 前回適用した本文テキスト加工設定のスナップショット。
   * 非テキスト系機能（マーカー・逆引き・被引用・お気に入り等）のトグル時に
   * 全文HTMLの巻き戻し（restoreAllOriginalHTML）と再変換を回避して即時反映させるために用いる。
   * @type {{lawId: string, lawKey: string, horizontal: boolean, dim: boolean, conjunction: boolean, definition: boolean, parentDefinition: boolean}|null}
   */
  let lastAppliedTextSettings = null;
  let lastAppliedUiSettings = null;
  let lastHistoryHref = (typeof window !== 'undefined' && window.location) ? window.location.href : '';

  /**
   * 別タブで開く機能のクリックリスナーが登録されたかどうかのフラグ
   * @type {boolean}
   */
  let newTabListenerAdded = false;

  /**
   * 拡張機能が読み込まれた時に最初に実行される初期化関数
   * @returns {Promise<void>}
   */
  async function init() {
    ext.log('init started');

    // 保存されているユーザー設定を読み込む（失敗時はデフォルト値が返る）
    ext.settings = await ext.loadSettings();
    ext.log('settings loaded:', ext.settings);

    try {
      // 読み込んだ設定を反映して各機能を初期適用する
      applySettings();

      // 画面の動的変化を常に見張るため、MutationObserverを開始する
      observeDOMChanges();

      // 条項付きURL（#Mp-At_2-Pr_1-It_14）で開かれたとき、着地先を画面に保つ
      if (ext.setupAnchorLanding) ext.setupAnchorLanding();
      if (ext.landOnHash && window.location.hash) ext.landOnHash(window.location.hash);
      ext.log('initialization complete');
    } catch (e) {
      console.error("egov-ext: Error during initialization execution:", e);
    }
  }

  /**
   * 現在の settings の状態に合わせて、各機能の有効/無効化や初期化を制御する司令塔関数
   */
  function applySettings() {
    if (ext.applyDefinitionColor) {
      ext.applyDefinitionColor(ext.settings.definitionColor, ext.settings.definitionMarker);
    }

    if (!ext.settings.global) {
      document.body.classList.remove('egov-fastrender-enabled');
      
      // 監視を一時停止
      if (ext.globalDOMObserver) {
        ext.globalDOMObserver.disconnect();
        ext.globalDOMObserver = null;
      }
      observedRootsSet.clear();

      if (ext.disableDefinitionHighlighting) ext.disableDefinitionHighlighting();
      if (ext.disableConjunctionHighlight) ext.disableConjunctionHighlight();
      if (ext.disableDelegationMarks) ext.disableDelegationMarks();
      if (ext.disableDimParentheses) ext.disableDimParentheses();
      if (ext.removeHorizontalConversion) ext.removeHorizontalConversion();
      // 3機能の書き換えをまとめて1回だけ巻き戻す
      ext.restoreAllOriginalHTML();
      if (ext.removeJumpSearch) ext.removeJumpSearch();
      if (ext.removeFavoriteButton) ext.removeFavoriteButton();
      if (ext.removeQuickToggles) ext.removeQuickToggles();
      if (ext.removeSettingsButton) ext.removeSettingsButton();
      if (ext.clearReturnStack) ext.clearReturnStack();
      if (ext.disableCitations) ext.disableCitations();
      if (ext.disableBackrefs) ext.disableBackrefs();
      if (ext.disableAnnotations) ext.disableAnnotations();
      if (ext.disablePopup) ext.disablePopup();
      if (ext.teardownScrollSpy) {
        ext.teardownScrollSpy();
      } else {
        if (ext.scrollSpyObserver) {
          ext.scrollSpyObserver.disconnect();
          ext.scrollSpyObserver = null;
        }
        if (ext.scrollSpyRafId) {
          (typeof cancelAnimationFrame !== 'undefined' ? cancelAnimationFrame : clearTimeout)(ext.scrollSpyRafId);
          ext.scrollSpyRafId = null;
        }
      }
      if (ext.referenceTooltip) ext.referenceTooltip.hide(true);
      if (ext.definitionTooltip) ext.definitionTooltip.hide(true);
      if (ext.citationTooltip) ext.citationTooltip.hide(true);
      lastAppliedTextSettings = null;
      lastAppliedUiSettings = null;
      return;
    }
    
    const wasFastRenderEnabled = document.body.classList.contains('egov-fastrender-enabled');
    const shouldFastRender = !!ext.settings.fastrender;

    if (wasFastRenderEnabled !== shouldFastRender) {
      const scroller = ext.getLawScrollContainer ? ext.getLawScrollContainer() : null;
      const isDocScroll = !scroller || (ext.isDocumentScroller && ext.isDocumentScroller(scroller));
      const currentScrollTop = Math.max(
        window.pageYOffset || window.scrollY || 0,
        !isDocScroll && scroller ? scroller.scrollTop : 0
      );

      // 1. すでにスクロールされている場合のみ、現在ビューポート上部に見えている要素の位置を記録して保護する
      let anchorEl = null;
      let originalTop = 0;

      if (currentScrollTop > 10) {
        const container = ext.getLawContainer();
        const headerOffset = 100;
        const coarseSelectors = '.Article, ._div_Article, article.article, .Preamble, ._div_Preamble, .AppdxTable, ._div_AppdxTable, .SupplProvisionLabel, ._div_SupplProvisionLabel, .ChapterTitle, ._div_ChapterTitle, .SectionTitle, ._div_SectionTitle';
        const fineSelectors = [
          '.Article', '._div_Article',
          '.Paragraph', '._div_Paragraph',
          '.ParagraphSentence', '._div_ParagraphSentence',
          '.ChapterTitle', '._div_ChapterTitle',
          '.SectionTitle', '._div_SectionTitle',
          '.Preamble', '._div_Preamble',
          '.PreambleSentence',
          '.Item', '._div_Item',
          '.ItemSentence', '._div_ItemSentence',
          'div.sentence', 'p.sentence',
          '.AppdxTable', '._div_AppdxTable'
        ].join(', ');

        const evaluateCandidates = (list) => {
          let minDiff = Infinity;
          for (let i = 0; i < list.length; i++) {
            const el = list[i];
            const rect = el.getBoundingClientRect();
            if (rect.bottom > headerOffset) {
              const diff = Math.abs(rect.top - headerOffset);
              if (diff < minDiff) {
                minDiff = diff;
                anchorEl = el;
                originalTop = rect.top;
              }
            }
          }
        };

        const coarseBlocks = container.querySelectorAll(coarseSelectors);
        if (coarseBlocks.length > 64) {
          // 巨大法令では粗粒度のセクションを二分探索し、getBoundingClientRect() による強制リフローを数万回から約30回へ削減する
          // 折り畳み改正附則（display: none）の混在にも対応した binarySearchFirstVisibleAfter を用いる
          const bs = ext.binarySearchFirstVisibleAfter
            ? ext.binarySearchFirstVisibleAfter(coarseBlocks, headerOffset)
            : { lo: 0, hi: coarseBlocks.length, fallbackLinear: true };
          if (bs.fallbackLinear) {
            evaluateCandidates(coarseBlocks);
          } else {
            const subCandidates = [];
            const seenSec = new Set();
            const collectNear = (center) => {
              const from = Math.max(0, center - 1);
              const to = Math.min(coarseBlocks.length - 1, center + 1);
              for (let k = from; k <= to; k++) {
                const sec = coarseBlocks[k];
                if (seenSec.has(sec)) continue;
                seenSec.add(sec);
                if (sec.matches && sec.matches(fineSelectors)) subCandidates.push(sec);
                const inner = sec.querySelectorAll(fineSelectors);
                for (let j = 0; j < inner.length; j++) subCandidates.push(inner[j]);
              }
            };
            collectNear(bs.lo);
            if (bs.hi !== bs.lo && bs.hi < coarseBlocks.length) {
              collectNear(bs.hi);
            }
            evaluateCandidates(subCandidates);
          }
        } else {
          let candidateBlocks = Array.from(container.querySelectorAll(fineSelectors));
          if (candidateBlocks.length === 0) {
            candidateBlocks = Array.from(container.children);
          }
          evaluateCandidates(candidateBlocks);
        }
      }

      // 2. 高速レンダリングのトグル
      if (shouldFastRender) {
        document.body.classList.add('egov-fastrender-enabled');
      } else {
        document.body.classList.remove('egov-fastrender-enabled');
        if (ext.clearFastRenderSizes) ext.clearFastRenderSizes();
      }

      // 色の範囲（Highlight）は、高速レンダリングが効いている間は描かれている条の分だけ登録する。切り替えに合わせ直す
      if (ext.refreshTextHighlightGate) ext.refreshTextHighlightGate();

      // 3. 強制リフローして高さを計算
      document.body.offsetHeight;

      // 4. スクロール位置の復元
      if (anchorEl) {
        anchorEl.scrollIntoView({ behavior: 'auto', block: 'start' });
        const newTop = anchorEl.getBoundingClientRect().top;
        const delta = newTop - originalTop;
        if (!isDocScroll && scroller) {
          scroller.scrollTop += delta;
        } else {
          window.scrollBy(0, delta);
        }
      }
    }

    if (ext.settings.newtab) enableNewTabLinks();
    if (shouldFastRender && !wasFastRenderEnabled) scheduleFastRenderEstimate(true);
    
    // 監視が停止している場合は再開する
    if (!ext.globalDOMObserver) {
      observeDOMChanges();
    }
    
    // 画面の構造に依存する処理（薄字化など）を呼び出す（設定差分モードで適用）
    handleDynamicContent('settings');
  }

  // 条文ページ上の切り替えボタン（quick_toggle.js）から、設定を変えたあとに呼ぶ
  ext.applySettings = applySettings;

  /**
   * コミット中のDOM更新によるMutationObserverの無限ループを防ぐため、
   * 一時的切断後に以前の監視対象ルートをすべて再接続する関数
   */
  ext.reconnectDOMObserver = function() {
    if (!ext.globalDOMObserver) return;
    observedRootsSet.forEach(root => {
      if (root.isConnected) {
        try {
          ext.globalDOMObserver.observe(root, { childList: true, subtree: true, characterData: true });
        } catch (e) {
          observedRootsSet.delete(root);
        }
      } else {
        observedRootsSet.delete(root);
      }
    });
  };

  /**
   * ページ内（Shadow DOM を含む）のすべての Shadow Root を再帰的に走査し、
   * globalDOMObserverの監視対象に登録する関数（高速クエリ版）
   * @param {Node} root - 探索開始ノード
   */
  function findAndObserveShadows(root) {
    if (!root) return;

    const isShadowRoot = (typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot) ||
                         (root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && root.host);
    if (root === document.body || isShadowRoot) {
      if (!observedRootsSet.has(root)) {
        observedRootsSet.add(root);
        try {
          ext.globalDOMObserver.observe(root, { childList: true, subtree: true, characterData: true });
        } catch (e) {
          console.error("egov-ext: Failed to observe root:", e);
          observedRootsSet.delete(root);
        }
      }
    }

    if (root.shadowRoot) {
      ext.hasShadowRoots = true;
      findAndObserveShadows(root.shadowRoot);
    }

    // 配下の全要素から Shadow Root を持つものを探す。
    // querySelectorAll('*') は巨大な配列を確保してしまうため、TreeWalker で逐次走査する。
    if (root.nodeType === Node.ELEMENT_NODE || root.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
      try {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        while (walker.nextNode()) {
          const el = walker.currentNode;
          if (el.shadowRoot) {
            ext.hasShadowRoots = true;
            findAndObserveShadows(el.shadowRoot);
          }
        }
      } catch (e) {
        console.error("egov-ext: TreeWalker failed in findAndObserveShadows:", e);
      }
    }
  }

  /**
   * 追加ノードに対する Shadow Root 探索。
   * ページ全体を初回に走査した結果 Shadow Root が1つも無かった場合、
   * e-Gov は途中から Shadow DOM を生やさないため以降の再走査を丸ごと省略する。
   * （この分岐が無いと、拡張自身のDOM書き換えが発火させるミューテーションのたびに
   *   全要素走査が走り、巨大な法令ページで著しく重くなる）
   * @param {Node} node - 追加されたノード
   */
  function scanAddedNodeForShadows(node) {
    if (ext.shadowScanCompleted && !ext.hasShadowRoots) return;
    findAndObserveShadows(node);
  }

  /**
   * 拡張機能自身が挿入・装飾したUI要素かどうかを判定する。
   * 自作UIの追加や変更をMutationObserverで再帰走査しないようにするための重要ガード。
   * @param {Node} node
   * @returns {boolean}
   */
  function isSelfGeneratedElement(node) {
    if (!node) return false;
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!el) return false;

    const className = typeof el.getAttribute === 'function'
      ? (el.getAttribute('class') || '')
      : (typeof el.className === 'string' ? el.className : '');
    if (className && (className.includes('egov-ext-') || className.includes('egov-definition-') || className.includes('egov-conjunction'))) {
      return true;
    }

    if (el.closest && ext.SELF_UI_SELECTOR && el.closest(ext.SELF_UI_SELECTOR)) {
      return true;
    }

    return false;
  }

  /**
   * 画面の要素が変化したことを検知する「MutationObserver」を初期化・接続する関数
   */
  function observeDOMChanges() {
    if (ext.globalDOMObserver) {
      ext.globalDOMObserver.disconnect();
    }
    observedRootsSet.clear();
    ext.hasShadowRoots = false;

    ext.globalDOMObserver = new MutationObserver((mutations) => {
      const now = Date.now();

      // 1バッチ内で同じノードの子孫数を二度数えないためのメモ
      const descendantCountCache = new Map();
      /**
       * ノードの子孫要素数を SYNC_PROCESS_LIMIT を上限に数える（結果はバッチ内でキャッシュ）
       * @param {HTMLElement} node
       * @returns {number}
       */
      const countDescendants = (node) => {
        let cached = descendantCountCache.get(node);
        if (cached === undefined) {
          cached = ext.countDescendantsUpTo(node, SYNC_PROCESS_LIMIT);
          descendantCountCache.set(node, cached);
        }
        return cached;
      };

      // 新たに追加された DOM 要素のみを走査して Shadow Root 監視登録を拡張（自作要素は無視）
      for (let i = 0; i < mutations.length; i++) {
        const addedNodes = mutations[i].addedNodes;
        for (let j = 0; j < addedNodes.length; j++) {
          const node = addedNodes[j];
          if (node.nodeType === Node.ELEMENT_NODE && !isSelfGeneratedElement(node)) {
            scanAddedNodeForShadows(node);
          }
        }
      }

      // チラつき防止：新しく追加された要素や変更されたテキストノードに対して、同期的（即座）に変換を適用する
      // 重複ノードや親子関係の重複を除外しつつ、1バッチ内の同期処理予算（要素数・経過時間）を超えた分は非同期へ委ねる
      const candidateSet = new Set();
      for (let i = 0; i < mutations.length; i++) {
        const mutation = mutations[i];
        if (mutation.type === 'childList') {
          const addedNodes = mutation.addedNodes;
          for (let j = 0; j < addedNodes.length; j++) {
            const node = addedNodes[j];
            if (node.nodeType === Node.ELEMENT_NODE && !isSelfGeneratedElement(node) && node.closest &&
                node.closest(ext.LAW_CONTAINER_SELECTOR)) {
              candidateSet.add(node);
            }
          }
        } else if (mutation.type === 'characterData') {
          const parent = mutation.target.parentNode; // テキストノードの親要素
          if (parent && !isSelfGeneratedElement(parent) && parent.closest && parent.closest(ext.LAW_CONTAINER_SELECTOR)) {
            candidateSet.add(parent);
          }
        }
      }

      // 祖先ノードが同じバッチに含まれている場合は子孫側を除外して二重変換を防ぐ
      let addedElementsToProcess = [];
      if (candidateSet.size > 0) {
        candidateSet.forEach(node => {
          let ancestorInSet = false;
          for (let p = node.parentElement; p; p = p.parentElement) {
            if (candidateSet.has(p)) {
              ancestorInSet = true;
              break;
            }
          }
          if (!ancestorInSet) {
            addedElementsToProcess.push(node);
          }
        });
      }

      let hasDeferredSyncNode = false;
      if (addedElementsToProcess.length > 0) {
        // 一時的に監視を解除して、自らのDOM変更による無限ループを防ぐ
        if (ext.globalDOMObserver) {
          ext.globalDOMObserver.disconnect();
        }

        let totalSyncDescendants = 0;
        const getTime = (typeof performance !== 'undefined' && typeof performance.now === 'function')
          ? () => performance.now()
          : () => Date.now();
        const syncStartTime = getTime();

        addedElementsToProcess.forEach(node => {
          const descCount = countDescendants(node);
          const elapsed = getTime() - syncStartTime;
          const withinBatchBudget = totalSyncDescendants === 0 ||
            (totalSyncDescendants + descCount <= SYNC_BATCH_DESCENDANT_LIMIT && elapsed < SYNC_BATCH_TIME_BUDGET_MS);

          // ノード配下の要素数が上限未満、かつバッチ全体の累計予算内であれば即時同期変換を適用
          if (descCount < SYNC_PROCESS_LIMIT && withinBatchBudget) {
            totalSyncDescendants += Math.max(1, descCount);
            // 横書き表記変換 (同期的)
            if (ext.settings.global && ext.settings.horizontal && ext.applyHorizontalConversion) {
              try {
                ext.applyHorizontalConversion(node);
              } catch (e) {
                console.error("egov-ext: Error applying sync horizontal conversion:", e);
              }
            }
            // 括弧書きの薄字化・虹色カッコ (同期的)
            if (ext.settings.global && ext.settings.dim && ext.enableDimParentheses) {
              try {
                ext.enableDimParentheses(node);
              } catch (e) {
                console.error("egov-ext: Error enabling sync dim parentheses:", e);
              }
            }
            // 接続詞の色分け (同期的)
            if (ext.settings.global && ext.settings.conjunction && ext.enableConjunctionHighlight) {
              try {
                ext.enableConjunctionHighlight(node);
              } catch (e) {
                console.error("egov-ext: Error enabling sync conjunction highlight:", e);
              }
            }
            // 定義語ホバー辞書＆ハイライト (同期的)
            if (ext.settings.global && ext.settings.definition && ext.enableDefinitionHighlighting) {
              try {
                ext.enableDefinitionHighlighting(node);
              } catch (e) {
                console.error("egov-ext: Error enabling sync definition highlighting:", e);
              }
            }
            // 「政令で定める」の印 (同期的)
            if (ext.settings.global && ext.settings.delegation && ext.enableDelegationMarks) {
              try {
                ext.enableDelegationMarks(node);
              } catch (e) {
                console.error("egov-ext: Error enabling sync delegation marks:", e);
              }
            }
          } else {
            hasDeferredSyncNode = true;
          }
        });

        // 監視を再開
        ext.reconnectDOMObserver();
      }
      
      // 法令本文コンテナに関連する変更のみを適用対象にする (サイドバーやツールチップ等の変更による再レンダリングやチラつきを防止)
      let shouldUpdate = hasDeferredSyncNode;
      for (let i = 0; !shouldUpdate && i < mutations.length; i++) {
        const mutation = mutations[i];

        // サイドバーや目次の開閉などの変更、および拡張機能の自作UI変更は無視する (チラつき・負荷防止)
        const target = mutation.target;
        if (isSelfGeneratedElement(target)) {
          continue;
        }
        if (target.closest && (target.closest(ext.SIDEBAR_SELECTOR) || target.closest('.egov-ext-tip'))) {
          continue;
        }

        // 追加ノードのうち、SYNC_PROCESS_LIMIT 未満のものは上で同期処理済みなので、非同期の全体適用は不要
        const addedNodes = mutation.addedNodes;
        let hasUnprocessedAddition = false;
        for (let j = 0; j < addedNodes.length; j++) {
          const node = addedNodes[j];
          if (node.nodeType === Node.ELEMENT_NODE && !isSelfGeneratedElement(node) && node.closest &&
              node.closest(ext.LAW_CONTAINER_SELECTOR) &&
              countDescendants(node) >= SYNC_PROCESS_LIMIT) {
            hasUnprocessedAddition = true;
            break;
          }
        }

        if (hasUnprocessedAddition) {
          shouldUpdate = true;
          break;
        }

        // 本文コンテナ内でノードの削除があった場合も、全体を再スキャンして辻褄を合わせる
        if (mutation.removedNodes && mutation.removedNodes.length > 0 &&
            target.closest && target.closest(ext.LAW_CONTAINER_SELECTOR)) {
          for (let j = 0; j < mutation.removedNodes.length; j++) {
            const rNode = mutation.removedNodes[j];
            if (rNode.nodeType === Node.ELEMENT_NODE && !isSelfGeneratedElement(rNode)) {
              shouldUpdate = true;
              break;
            }
          }
          if (shouldUpdate) break;
        }
      }

      if (!shouldUpdate) return;

      if (domUpdateTimer) clearTimeout(domUpdateTimer);
      
      // 前回の実行からすでにMAX_DELAY以上経過している場合は即時実行（スターベーション回避）
      // ただし、同ターン内で既に同期バッチ変換を実行し残りを繰り越した場合は、まず描画フレームを譲るため次マクロタスク（0ms）へ送る
      const delay = (now - lastExecutionTime >= MAX_DELAY)
        ? (hasDeferredSyncNode ? 0 : -1)
        : DEBOUNCE_DELAY;

      if (delay < 0) {
        lastExecutionTime = now;
        handleDynamicContent(false); // 動的DOM更新時は forceReset = false
      } else {
        domUpdateTimer = setTimeout(() => {
          lastExecutionTime = Date.now();
          handleDynamicContent(false); // 動的DOM更新時は forceReset = false
        }, delay);
      }
    });

    // 初期状態で document.body 配下の Shadow DOM をすべて監視対象にする。
    // ここで Shadow Root が1つも見つからなければ、以降の再走査はスキップできる。
    findAndObserveShadows(document.body);
    ext.shadowScanCompleted = true;
    ext.log('shadow scan completed. hasShadowRoots:', ext.hasShadowRoots);
  }

  let fastRenderEstimateQueued = false;
  let fastRenderEstimateForce = false;

  /**
   * 高速レンダリングの条ごとの仮の高さを、次の描画の後に見積もる（js/fastrender.js）。
   * 描画の後にするのは、画面に描かれた条の実寸で見積もりを補正するため
   * @param {boolean} force - 同じ法令・同じ条の数でも付け直す
   */
  function scheduleFastRenderEstimate(force) {
    if (!ext.estimateFastRenderSizes) return;
    if (force) fastRenderEstimateForce = true;
    if (fastRenderEstimateQueued) return;
    fastRenderEstimateQueued = true;
    const run = () => {
      fastRenderEstimateQueued = false;
      const forceNow = fastRenderEstimateForce;
      fastRenderEstimateForce = false;
      try {
        if (ext.checkIfLawPage && ext.checkIfLawPage()) ext.estimateFastRenderSizes({ force: forceNow });
      } catch (e) {
        console.error("egov-ext: Error estimating fast render sizes:", e);
      }
    };
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 16);
    raf(() => setTimeout(run, 0));
  }

  /**
   * 非条文ページ（検索結果一覧やトップページ等）に遷移した際、
   * すべての自作UI・ポップアップ・加工スタイルを完全に停止・破棄するクリーンアップ関数
   */
  let dynamicContentRunId = 0;

  function cleanupNonLawPage() {
    dynamicContentRunId++;
    document.body.classList.remove('egov-fastrender-enabled');
    if (ext.removeJumpSearch) ext.removeJumpSearch();
    if (ext.removeFavoriteButton) ext.removeFavoriteButton();
    if (ext.removeQuickToggles) ext.removeQuickToggles();
    if (ext.removeSettingsButton) ext.removeSettingsButton();
    if (ext.clearReturnStack) ext.clearReturnStack();
    if (ext.disablePopup) ext.disablePopup();
    if (ext.disableBackrefs) ext.disableBackrefs();
    if (ext.disableAnnotations) ext.disableAnnotations();
    if (ext.referenceTooltip) ext.referenceTooltip.hide(true);
    if (ext.definitionTooltip) ext.definitionTooltip.hide(true);
    if (ext.citationTooltip) ext.citationTooltip.hide(true);
    if (ext.disableDefinitionHighlighting) ext.disableDefinitionHighlighting();
    if (ext.disableConjunctionHighlight) ext.disableConjunctionHighlight();
    if (ext.disableDelegationMarks) ext.disableDelegationMarks();
    if (ext.disableDimParentheses) ext.disableDimParentheses();
    if (ext.removeHorizontalConversion) ext.removeHorizontalConversion();
    if (ext.disableCitations) ext.disableCitations();
    if (ext.teardownScrollSpy) {
      ext.teardownScrollSpy();
    } else {
      if (ext.scrollSpyObserver) {
        ext.scrollSpyObserver.disconnect();
        ext.scrollSpyObserver = null;
      }
      if (ext.scrollSpyRafId) {
        (typeof cancelAnimationFrame !== 'undefined' ? cancelAnimationFrame : clearTimeout)(ext.scrollSpyRafId);
        ext.scrollSpyRafId = null;
      }
    }
    ext.restoreAllOriginalHTML();
    lastAppliedTextSettings = null;
    lastAppliedUiSettings = null;
    lastObservedLawKey = '';
  }

  /**
   * 画面が書き換わった後に、各機能を再度適用し直すためのオーケストレーション関数
   * @param {boolean|'settings'} [resetMode=false] - true: 完全リセット, 'settings': 設定変更差分リセット, false: 動的追加のみ
   * @returns {Promise<void>}
   */
  async function handleDynamicContent(resetMode = false) {
    if (!ext.settings.global) return;
    const runId = ++dynamicContentRunId;
    lastExecutionTime = Date.now();

    const isLawPage = ext.checkIfLawPage();
    const currentUrl = window.location.href;
    lastHistoryHref = currentUrl;
    const urlChanged = currentUrl !== lastObservedUrl;
    if (urlChanged) {
      lastObservedUrl = currentUrl;
    }

    const currentLawId = ext.getLawIdFromUrl(currentUrl);
    const currentLawKey = (isLawPage && ext.getLawPageKey) ? ext.getLawPageKey(currentUrl) : (currentLawId || '');
    const lawIdChanged = currentLawId !== lastObservedLawId;
    const lawPageChanged = isLawPage && currentLawKey !== lastObservedLawKey;
    const lawChanged = lawIdChanged || lawPageChanged;
    // 同じタブで別の法令または別バージョンの法令ページへ移ったとき（初回は除く）
    if (lawChanged && (lastObservedLawId || lastObservedLawKey) && window.location.hash && ext.landOnHash) {
      ext.landOnHash(window.location.hash);
    }
    // 戻り先は法令の中の位置なので、別の法令または別バージョンへ移ったら捨てる
    if (lawChanged && (lastObservedLawId || lastObservedLawKey) && ext.clearReturnStack) ext.clearReturnStack();
    if (lawChanged) {
      lastObservedLawId = currentLawId;
      if (isLawPage) lastObservedLawKey = currentLawKey;
      if (ext.cancelTask) ext.cancelTask('definitionExtract');
      ext.definitionExtractionCompleted = false;
      ext.definitionExtractionPromise = null;
      lastAppliedTextSettings = null;
      lastAppliedUiSettings = null;
    }

    const isSettingsUpdate = resetMode === 'settings';
    const horizontalChanged = !!(lastAppliedTextSettings && lastAppliedTextSettings.horizontal !== !!ext.settings.horizontal);
    const dimChanged = !!(lastAppliedTextSettings && lastAppliedTextSettings.dim !== !!ext.settings.dim);
    const conjunctionChanged = !!(lastAppliedTextSettings && lastAppliedTextSettings.conjunction !== !!ext.settings.conjunction);
    const definitionChanged = !!(lastAppliedTextSettings && lastAppliedTextSettings.definition !== !!ext.settings.definition);
    const parentDefinitionChanged = !!(lastAppliedTextSettings && !!ext.settings.definition &&
      lastAppliedTextSettings.parentDefinition !== (ext.settings.parentDefinition !== false));
    // 括弧・接続詞・定義語の印は CSS Custom Highlight API で付けるので本文の DOM を変えない（js/dim.js・js/conjunction.js・js/definition.js）。
    // その場合、これらだけの切り替えでは本文全体の巻き戻し（算用数字も含む）と掛け直しをせず、
    // Highlight を外す・付け直すだけにする。Highlight API が使えない環境と Shadow DOM がある場合は span で書き換えるので従来どおり
    const textColorsAreHighlights = Boolean(ext.supportsTextHighlights && ext.supportsTextHighlights() && !ext.hasShadowRoots);
    // 算用数字化は文字だけを書き換えるので、他の機能が本文の DOM を変えていなければ、文字をその場で戻せる
    const domTextSettingsChanged = !lastAppliedTextSettings ||
      lastAppliedTextSettings.lawKey !== currentLawKey ||
      (!textColorsAreHighlights && (horizontalChanged || dimChanged || conjunctionChanged || definitionChanged || parentDefinitionChanged));
    const highlightOnlyChange = isSettingsUpdate && !lawChanged && !domTextSettingsChanged &&
      (horizontalChanged || dimChanged || conjunctionChanged || definitionChanged || parentDefinitionChanged);
    // 定義語の印を付け直すとき（オンにした・親の法律の定義の設定を変えた）は、下の定義語の処理だけを走らせる
    let rerunDefinition = false;

    const forceReset = resetMode === true || (isSettingsUpdate && domTextSettingsChanged);
    const skipTextTransforms = isSettingsUpdate && !domTextSettingsChanged && !lawChanged;

    // 括弧・接続詞だけの切り替え: Highlight を外す・付け直すだけ（本文の他の加工には触れない）
    if (highlightOnlyChange && ext.checkIfLawPage()) {
      if (horizontalChanged) {
        try {
          if (ext.settings.horizontal) {
            if (ext.applyHorizontalConversion) ext.applyHorizontalConversion();
          } else if (ext.removeHorizontalConversion) {
            // 本文の文字をその場で戻す（括弧・接続詞の範囲は、文字の変化を見張る仕組みが引き直す）
            ext.removeHorizontalConversion({ inPlace: true });
          }
          // 算用数字化した後の文字で作ったプレビューの保存を捨てる
          if (ext.clearCitationPreviewCache) ext.clearCitationPreviewCache();
          // マーカー・メモは付けた場所を探し直す（書き換えが終わるのを待って描き直す）
          if (ext.settings.marker && ext.enableAnnotations) ext.enableAnnotations(true);
        } catch (e) {
          console.error("egov-ext: Error toggling horizontal conversion:", e);
        }
      }
      if (dimChanged) {
        try {
          if (ext.settings.dim) {
            if (ext.enableDimParentheses) ext.enableDimParentheses();
          } else if (ext.disableDimParentheses) {
            ext.disableDimParentheses();
          }
        } catch (e) {
          console.error("egov-ext: Error toggling dim parentheses:", e);
        }
      }
      if (conjunctionChanged) {
        try {
          if (ext.settings.conjunction) {
            if (ext.enableConjunctionHighlight) ext.enableConjunctionHighlight();
          } else if (ext.disableConjunctionHighlight) {
            ext.disableConjunctionHighlight();
          }
        } catch (e) {
          console.error("egov-ext: Error toggling conjunction highlight:", e);
        }
      }
      // 定義語は、語の形（漢数字・算用数字）が変わるので、算用数字化の切り替えでも抽出し直す
      if (definitionChanged || parentDefinitionChanged || (horizontalChanged && ext.settings.definition)) {
        try {
          // 印と抽出結果を外す。オンのままなら、下の定義語の処理で抽出し直して付け直す
          if (ext.disableDefinitionHighlighting) ext.disableDefinitionHighlighting();
        } catch (e) {
          console.error("egov-ext: Error toggling definition highlighting:", e);
        }
        rerunDefinition = !!ext.settings.definition;
      }
      lastAppliedTextSettings = Object.assign({}, lastAppliedTextSettings, {
        horizontal: !!ext.settings.horizontal,
        dim: !!ext.settings.dim,
        conjunction: !!ext.settings.conjunction,
        definition: !!ext.settings.definition,
        parentDefinition: ext.settings.parentDefinition !== false
      });
    }

    // テキスト加工の再走査が必要な場合のみ、進行中のDOM書き換えチャンク処理タスクをキャンセル
    if (!skipTextTransforms) {
      ext.cancelAllTasks(['definitionExtract']);
    }

    // 自分がDOMを書き換える間、一時的にObserverを止めて無限ループを防ぐ
    if (ext.globalDOMObserver) {
      ext.globalDOMObserver.disconnect();
    }

    ext.log("handleDynamicContent called. resetMode:", resetMode, "forceReset:", forceReset, "urlChanged:", urlChanged, "isLawPage:", isLawPage);

    // 条文ページ以外（検索結果 /result やトップページ等）の場合は各種機能を完全停止・クリーンアップして終了
    if (!isLawPage) {
      cleanupNonLawPage();
      if (ext.globalDOMObserver) {
        ext.reconnectDOMObserver();
      }
      return;
    }

    // 移動先を枠の上端からどれだけ下に置くか（scroll-margin-top）を画面の作りに合わせる。
    // restoreAllOriginalHTML() 前に実行し、かつ設定トグルのみの変更時はスキップすることで
    // 2万ブロック復元直後の 100ms 超の同期リフロー（getScrollContainer → scrollHeight 読み取り）を防ぐ。
    if ((!isSettingsUpdate || lawChanged) && !skipTextTransforms && ext.updateHeaderOffset) {
      try {
        ext.updateHeaderOffset();
      } catch (e) {
        console.error("egov-ext: Error updating header offset:", e);
      }
    }

    if (forceReset) {
      try {
        if (ext.disableDefinitionHighlighting) ext.disableDefinitionHighlighting();
      } catch (e) {
        console.error("egov-ext: Error disabling definition highlighting:", e);
      }

      try {
        if (ext.disableConjunctionHighlight) ext.disableConjunctionHighlight();
      } catch (e) {
        console.error("egov-ext: Error disabling conjunction highlight:", e);
      }

      try {
        if (ext.disableDelegationMarks) ext.disableDelegationMarks();
      } catch (e) {
        console.error("egov-ext: Error disabling delegation marks:", e);
      }

      try {
        if (ext.disableDimParentheses) ext.disableDimParentheses();
      } catch (e) {
        console.error("egov-ext: Error disabling dim parentheses:", e);
      }

      try {
        if (ext.removeHorizontalConversion) ext.removeHorizontalConversion();
      } catch (e) {
        console.error("egov-ext: Error removing horizontal conversion:", e);
      }

      // 法令自体（または別バージョン）が変わった、横書き設定が変わった、または被引用・ポップアップが共にオフになった場合のみキャッシュを破棄する
      if (lawChanged || horizontalChanged || (!ext.settings.citation && !ext.settings.popup)) {
        try {
          if (ext.disableCitations) ext.disableCitations();
        } catch (e) {
          console.error("egov-ext: Error disabling citations:", e);
        }
      }

      // 各 disable は状態リセットのみを行う。DOM の巻き戻しはここで一度だけ実施する
      // （以前は3つの disable がそれぞれ全体復元を呼んでおり、同じ処理が3回走っていた）
      try {
        ext.restoreAllOriginalHTML();
      } catch (e) {
        console.error("egov-ext: Error restoring original HTML:", e);
      }
    }

    // 開き直した法令で使い回す定義語の抽出結果を、本文が描かれる前に読み込んでおく（js/definition.js）
    if (ext.settings.definition && ext.prefetchDefinitionCache) {
      try {
        ext.prefetchDefinitionCache();
      } catch (e) {
        console.error("egov-ext: Error prefetching definition cache:", e);
      }
    }

    // 被引用は e-Gov への問い合わせの待ちが長い（大きな法令で数秒）ので、本文の加工や定義語の抽出を待たずに始める。
    // 後の「被引用（引用元）表示機能」でもう一度呼ばれても、取得中・取得済みの条文は取り直さない
    if (!skipTextTransforms && ext.settings.citation && ext.enableCitations) {
      try {
        ext.enableCitations({ prefetchOnly: true });
      } catch (e) {
        console.error("egov-ext: Error starting citations early:", e);
      }
    }

    if (!skipTextTransforms || rerunDefinition) {
      if (!skipTextTransforms) {
      // 横書き表記変換 (全角算用数字＆半角かっこ号見出し)
      if (ext.settings.horizontal && isLawPage && ext.applyHorizontalConversion) {
        try {
          ext.applyHorizontalConversion();
        } catch (e) {
          console.error("egov-ext: Error applying horizontal conversion:", e);
        }
      }

      // 括弧書きの薄字化・虹色カッコ
      if (ext.settings.dim && isLawPage && ext.enableDimParentheses) {
        try {
          ext.enableDimParentheses();
        } catch (e) {
          console.error("egov-ext: Error enabling dim parentheses:", e);
        }
      }

      // 接続詞の色分け（又は・若しくは・並びに・及び）
      if (ext.settings.conjunction && isLawPage && ext.enableConjunctionHighlight) {
        try {
          ext.enableConjunctionHighlight();
        } catch (e) {
          console.error("egov-ext: Error enabling conjunction highlight:", e);
        }
      }

      // 「政令で定める」の印（押すと委任先を出す。印を付けるだけなら通信しない）
      if (ext.settings.delegation && isLawPage && ext.enableDelegationMarks) {
        try {
          ext.enableDelegationMarks();
        } catch (e) {
          console.error("egov-ext: Error enabling delegation marks:", e);
        }
      }
      }
      
      // 定義語ホバー辞書＆ハイライト
      if (ext.settings.definition && isLawPage && ext.extractDefinitionsAsync && ext.enableDefinitionHighlighting) {
        try {
          const checkZeroDef = Boolean(ext.definitionExtractionCompleted && ext.definitionMap && ext.definitionMap.size === 0 &&
            ext.extractedLawId === currentLawId && ext.extractedLawKey === currentLawKey);
          let zeroDefGrew = false;
          if (checkZeroDef) {
            const defContainer = ext.getLawContainer ? ext.getLawContainer() : document.body;
            const curBlockCount = ext.getDefinitionBlockCount
              ? ext.getDefinitionBlockCount(defContainer)
              : (defContainer && defContainer.querySelectorAll
                ? defContainer.querySelectorAll('._div_Article, .Article, article.article, ._div_Paragraph, .Paragraph, .paragraph').length
                : 0);
            zeroDefGrew = curBlockCount > (ext.extractedBlockCount || 0);
          }
          const shouldExtract = forceReset || lawChanged || !ext.definitionExtractionCompleted ||
            ext.extractedLawId !== currentLawId || ext.extractedLawKey !== currentLawKey || zeroDefGrew;
          let extractInBackground = false;
          if (shouldExtract) {
            if (forceReset || lawChanged) {
              ext.definitionExtractionCompleted = false;
            }
            // 非同期の定義語抽出（読み取り専用）を待つ間は Observer を再接続し、e-Gov 側の条文描画を取りこぼさない
            if (ext.globalDOMObserver) {
              ext.reconnectDOMObserver();
            }
            // 開き直した法令なら、保存した抽出結果ですぐ印を付ける（抽出は後ろで行い、結果が違えば付け直す）
            const restored = ext.restoreDefinitionsFromCache ? await ext.restoreDefinitionsFromCache() : false;
            if (!restored) {
              await ext.extractDefinitionsAsync();
            }
            const currentKeyNow = (ext.getLawPageKey ? ext.getLawPageKey(window.location.href) : ext.getLawIdFromUrl(window.location.href)) || '';
            if (
              runId !== dynamicContentRunId ||
              !ext.settings.global ||
              !ext.checkIfLawPage() ||
              currentKeyNow !== currentLawKey
            ) {
              // 新しい実行(runId)がすでにobserverの所有権を持つため、古い実行からはdisconnect()しない
              return;
            }
            if (ext.globalDOMObserver) {
              ext.globalDOMObserver.disconnect();
            }
            extractInBackground = restored;
          }
          if (ext.settings.definition) {
            ext.enableDefinitionHighlighting();
          }
          if (extractInBackground) {
            // 後ろで抽出し直し、保存した結果と違えば付け直す
            const keyAtStart = currentLawKey;
            ext.extractDefinitionsAsync().then((res) => {
              const keyNow = (ext.getLawPageKey ? ext.getLawPageKey(window.location.href) : ext.getLawIdFromUrl(window.location.href)) || '';
              if (res && res.changed && ext.settings.global && ext.settings.definition && keyNow === keyAtStart) {
                ext.enableDefinitionHighlighting();
              }
            }).catch((e) => console.error("egov-ext: Error re-extracting definitions:", e));
          }
        } catch (e) {
          console.error("egov-ext: Error enabling definition highlighting:", e);
        }
      }

      lastAppliedTextSettings = {
        lawId: currentLawId,
        lawKey: currentLawKey,
        horizontal: !!ext.settings.horizontal,
        dim: !!ext.settings.dim,
        conjunction: !!ext.settings.conjunction,
        definition: !!ext.settings.definition,
        parentDefinition: ext.settings.parentDefinition !== false
      };
    }
    
    // 高速レンダリングの条ごとの仮の高さ（本文が描かれた後に、描かれた条の実寸で補正して付ける）
    if (!skipTextTransforms && ext.settings.fastrender) {
      scheduleFastRenderEstimate(lawChanged);
    }

    // 非テキスト系設定の変更だけなら、変更された機能とクイックトグル表示だけを更新する（全機能の無駄な再走査を防止）
    const uiDiffOnly = skipTextTransforms && lastAppliedUiSettings && lastAppliedUiSettings.lawKey === currentLawKey;
    const uiChanged = (key) => !uiDiffOnly || lastAppliedUiSettings[key] !== !!ext.settings[key];

    // 別タブで開く機能
    if (ext.settings.newtab && uiChanged('newtab')) {
      try {
        enableNewTabLinks();
      } catch (e) {
        console.error("egov-ext: Error enabling new tab links:", e);
      }
    }

    // ScrollSpy（目次ハイライト）
    if (uiChanged('scrollspy')) {
      if (ext.settings.scrollspy && isLawPage && ext.setupScrollSpy) {
        try {
          ext.setupScrollSpy();
        } catch (e) {
          console.error("egov-ext: Error setting up ScrollSpy:", e);
        }
      } else {
        if (ext.teardownScrollSpy) {
          ext.teardownScrollSpy();
        } else {
          if (ext.scrollSpyObserver) {
            ext.scrollSpyObserver.disconnect();
            ext.scrollSpyObserver = null;
          }
          if (ext.scrollSpyRafId) {
            (typeof cancelAnimationFrame !== 'undefined' ? cancelAnimationFrame : clearTimeout)(ext.scrollSpyRafId);
            ext.scrollSpyRafId = null;
          }
        }
      }
    }

    // 参照ポップアップ
    if (uiChanged('popup')) {
      if (ext.settings.popup && isLawPage && ext.enablePopup) {
        try {
          ext.enablePopup();
        } catch (e) {
          console.error("egov-ext: Error enabling popup:", e);
        }
      } else {
        if (ext.disablePopup) ext.disablePopup();
      }
    }

    // 被引用（引用元）表示機能
    if (uiChanged('citation') || forceReset) {
      if (ext.settings.citation && isLawPage && ext.enableCitations) {
        try {
          ext.enableCitations();
        } catch (e) {
          console.error("egov-ext: Error enabling citations:", e);
        }
      } else {
        if (ext.disableCitations) {
          ext.disableCitations({
            preservePreviewCache: isLawPage && !!ext.settings.popup && !lawChanged && !horizontalChanged
          });
        }
      }
    }

    // 「政令で定める」の印の切り替え（オンにしたとき、本文の加工をやり直す場合は上で付けている）
    if (uiChanged('delegation')) {
      if (!(ext.settings.delegation && isLawPage)) {
        if (ext.disableDelegationMarks) ext.disableDelegationMarks();
      } else if (skipTextTransforms && ext.enableDelegationMarks) {
        try {
          ext.enableDelegationMarks();
        } catch (e) {
          console.error("egov-ext: Error enabling delegation marks:", e);
        }
      }
    }

    // 同じ法令の中の参照元（条・項・号の番号の横の「↩3」）。本文が描き直されたら付け直す
    if (uiChanged('backref') || forceReset) {
      if (ext.settings.backref && isLawPage && ext.enableBackrefs) {
        try {
          ext.enableBackrefs(forceReset);
        } catch (e) {
          console.error("egov-ext: Error enabling backrefs:", e);
        }
      } else {
        if (ext.disableBackrefs) ext.disableBackrefs();
      }
    }

    // マーカー・メモ（参照元の印の後に置く。本文の書き換えが終わったら描き直す）
    if (uiChanged('marker') || forceReset) {
      if (ext.settings.marker && isLawPage && ext.enableAnnotations) {
        try {
          ext.enableAnnotations(forceReset || lawChanged);
        } catch (e) {
          console.error("egov-ext: Error enabling annotations:", e);
        }
      } else {
        if (ext.disableAnnotations) ext.disableAnnotations();
      }
    }

    // お気に入りボタン（条文ジャンプ検索の左隣。法令が変わったら登録状態を読み直す）
    if (uiChanged('favorite')) {
      if (ext.settings.favorite && isLawPage && ext.setupFavoriteButton) {
        try {
          ext.setupFavoriteButton();
        } catch (e) {
          console.error("egov-ext: Error setting up favorite button:", e);
        }
      } else {
        if (ext.removeFavoriteButton) ext.removeFavoriteButton();
      }
    }

    // 表示の切り替えボタン（お気に入りボタンの左隣。設定が変わるたびにオン・オフの見た目を合わせる）
    if (ext.settings.quickToggle && isLawPage && ext.setupQuickToggles) {
      try {
        ext.setupQuickToggles();
      } catch (e) {
        console.error("egov-ext: Error setting up quick toggles:", e);
      }
    } else {
      if (ext.removeQuickToggles) ext.removeQuickToggles();
    }

    // 法令名検索を開く虫眼鏡と、設定画面を開く歯車（右上の並びの右端。条文ページなら常に出す）
    if (!uiDiffOnly && isLawPage && ext.setupSettingsButton) {
      try {
        ext.setupSettingsButton();
      } catch (e) {
        console.error("egov-ext: Error setting up settings button:", e);
      }
    }

    // 条文ジャンプ検索
    if (uiChanged('jump')) {
      if (ext.settings.jump && isLawPage && ext.setupJumpSearch) {
        try {
          ext.setupJumpSearch();
        } catch (e) {
          console.error("egov-ext: Error setting up jump search:", e);
        }
      } else {
        if (ext.removeJumpSearch) ext.removeJumpSearch();
      }
    }

    lastAppliedUiSettings = {
      lawKey: currentLawKey,
      newtab: !!ext.settings.newtab,
      scrollspy: !!ext.settings.scrollspy,
      popup: !!ext.settings.popup,
      citation: !!ext.settings.citation,
      backref: !!ext.settings.backref,
      marker: !!ext.settings.marker,
      delegation: !!ext.settings.delegation,
      favorite: !!ext.settings.favorite,
      quickToggle: !!ext.settings.quickToggle,
      jump: !!ext.settings.jump
    };

    // 同期的・即座にObserverを再開して、e-Gov公式による非同期なDOM更新を検知可能にする
    if (ext.globalDOMObserver) {
      ext.reconnectDOMObserver();
    }
  }

  /**
   * 別タブで開く機能のクリックイベントハンドラ
   * @param {MouseEvent} e - マウスクリックイベント
   */
  function handleNewTabClick(e) {
    if (!ext.settings.global || !ext.settings.newtab) return;
    if (!ext.checkIfLawPage || !ext.checkIfLawPage()) return; // 条文ページ以外（検索結果一覧等）ではクリックを横取りしない
    
    const link = ext.getComposedTarget(e, 'a');
    if (!link || !link.hasAttribute('href')) return;
    
    if (ext.deepClosest(link, '.Article, .provisiontext, .lawdetailcontent, .dialog, .egov-ext-header-container, #egov-ext-himotoki-btn')) {
      return;
    }
    
    try {
      const href = link.getAttribute('href');
      if (href.includes('/law/') && link.pathname !== window.location.pathname) {
        e.preventDefault();
        e.stopPropagation();
        window.open(link.href, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {}
  }

  /**
   * 別タブでのリンクオープン監視イベントを登録する関数
   */
  function enableNewTabLinks() {
    if (!newTabListenerAdded) {
      document.addEventListener('click', handleNewTabClick, true);
      newTabListenerAdded = true;
    }
  }

  function applyIncomingSettings(nextRaw) {
    const next = ext.mergeStoredSettings
      ? ext.mergeStoredSettings(nextRaw)
      : Object.assign({}, ext.settings, nextRaw || {});
    const prev = ext.settings || {};
    const changed = Object.keys(next).some(k => prev[k] !== next[k]);
    if (!changed) return;
    ext.settings = next;
    applySettings();
  }

  // メッセージ監視 (通信の受け口)
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request && request.type === 'SETTINGS_CHANGED' && request.settings) {
      applyIncomingSettings(request.settings);
    }
  });

  // 他タブ（クイックトグル等）やオプション画面からの設定変更にも同期して追従する
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'sync' || !changes || !changes.egovSettings) return;
      applyIncomingSettings(changes.egovSettings.newValue);
    });
  }

  // SPA（Vue Router）のページ遷移（popstate, pushState, replaceState）を検知して即時追従
  if (typeof window !== 'undefined') {
    const hasLawPageChanged = () => {
      const nextKey = (ext.checkIfLawPage() && ext.getLawPageKey)
        ? ext.getLawPageKey(window.location.href)
        : (ext.getLawIdFromUrl(window.location.href) || '');
      return nextKey !== lastObservedLawKey;
    };

    window.addEventListener('popstate', () => {
      // 同じ法令の中で # だけが戻る・進む場合に全機能を巻き戻して掛け直すと、
      // 本文の高さが一斉に変わって戻った先の位置がずれる。法令またはバージョンが変わったときだけやり直す
      lastHistoryHref = window.location.href;
      handleDynamicContent(hasLawPageChanged());
    });
    window.addEventListener('hashchange', () => {
      lastHistoryHref = window.location.href;
      handleDynamicContent(false);
    });

    try {
      const hist = window.history || (typeof history !== 'undefined' ? history : null);
      if (hist) {
        const originalPushState = hist.pushState;
        if (originalPushState && !hist._egovPatched) {
          hist.pushState = function(...args) {
            const result = originalPushState.apply(this, args);
            const nextHref = window.location.href;
            if (nextHref !== lastHistoryHref) {
              lastHistoryHref = nextHref;
              handleDynamicContent(hasLawPageChanged());
            }
            return result;
          };
          hist._egovPatched = true;
        }
        const originalReplaceState = hist.replaceState;
        if (originalReplaceState && !hist._egovPatchedReplace) {
          hist.replaceState = function(...args) {
            const result = originalReplaceState.apply(this, args);
            const nextHref = window.location.href;
            if (nextHref !== lastHistoryHref) {
              lastHistoryHref = nextHref;
              handleDynamicContent(hasLawPageChanged());
            }
            return result;
          };
          hist._egovPatchedReplace = true;
        }
      }
    } catch (e) {}
  }

  // 実行開始のトリガー
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // テスト用内部オブジェクトの公開
  ext._testContent = {
    isSelfGeneratedElement,
    cleanupNonLawPage,
    handleDynamicContent,
    handleNewTabClick
  };

})(window.egovExt);


