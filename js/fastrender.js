/**
 * fastrender.js
 *
 * 高速レンダリング（style.css の body.egov-fastrender-enabled）の補助。
 *
 * 高速レンダリングは画面外の条・附則・別表に content-visibility:auto を掛けて描画を省く。
 * 描かれる前の条は仮の高さで並ぶが、これが一律 350px だと実寸と大きく違い
 * （地方税法: 文書全体の高さが実際の約 6 割、条の高さの中央値 234px・平均 582px・最大 1.6 万px）、
 * スクロールバーの位置・大きさが合わず、遠くへ移動したあとに途中の条が実寸に変わって行き先がずれる。
 *
 * そこで、条ごとに中の文・号の文字数から高さを見積もり、仮の高さ（--egov-cv-h）として渡す。
 * 見積もりは「文字数 ÷ 1 行の字数（切り上げ）× 行の高さ」を文・号ごとに足し、
 * いま描かれている条の実寸との比で補正する。一度描かれた条は、ブラウザが実寸を覚えて使う（auto）。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  /**
   * 高速レンダリングを掛ける要素（style.css の「7. レンダリングの高速化」と同じ並び）
   * @type {string}
   */
  const FASTRENDER_TARGET_SELECTOR = [
    '._div_Article', '.Article', 'article.article',
    '._div_SupplProvision', '.SupplProvision', 'section.supplprovision',
    '.AppdxTable', '._div_AppdxTable', '.TableStruct', '._div_TableStruct',
    '.AppdxFig', '._div_AppdxFig', '.AppdxNote', '._div_AppdxNote',
    '.Preamble', '._div_Preamble', '.EnactStatement', '._div_EnactStatement'
  ].join(', ');
  ext.FASTRENDER_TARGET_SELECTOR = FASTRENDER_TARGET_SELECTOR;

  /** 仮の高さを渡す CSS 変数（style.css で継承しない変数として登録してある） */
  const HEIGHT_VAR = '--egov-cv-h';

  /** 見積もりの下限・上限（px） */
  const MIN_ESTIMATE = 40;
  const MAX_ESTIMATE = 400000;

  /** 条の見出し（「（用語）」など。本文のブロックに入らない）の分として足す行数。「第一条」の行は本文のブロックとして数える */
  const TITLE_LINES = 1;

  /** 実寸との比で補正するときの比の範囲（測り損ねで極端な値にならないように） */
  const MIN_SCALE = 0.5;
  const MAX_SCALE = 2;

  /** 補正に使う、いま描かれている条を探す範囲（画面に出ている条の前後の件数） */
  const CALIBRATION_NEIGHBORS = 12;

  /**
   * いまの見積もりを付けた法令（同じ法令・同じ条の数なら付け直さない）
   * @type {{key: string, count: number}|null}
   */
  let lastEstimate = null;

  /**
   * 要素がまだ描かれていない content-visibility:auto の中にあるか（描かれていなければ高さは仮の値）
   * @param {Element} el
   * @returns {boolean}
   */
  function isSkipped(el) {
    return typeof el.checkVisibility === 'function' && !el.checkVisibility({ contentVisibilityAuto: true });
  }

  /**
   * 本文の 1 行の字数と行の高さを、描かれている文から測る
   * @param {Element[]} blocks - 本文の末端ブロック（文・号）
   * @param {number} startIndex - 画面に出ているあたりの番号
   * @returns {{charsPerLine: number, lineHeight: number}|null}
   */
  function measureTextMetrics(blocks, startIndex, container) {
    const getStyle = typeof window.getComputedStyle === 'function' ? window.getComputedStyle : null;
    if (!getStyle) return null;
    const fromStyle = (el, width) => {
      const cs = getStyle(el);
      const fontSize = parseFloat(cs.fontSize) || 16;
      let lineHeight = parseFloat(cs.lineHeight);
      if (!lineHeight || !isFinite(lineHeight)) lineHeight = fontSize * 1.7;
      // 日本語の本文は 1 字がほぼ 1em
      return { charsPerLine: Math.max(8, Math.floor(width / fontSize)), lineHeight };
    };
    const from = Math.max(0, startIndex - 40);
    const to = Math.min(blocks.length, startIndex + 40);
    for (let i = from; i < to; i++) {
      const block = blocks[i];
      if (isSkipped(block)) continue;
      const width = block.clientWidth;
      if (!width) continue;
      return fromStyle(block, width);
    }
    // 描かれている文が無い（読み込み直後など）: 本文の枠の幅と文字の大きさで測る（字下げの分は補正で吸収する）
    const width = container && container.clientWidth;
    return width ? fromStyle(blocks[0] || container, width * 0.9) : null;
  }

  /**
   * 文書順の要素の並びの中で、el を含む（または el より後ろの）最初の要素の番号
   * @param {Element[]} list
   * @param {Node} el
   * @returns {number}
   */
  function lowerBound(list, el) {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const it = list[mid];
      if (it === el || it.contains(el)) return mid;
      if (it.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) lo = mid + 1;
      else hi = mid;
    }
    return Math.min(lo, Math.max(0, list.length - 1));
  }

  /**
   * いま画面に出ている本文の要素（見つからなければ null）
   * @param {Element} container
   * @returns {Element|null}
   */
  function elementInView(container) {
    if (typeof document.elementFromPoint !== 'function') return null;
    const scroller = ext.getLawScrollContainer ? ext.getLawScrollContainer() : null;
    const useScroller = scroller && !(ext.isDocumentScroller && ext.isDocumentScroller(scroller));
    const rect = (useScroller ? scroller : container).getBoundingClientRect();
    const viewH = window.innerHeight || 0;
    const left = Math.max(rect.left, 0);
    const right = Math.min(rect.right, window.innerWidth || rect.right);
    if (right <= left || viewH <= 0) return null;
    const x = left + Math.min((right - left) / 2, 240);
    const top = Math.max(rect.top, 0);
    for (const ratio of [0.3, 0.6, 0.15, 0.85]) {
      let el = null;
      try { el = document.elementFromPoint(x, top + (viewH - top) * ratio); } catch (e) { return null; }
      if (el && container.contains(el)) return el;
    }
    return null;
  }

  /**
   * 条ごとの仮の高さを見積もって渡す。同じ法令・同じ条の数で付け済みなら何もしない（force で付け直す）
   * @param {{force?: boolean}} [options]
   * @returns {{targets: number, scale: number, charsPerLine: number, lineHeight: number}|null}
   */
  ext.estimateFastRenderSizes = function(options = {}) {
    if (!ext.settings || !ext.settings.global || !ext.settings.fastrender) return null;
    if (typeof document === 'undefined' || !document.body || !document.body.classList.contains('egov-fastrender-enabled')) return null;
    const container = ext.getLawContainer ? ext.getLawContainer() : null;
    if (!container) return null;
    const targets = Array.from(container.querySelectorAll(FASTRENDER_TARGET_SELECTOR));
    if (targets.length === 0) return null;
    const key = (ext.getLawPageKey ? ext.getLawPageKey(window.location.href) : window.location.pathname) || '';
    if (!options.force && lastEstimate && lastEstimate.key === key && lastEstimate.count === targets.length &&
        targets[0].style.getPropertyValue(HEIGHT_VAR)) {
      return null;
    }

    const blocks = ext.collectLeafBlocks ? ext.collectLeafBlocks(container) : [];
    if (blocks.length === 0) return null;

    const inView = elementInView(container);
    const metrics = measureTextMetrics(blocks, inView ? lowerBound(blocks, inView) : 0, container);
    if (!metrics) return null;
    const { charsPerLine, lineHeight } = metrics;

    // 文・号ごとの見積もりを、それを含む高速レンダリングの対象（入れ子なら外側にも）へ足す
    const lineSum = new Map();
    for (let i = 0; i < targets.length; i++) lineSum.set(targets[i], TITLE_LINES);
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const len = block.textContent.length;
      if (!len) continue;
      const lines = Math.ceil(len / charsPerLine);
      for (let t = block.closest(FASTRENDER_TARGET_SELECTOR); t; t = t.parentElement && t.parentElement.closest(FASTRENDER_TARGET_SELECTOR)) {
        if (lineSum.has(t)) lineSum.set(t, lineSum.get(t) + lines);
        if (t === container) break;
      }
    }

    // いま描かれている条の実寸との比で補正する（余白・字下げ・表の罫線などの分）
    let scale = 1;
    const viewIndex = inView ? lowerBound(targets, inView) : 0;
    let measured = 0;
    let estimated = 0;
    for (let i = Math.max(0, viewIndex - CALIBRATION_NEIGHBORS); i < Math.min(targets.length, viewIndex + CALIBRATION_NEIGHBORS); i++) {
      const t = targets[i];
      if (isSkipped(t)) continue;
      // 入れ子の外側（附則全体など）は中の条が仮の高さのことがあるので、補正には使わない
      if (t.querySelector(FASTRENDER_TARGET_SELECTOR)) continue;
      const h = t.getBoundingClientRect().height;
      if (!h) continue;
      measured += h;
      estimated += lineSum.get(t) * lineHeight;
    }
    if (measured > 0 && estimated > 0) {
      scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, measured / estimated));
    }

    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const h = Math.round(Math.max(MIN_ESTIMATE, Math.min(MAX_ESTIMATE, lineSum.get(t) * lineHeight * scale)));
      const value = `${h}px`;
      if (t.style.getPropertyValue(HEIGHT_VAR) !== value) t.style.setProperty(HEIGHT_VAR, value);
    }
    lastEstimate = { key, count: targets.length };
    return { targets: targets.length, scale, charsPerLine, lineHeight };
  };

  /**
   * 付けた仮の高さを外す（高速レンダリングをオフにしたとき）
   */
  ext.clearFastRenderSizes = function() {
    lastEstimate = null;
    if (typeof document === 'undefined') return;
    const container = ext.getLawContainer ? ext.getLawContainer() : null;
    if (!container) return;
    container.querySelectorAll(FASTRENDER_TARGET_SELECTOR).forEach(t => t.style.removeProperty(HEIGHT_VAR));
  };

})(window.egovExt);
