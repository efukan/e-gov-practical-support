/**
 * horizontal.js
 * 
 * 横書き表記変換（漢数字→アラビア数字）のロジックを管理するモジュール。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  // 正規表現を定数化
  const HAS_NUM_REGEX = /[一二三四五六七八九十百千万億兆〇0-9０-９]/;
  const HAS_CONVERT_TRIGGER_RE = /[第前次の]/;
  const ERA_LAW_NUM_REGEX = /((?:昭和|平成|令和|明治|大正)[一二三四五六七八九十百千万億兆〇]+年)?(法律|政令|閣令|省令|府令|命令|規則|告示)第([一二三四五六七八九十百千万億兆〇]+)号/g;
  const REFER_CLAUSE_REGEX = /第([一二三四五六七八九十百千万億兆〇]+)(条|條|項|号|章|節|款|目|編|表|別表)/g;
  const REFER_CLAUSE_HALF_NUM_REGEX = /第([0-9]+)(条|條|項|号|章|節|款|目|編|表|別表)/g;
  const PREV_NEXT_CLAUSE_REGEX = /([前次])([一二三四五六七八九十百]+)(条|條|項|号)/g;
  const SPECIAL_TABLE_STYLE_REGEX = /((?:別表|様式)第)([一二三四五六七八九十百千万億兆〇]+)/g;
  // 枝番の後ろに来てよいもの。これ以外が続く「の＋漢数字」は枝番でなく言葉の一部なので変えない
  // （「前条の一部」「同項の一般」「第四条の一時金」「同条の三月」「同項の三分の一」など）。
  // 「か」「ま」は「三か月」を変えないよう、「から」「まで」の形でだけ認める
  const SUB_BRANCH_FOLLOW = '(?=[条條項号第の及又若並各中等本前後関にをはがとも、。，．・（）()「」『』〔〕［］\\[\\]\\s　]|から|まで|ただし|$)';
  const SUB_BRANCH_NUM_KANJI_REGEX = new RegExp('([条條項号章節款目編表別表様式０-９])の([一二三四五六七八九十百千万億兆〇]+)' + SUB_BRANCH_FOLLOW, 'g');
  const SUB_BRANCH_NUM_HALF_REGEX = new RegExp('([条條項号章節款目編表別表様式０-９])の([0-9]+)' + SUB_BRANCH_FOLLOW, 'g');
  const ITEM_TITLE_PATTERN = /^[一二三四五六七八九十百]+(の[一二三四五六七八九十百]+)*$/;
  const ITEM_TITLE_ARABIC_PATTERN = /^\([0-9]+\)/;

  /**
   * 法令本文のテキスト内の引用条文や法令番号を全角算用数字に変換する関数
   * @param {string} text - 変換元のテキスト
   * @returns {string} 変換後のテキスト
   */
  function convertLawTextToHorizontal(text) {
    if (!text) return '';
    if (!HAS_CONVERT_TRIGGER_RE.test(text) || !HAS_NUM_REGEX.test(text)) return text;

    const hasDai = text.indexOf('第') !== -1;

    // 1. 法令番号 (年号 + 法律等種類 + 第何号) の変換 (例: 令和五年法律第百二号 ➔ 令和５年法律第１０２号)
    if (hasDai && text.indexOf('号') !== -1) {
      text = text.replace(ERA_LAW_NUM_REGEX, function(match, yearPart, typePart, numPart) {
        if (/^〇+$/.test(numPart)) {
          if (!yearPart) return match;
          const yearKanji = yearPart.replace(/^(昭和|平成|令和|明治|大正)/, '').replace(/年$/, '');
          if (/^〇+$/.test(yearKanji)) return match;
          const era = yearPart.match(/^(昭和|平成|令和|明治|大正)/)[1];
          return era + ext.kanjiToFullWidthArabic(yearKanji) + '年' + typePart + '第' + numPart + '号';
        }
        let result = '';
        if (yearPart) {
          const yearKanji = yearPart.replace(/^(昭和|平成|令和|明治|大正)/, '').replace(/年$/, '');
          const yearArabic = /^〇+$/.test(yearKanji) ? yearKanji : ext.kanjiToFullWidthArabic(yearKanji);
          const era = yearPart.match(/^(昭和|平成|令和|明治|大正)/)[1];
          result += era + yearArabic + '年';
        }
        result += typePart + '第' + ext.kanjiToFullWidthArabic(numPart) + '号';
        return result;
      });
    }

    if (hasDai) {
      // 2. 引用条項 (第何条、第何項、第何号、第何章、第何節、第何款、第何目、第何編、第何表) の変換
      text = text.replace(REFER_CLAUSE_REGEX, function(match, kanji, suffix) {
        if (/^〇+$/.test(kanji)) return match;
        return '第' + ext.kanjiToFullWidthArabic(kanji) + suffix;
      });

      // 2b. 引用条項の半角数字を全角数字に変換 (例: 第1章 ➔ 第１章)
      text = text.replace(REFER_CLAUSE_HALF_NUM_REGEX, function(match, numStr, suffix) {
        return '第' + ext.toFullWidthArabic(numStr) + suffix;
      });

      // 3. 別表第〇、様式第〇 の変換 (例: 別表第一 ➔ 別表第１)
      if (text.indexOf('表') !== -1 || text.indexOf('様式') !== -1) {
        text = text.replace(SPECIAL_TABLE_STYLE_REGEX, function(match, prefix, kanji) {
          if (/^〇+$/.test(kanji)) return match;
          return prefix + ext.kanjiToFullWidthArabic(kanji);
        });
      }
    }

    // 2c. 「前〇条」「前〇項」「前〇号」および「次〇条」「次〇項」「次〇号」の変換 (例: 前二条 ➔ 前２条、次三条 ➔ 次３条)
    if (text.indexOf('前') !== -1 || text.indexOf('次') !== -1) {
      text = text.replace(PREV_NEXT_CLAUSE_REGEX, function(match, prefix, kanji, suffix) {
        return prefix + ext.kanjiToFullWidthArabic(kanji) + suffix;
      });
    }

    // 4. 枝番の変換 (例: 条の二, 項の三, ２の四, ７７条の３５の七 ➔ 条の２, 項の三, ２の四, ７７条の３５の７)
    if (text.indexOf('の') !== -1) {
      let prevText;
      do {
        prevText = text;
        text = text.replace(SUB_BRANCH_NUM_KANJI_REGEX, function(match, prefix, kanji) {
          if (/^〇+$/.test(kanji)) return match;
          return prefix + 'の' + ext.kanjiToFullWidthArabic(kanji);
        });
        text = text.replace(SUB_BRANCH_NUM_HALF_REGEX, function(match, prefix, numStr) {
          return prefix + 'の' + ext.toFullWidthArabic(numStr);
        });
      } while (text !== prevText);
    }

    return text;
  }

  /**
   * 号（リスト項目見出し）の漢数字を半角カッコ書き (1) の形式に変換する関数
   * 例: "一" -> "(1)　", "一の二" -> "(1)の2　"
   * @param {string} originalText - 変換元となる号番号文字列
   * @returns {string} 置換後の号番号
   */
  function convertItemTitleToHorizontal(originalText) {
    if (!originalText) return '';
    const trimmed = originalText.trim();
    if (/^〇+$/.test(trimmed)) return originalText;
    
    // 既に変換済みのカッコ書き（例: "(1)" や "(1)の2"）の場合は二重カッコを防ぐためスキップ
    if (/^\([0-9]+\)(の[0-9]+)*$/.test(trimmed)) {
      return originalText;
    }

    // 元の文字列に末尾スペースが含まれていた場合のみ、変換後も末尾に全角スペースを付与
    const hasTrailingSpace = /[ 　\t]$/.test(originalText);
    const spaceSuffix = hasTrailingSpace ? '　' : '';
    
    // 枝番の処理 (パターンA: (1)の2, パターンB: (1)の2の3)
    if (trimmed.includes('の')) {
      const parts = trimmed.split('の');
      if (parts.some(p => /^〇+$/.test(p.trim()))) return originalText;
      const convertedParts = parts.map(part => ext.kanjiToArabic(part.trim()));
      if (convertedParts.every(part => part !== '' && !isNaN(part))) {
        const main = convertedParts[0];
        const branches = convertedParts.slice(1).join('の');
        return `(${main})の${branches}${spaceSuffix}`;
      }
    }

    const arabic = ext.kanjiToArabic(trimmed);
    if (arabic && /^[0-9]+$/.test(arabic)) {
      return `(${arabic})${spaceSuffix}`;
    }

    return originalText;
  }

  /**
   * 項の見出しの漢数字を全角算用数字に変換する関数
   * 例: "二" -> "２"
   * @param {string} originalText - 変換元の項番号文字列
   * @returns {string} 変換後の項番号
   */
  function convertParagraphNumToHorizontal(originalText) {
    if (!originalText) return '';
    const trimmed = originalText.trim();
    if (/^〇+$/.test(trimmed)) return originalText;
    const arabic = ext.kanjiToArabic(trimmed);
    if (arabic && !isNaN(arabic)) {
      const fullWidth = ext.toFullWidthArabic(arabic);
      const hasSpace = originalText.endsWith(' ') || originalText.endsWith('　');
      return fullWidth + (hasSpace ? '　' : '');
    }
    return originalText;
  }

  /**
   * 本文で書き換えたテキストノード（書き換える前の文字は node._egov_origText に持つ）。
   * 算用数字化はテキストノードの文字を変えるだけなので、オフにするときはここから文字だけを戻せばよく、
   * 本文全体の HTML を置き換えなくて済む（要素を作り直さないので、アクセシビリティ機能が有効でも速い）
   * @type {Set<Text>}
   */
  let convertedTextNodes = new Set();

  /**
   * テキストノードを書き換える前に、元の文字を覚えておく（同じノードは最初の 1 回だけ）
   * @param {Text} node
   */
  function rememberOriginalText(node) {
    if (node._egov_origText !== undefined) return;
    node._egov_origText = node.nodeValue;
    convertedTextNodes.add(node);
  }

  /**
   * 横書き表記変換（全角算用数字＆半角かっこ号見出し）をDOMに適用する関数（非同期チャンク分割版）
   * @param {HTMLElement|null} [targetContainer=null] - 適用対象のDOMコンテナ
   */
  ext.applyHorizontalConversion = function(targetContainer = null) {
    // 呼び出し側でも設定を確認しているが、ここでも一度だけ判定して以降の分岐をなくす
    if (!ext.settings.global || !ext.settings.horizontal) return;

    if (!targetContainer) {
      ext.cancelTask('horizontal_leaf');
      ext.cancelTask('horizontal_side');
      ext.cancelTask('horizontal_item');
      ext.cancelTask('horizontal_para');
    }

    const containers = [];
    if (targetContainer) {
      containers.push(targetContainer);
    } else {
      const mainContainer = ext.getLawContainer();
      if (mainContainer) {
        containers.push(mainContainer);
      }
      const sidebar = ext.deepQuerySelectorAll(document.body, ext.SIDEBAR_SELECTOR)[0];
      if (sidebar) {
        containers.push(sidebar);
      }
      if (containers.length === 0) {
        containers.push(document.body);
      }
    }

    const titlebar = document.getElementById('titlebar');
    const BLOCK_TAGS = new Set(['DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH']);

    const isExcludedSelfUI = (nodeOrEl) => {
      if (!ext.SELF_UI_SELECTOR || !nodeOrEl) return false;
      const el = nodeOrEl.nodeType === 3 ? nodeOrEl.parentElement : nodeOrEl;
      if (!el || !el.closest) return false;
      const selfUI = el.closest(ext.SELF_UI_SELECTOR);
      if (!selfUI) return false;
      if (targetContainer && (targetContainer === selfUI || selfUI.contains(targetContainer))) {
        return false;
      }
      return true;
    };

    const isAllowedSelfUIElement = (el, cls) => {
      if (!ext.SELF_UI_SELECTOR || !el) return true;
      // SELF_UI_SELECTOR はすべて .egov-ext-* / #egov-ext-* のため、該当接頭辞が無ければ matches() を省略（25万要素走査の高速化）
      const id = el.id || '';
      if (cls.indexOf('egov-ext-') === -1 && !id.startsWith('egov-ext-')) return true;
      if (!el.matches || !el.matches(ext.SELF_UI_SELECTOR)) return true;
      return Boolean(targetContainer && (targetContainer === el || el.contains(targetContainer)));
    };

    const leafBlocks = [];
    const leafSidebarFlags = [];
    const itemTitles = [];
    const paragraphNums = [];
    const seenItemSentences = new Set();
    const seenItemTitles = new Set();
    const hasShadows = Boolean(ext.hasShadowRoots);

    const maybePromoteItemTitle = (sentence) => {
      if (!sentence || seenItemSentences.has(sentence)) return;
      seenItemSentences.add(sentence);
      const firstChild = sentence.firstElementChild;
      if (firstChild && firstChild.tagName === 'SPAN') {
        const trimmedText = firstChild.textContent.trim();
        if (ITEM_TITLE_PATTERN.test(trimmedText) || ITEM_TITLE_ARABIC_PATTERN.test(trimmedText)) {
          firstChild.classList.add('ItemTitle');
        }
      }
    };

    // 1回の走査で leafBlocks / itemTitles / paragraphNums を同時収集する
    // 全体走査かつ ShadowRoot なしの場合は、25万ノードの JS 再帰 DFS ではなく
    // ブラウザ C++ の querySelectorAll + 葉ブロック判定を使う（同期コストを ~200ms → ~25ms に削減）
    const collectAllTargetsFast = (rootNode) => {
      if (titlebar && (titlebar === rootNode || titlebar.contains(rootNode))) return;
      if (isExcludedSelfUI(rootNode)) return;

      const initInSidebar = Boolean(rootNode.closest && ext.SIDEBAR_SELECTOR && rootNode.closest(ext.SIDEBAR_SELECTOR));

      const TITLE_HINT_RE = /ItemTitle|_div_ItemTitle|itemtitle|ParagraphNum|_div_ParagraphNum|paragraphtitle/;
      const SIDEBAR_HINT_RE = /sidebar|toc/;
      const metaMemo = new WeakMap();

      const getMeta = (el) => {
        const cached0 = metaMemo.get(el);
        if (cached0) return cached0;
        const chain = [];
        let cur = el;
        while (cur && cur.nodeType === 1) {
          if (metaMemo.has(cur)) break;
          chain.push(cur);
          if (cur === rootNode) break;
          cur = cur.parentElement;
        }
        if (chain.length > 0) {
          let curSkip = false;
          let curTitle = false;
          let curSidebar = initInSidebar;
          const topParent = chain[chain.length - 1].parentElement;
          const base = topParent ? metaMemo.get(topParent) : null;
          if (base) {
            curSkip = base.skip;
            curTitle = base.inTitle;
            curSidebar = base.inSidebar;
          }
          for (let k = chain.length - 1; k >= 0; k--) {
            const node = chain[k];
            const cls = typeof node.className === 'string' ? node.className : '';
            if (!curSkip) {
              if ((titlebar && node === titlebar) || !isAllowedSelfUIElement(node, cls)) {
                curSkip = true;
              }
            }
            if (!curSidebar && ext.SIDEBAR_SELECTOR && (node.id === 'sidebar' || (cls && SIDEBAR_HINT_RE.test(cls))) &&
                node.matches && node.matches(ext.SIDEBAR_SELECTOR)) {
              curSidebar = true;
            }
            if (!curTitle && cls && TITLE_HINT_RE.test(cls) &&
                node.matches && node.matches('.ItemTitle, ._div_ItemTitle, .itemtitle, .ParagraphNum, ._div_ParagraphNum, .paragraphtitle')) {
              if (!(node.classList.contains('paragraphtitle') && /[条條]/.test(node.textContent))) {
                curTitle = true;
              }
            }
            metaMemo.set(node, { skip: curSkip, inTitle: curTitle, inSidebar: curSidebar });
          }
        }
        return metaMemo.get(el) || { skip: false, inTitle: false, inSidebar: initInSidebar };
      };

      const seenInlineLeaves = new WeakSet();
      const tryAddInlineLeaf = (ch) => {
        if (!ch || seenInlineLeaves.has(ch)) return;
        const tag = ch.tagName;
        if (tag !== 'SPAN' && tag !== 'A') return;
        const cls = typeof ch.className === 'string' ? ch.className : '';
        if (cls.includes('egov-')) return;
        const meta = getMeta(ch);
        if (meta.skip || meta.inTitle) return;
        if (ch.firstElementChild && ch.querySelector(ext.BLOCK_SELECTOR)) return;
        seenInlineLeaves.add(ch);
        leafBlocks.push(ch);
        leafSidebarFlags.push(meta.inSidebar);
      };

      const collectDirectInlineLeaves = (parentEl) => {
        const children = parentEl.children;
        if (!children) return;
        for (let ci = 0; ci < children.length; ci++) {
          tryAddInlineLeaf(children[ci]);
        }
      };

      // 1. ブロック要素を1回のネイティブ querySelectorAll で取得し、葉ブロック収集と ItemSentence 昇格を同時実施
      const allBlocks = rootNode.querySelectorAll(ext.BLOCK_SELECTOR);
      for (let i = 0; i < allBlocks.length; i++) {
        const el = allBlocks[i];
        const cls = typeof el.className === 'string' ? el.className : '';
        if (cls.includes('ItemSentence') && el.matches && el.matches('._div_ItemSentence, .ItemSentence')) {
          maybePromoteItemTitle(el);
        }
        const next = allBlocks[i + 1];
        const isLeaf = !(next && el.firstElementChild && el.contains(next));
        if (isLeaf) {
          const meta = getMeta(el);
          if (!meta.skip && !meta.inTitle) {
            leafBlocks.push(el);
            leafSidebarFlags.push(meta.inSidebar);
          }
        } else if (el.firstElementChild) {
          // 非葉ブロック直下に置かれた独立 span/a（例: <div class="Article"><span class="ArticleTitle">）を取りこぼさない
          collectDirectInlineLeaves(el);
        }
      }

      // 2. itemTitles / paragraphNums を1回のクラス指定 querySelectorAll でまとめて収集
      const titleAndNumNodes = rootNode.querySelectorAll('.ItemTitle, ._div_ItemTitle, .itemtitle, .ParagraphNum, ._div_ParagraphNum, .paragraphtitle');
      for (let i = 0; i < titleAndNumNodes.length; i++) {
        const el = titleAndNumNodes[i];
        if (getMeta(el).skip) continue;
        const cls = typeof el.className === 'string' ? el.className : '';
        if ((cls.includes('ItemTitle') || cls.includes('itemtitle')) &&
            el.matches && el.matches('.ItemTitle, ._div_ItemTitle, .itemtitle')) {
          if (!seenItemTitles.has(el)) {
            seenItemTitles.add(el);
            itemTitles.push(el);
          }
        }
        if ((cls.includes('ParagraphNum') || cls.includes('paragraphtitle')) &&
            el.matches && el.matches('.ParagraphNum, ._div_ParagraphNum, .paragraphtitle')) {
          if (!/[条條]/.test(el.textContent)) {
            paragraphNums.push(el);
          }
        }
      }

      // rootNode 直下および <summary>/<section>/<article> 直下の独立 span/a も補完
      // （通常の法令本文でも <section class="Article"><span class="ArticleTitle"> 等を取りこぼさない）
      collectDirectInlineLeaves(rootNode);
      const extraInlines = rootNode.querySelectorAll('summary > span, summary > a, section > span, section > a, article > span, article > a');
      for (let i = 0; i < extraInlines.length; i++) {
        tryAddInlineLeaf(extraInlines[i]);
      }
    };

    const collectAllTargets = (c) => {
      const rootNode = c.nodeType === Node.TEXT_NODE ? c.parentElement : c;
      if (!rootNode) return;
      if (!targetContainer && !hasShadows && rootNode.querySelectorAll) {
        collectAllTargetsFast(rootNode);
        return;
      }
      if (rootNode.closest) {
        const ancItemSentence = rootNode.closest('._div_ItemSentence, .ItemSentence');
        if (ancItemSentence) maybePromoteItemTitle(ancItemSentence);
      }

      const initInTitle = (() => {
        if (!rootNode.closest) return false;
        const t = rootNode.closest('.ItemTitle, ._div_ItemTitle, .itemtitle, .ParagraphNum, ._div_ParagraphNum, .paragraphtitle');
        return Boolean(t && !(t.classList.contains('paragraphtitle') && /[条條]/.test(t.textContent)));
      })();
      const initInSidebar = Boolean(rootNode.closest && ext.SIDEBAR_SELECTOR && rootNode.closest(ext.SIDEBAR_SELECTOR));
      if (titlebar && (titlebar === rootNode || titlebar.contains(rootNode))) return;
      if (isExcludedSelfUI(rootNode)) return;

      const walk = (el, inTitle, inSidebar, isRoot) => {
        if (!el || el.nodeType !== 1) return false;
        if (titlebar && el === titlebar) return BLOCK_TAGS.has(el.tagName);
        const cls = typeof el.className === 'string' ? el.className : '';
        if (!isRoot && !isAllowedSelfUIElement(el, cls)) {
          return BLOCK_TAGS.has(el.tagName) || Boolean(el.firstElementChild && el.querySelector && el.querySelector(ext.BLOCK_SELECTOR));
        }

        const tag = el.tagName;
        if (cls.includes('ItemSentence') && el.matches && el.matches('._div_ItemSentence, .ItemSentence')) {
          maybePromoteItemTitle(el);
        }

        const nextSidebar = inSidebar || Boolean(ext.SIDEBAR_SELECTOR && (cls.includes('sidebar') || cls.includes('toc') || el.id === 'sidebar') && el.matches && el.matches(ext.SIDEBAR_SELECTOR));

        let nextTitle = inTitle;
        if (cls.includes('Title') || cls.includes('title') || cls.includes('Num') || cls.includes('num')) {
          if ((!isRoot || targetContainer === el) && el.matches && el.matches('.ItemTitle, ._div_ItemTitle, .itemtitle, .egov-ext-preview-item-title')) {
            if (!seenItemTitles.has(el)) {
              seenItemTitles.add(el);
              itemTitles.push(el);
            }
          }
          if (!nextTitle && el.matches && el.matches('.ItemTitle, ._div_ItemTitle, .itemtitle, .ParagraphNum, ._div_ParagraphNum, .paragraphtitle')) {
            if (!(el.classList.contains('paragraphtitle') && /[条條]/.test(el.textContent))) {
              nextTitle = true;
            }
          }
          if ((!isRoot || targetContainer === el) && el.matches && el.matches('.ParagraphNum, ._div_ParagraphNum, .paragraphtitle, .egov-ext-preview-paragraph-num')) {
            if (!/[条條]/.test(el.textContent)) {
              paragraphNums.push(el);
            }
          }
        }

        const isBlock = BLOCK_TAGS.has(tag);
        const isInlineCandidate = !isBlock && (tag === 'SPAN' || tag === 'A') && !cls.includes('egov-');
        const isCandidate = isBlock || isInlineCandidate;
        const canCollectHere = isCandidate && (!isRoot || (targetContainer && targetContainer === el));
        const savedLen = leafBlocks.length;

        let childHasBlock = false;
        const children = el.children;
        if (children) {
          for (let i = 0; i < children.length; i++) {
            if (walk(children[i], nextTitle, nextSidebar, false)) {
              childHasBlock = true;
            }
          }
        }
        if (hasShadows && el.shadowRoot) {
          const sChildren = el.shadowRoot.children;
          for (let i = 0; i < sChildren.length; i++) {
            if (walk(sChildren[i], nextTitle, nextSidebar, false)) {
              childHasBlock = true;
            }
          }
        }

        if (canCollectHere && !nextTitle && !childHasBlock) {
          // 自分が末端候補なら、内部の span/a 候補を重複登録しないよう取り消す
          leafBlocks.length = savedLen;
          leafSidebarFlags.length = savedLen;
          leafBlocks.push(el);
          leafSidebarFlags.push(nextSidebar);
        }

        return isBlock || childHasBlock;
      };

      walk(rootNode, initInTitle, initInSidebar, true);
    };

    // 本文の枠（最初の枠）から集めた分の件数。目次（サイドバー）の分は後ろに続くので、文書順に並ぶのは本文の分だけ
    let bodyLeafCount = 0;
    for (let ci = 0; ci < containers.length; ci++) {
      collectAllTargets(containers[ci]);
      if (ci === 0) bodyLeafCount = leafBlocks.length;
    }

    const leafSidebarMap = new WeakMap();
    for (let i = 0; i < leafBlocks.length; i++) {
      leafSidebarMap.set(leafBlocks[i], leafSidebarFlags[i]);
    }

    const SKIP_INLINE_TITLE_RE = /ItemTitle|_div_ItemTitle|itemtitle|ParagraphNum|_div_ParagraphNum|paragraphtitle/;

    const processLeaf = (block) => {
      const currentText = block.textContent;
      // 前回変換完了時とテキストが全く同じなら再走査をスキップ（動的更新時の高速化）
      if (block._egov_horizDone === currentText) {
        return;
      }
      // 変換トリガー文字（第/前/次/の）または数字を含まないブロックはテキストノード走査・退避ごとスキップする
      if (!HAS_CONVERT_TRIGGER_RE.test(currentText) || !HAS_NUM_REGEX.test(currentText)) {
        block._egov_horizDone = currentText;
        return;
      }

      let saved = false;
      let mutated = false;
      const isBlockInSidebar = leafSidebarMap.has(block)
        ? leafSidebarMap.get(block)
        : Boolean(block.closest && ext.SIDEBAR_SELECTOR && block.closest(ext.SIDEBAR_SELECTOR));

      const visitTextNodes = (node, inTitle) => {
        const children = node.childNodes;
        for (let i = 0; i < children.length; i++) {
          const ch = children[i];
          if (ch.nodeType === 3) {
            if (inTitle) continue;
            const oldVal = ch.nodeValue;
            if (!oldVal) continue;
            const newVal = convertLawTextToHorizontal(oldVal);
            if (oldVal !== newVal) {
              // 実際に文字列が変化する直前にのみ元のHTMLを退避する（未変更ブロックの innerHTML 退避を根絶）
              if (!saved && ext.saveOriginalHTML) {
                ext.saveOriginalHTML(block);
                saved = true;
              }
              // 目次（サイドバー）のテキストノードは、イベントリスナ破壊防止のためテキストのインプレース書き戻しで復元する
              if (isBlockInSidebar && ch._originalText === undefined) {
                ch._originalText = oldVal;
              }
              rememberOriginalText(ch);
              ch.nodeValue = newVal;
              mutated = true;
            }
          } else if (ch.nodeType === 1) {
            const cls = typeof ch.className === 'string' ? ch.className : '';
            const id = ch.id || '';
            if (ext.SELF_UI_SELECTOR && (cls.indexOf('egov-ext-') !== -1 || id.startsWith('egov-ext-')) &&
                ch.matches && ch.matches(ext.SELF_UI_SELECTOR)) {
              if (!(targetContainer && (targetContainer === ch || ch.contains(targetContainer)))) {
                continue;
              }
            }
            let nextInTitle = inTitle;
            if (!nextInTitle) {
              if (cls && SKIP_INLINE_TITLE_RE.test(cls) && ch.matches && ch.matches('.ItemTitle, ._div_ItemTitle, .itemtitle, .ParagraphNum, ._div_ParagraphNum, .paragraphtitle')) {
                if (!(ch.classList.contains('paragraphtitle') && /[条條]/.test(ch.textContent))) {
                  nextInTitle = true;
                }
              }
            }
            if (!nextInTitle) {
              visitTextNodes(ch, false);
            }
          }
        }
      };

      visitTextNodes(block, false);
      block._egov_horizDone = mutated ? block.textContent : currentText;
    };

    if (targetContainer) {
      leafBlocks.forEach(processLeaf);
    } else {
      // 本文は画面に出ているあたりから先に変換する（括弧・接続詞・定義語の範囲は変換後の文字で作りたいので、
      // 画面内はこちらが先に済むようにする）。目次は別の分割処理で頭から
      const bodyLeaves = containers.length > 1 ? leafBlocks.slice(0, bodyLeafCount) : leafBlocks;
      const sideLeaves = containers.length > 1 ? leafBlocks.slice(bodyLeafCount) : [];
      ext.runTaskInChunks('horizontal_leaf', bodyLeaves, processLeaf, 100, null, { viewportFirst: true });
      if (sideLeaves.length) {
        ext.runTaskInChunks('horizontal_side', sideLeaves, processLeaf, 100);
      } else {
        ext.cancelTask('horizontal_side');
      }
    }

    // 2. 号の見出しの変換（既収集の itemTitles を利用）

    const processItem = (el) => {
      const curText = el.textContent;
      const nextNode0 = el.nextSibling;
      const nextHasLeadingSpace = Boolean(nextNode0 && nextNode0.nodeType === Node.TEXT_NODE && /^[　 ]+/.test(nextNode0.nodeValue));
      if (el._egov_itemDone === curText && !nextHasLeadingSpace) return;

      let saved = false;
      let mutated = false;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null, false);
      const nodes = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (isExcludedSelfUI(node)) {
          continue;
        }
        nodes.push(node);
      }
      nodes.forEach(node => {
        const oldVal = node.nodeValue;
        const newVal = convertItemTitleToHorizontal(oldVal);
        if (oldVal !== newVal) {
          if (!saved && ext.saveOriginalHTML) {
            ext.saveOriginalHTML(el);
            saved = true;
          }
          rememberOriginalText(node);
          node.nodeValue = newVal;
          mutated = true;
        }
      });

      // 号番号要素の末尾と直後の兄弟ノード（または次要素）との境界空白を正規化
      // el の末尾に空白があるのに直後のテキストノード先頭にも空白がある場合、二重空白（(1)　　）を防止
      const nextNode = el.nextSibling;
      if (nextNode && nextNode.nodeType === Node.TEXT_NODE) {
        const updatedText = mutated ? el.textContent : curText;
        if (updatedText.endsWith('　') || updatedText.endsWith(' ')) {
          if (/^[　 ]+/.test(nextNode.nodeValue)) {
            if (ext.saveOriginalHTML && nextNode.parentNode) {
              ext.saveOriginalHTML(nextNode.parentNode);
            }
            rememberOriginalText(nextNode);
            nextNode.nodeValue = nextNode.nodeValue.replace(/^[　 ]+/, '');
          }
        }
        el._egov_itemDone = updatedText;
      } else {
        el._egov_itemDone = mutated ? el.textContent : curText;
      }
    };

    if (targetContainer) {
      itemTitles.forEach(processItem);
    } else {
      ext.runTaskInChunks('horizontal_item', itemTitles, processItem, 100);
    }

    // 3. 古い法令などの項番号見出しの変換（既収集の paragraphNums を利用）

    const processPara = (el) => {
      const curText = el.textContent;
      if (el._egov_paraDone === curText) return;

      let saved = false;
      let mutated = false;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null, false);
      const nodes = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (isExcludedSelfUI(node)) {
          continue;
        }
        nodes.push(node);
      }
      nodes.forEach(node => {
        const oldVal = node.nodeValue;
        const newVal = convertParagraphNumToHorizontal(oldVal);
        if (oldVal !== newVal) {
          if (!saved && ext.saveOriginalHTML) {
            ext.saveOriginalHTML(el);
            saved = true;
          }
          rememberOriginalText(node);
          node.nodeValue = newVal;
          mutated = true;
        }
      });
      el._egov_paraDone = mutated ? el.textContent : curText;
    };

    if (targetContainer) {
      paragraphNums.forEach(processPara);
    } else {
      ext.runTaskInChunks('horizontal_para', paragraphNums, processPara, 100);
    }
  };

  /**
   * 横書き表記変換を解除する関数。
   * 進行中タスクの停止と、サイドバーのテキストのインプレース復元を行う。
   * options.inPlace のときは本文の文字もその場で戻す（括弧・接続詞・定義語が Highlight で本文の DOM を変えないとき）。
   * 本文側の DOM の巻き戻しは content.js が3機能ぶんをまとめて1回だけ実行する。
   */
  ext.removeHorizontalConversion = function(options = {}) {
    ext.cancelTask('horizontal_leaf');
    ext.cancelTask('horizontal_side');
    ext.cancelTask('horizontal_item');
    ext.cancelTask('horizontal_para');

    // 本文の書き換えた文字を、その場で元に戻す（inPlace のとき。そうでなければ content.js が HTML ごと巻き戻す）
    const nodes = convertedTextNodes;
    convertedTextNodes = new Set();
    nodes.forEach(node => {
      if (options && options.inPlace && node.isConnected && node._egov_origText !== undefined) {
        node.nodeValue = node._egov_origText;
      }
      node._egov_origText = undefined;
      const parent = node.parentElement;
      if (parent) {
        // 次に算用数字化をオンにしたとき、変換済みとして飛ばさないようにする
        const block = parent.closest ? parent.closest('*') : parent;
        for (let el = block; el && el !== document.body; el = el.parentElement) {
          if (el._egov_horizDone !== undefined || el._egov_itemDone !== undefined || el._egov_paraDone !== undefined) {
            delete el._egov_horizDone;
            delete el._egov_itemDone;
            delete el._egov_paraDone;
          }
        }
      }
    });

    // 目次（サイドバー）のテキストノードをインプレースで元の表記に戻す（イベントリスナや目のアイコンの状態破壊を防ぐ）
    const sidebar = ext.deepQuerySelectorAll(document.body, ext.SIDEBAR_SELECTOR)[0];
    if (sidebar) {
      const walker = document.createTreeWalker(sidebar, NodeFilter.SHOW_TEXT, null, false);
      const nodes = [];
      while (walker.nextNode()) {
        nodes.push(walker.currentNode);
      }
      nodes.forEach(node => {
        if (node._originalText !== undefined) {
          node.textContent = node._originalText;
          node._originalText = undefined;
        }
      });
    }
  };

  ext.convertItemTitleToHorizontal = convertItemTitleToHorizontal;
  ext.convertParagraphNumToHorizontal = convertParagraphNumToHorizontal;
  ext.convertLawTextToHorizontal = convertLawTextToHorizontal;

})(window.egovExt);
