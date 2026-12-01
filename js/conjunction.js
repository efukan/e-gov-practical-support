/**
 * conjunction.js
 * 
 * 法令の接続詞（「並びに」「及び」「又は」「若しくは」）を検知し、
 * その階層関係（大グループ・小グループ）に合わせて色・太字・下線で色分けハイライトするモジュール。
 * 
 * 【並列】（青系）
 *   大：並びに ── 太字 ＋ 濃い青 ＋ 太下線
 *   小：及び   ── 通常 ＋ 青色     ＋ 細下線
 * 
 * 【選択】（赤系）
 *   大：又は   ── 太字 ＋ 濃い赤 ＋ 太下線
 *   小：若しくは ─ 通常 ＋ 赤色     ＋ 細下線
 *
 * 本文には CSS Custom Highlight API で色を付ける（span を入れない。utils.js の createTextHighlightLayer）。
 * ::highlight では font-weight が効かないので、太字は text-shadow で表す（style.css）。
 * span を入れる従来の方式は、Highlight API が使えない環境・Shadow DOM の中・ポップアップに出す複製に使う。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  // 接続詞判定用の高速チェック正規表現
  const CONJUNCTION_CHECK_REGEX = /(?:並びに|若しくは|及び|又は)/;

  // 抽出・分割用の正規表現（キャプチャ付き）
  const CONJUNCTION_SPLIT_REGEX = /(並びに|若しくは|及び|又は)/g;

  /**
   * 接続詞に対応するクラス名マッピング
   */
  const CONJUNCTION_CLASS_MAP = {
    '並びに': 'egov-conjunction egov-conjunction-and-major',
    '及び': 'egov-conjunction egov-conjunction-and-minor',
    '又は': 'egov-conjunction egov-conjunction-or-major',
    '若しくは': 'egov-conjunction egov-conjunction-or-minor'
  };

  /**
   * Highlight 方式で付けるときの名前（接続詞ごと）。優先度は薄字（-3）より上・マーカー・メモ（0）より下
   */
  const CONJUNCTION_HIGHLIGHT_MAP = {
    '並びに': 'egov-conj-and-major',
    '及び': 'egov-conj-and-minor',
    '又は': 'egov-conj-or-major',
    '若しくは': 'egov-conj-or-minor'
  };
  const CONJUNCTION_HIGHLIGHT_NAMES = {};
  Object.keys(CONJUNCTION_HIGHLIGHT_MAP).forEach(word => { CONJUNCTION_HIGHLIGHT_NAMES[CONJUNCTION_HIGHLIGHT_MAP[word]] = -2; });

  /**
   * ブロックの中で、接続詞を含むテキストノードを文書の順に集める
   * @param {Element} block
   * @returns {Text[]}
   */
  function collectConjNodes(block) {
    const nodes = [];
    const visit = (el) => {
      const children = el.childNodes;
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        if (ch.nodeType === 3) {
          if (ch.nodeValue && CONJUNCTION_CHECK_REGEX.test(ch.nodeValue)) {
            nodes.push(ch);
          }
        } else if (ch.nodeType === 1) {
          const tag = ch.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA') continue;
          const cls = typeof ch.className === 'string' ? ch.className : '';
          const id = ch.id || '';
          if (cls) {
            if (cls.includes('egov-conjunction')) continue;
            if (ext.EXCLUDED_CLASS_RE && ext.EXCLUDED_CLASS_RE.test(cls)) continue;
          }
          if ((cls.includes('egov-ext-') || id.startsWith('egov-ext-')) && ch.matches && ch.matches(ext.SELF_UI_SELECTOR)) {
            continue;
          }
          visit(ch);
        }
      }
    };
    visit(block);
    return nodes;
  }

  /**
   * 本文のブロックに、Highlight 方式で接続詞の範囲を付ける（ブロックの中身が変わったときの引き直しにも使う）
   * @param {Element} block
   */
  function highlightConjBlock(block) {
    const blockText = block.textContent;
    const entries = [];
    if (CONJUNCTION_CHECK_REGEX.test(blockText)) {
      const nodes = collectConjNodes(block);
      for (let ni = 0; ni < nodes.length; ni++) {
        const node = nodes[ni];
        const text = node.nodeValue;
        CONJUNCTION_SPLIT_REGEX.lastIndex = 0;
        let match;
        while ((match = CONJUNCTION_SPLIT_REGEX.exec(text)) !== null) {
          const word = match[1];
          entries.push([
            CONJUNCTION_HIGHLIGHT_MAP[word],
            new StaticRange({ startContainer: node, startOffset: match.index, endContainer: node, endOffset: match.index + word.length })
          ]);
        }
      }
    }
    conjLayer.setBlock(block, entries.length ? entries : null);
    block._egov_conjDone = blockText;
  }

  const conjLayer = ext.createTextHighlightLayer({
    names: CONJUNCTION_HIGHLIGHT_NAMES,
    recompute: (block) => {
      if (!ext.settings || !ext.settings.global || !ext.settings.conjunction || !block.isConnected) {
        conjLayer.setBlock(block, null);
        return;
      }
      highlightConjBlock(block);
    }
  });

  /**
   * 接続詞の色分けハイライトを適用する関数
   * @param {HTMLElement|null} [targetContainer=null] - 適用対象のDOMコンテナ（省略時は本文全体を分割処理）
   * @param {{spans?: boolean, preview?: boolean}} [options] - spans: span 方式で付ける。preview: ポップアップ用の複製（元の HTML を退避しない）
   */
  ext.enableConjunctionHighlight = function(targetContainer = null, options = {}) {
    if (!targetContainer) {
      ext.cancelTask('conjunction');
    }
    document.body.classList.add('egov-ext-conjunction-active');

    const container = targetContainer || ext.getLawContainer();
    if (!container) return;
    const preview = Boolean(options && options.preview);
    const forceSpans = Boolean(options && options.spans);
    const canHighlight = !forceSpans && conjLayer.isEnabled();
    if (canHighlight) {
      ext.watchTextHighlightRoot(targetContainer ? ext.getLawContainer() : container);
    }

    // 変換対象の末端ブロックを収集する（サイドバー・見出し等の除外もここで行われる）
    const blocks = ext.collectLeafBlocks(container, targetContainer);

    const processConjunction = (block) => {
      const blockText = block.textContent;
      // Shadow DOM の中は文書のスタイル（::highlight）が届かないので span 方式にする
      const useHighlight = canHighlight && !(ext.hasShadowRoots && block.getRootNode && block.getRootNode() !== document);
      if (block._egov_conjDone === blockText && (!useHighlight || conjLayer.hasBlock(block) || !CONJUNCTION_CHECK_REGEX.test(blockText))) {
        return;
      }

      if (useHighlight) {
        highlightConjBlock(block);
        return;
      }

      // 高速化パス: 接続詞が含まれないブロックは走査をスキップ
      if (!CONJUNCTION_CHECK_REGEX.test(blockText)) {
        block._egov_conjDone = blockText;
        return;
      }

      // 冪等性ガード: 既にこのブロックが接続詞ハイライト済みの場合は二重処理をスキップ
      if (block.firstElementChild && block.querySelector && block.querySelector('.egov-conjunction')) {
        block._egov_conjDone = blockText;
        return;
      }

      const nodes = collectConjNodes(block);
      if (nodes.length === 0) {
        block._egov_conjDone = blockText;
        return;
      }

      let saved = false;
      for (let ni = 0; ni < nodes.length; ni++) {
        const node = nodes[ni];
        if (!node.parentNode) continue;

        const text = node.nodeValue;
        CONJUNCTION_SPLIT_REGEX.lastIndex = 0;
        const frag = ext.createDetachedFragment();
        let lastIdx = 0;
        let match;

        while ((match = CONJUNCTION_SPLIT_REGEX.exec(text)) !== null) {
          const matchIndex = match.index;
          const matchedWord = match[1];

          // マッチ前の通常テキスト
          if (matchIndex > lastIdx) {
            frag.appendChild(document.createTextNode(text.substring(lastIdx, matchIndex)));
          }

          // 接続詞ハイライト用 span
          const span = document.createElement('span');
          span.className = CONJUNCTION_CLASS_MAP[matchedWord] || 'egov-conjunction';
          span.textContent = matchedWord;
          frag.appendChild(span);

          lastIdx = matchIndex + matchedWord.length;
        }

        if (lastIdx === 0) continue;

        // 残りの通常テキスト
        if (lastIdx < text.length) {
          frag.appendChild(document.createTextNode(text.substring(lastIdx)));
        }

        if (!preview && !saved && ext.saveOriginalHTML) {
          ext.saveOriginalHTML(block);
          saved = true;
        }
        node.parentNode.replaceChild(frag, node);
      }
      block._egov_conjDone = blockText;
    };

    // targetContainer 指定時（同期処理）か全体処理（非同期チャンク分割）かで分岐
    if (targetContainer) {
      for (let i = 0; i < blocks.length; i++) {
        processConjunction(blocks[i]);
      }
    } else {
      ext.runTaskInChunks('conjunction', blocks, processConjunction, 150, null, { viewportFirst: true, deferWhile: ext.isTextRewriteOrExtractRunning });
    }
  };

  /**
   * 接続詞の色分けハイライトを無効化する関数（Highlight の範囲も外す。span 方式の DOM の巻き戻しは content.js が行う）
   */
  ext.disableConjunctionHighlight = function() {
    ext.cancelTask('conjunction');
    conjLayer.clear();
    document.body.classList.remove('egov-ext-conjunction-active');
  };

})(window.egovExt);
