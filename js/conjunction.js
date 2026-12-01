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
   * 接続詞の色分けハイライトをDOMに適用する関数
   * @param {HTMLElement|null} [targetContainer=null] - 適用対象のDOMコンテナ
   */
  ext.enableConjunctionHighlight = function(targetContainer = null) {
    if (!targetContainer) {
      ext.cancelTask('conjunction');
    }
    document.body.classList.add('egov-ext-conjunction-active');

    const container = targetContainer || ext.getLawContainer();
    if (!container) return;

    // 変換対象の末端ブロックを収集する（サイドバー・見出し等の除外もここで行われる）
    const blocks = ext.collectLeafBlocks(container, targetContainer);

    const processConjunction = (block) => {
      const blockText = block.textContent;
      if (block._egov_conjDone === blockText) {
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

      const nodes = [];
      const collectConjNodes = (el) => {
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
            collectConjNodes(ch);
          }
        }
      };
      collectConjNodes(block);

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

        if (!saved && ext.saveOriginalHTML) {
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
      ext.runTaskInChunks('conjunction', blocks, processConjunction, 150, null, { viewportFirst: true });
    }
  };

  /**
   * 接続詞の色分けハイライトを無効化する関数
   */
  ext.disableConjunctionHighlight = function() {
    ext.cancelTask('conjunction');
    document.body.classList.remove('egov-ext-conjunction-active');
  };

})(window.egovExt);
