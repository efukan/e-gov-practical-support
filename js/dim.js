/**
 * dim.js
 *
 * 括弧書きの薄字化・虹色カッコのロジックを管理するモジュール。
 *
 * 本文には CSS Custom Highlight API で色を付ける（span を入れない。utils.js の createTextHighlightLayer）。
 * span を入れる従来の方式は、Highlight API が使えない環境・Shadow DOM の中・ポップアップに出す複製に使う。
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
   * 色を付ける括弧の深さの上限（style.css の ::highlight(egov-bracket-N) と .egov-ext-bracket-level-N にある分）
   * @type {number}
   */
  const MAX_BRACKET_LEVEL = 5;

  /**
   * Highlight の名前と優先度。接続詞（-2）を薄字（-3）より上に、マーカー・メモ（0）をすべての上にする
   * @type {Object<string, number>}
   */
  const DIM_HIGHLIGHT_NAMES = { 'egov-dim': -3 };
  for (let level = 1; level <= MAX_BRACKET_LEVEL; level++) DIM_HIGHLIGHT_NAMES[`egov-bracket-${level}`] = -1;

  /**
   * ブロックの中の括弧を調べ、テキストノードごとに「薄字にする区間」「括弧記号」を返す。
   * span 方式・Highlight 方式の両方がこの結果から作る（どちらでも同じ所に同じ色が付く）
   * @param {Element} block
   * @returns {Array<{node: Text, noDim: boolean, pieces: Array<{a: number, b: number, kind: 'plain'|'dim'|'bracket', level?: number}>}>|null}
   */
  function analyzeDimBlock(block) {
    const nodes = [];
    // noDim: リンクの中・定義語の中（Highlight 方式ではその色を優先するため、薄字の区間を付けない）
    const collectDimNodes = (el, noDim) => {
      const children = el.childNodes;
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        if (ch.nodeType === 3) {
          if (ch.nodeValue) nodes.push({ node: ch, noDim });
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
          collectDimNodes(ch, noDim || tag === 'A' || cls.includes('egov-definition-'));
        }
      }
    };
    let startNoDim = false;
    for (let p = block.parentElement; p; p = p.parentElement) {
      if (p.tagName === 'A') { startNoDim = true; break; }
      if (p.id && p.id.indexOf('Mp-') === 0) break;
    }
    collectDimNodes(block, startNoDim);
    if (nodes.length === 0) return null;

    // ブロック全体のテキストノードを連結し、各テキストノードの全体インデックス範囲をマッピング
    const textParts = new Array(nodes.length);
    let totalLen = 0;
    for (let ni = 0; ni < nodes.length; ni++) {
      const val = nodes[ni].node.nodeValue;
      nodes[ni].start = totalLen;
      totalLen += val.length;
      textParts[ni] = val;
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
          const trimmedInner = fullText.slice(openIdx + 1, i).trim();
          const endsWithPeriod = /[。\.]$/.test(trimmedInner);
          // 末尾に「。」がなく、かつ法令番号パターンに合致する括弧は法令番号として除外
          if (!endsWithPeriod && LAW_NUMBER_REGEX.test(trimmedInner)) {
            lawNumberRanges.push({ start: openIdx, end: i + 1 });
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
    for (let ni = 0; ni < nodes.length; ni++) {
      const entry = nodes[ni];
      const text = entry.node.nodeValue;
      const pieces = [];
      entry.pieces = pieces;
      let segStart = 0;

      // text[segStart..endIdx) を 1 区間として出す
      const flushRange = (endIdx, isDimmed) => {
        if (endIdx > segStart) pieces.push({ a: segStart, b: endIdx, kind: isDimmed ? 'dim' : 'plain' });
        segStart = endIdx;
      };

      // 1文字ずつ順番に読み取りながら、カッコの始まりと終わりを見つける
      for (let i = 0; i < text.length; i++) {
        // 法令番号の括弧内（カッコ文字および内容）は薄字化・虹色カッコの対象外とし、通常のテキストとして保持
        if (isLawNumberIndex(entry.start + i)) continue;
        const char = text[i];
        if (char === '（' || char === '(') {
          flushRange(i, parenDepth > 0);
          parenDepth++; // 入れ子レベルを +1 深くする
          pieces.push({ a: i, b: i + 1, kind: 'bracket', level: parenDepth });
          segStart = i + 1;
        } else if (char === '）' || char === ')') {
          if (parenDepth > 0) {
            flushRange(i, true);
            pieces.push({ a: i, b: i + 1, kind: 'bracket', level: parenDepth });
            segStart = i + 1;
            parenDepth--; // 括弧が閉じたので、入れ子レベルを -1 浅くする
          }
        }
      }
      flushRange(text.length, parenDepth > 0);
    }
    return nodes;
  }

  /**
   * 解析結果から、Highlight に登録する範囲を作る
   * @param {ReturnType<typeof analyzeDimBlock>} nodes
   * @returns {Array<[string, StaticRange]>}
   */
  function buildDimRanges(nodes) {
    const entries = [];
    for (let ni = 0; ni < nodes.length; ni++) {
      const { node, noDim, pieces } = nodes[ni];
      for (let k = 0; k < pieces.length; k++) {
        const p = pieces[k];
        let name = null;
        if (p.kind === 'bracket') {
          if (p.level <= MAX_BRACKET_LEVEL) name = `egov-bracket-${p.level}`;
        } else if (p.kind === 'dim' && !noDim) {
          name = 'egov-dim';
        }
        if (!name) continue;
        entries.push([name, new StaticRange({ startContainer: node, startOffset: p.a, endContainer: node, endOffset: p.b })]);
      }
    }
    return entries;
  }

  /**
   * 解析結果どおりに、テキストノードを span に分けて置き換える（従来の方式）
   * @param {Element} block
   * @param {ReturnType<typeof analyzeDimBlock>} nodes
   * @param {boolean} saveOriginal - 置き換える前の HTML を退避するか（本文のとき。複製のときは退避しない）
   */
  function writeDimSpans(block, nodes, saveOriginal) {
    let saved = false;
    for (let ni = 0; ni < nodes.length; ni++) {
      const { node, pieces } = nodes[ni];
      if (!node.parentNode) continue;
      // テキストが分割されて加工された場合のみ書き換える
      if (!pieces.some(p => p.kind !== 'plain')) continue;
      const text = node.nodeValue;
      const frag = ext.createDetachedFragment();
      for (let k = 0; k < pieces.length; k++) {
        const p = pieces[k];
        const slice = text.slice(p.a, p.b);
        if (p.kind === 'plain') {
          frag.appendChild(document.createTextNode(slice));
        } else {
          const span = document.createElement('span');
          span.className = p.kind === 'bracket'
            ? `egov-ext-bracket egov-ext-bracket-level-${p.level}`
            : 'egov-ext-dimmed-text';
          span.textContent = slice;
          frag.appendChild(span);
        }
      }
      if (saveOriginal && !saved && ext.saveOriginalHTML) {
        ext.saveOriginalHTML(block);
        saved = true;
      }
      node.parentNode.replaceChild(frag, node);
    }
  }

  /**
   * 本文のブロックに、Highlight 方式で薄字化・虹色カッコの範囲を付ける（ブロックの中身が変わったときの引き直しにも使う）
   * @param {Element} block
   */
  function highlightDimBlock(block) {
    const blockText = block.textContent;
    if (!PAREN_CHECK_REGEX.test(blockText)) {
      dimLayer.setBlock(block, null);
      block._egov_dimDone = blockText;
      return;
    }
    const nodes = analyzeDimBlock(block);
    dimLayer.setBlock(block, nodes ? buildDimRanges(nodes) : null);
    block._egov_dimDone = blockText;
  }

  const dimLayer = ext.createTextHighlightLayer({
    names: DIM_HIGHLIGHT_NAMES,
    hideWhenPrinting: ['egov-dim'],
    recompute: (block) => {
      if (!ext.settings || !ext.settings.global || !ext.settings.dim || !block.isConnected) {
        dimLayer.setBlock(block, null);
        return;
      }
      highlightDimBlock(block);
    }
  });

  /**
   * 括弧書きの薄字化・虹色カッコを適用する関数
   * @param {HTMLElement|null} [targetContainer=null] - 適用対象のDOMコンテナ（省略時は本文全体を分割処理）
   * @param {{spans?: boolean, preview?: boolean}} [options] - spans: span 方式で付ける。preview: ポップアップ用の複製（元の HTML を退避しない）
   */
  ext.enableDimParentheses = function(targetContainer = null, options = {}) {
    if (!targetContainer) {
      ext.cancelTask('dim');
    }
    document.body.classList.add('egov-ext-dim-active');

    const container = targetContainer || ext.getLawContainer();
    if (!container) return;
    const preview = Boolean(options && options.preview);
    const forceSpans = Boolean(options && options.spans);
    const canHighlight = !forceSpans && dimLayer.isEnabled();
    if (canHighlight) {
      ext.watchTextHighlightRoot(targetContainer ? ext.getLawContainer() : container);
    }

    // 変換対象の末端ブロックを収集する。
    // サイドバー・タイトルバー・見出し等の除外も collectLeafBlocks が行う。
    const blocks = ext.collectLeafBlocks(container, targetContainer);

    // 残ったブロック内の「テキストそのもの」を解析していく
    const processDim = (block) => {
      const blockText = block.textContent;
      // Shadow DOM の中は文書のスタイル（::highlight）が届かないので span 方式にする
      const useHighlight = canHighlight && !(ext.hasShadowRoots && block.getRootNode && block.getRootNode() !== document);
      if (block._egov_dimDone === blockText && (!useHighlight || dimLayer.hasBlock(block) || !PAREN_CHECK_REGEX.test(blockText))) {
        return;
      }

      if (useHighlight) {
        highlightDimBlock(block);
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

      const nodes = analyzeDimBlock(block);
      if (nodes) writeDimSpans(block, nodes, !preview);
      block._egov_dimDone = blockText;
    };

    if (targetContainer) {
      blocks.forEach(processDim);
    } else {
      ext.runTaskInChunks('dim', blocks, processDim, 150, null, { viewportFirst: true, deferWhile: ext.isTextRewriteOrExtractRunning });
    }
  };

  /**
   * 薄字化・虹色カッコを無効化する。
   * 進行中タスクの停止・Highlight の範囲の取り外し・クラス除去を行う。span 方式で書き換えた DOM の巻き戻しは行わない。
   * 巻き戻しは content.js が3機能ぶんをまとめて1回だけ実行する
   * （ext.restoreAllOriginalHTML は機能別ではなく全体を復元するため）。
   */
  ext.disableDimParentheses = function() {
    ext.cancelTask('dim');
    dimLayer.clear();
    document.body.classList.remove('egov-ext-dim-active');
  };

})(window.egovExt);
