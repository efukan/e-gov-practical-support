/**
 * dim.js
 * 
 * 括弧書きの薄字化・虹色カッコのロジックを管理するモジュール。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  // カッコ判定用正規表現を定数化
  const PAREN_CHECK_REGEX = /[（()）]/;

  // 法令番号の括弧判定用正規表現
  // 日本の法令番号（元号＋年＋種別＋号、枝番号、人事院規則等の特殊様式）に合致するパターン
  const LAW_NUMBER_REGEX = /^(?:明治|大正|昭和|平成|令和)[^）\n]+(?:法律|政令|府令|省令|庁令|規則|条約|勅令|告示|太政官布告|太政官達|閣令|院令|訓令|達)(?:第?[0-9０-９一二三四五六七八九十百千万]+号(?:の[0-9０-９一二三四五六七八九十百千万]+)?|[0-9０-９一二三四五六七八九十百千万]+(?:―[0-9０-９一二三四五六七八九十百千万]+)+)$/;
  ext.LAW_NUMBER_REGEX = LAW_NUMBER_REGEX;

  /**
   * 括弧書きの薄字化・虹色カッコをDOMに適用する関数
   * @param {HTMLElement|null} [targetContainer=null] - 適用対象のDOMコンテナ
   */
  ext.enableDimParentheses = function(targetContainer = null) {
    if (!targetContainer) {
      ext.cancelTask('dim');
    }
    document.body.classList.add('egov-ext-dim-active');
    
    const container = targetContainer || ext.getLawContainer();

    // 変換対象の末端ブロックを収集する。
    // サイドバー・タイトルバー・見出し等の除外も collectLeafBlocks が行う。
    const blocks = ext.collectLeafBlocks(container, targetContainer);

    // 残ったブロック内の「テキストそのもの」を解析していく
    const processDim = (block) => {
      const blockText = block.textContent;
      if (block._egov_dimDone === blockText) {
        return;
      }

      // 高速化パス: 括弧が含まれないブロックは走査をスキップする
      if (!PAREN_CHECK_REGEX.test(blockText)) {
        block._egov_dimDone = blockText;
        return;
      }

      // 冪等性ガード: 既にこのブロックが薄字化処理済みの場合は二重処理をスキップ（カウント狂いや重複スパンを防止）
      if (block.firstElementChild && block.querySelector && block.querySelector('.egov-ext-bracket')) {
        block._egov_dimDone = blockText;
        return;
      }

      const nodes = [];
      const collectDimNodes = (el) => {
        const children = el.childNodes;
        for (let i = 0; i < children.length; i++) {
          const ch = children[i];
          if (ch.nodeType === 3) {
            if (ch.nodeValue) nodes.push(ch);
          } else if (ch.nodeType === 1) {
            const tag = ch.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA') continue;
            const cls = typeof ch.className === 'string' ? ch.className : '';
            const id = ch.id || '';
            if (cls) {
              if (cls.includes('egov-ext-dimmed-text') || cls.includes('egov-ext-bracket')) continue;
              if (ext.EXCLUDED_CLASS_RE && ext.EXCLUDED_CLASS_RE.test(cls)) continue;
            }
            if ((cls.includes('egov-ext-') || id.startsWith('egov-ext-')) && ch.matches && ch.matches(ext.SELF_UI_SELECTOR)) {
              continue;
            }
            collectDimNodes(ch);
          }
        }
      };
      collectDimNodes(block);

      if (nodes.length === 0) {
        block._egov_dimDone = blockText;
        return;
      }

      // ブロック全体のテキストノードを連結し、各テキストノードの全体インデックス範囲をマッピング
      const textParts = new Array(nodes.length);
      const nodeRanges = new Array(nodes.length);
      let totalLen = 0;
      for (let ni = 0; ni < nodes.length; ni++) {
        const node = nodes[ni];
        const val = node.nodeValue;
        const start = totalLen;
        totalLen += val.length;
        textParts[ni] = val;
        nodeRanges[ni] = { node, start, end: totalLen };
      }
      const fullText = textParts.join('');

      // 括弧ペアを解析し、法令番号の括弧（元号〜号、末尾に「。」がないもの）を特定
      const stack = [];
      const lawNumberRanges = [];

      for (let i = 0; i < fullText.length; i++) {
        const char = fullText[i];
        if (char === '（' || char === '(') {
          stack.push(i);
        } else if (char === '）' || char === ')') {
          if (stack.length > 0) {
            const openIdx = stack.pop();
            const closeIdx = i;
            const trimmedInner = fullText.slice(openIdx + 1, closeIdx).trim();
            const endsWithPeriod = /[。\.]$/.test(trimmedInner);
            // 末尾に「。」がなく、かつ法令番号パターンに合致する括弧は法令番号として除外
            if (!endsWithPeriod && LAW_NUMBER_REGEX.test(trimmedInner)) {
              lawNumberRanges.push({ start: openIdx, end: closeIdx + 1 });
            }
          }
        }
      }

      // 法令番号範囲内か判定するヘルパー（昇順インデックスによるO(1)ポインタ追従）
      let rangeIdx = 0;
      const isLawNumberIndex = (globalIdx) => {
        while (rangeIdx < lawNumberRanges.length && lawNumberRanges[rangeIdx].end <= globalIdx) {
          rangeIdx++;
        }
        if (rangeIdx < lawNumberRanges.length) {
          const r = lawNumberRanges[rangeIdx];
          return globalIdx >= r.start && globalIdx < r.end;
        }
        return false;
      };

      // カッコの入れ子の深さを記録する状態
      let parenDepth = 0;
      let saved = false;
      
      for (let ni = 0; ni < nodeRanges.length; ni++) {
        const { node, start } = nodeRanges[ni];
        const text = node.nodeValue;
        if (!text) continue;

        // フラグメント（仮想のDOMコンテナ）を作成
        const frag = ext.createDetachedFragment();
        let segStart = 0;
        let hasSplit = false;
        
        // text[segStart..endIdx) をspanまたはTextNodeとして出力する
        const flushRange = (endIdx, isDimmed) => {
          if (endIdx <= segStart) {
            segStart = endIdx;
            return;
          }
          const slice = text.slice(segStart, endIdx);
          segStart = endIdx;
          if (isDimmed) {
            hasSplit = true;
            const span = document.createElement('span');
            span.className = 'egov-ext-dimmed-text';
            span.textContent = slice;
            frag.appendChild(span);
          } else {
            frag.appendChild(document.createTextNode(slice));
          }
        };
        
        // 1文字ずつ順番に読み取りながら、カッコの始まりと終わりを見つける
        for (let i = 0; i < text.length; i++) {
          const globalIdx = start + i;
          const char = text[i];

          // 法令番号の括弧内（カッコ文字および内容）は薄字化・虹色カッコの対象外とし、通常のテキストとして保持
          if (isLawNumberIndex(globalIdx)) {
            continue;
          }
          
          if (char === '（' || char === '(') {
            flushRange(i, parenDepth > 0);
            segStart = i + 1;
            parenDepth++; // 入れ子レベルを +1 深くする
            hasSplit = true;
            const span = document.createElement('span');
            span.className = `egov-ext-bracket egov-ext-bracket-level-${parenDepth}`;
            span.textContent = char;
            frag.appendChild(span);
          } else if (char === '）' || char === ')') {
            if (parenDepth > 0) {
              flushRange(i, true);
              segStart = i + 1;
              hasSplit = true;
              const span = document.createElement('span');
              span.className = `egov-ext-bracket egov-ext-bracket-level-${parenDepth}`;
              span.textContent = char;
              frag.appendChild(span);
              parenDepth--; // 括弧が閉じたので、入れ子レベルを -1 浅くする
            }
          }
        }
        
        flushRange(text.length, parenDepth > 0);
        
        // テキストが分割されて加工された場合のみ、元のHTMLを退避してからテキストを書き換える
        if (hasSplit && node.parentNode) {
          if (!saved && ext.saveOriginalHTML) {
            ext.saveOriginalHTML(block);
            saved = true;
          }
          node.parentNode.replaceChild(frag, node);
        }
      }
      block._egov_dimDone = blockText;
    };

    if (targetContainer) {
      blocks.forEach(processDim);
    } else {
      ext.runTaskInChunks('dim', blocks, processDim, 150, null, { viewportFirst: true });
    }
  };

  /**
   * 薄字化・虹色カッコを無効化する。
   * 進行中タスクの停止とクラス除去のみを行い、DOM の巻き戻しは行わない。
   * 巻き戻しは content.js が3機能ぶんをまとめて1回だけ実行する
   * （ext.restoreAllOriginalHTML は機能別ではなく全体を復元するため）。
   */
  ext.disableDimParentheses = function() {
    ext.cancelTask('dim');
    document.body.classList.remove('egov-ext-dim-active');
  };

})(window.egovExt);
