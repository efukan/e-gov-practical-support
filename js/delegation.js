/**
 * delegation.js
 *
 * 法律の「政令で定める」「◯◯省令で定める」（政令では「◯◯省令で定める」）に印を付け、押すと、
 * 委任を受けている施行令・施行規則の条をその場に出す。
 *
 * - 印を付けるのは通信なしで、本文の文字だけから（CSS Custom Highlight API。本文の DOM は変えない）
 * - 押したときに初めて、開いている法令と「◯◯施行令」「◯◯施行規則」を e-Gov法令API から取り、照合する。
 *   照合は Web アプリ「法令ひもとき」の共通コード（js/vendor/delegation_core.js。scripts/sync_delegation_core.js で作り直す）。
 *   **照合の決まりはこちらで変えない**——法令ひもとき・政省令ひもときと同じ結果にするため
 * - 照合の結果は「単位の住所#単位の中で何番目の文言か」で引く。単位は条・項・号・細分（イ・(1)…）。
 *   住所は e-Gov の要素 ID（Mp-At_6-Pr_1-It_5）と、細分は ID が無いので兄弟の中の順番（XML の Subitem1〜の並びと同じ）で作る
 * - 照合の結果は、この端末の中（chrome.storage.local）に控え、同じ法令を開き直したときは取り直さない（現行の版は 1 日、時点を指定した版は 30 日）
 *
 * 施行令・施行規則という題名でない委任先（消防法 → 危険物の規制に関する政令など）は、いまは探さない（法令ひもときでは制定文から探している）。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  const API_BASE = 'https://laws.e-gov.go.jp/api/2';

  /** 委任文言の印（Highlight の名前と優先度。定義語と同じ段） */
  const HL_NAME = 'egov-deleg';
  /** マウスを乗せている委任文言 */
  const HL_HOVER = 'egov-deleg-hover';

  /** 控えの鍵の頭と目録 */
  const CACHE_PREFIX = 'egovDeleg:';
  const CACHE_INDEX = 'egovDelegIndex';
  /** 控えの形を変えたら上げる */
  const CACHE_VERSION = 1;
  const CACHE_MAX = 12;
  const CACHE_TTL_CURRENT_MS = 24 * 60 * 60 * 1000;
  const CACHE_TTL_ASOF_MS = 30 * 24 * 60 * 60 * 1000;
  /** これより大きい結果（文字数）は控えない（chrome.storage.local は全体で 10MB。定義語の控えと分け合う） */
  const CACHE_MAX_CHARS = 1500000;

  const ALL_KINDS = ['CabinetOrder', 'MinisterialOrdinance', 'Rule'];
  const SUB_TYPES = new Set(ALL_KINDS);

  /** 単位の要素 ID（本則の条の項・号）。附則・別表は対象にしない（法令ひもときと同じ） */
  const UNIT_ID_RE = /^Mp-(?:[^]*-)?At_(\d+(?:_\d+)*)-Pr_(\d+)(?:-It_(\d+(?:_\d+)*))?$/;

  /* ------------------------------------------------------------------ */
  /* 開いている法令                                                       */
  /* ------------------------------------------------------------------ */

  /**
   * 法令 ID から種別を読む（「334AC…」は法律、「349CO…」は政令）
   * @param {string} lawId
   * @returns {'Act'|'CabinetOrder'|null}
   */
  function lawTypeOfId(lawId) {
    const m = /^\d{3}(AC|CO)/i.exec(lawId || '');
    if (!m) return null;
    return m[1].toUpperCase() === 'AC' ? 'Act' : 'CabinetOrder';
  }

  /**
   * いま表示している版の日付（e-Gov の URL が /law/法令ID/20260701_… の形のとき）
   * @returns {string} YYYY-MM-DD。現行版なら ''
   */
  function currentAsOf() {
    const m = (window.location.pathname || '').match(/\/law\/[0-9A-Za-z]+\/(\d{4})(\d{2})(\d{2})_/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
  }

  /** 表示中の法令の題名（見出しかタブの題名から。js/favorites.js） */
  function currentTitle() {
    try {
      return ext.readCurrentLawInfo ? ext.readCurrentLawInfo().title : '';
    } catch (e) {
      return '';
    }
  }

  /**
   * 印を付ける委任文言の種別。法律は政令・省令・規則への委任を、「◯◯施行令」は省令・規則への委任を見る
   * （委任先を探しに行けるのが「◯◯施行規則」だけなので、題名が施行令でない政令には付けない——押しても探す先が無い）。
   * 政令で題名がまだ読めないときは null（読めてから付ける）
   * @returns {string[]|null}
   */
  function currentKinds() {
    const lawId = ext.getLawIdFromUrl ? ext.getLawIdFromUrl(window.location.href) : '';
    const type = lawTypeOfId(lawId);
    if (type === 'Act') return ALL_KINDS;
    if (type === 'CabinetOrder') {
      return /施行令$/.test(currentTitle()) ? ['MinisterialOrdinance', 'Rule'] : null;
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* 本文の単位と印                                                       */
  /* ------------------------------------------------------------------ */

  /** 兄弟の中で何番目の細分か */
  function subitemIndex(el) {
    let i = 0;
    for (let s = el.previousElementSibling; s; s = s.previousElementSibling) {
      if (s.classList && s.classList.contains('subitem')) i++;
    }
    return i;
  }

  /**
   * 本文のブロック（文）が属する単位。本則の条の項・号・細分でなければ null
   * @param {Element} block
   * @returns {{el: Element, art: string, para: number, item: string|null, addr: string}|null}
   */
  function unitOfBlock(block) {
    const holder = block.closest ? block.closest('[id*="-Pr_"]') : null;
    if (!holder) return null;
    const m = UNIT_ID_RE.exec(holder.id);
    if (!m) return null;
    // 表のセルは委任文言を探す単位に入れない（第一段では表の中は対象外）
    const table = block.closest('table');
    if (table && holder.contains(table)) return null;
    const path = [];
    let inner = null;
    for (let cur = block.parentElement; cur && cur !== holder; cur = cur.parentElement) {
      if (cur.classList && cur.classList.contains('subitem')) {
        path.unshift(subitemIndex(cur));
        if (!inner) inner = cur;
      }
    }
    if (path.length && !m[3]) return null;
    const art = m[1];
    const para = Number(m[2]);
    const item = m[3] || null;
    return { el: inner || holder, art, para, item, addr: unitAddr(art, para, item, path.join('.')) };
  }

  /** 単位の住所（XML の単位と本文の単位で同じ形にする） */
  function unitAddr(art, para, item, subPath) {
    return `${art}|${para}|${item || ''}|${subPath || ''}`;
  }

  /**
   * ブロックの中の、本文の文字のテキストノード（ルビの読み・拡張の部品は除く）
   * @param {Element} block
   * @returns {Text[]}
   */
  function textNodesOf(block) {
    const out = [];
    const visit = (el) => {
      for (let c = el.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) {
          if (c.nodeValue) out.push(c);
        } else if (c.nodeType === 1) {
          const tag = c.tagName;
          if (tag === 'RT' || tag === 'RP' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'BUTTON' || tag === 'TEXTAREA') continue;
          const cls = typeof c.className === 'string' ? c.className : '';
          if (cls.includes('egov-ext-')) continue;
          visit(c);
        }
      }
    };
    visit(block);
    return out;
  }

  /**
   * 印の世代。外すたびに進め、ブロックに残る「処理済み」（_egov_delegDone）を無効にする
   * （進めないと、オフにしてからオンに戻したとき、どのブロックも処理済みとして飛ばされて印が付かない）
   */
  let markGen = 0;

  /** ブロックが処理済みかを見る鍵（世代・種別・本文の文字） */
  function doneKey(block, kinds) {
    return `${markGen}|${kinds ? kinds.join(',') : ''}|${block.textContent || ''}`;
  }

  /** ブロック → その中の委任文言 [{start, end, word, pieces: [{node, a, b}]}] */
  let blockMarks = new WeakMap();
  /** テキストノード → それを含むブロック（押した所から引く） */
  let nodeBlock = new WeakMap();

  const delegLayer = ext.createTextHighlightLayer({
    names: { [HL_NAME]: -1 },
    recompute: (block) => {
      if (!isActive() || !block.isConnected) {
        clearBlock(block);
        return;
      }
      markBlock(block, currentKinds());
    }
  });

  function clearBlock(block) {
    blockMarks.delete(block);
    delegLayer.setBlock(block, null);
  }

  /**
   * ブロックの委任文言に印を付ける（付け直しにも使う）
   * @param {Element} block
   * @param {string[]|null} kinds
   */
  function markBlock(block, kinds) {
    const core = ext.delegCore;
    const raw = block.textContent || '';
    block._egov_delegDone = doneKey(block, kinds);
    if (!core || !kinds || !raw.includes('で定める') || !unitOfBlock(block)) {
      clearBlock(block);
      return;
    }
    const nodes = textNodesOf(block);
    const starts = [];
    let text = '';
    for (let i = 0; i < nodes.length; i++) {
      starts.push(text.length);
      text += nodes[i].nodeValue;
    }
    const spans = core.delegationSpans(text, kinds);
    if (!spans.length) {
      clearBlock(block);
      return;
    }
    // 文字の位置 → テキストノードと、その中の位置
    const locate = (pos, isEnd) => {
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (isEnd ? starts[i] < pos : starts[i] <= pos) return { node: nodes[i], index: i, offset: pos - starts[i] };
      }
      return null;
    };
    const entries = [];
    const marks = [];
    for (const sp of spans) {
      const a = locate(sp.start, false);
      const b = locate(sp.end, true);
      if (!a || !b) continue;
      const pieces = [];
      for (let i = a.index; i <= b.index; i++) {
        const node = nodes[i];
        pieces.push({
          node,
          a: i === a.index ? a.offset : 0,
          b: i === b.index ? b.offset : node.nodeValue.length
        });
        nodeBlock.set(node, block);
      }
      entries.push([HL_NAME, new StaticRange({ startContainer: a.node, startOffset: a.offset, endContainer: b.node, endOffset: b.offset })]);
      marks.push({ start: sp.start, end: sp.end, word: sp.word, pieces, block });
    }
    blockMarks.set(block, marks);
    delegLayer.setBlock(block, entries.length ? entries : null);
  }

  function isActive() {
    return Boolean(ext.settings && ext.settings.global && ext.settings.delegation &&
      (!ext.checkIfLawPage || ext.checkIfLawPage()));
  }

  /**
   * 委任文言に印を付ける
   * @param {HTMLElement|null} [targetContainer=null] - 追加された要素だけを処理するとき（content.js の同期処理）
   */
  ext.enableDelegationMarks = function(targetContainer = null) {
    if (!ext.delegCore || !delegLayer.isEnabled()) return;
    if (!targetContainer) ext.cancelTask('delegation');
    bindListenersOnce();
    const container = targetContainer || ext.getLawContainer();
    if (!container) return;
    const kinds = currentKinds();
    if (!kinds) {
      // 政令で、まだ題名が読めていない。付いていた印は外し、全体を付ける処理なら少し後にやり直す
      // （後から描かれた条は content.js の同期処理で付くが、それまでに描かれていた条には付かないため）
      delegLayer.clear();
      if (!targetContainer) retryWhenTitleReady();
      return;
    }
    titleRetries = 0;
    ext.watchTextHighlightRoot(targetContainer ? ext.getLawContainer() : container);
    const blocks = ext.collectLeafBlocks(container, targetContainer);
    const process = (block) => {
      // Shadow DOM の中は文書のスタイル（::highlight）が届かないので付けない
      if (ext.hasShadowRoots && block.getRootNode && block.getRootNode() !== document) return;
      if (block._egov_delegDone === doneKey(block, kinds)) return;
      markBlock(block, kinds);
    };
    if (targetContainer) {
      for (let i = 0; i < blocks.length; i++) process(blocks[i]);
    } else {
      ext.runTaskInChunks('delegation', blocks, process, 200, null, { viewportFirst: true, deferWhile: ext.isTextRewriteOrExtractRunning });
    }
  };

  /** 題名を待ってやり直した回数と、そのタイマー（施行令でない政令では題名が読めても付けないので、回数で打ち切る） */
  let titleRetries = 0;
  let titleRetryTimer = 0;

  function retryWhenTitleReady() {
    const lawId = ext.getLawIdFromUrl ? ext.getLawIdFromUrl(window.location.href) : '';
    if (lawTypeOfId(lawId) !== 'CabinetOrder' || currentTitle() || titleRetries >= 10) return;
    titleRetries++;
    clearTimeout(titleRetryTimer);
    titleRetryTimer = setTimeout(() => {
      titleRetryTimer = 0;
      if (isActive()) ext.enableDelegationMarks();
    }, 800);
  }

  /** 印・ポップアップ・マウスの形を外す */
  ext.disableDelegationMarks = function() {
    clearTimeout(titleRetryTimer);
    titleRetryTimer = 0;
    titleRetries = 0;
    if (ext.cancelTask) ext.cancelTask('delegation');
    markGen++;
    delegLayer.clear();
    blockMarks = new WeakMap();
    nodeBlock = new WeakMap();
    setHover(null);
    if (ext.delegationTooltip) ext.delegationTooltip.hide(true);
  };

  /* ------------------------------------------------------------------ */
  /* 押した所・マウスを乗せた所                                           */
  /* ------------------------------------------------------------------ */

  function caretAt(x, y) {
    try {
      if (typeof document.caretPositionFromPoint === 'function') {
        const pos = document.caretPositionFromPoint(x, y);
        if (pos) return { node: pos.offsetNode, offset: pos.offset };
      } else if (typeof document.caretRangeFromPoint === 'function') {
        const r = document.caretRangeFromPoint(x, y);
        if (r) return { node: r.startContainer, offset: r.startOffset };
      }
    } catch (e) {}
    return null;
  }

  function rangeOfMark(mark) {
    const first = mark.pieces[0];
    const last = mark.pieces[mark.pieces.length - 1];
    const r = document.createRange();
    r.setStart(first.node, first.a);
    r.setEnd(last.node, last.b);
    return r;
  }

  /**
   * 画面上の点にある委任文言
   * @param {number} x
   * @param {number} y
   * @returns {Object|null} mark
   */
  function markAtPoint(x, y) {
    const pos = caretAt(x, y);
    if (!pos || !pos.node || pos.node.nodeType !== 3) return null;
    const block = nodeBlock.get(pos.node);
    const marks = block && blockMarks.get(block);
    if (!marks) return null;
    for (const m of marks) {
      const piece = m.pieces.find(p => p.node === pos.node);
      if (!piece || pos.offset < piece.a || pos.offset > piece.b) continue;
      // 文字の間の位置しか分からないので、点が文言の文字の上にあるかを矩形で確かめる（行末の余白などを除く）
      try {
        const rects = rangeOfMark(m).getClientRects();
        for (let k = 0; k < rects.length; k++) {
          const r = rects[k];
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return m;
        }
      } catch (e) {}
    }
    return null;
  }

  /** マウスを乗せている文言（背景を付け、マウスを指の形にする） */
  let hoverMark = null;
  let hoverCursorEl = null;

  function setHover(mark) {
    if (hoverMark === mark) return;
    hoverMark = mark;
    if (hoverCursorEl) {
      hoverCursorEl.style.removeProperty('cursor');
      hoverCursorEl = null;
    }
    if (typeof CSS === 'undefined' || !CSS.highlights) return;
    if (!mark) {
      CSS.highlights.delete(HL_HOVER);
      return;
    }
    try {
      const h = new Highlight(rangeOfMark(mark));
      try { h.priority = 0; } catch (e) {}
      CSS.highlights.set(HL_HOVER, h);
    } catch (e) {}
    // 文言を含むブロックだけを指の形にする（文書全体のクラスを替えると、大きな法令で全体の再計算が走る）
    hoverCursorEl = mark.block;
    hoverCursorEl.style.setProperty('cursor', 'pointer');
  }

  let listenersBound = false;
  let hoverRaf = 0;
  let lastMove = null;

  function bindListenersOnce() {
    if (listenersBound) return;
    listenersBound = true;

    document.addEventListener('mousemove', (e) => {
      lastMove = e;
      if (hoverRaf) return;
      hoverRaf = requestAnimationFrame(() => {
        hoverRaf = 0;
        const ev = lastMove;
        if (!ev || !isActive()) {
          setHover(null);
          return;
        }
        // 印のあるブロックの上にいるときだけ、文字の位置を引く
        let el = ev.target && ev.target.nodeType === 1 ? ev.target : null;
        let inMarked = false;
        for (let i = 0; el && i < 5; i++, el = el.parentElement) {
          if (blockMarks.has(el)) { inMarked = true; break; }
        }
        setHover(inMarked ? markAtPoint(ev.clientX, ev.clientY) : null);
      });
    }, { passive: true });

    document.addEventListener('click', (e) => {
      if (e.button !== 0 || e.defaultPrevented || e._egovClaimed) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (!isActive()) return;
      const target = e.target;
      if (!target || !target.closest || target.closest('a, button, input, textarea, select, .egov-ext-tip, .egov-ext-mk-card, .egov-ext-mk-toolbar')) return;
      const sel = window.getSelection ? window.getSelection() : null;
      if (sel && !sel.isCollapsed) return;
      const mark = markAtPoint(e.clientX, e.clientY);
      if (!mark) return;
      openPopup(mark);
    });
  }

  /* ------------------------------------------------------------------ */
  /* 照合（押したときに初めて動く）                                       */
  /* ------------------------------------------------------------------ */

  /** 法令の XML（js/citation.js の保存と共有する。プレビューを XML から組むときに取り直さない） */
  async function fetchLawXml(lawId, asof) {
    const key = `${lawId}:${asof || ''}`;
    if (ext.citationXmlCache && ext.citationXmlCache.has(key)) return ext.citationXmlCache.get(key);
    const url = `${API_BASE}/law_file/xml/${encodeURIComponent(lawId)}` + (asof ? `?asof=${encodeURIComponent(asof)}` : '');
    const res = await fetch(url, { headers: { 'Accept': 'application/xml, text/xml, */*' } });
    if (!res.ok) throw new Error(`e-Gov法令API が ${res.status} を返しました`);
    const doc = new (window.DOMParser || DOMParser)().parseFromString(await res.text(), 'text/xml');
    if (doc.querySelector('parsererror')) throw new Error('法令の XML を読めませんでした');
    if (ext.citationXmlCache) ext.citationXmlCache.set(key, doc);
    return doc;
  }

  /** XML の要素の文字（ルビの読み Rt は除く） */
  function xmlText(node) {
    if (!node) return '';
    let out = '';
    const walk = (n) => {
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) out += c.nodeValue;
        else if (c.nodeType === 1 && c.tagName !== 'Rt') walk(c);
      }
    };
    walk(node);
    return out.trim();
  }

  const xmlKids = (n, tag) => (n ? Array.from(n.children).filter(c => c.tagName === tag) : []);
  const xmlKid = (n, tag) => xmlKids(n, tag)[0] || null;

  /** `*Sentence` の文字。2 列組（Column）は全角空白でつなぐ（法令ひもときの単位と同じ） */
  function sentenceText(n) {
    if (!n) return '';
    const cols = xmlKids(n, 'Column');
    if (cols.length) return cols.map(c => xmlText(c)).join('　');
    return xmlText(n);
  }

  /**
   * 本則の条から、照合に渡す単位（項・号・細分）の列を作る。表のセル・附則・別表は入れない
   * @param {Document} doc
   * @returns {Object[]}
   */
  function xmlUnits(doc) {
    const main = doc.querySelector('MainProvision');
    if (!main) return [];
    const out = [];
    for (const a of main.querySelectorAll('Article')) {
      const art = a.getAttribute('Num') || '';
      xmlKids(a, 'Paragraph').forEach((p, pi) => {
        const para = Number(p.getAttribute('Num')) || pi + 1;
        out.push({ art, para, item: null, sub: null, addr: unitAddr(art, para, null, ''), text: sentenceText(xmlKid(p, 'ParagraphSentence')) });
        for (const it of xmlKids(p, 'Item')) {
          const item = it.getAttribute('Num') || '';
          out.push({ art, para, item, sub: null, addr: unitAddr(art, para, item, ''), text: sentenceText(xmlKid(it, 'ItemSentence')) });
          const walk = (node, level, path) => {
            if (level > 10) return;
            xmlKids(node, `Subitem${level}`).forEach((s, i) => {
              const p2 = path.concat(i);
              const title = xmlText(xmlKid(s, `Subitem${level}Title`));
              out.push({ art, para, item, sub: title || null, addr: unitAddr(art, para, item, p2.join('.')), text: sentenceText(xmlKid(s, `Subitem${level}Sentence`)) });
              walk(s, level + 1, p2);
            });
          };
          walk(it, 1, []);
        }
      });
    }
    return out;
  }

  /** 法令の題名・番号・種別 */
  function lawMetaOf(doc) {
    const law = doc.querySelector('Law');
    return {
      title: xmlText(doc.querySelector('LawTitle')),
      lawNum: xmlText(doc.querySelector('LawNum')),
      lawType: law ? law.getAttribute('LawType') || '' : ''
    };
  }

  /**
   * 委任先を探す下位法令の題名。法律なら「◯◯施行令」「◯◯施行規則」、「◯◯施行令」なら「◯◯施行規則」（法令ひもときの childTitles と同じ）
   * @param {{title: string, lawType: string}} meta
   * @returns {string[]}
   */
  function childTitles(meta) {
    if (meta.lawType === 'Act') return [`${meta.title}施行令`, `${meta.title}施行規則`];
    const m = /^(.+)施行令$/.exec(meta.title);
    if (meta.lawType === 'CabinetOrder' && m) return [`${m[1]}施行規則`];
    return [];
  }

  /**
   * 題名が完全に一致する下位法令を探す（「建築基準法施行」で引けば施行令・施行規則の両方が返る）。廃止されたものは除く
   * @returns {Promise<Array<{lawId: string, title: string, lawNum: string, lawType: string}>>}
   */
  async function findChildren(titles, asof) {
    if (!titles.length) return [];
    const base = titles[0].replace(/(?:令|規則)$/, '');
    const url = `${API_BASE}/laws?law_title=${encodeURIComponent(base)}&limit=50&response_format=json` + (asof ? `&asof=${encodeURIComponent(asof)}` : '');
    const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error(`e-Gov法令API が ${res.status} を返しました`);
    const json = await res.json();
    const out = [];
    for (const l of json.laws || []) {
      const info = l.law_info || {};
      const rev = l.current_revision_info || l.revision_info || {};
      if (!titles.includes(rev.law_title) || !SUB_TYPES.has(info.law_type)) continue;
      if (rev.repeal_status && rev.repeal_status !== 'None') continue;
      if (out.some(c => c.lawId === info.law_id)) continue;
      out.push({ lawId: info.law_id, title: rev.law_title, lawNum: info.law_num || '', lawType: info.law_type });
    }
    // 施行令を先に（題名の並びのとおり）
    out.sort((a, b) => titles.indexOf(a.title) - titles.indexOf(b.title));
    return out;
  }

  /**
   * 下位法令の本文で、開いている法令を指す略称・題名 → 'SRC'（照合の上の法令）。
   * - 「◯◯（昭和…号。以下「法」という。）」のように、開いている法令の題名か番号に付いた略称の宣言
   * - 宣言が無ければ、法律の施行令・施行規則の「法」、施行令から見た施行規則の「令」（法令ひもときの fallbackAliases と同じ）
   * - 開いている法令の正式題名（「工場立地法第四条」と略さずに書く形）
   * @param {Document} doc - 下位法令の XML
   * @param {{title: string, lawNum: string, lawType: string}} opened
   * @param {{title: string}} child
   * @returns {Object<string, string>}
   */
  function aliasesFor(doc, opened, child) {
    const map = { [opened.title]: 'SRC' };
    const declared = new Set();
    // 宣言はたいてい頭の条にある。大きな施行令でも全文を読まないよう、頭から 6 万字まで
    let text = '';
    const main = doc.querySelector('MainProvision');
    if (main) {
      for (const a of main.querySelectorAll('Article')) {
        text += xmlText(a) + '\n';
        if (text.length > 60000) break;
      }
    }
    const re = /([^（）、。「」\s]{1,60})（([^（）]{0,80}?)以下(?:単に)?「([^」]{1,12})」という。?）/g;
    let m;
    while ((m = re.exec(text))) {
      const alias = m[3];
      if (declared.has(alias)) continue;
      declared.add(alias);
      if ((opened.lawNum && m[2].includes(opened.lawNum)) || m[1].endsWith(opened.title)) map[alias] = 'SRC';
    }
    if (opened.lawType === 'Act' && !declared.has('法') && child.title.startsWith(opened.title)) map['法'] = 'SRC';
    if (opened.lawType === 'CabinetOrder' && !declared.has('令') && /施行規則$/.test(child.title)) map['令'] = 'SRC';
    return map;
  }

  /** 照合の結果の控え（法令ページの鍵 → Promise） */
  const resolutionMemo = new Map();

  function localStore() {
    try {
      return (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) ? chrome.storage.local : null;
    } catch (e) {
      return null;
    }
  }

  function cacheKeyOf(lawId, asof) {
    const src = (ext.delegCore && ext.delegCore.SOURCE_COMMIT) || '';
    return `${CACHE_PREFIX}${lawId}:${asof || 'current'}:${src}`;
  }

  async function readCache(key, asof) {
    const store = localStore();
    if (!store) return null;
    try {
      const got = await store.get(key);
      const hit = got && got[key];
      const ttl = asof ? CACHE_TTL_ASOF_MS : CACHE_TTL_CURRENT_MS;
      if (hit && hit.v === CACHE_VERSION && Date.now() - hit.t < ttl) return hit.r;
    } catch (e) {}
    return null;
  }

  async function writeCache(key, result) {
    const store = localStore();
    if (!store) return;
    try {
      if (JSON.stringify(result).length > CACHE_MAX_CHARS) return;
      const idxGot = await store.get(CACHE_INDEX);
      let index = (idxGot && idxGot[CACHE_INDEX]) || [];
      index = index.filter(e => e.key !== key);
      index.push({ key, t: Date.now() });
      const drop = index.length > CACHE_MAX ? index.splice(0, index.length - CACHE_MAX) : [];
      if (drop.length) await store.remove(drop.map(e => e.key));
      await store.set({ [key]: { v: CACHE_VERSION, t: Date.now(), r: result }, [CACHE_INDEX]: index });
    } catch (e) {
      // 控えられなくても、この表示では使える
    }
  }

  /**
   * 開いている法令の委任文言ごとに、委任を受けている下位法令の条を引く
   * @returns {Promise<{opened: Object, searched: string[], children: Object[], hits: Object<string, Object>}>}
   */
  function resolveForPage() {
    const lawId = ext.getLawIdFromUrl ? ext.getLawIdFromUrl(window.location.href) : '';
    const asof = currentAsOf();
    const key = cacheKeyOf(lawId, asof);
    let p = resolutionMemo.get(key);
    if (!p) {
      p = (async () => {
        const cached = await readCache(key, asof);
        if (cached) return cached;
        const result = await resolveFresh(lawId, asof);
        writeCache(key, result);
        return result;
      })();
      resolutionMemo.set(key, p);
      p.catch(() => resolutionMemo.delete(key));
    }
    return p;
  }

  /**
   * 施行令・施行規則を探して読む（題名で探し、見つかったものの XML を並べて読む）
   * @returns {Promise<{children: Object[], docs: Document[]}>}
   */
  async function loadChildren(titles, asof) {
    const children = await findChildren(titles, asof);
    const docs = await Promise.all(children.map(c => fetchLawXml(c.lawId, asof)));
    return { children, docs };
  }

  async function resolveFresh(lawId, asof) {
    const core = ext.delegCore;
    // 開いている法令と施行令・施行規則は、どれも大きいと 1 本に数秒かかる（2026-12-08、建築基準法で 6〜10 秒）。
    // 順に読むと待ちが足し算になるので、施行令・施行規則はページの題名と法令 ID の種別から探し始め、開いている法令と並べて読む。
    // XML の題名から決めた探し先と違っていたら（題名が読めない・略称が付いているなど）、その探し先で読み直す
    const pageTitles = childTitles({ title: currentTitle(), lawType: lawTypeOfId(lawId) || '' });
    const early = pageTitles.length ? loadChildren(pageTitles, asof) : null;
    // 使わないことになった先読みの失敗を、未処理の拒否として残さない
    if (early) early.catch(() => {});
    const doc = await fetchLawXml(lawId, asof);
    const opened = lawMetaOf(doc);
    const kinds = opened.lawType === 'Act' ? ALL_KINDS : ['MinisterialOrdinance', 'Rule'];
    const phrases = core.findDelegationPhrases(xmlUnits(doc), kinds);
    const titles = childTitles(opened);
    const sameTitles = early && titles.length === pageTitles.length && titles.every((t, i) => t === pageTitles[i]);
    const { children, docs } = await (sameTitles ? early : loadChildren(titles, asof));
    const receiptsByLaw = children.map((c, i) => ({
      lawMeta: { lawId: c.lawId, lawType: c.lawType },
      receipts: core.findReceipts(xmlUnits(docs[i]), aliasesFor(docs[i], opened, c))
    }));
    const results = core.resolveCrossRefs(core.matchDelegations(phrases, 'SRC', receiptsByLaw), 'SRC', receiptsByLaw, opened.lawNum);
    const childIndex = new Map(children.map((c, i) => [c.lawId, i]));
    const targetOf = (lawMeta, article, unit) => ({
      c: childIndex.get(lawMeta.lawId),
      art: article,
      para: unit.para,
      item: unit.item || null
    });
    const hits = {};
    const seq = new Map();
    for (const r of results) {
      const addr = r.unit.addr || '';
      const n = seq.get(addr) || 0;
      seq.set(addr, n + 1);
      const chosen = r.chosen || (r.xref && r.xref.chosen) || null;
      const hit = {
        w: r.word,
        conf: r.chosen ? r.confidence : ((r.xref && r.xref.confidence) || 'none')
      };
      if (chosen) hit.target = targetOf(chosen.law, chosen.article, chosen.top.receipt.unit);
      if (r.xref) hit.xref = { art: r.xref.from.art, para: r.xref.from.para, item: r.xref.from.item };
      if (r.chosen && r.matches.length > 1) {
        // 「推定」のとき、ほかの候補を並べて選べるようにする（照合は点数の順に全部出している）
        hit.cands = r.matches.map(m => Object.assign(targetOf(m.law, m.article, m.top.receipt.unit), {
          conf: core.matchConfidence(m.top)
        }));
      }
      hits[`${addr}#${n}`] = hit;
    }
    return {
      opened,
      searched: titles,
      children: children.map(c => ({ lawId: c.lawId, title: c.title, lawNum: c.lawNum })),
      hits
    };
  }

  /**
   * 本文の単位で、押した文言が何番目か（単位の文を頭から数える。まだ印を付けていない文は付けてから数える）
   * @param {Object} mark
   * @param {Object} unit
   * @returns {number}
   */
  function indexInUnit(mark, unit) {
    const kinds = currentKinds();
    const blocks = ext.collectLeafBlocks(unit.el, unit.el);
    let n = 0;
    for (const b of blocks) {
      const u = unitOfBlock(b);
      if (!u || u.addr !== unit.addr) continue;
      if (b === mark.block) {
        const marks = blockMarks.get(b) || [];
        return n + Math.max(0, marks.indexOf(mark));
      }
      if (!blockMarks.has(b) || b._egov_delegDone !== doneKey(b, kinds)) markBlock(b, kinds);
      n += (blockMarks.get(b) || []).length;
    }
    return n;
  }

  /**
   * 押した文言の照合結果。本文と XML とで数え方がずれた（文をまたぐ読替えの鉤括弧など）ときは、同じ単位の同じ語で一番近いものを使う
   */
  function lookupHit(res, addr, n, word) {
    const exact = res.hits[`${addr}#${n}`];
    if (exact && exact.w === word) return exact;
    let best = null;
    let bestDist = Infinity;
    Object.keys(res.hits).forEach(k => {
      const i = k.lastIndexOf('#');
      if (k.slice(0, i) !== addr) return;
      const h = res.hits[k];
      const d = Math.abs(Number(k.slice(i + 1)) - n);
      if (h.w === word && d < bestDist) {
        best = h;
        bestDist = d;
      }
    });
    return best;
  }

  /* ------------------------------------------------------------------ */
  /* ポップアップ                                                         */
  /* ------------------------------------------------------------------ */

  /**
   * 番号の属性（'22_2'）→「第二十二条の二」の形
   * @param {string} num
   * @param {string} unit - 条・項・号
   */
  function numLabel(num, unit) {
    const parts = String(num || '').split('_').filter(Boolean);
    if (!parts.length) return '';
    const k = (s) => (ext.arabicToKanji ? ext.arabicToKanji(s) : s);
    return `第${k(parts[0])}${unit}` + parts.slice(1).map(p => 'の' + k(p)).join('');
  }

  /** 条・項・号の呼び名（「第六条第一項第五号」）。表示の設定が算用数字なら算用数字にする */
  function provisionLabel(art, para, item) {
    let s = numLabel(art, '条');
    if (para && (para > 1 || item)) s += numLabel(String(para), '項');
    if (item) s += numLabel(item, '号');
    if (ext.settings && ext.settings.horizontal && ext.convertLawTextToHorizontal) s = ext.convertLawTextToHorizontal(s);
    return s;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  /**
   * 下位法令を e-Gov で開く URL。版は指定しない（現行の版が開く）——e-Gov の版の URL は改正法令の ID まで要り、
   * 日付だけでは組めない。プレビューの「開く」（js/citation.js）も同じ
   */
  function lawUrl(lawId, objectId) {
    return `https://laws.e-gov.go.jp/law/${encodeURIComponent(lawId)}` + (objectId ? '#' + objectId : '');
  }

  function objectIdOf(t) {
    return `Mp-At_${t.art}` + (t.para ? `-Pr_${t.para}` : '') + (t.item ? `-It_${t.item}` : '');
  }

  function ensureTooltip() {
    if (!ext.delegationTooltip) {
      ext.delegationTooltip = ext.createTooltip({ variant: 'deleg', showDelay: 0, hideDelay: 400 });
    }
    ext.attachTooltip(ext.delegationTooltip);
    return ext.delegationTooltip;
  }

  /** 文言 1 つを、ツールチップの基準として扱う仮の要素（tooltip.js が使うのは位置と aria 属性の付け外しだけ） */
  function anchorForMark(mark) {
    return {
      nodeType: 0,
      get anchorNode() { return mark.pieces[0].node; },
      get isConnected() { return mark.pieces[0].node.isConnected; },
      getBoundingClientRect() {
        try {
          return rangeOfMark(mark).getBoundingClientRect();
        } catch (e) {
          return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 };
        }
      },
      setAttribute() {},
      removeAttribute() {},
      contains() { return false; }
    };
  }

  /**
   * 見出し（「政令で定める」の委任先）。照合の名詞句（hit.noun）は付けない——照合のための切り出しで、
   * 「技術上の基準」が「技術上」になるなど語の途中で切れる（法令ひもときも見出しは押した文言だけ）
   */
  function headView(word, conf) {
    const head = el('div', 'egov-ext-deleg-head');
    head.appendChild(el('span', 'egov-ext-deleg-phrase', `「${word}で定める」の委任先`));
    if (conf === 'medium') {
      const badge = el('span', 'egov-ext-deleg-badge', '推定');
      badge.title = '委任を受けている書きぶりがはっきりしないため、参照のしかたから選んだ条です';
      head.appendChild(badge);
    }
    return head;
  }

  /**
   * 委任先の条のプレビュー（js/citation.js の被引用プレビューと同じ組み方）
   * @param {Object} res
   * @param {Object} t - 委任先 {c, art, para, item}
   * @param {string} sourceArt - 押した文言のある条（委任先の本文の「法第◯条」に色を付ける）
   */
  function previewView(res, t, sourceArt) {
    const box = el('div', 'egov-ext-deleg-preview');
    const child = res.children[t.c];
    if (!child) return box;
    box.appendChild(el('div', 'egov-ext-deleg-loading', '条文を読み込んでいます…'));
    const asof = currentAsOf();
    const objectId = objectIdOf(t);
    const path = provisionLabel(t.art, t.para, t.item);
    const parentTitle = numLabel(sourceArt, '条');
    Promise.resolve(ext.getOrFetchArticlePreview
      ? ext.getOrFetchArticlePreview(child.lawId, objectId, parentTitle, child.title, path, asof ? asof.replace(/-/g, '/') : '')
      : null)
      .then((dom) => {
        box.textContent = '';
        if (dom) {
          // 保存されたプレビューは被引用のポップアップでも使うので、写しを出す（ボタンは utils.js の委譲で動く）
          box.appendChild(dom.cloneNode(true));
        } else {
          box.appendChild(fallbackLink(child, t));
        }
        repositionTip(box);
        scrollToTarget(box);
      })
      .catch(() => {
        box.textContent = '';
        box.appendChild(fallbackLink(child, t));
      });
    return box;
  }

  /**
   * 中身が後から入って大きさが変わったとき、ポップアップを置き直す（下に収まらなければ上へ返す）。
   * 共通のツールチップには置き直しだけの口が無いので、いま出している中身を差し直す（update は差し替えと配置を 1 度に行う）
   * @param {Element} part - 中身の一部（もう別の文言のポップアップに替わっていれば何もしない）
   */
  function repositionTip(part) {
    const tip = ext.delegationTooltip;
    if (!tip || !tip.anchor || !part.isConnected || !tip.el.contains(part)) return;
    const scroller = tip.el.querySelector('.egov-ext-tip-scroll');
    if (scroller && scroller.firstChild) tip.update(scroller.firstChild);
  }

  /**
   * 受けている項・号がポップアップの見える所に無ければ、そこまで中を送る（第七条第五項のように、条の頭からでは見えないことがある）。
   * 条の見出しから見えているときは送らない
   * @param {Element} part - 委任先のプレビュー
   */
  function scrollToTarget(part) {
    const tip = ext.delegationTooltip;
    if (!tip || !part.isConnected || !tip.el.contains(part)) return;
    const scroller = tip.el.querySelector('.egov-ext-tip-scroll');
    const target = part.querySelector('.egov-ext-preview-item--target') || part.querySelector('.egov-ext-preview-paragraph--target');
    if (!scroller || !target) return;
    const sr = scroller.getBoundingClientRect();
    const tr = target.getBoundingClientRect();
    if (tr.top >= sr.top && tr.bottom <= sr.bottom) return;
    // 受けている所が下端に収まるだけ送る（見出しの「推定」・委任先の法令名をなるべく残す）。
    // 受けている所が高くて収まらないときは、その頭が上端の少し下に来るところで止める
    const toBottom = tr.bottom - sr.bottom + 12;
    const toTop = tr.top - sr.top - 24;
    scroller.scrollTop += Math.max(0, Math.min(toBottom, toTop));
  }

  function fallbackLink(child, t) {
    const p = el('div', 'egov-ext-deleg-msg');
    const a = el('a', 'egov-ext-deleg-link', `${child.title} ${provisionLabel(t.art, t.para, t.item)}`);
    a.href = lawUrl(child.lawId, objectIdOf(t));
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    p.appendChild(document.createTextNode('条文を読み込めませんでした。'));
    p.appendChild(a);
    p.appendChild(document.createTextNode(' を新しいタブで開けます。'));
    return p;
  }

  function candidatesView(res, hit, sourceArt, previewHolder) {
    const wrap = el('div', 'egov-ext-deleg-cands');
    wrap.appendChild(el('div', 'egov-ext-deleg-cands-label', 'ほかの候補'));
    const list = el('div', 'egov-ext-deleg-cands-list');
    hit.cands.forEach((c, i) => {
      const child = res.children[c.c];
      if (!child) return;
      const b = el('button', 'egov-ext-deleg-cand' + (i === 0 ? ' is-current' : ''));
      b.type = 'button';
      b.textContent = `${child.title.replace(/^.+?(施行令|施行規則)$/, '$1')} ${provisionLabel(c.art, c.para, c.item)}`;
      b.title = `${child.title} ${provisionLabel(c.art, c.para, c.item)}`;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        list.querySelectorAll('.is-current').forEach(x => x.classList.remove('is-current'));
        b.classList.add('is-current');
        previewHolder.textContent = '';
        previewHolder.appendChild(previewView(res, c, sourceArt));
      });
      list.appendChild(b);
    });
    wrap.appendChild(list);
    return wrap;
  }

  function notFoundView(res) {
    const box = el('div', 'egov-ext-deleg-msg');
    if (!res.children.length) {
      box.appendChild(el('p', null, res.searched.length
        ? `「${res.searched.join('」「')}」が e-Gov法令検索に見つかりませんでした。委任先が別の題名の政令・省令にあるかもしれません。`
        : '委任先を探す施行令・施行規則が決まりませんでした。'));
      return box;
    }
    box.appendChild(el('p', null, 'この文言を受けている条が見つかりませんでした。別の題名の政令・省令や告示で定めているか、まだ定められていないことがあります。'));
    const list = el('div', 'egov-ext-deleg-searched');
    list.appendChild(document.createTextNode('調べた法令: '));
    res.children.forEach((c, i) => {
      if (i) list.appendChild(document.createTextNode('・'));
      const a = el('a', 'egov-ext-deleg-link', c.title);
      a.href = lawUrl(c.lawId, '');
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      list.appendChild(a);
    });
    box.appendChild(list);
    return box;
  }

  function resultView(res, hit, mark, unit) {
    const root = el('div', 'egov-ext-deleg');
    if (!hit) {
      root.appendChild(headView(mark.word, 'none'));
      root.appendChild(el('div', 'egov-ext-deleg-msg', 'この文言は照合できませんでした（読替えの字句の中の文言などは数えていません）。'));
      return root;
    }
    root.appendChild(headView(hit.w, hit.target ? hit.conf : 'none'));
    if (!hit.target) {
      root.appendChild(notFoundView(res));
      return root;
    }
    if (hit.xref) {
      root.appendChild(el('div', 'egov-ext-deleg-note', `同じ文で挙げている${provisionLabel(hit.xref.art, hit.xref.para, hit.xref.item)}の委任先です。`));
    }
    const holder = el('div', 'egov-ext-deleg-preview-holder');
    const sourceArt = hit.xref ? hit.xref.art : unit.art;
    holder.appendChild(previewView(res, hit.target, sourceArt));
    root.appendChild(holder);
    if (hit.cands && hit.conf !== 'high') root.appendChild(candidatesView(res, hit, sourceArt, holder));
    return root;
  }

  function errorView(mark, err, retry) {
    const root = el('div', 'egov-ext-deleg');
    root.appendChild(headView(mark.word, 'none'));
    const msg = el('div', 'egov-ext-deleg-msg', `委任先を探せませんでした（${err && err.message ? err.message : 'e-Gov法令検索に届きません'}）。`);
    const b = el('button', 'egov-ext-deleg-retry', 'もう一度探す');
    b.type = 'button';
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      retry();
    });
    msg.appendChild(b);
    root.appendChild(msg);
    return root;
  }

  function openPopup(mark) {
    const unit = unitOfBlock(mark.block);
    if (!unit) return;
    const n = indexInUnit(mark, unit);
    const tip = ensureTooltip();
    const anchor = anchorForMark(mark);
    const loading = el('div', 'egov-ext-deleg');
    loading.appendChild(headView(mark.word, 'none'));
    loading.appendChild(el('div', 'egov-ext-deleg-loading', '委任先を探しています（施行令・施行規則を e-Gov法令検索から読み込んでいます）…'));
    tip.hide(true);
    tip.show(anchor, loading, true);
    const run = () => {
      resolveForPage().then((res) => {
        if (tip.anchor !== anchor) return;
        tip.update(resultView(res, lookupHit(res, unit.addr, n, mark.word), mark, unit));
      }).catch((err) => {
        console.warn('egov-ext: 委任先を探せませんでした:', err);
        if (tip.anchor !== anchor) return;
        tip.update(errorView(mark, err, () => {
          tip.update(loading);
          run();
        }));
      });
    };
    run();
  }

  // テスト用
  ext._testDelegation = { unitOfBlock, xmlUnits, aliasesFor, childTitles, lookupHit, provisionLabel, currentKinds, resolveFresh };

})(window.egovExt);
