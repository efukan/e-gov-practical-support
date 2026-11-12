/**
 * horizontal.js
 * 
 * 横書き表記変換（漢数字→アラビア数字）のロジックを管理するモジュール。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  // 正規表現を定数化
  const HAS_NUM_REGEX = /[一二三四五六七八九十百千万億兆〇0-9０-９]/;
  const ERA_LAW_NUM_REGEX = /((?:昭和|平成|令和|明治|大正)[一二三四五六七八九十百千万億兆〇]+年)?(法律|政令|閣令|省令|府令|命令|規則|告示)第([一二三四五六七八九十百千万億兆〇]+)号/g;
  const REFER_CLAUSE_REGEX = /第([一二三四五六七八九十百千万億兆〇]+)(条|條|項|号|章|節|款|目|編|表|別表)/g;
  const REFER_CLAUSE_HALF_NUM_REGEX = /第([0-9]+)(条|條|項|号|章|節|款|目|編|表|別表)/g;
  const SPECIAL_TABLE_STYLE_REGEX = /((?:別表|様式)第)([一二三四五六七八九十百千万億兆〇]+)/g;
  const SUB_BRANCH_NUM_KANJI_REGEX = /([条條項号章節款目編表別表様式０-９])の([一二三四五六七八九十百千万億兆〇]+)/g;
  const SUB_BRANCH_NUM_HALF_REGEX = /([条條項号章節款目編表別表様式０-９])の([0-9]+)/g;
  const ITEM_TITLE_PATTERN = /^[一二三四五六七八九十百]+(の[一二三四五六七八九十百]+)*$/;
  const ITEM_TITLE_ARABIC_PATTERN = /^\([0-9]+\)/;

  /**
   * 法令本文のテキスト内の引用条文や法令番号を全角算用数字に変換する関数
   * @param {string} text - 変換元のテキスト
   * @returns {string} 変換後のテキスト
   */
  function convertLawTextToHorizontal(text) {
    if (!text) return '';

    // 1. 法令番号 (年号 + 法律等種類 + 第何号) の変換 (例: 令和五年法律第百二号 ➔ 令和５年法律第１０２号)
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

    // 2. 引用条項 (第何条、第何項、第何号、第何章、第何節、第何款、第何目、第何編、第何表) の変換
    text = text.replace(REFER_CLAUSE_REGEX, function(match, kanji, suffix) {
      if (/^〇+$/.test(kanji)) return match;
      return '第' + ext.kanjiToFullWidthArabic(kanji) + suffix;
    });

    // 2b. 引用条項の半角数字を全角数字に変換 (例: 第1章 ➔ 第１章)
    text = text.replace(REFER_CLAUSE_HALF_NUM_REGEX, function(match, numStr, suffix) {
      return '第' + ext.toFullWidthArabic(numStr) + suffix;
    });

    // 2c. 「前〇条」「前〇項」「前〇号」および「次〇条」「次〇項」「次〇号」の変換 (例: 前二条 ➔ 前２条、次三条 ➔ 次３条)
    text = text.replace(/([前次])([一二三四五六七八九十百]+)(条|條|項|号)/g, function(match, prefix, kanji, suffix) {
      return prefix + ext.kanjiToFullWidthArabic(kanji) + suffix;
    });

    // 3. 別表第〇、様式第〇 の変換 (例: 別表第一 ➔ 別表第１)
    text = text.replace(SPECIAL_TABLE_STYLE_REGEX, function(match, prefix, kanji) {
      if (/^〇+$/.test(kanji)) return match;
      return prefix + ext.kanjiToFullWidthArabic(kanji);
    });

    // 4. 枝番の変換 (例: 条の二, 項の三, ２の四, ７７条の３５の七 ➔ 条の２, 項の三, ２の四, ７７条の３５の７)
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
   * 横書き表記変換（全角算用数字＆半角かっこ号見出し）をDOMに適用する関数（非同期チャンク分割版）
   * @param {HTMLElement|null} [targetContainer=null] - 適用対象のDOMコンテナ
   */
  ext.applyHorizontalConversion = function(targetContainer = null) {
    // 呼び出し側でも設定を確認しているが、ここでも一度だけ判定して以降の分岐をなくす
    if (!ext.settings.global || !ext.settings.horizontal) return;

    if (!targetContainer) {
      ext.cancelTask('horizontal_leaf');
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

    const isAllowedSelfUIElement = (el) => {
      if (!ext.SELF_UI_SELECTOR || !el || !el.matches || !el.matches(ext.SELF_UI_SELECTOR)) return true;
      return Boolean(targetContainer && (targetContainer === el || el.contains(targetContainer)));
    };

    const leafBlocks = [];
    const leafSidebarFlags = [];
    const itemTitles = [];
    const paragraphNums = [];
    const seenItemSentences = new Set();
    const seenItemTitles = new Set();
    const hasShadows = Boolean(ext.hasShadowRoots && ext.hasShadowRoots());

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

    // 1回のトップダウン＋ボトムアップ走査で leafBlocks / itemTitles / paragraphNums を同時収集する
    const collectAllTargets = (c) => {
      const rootNode = c.nodeType === Node.TEXT_NODE ? c.parentElement : c;
      if (!rootNode) return;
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
        if (!isRoot && !isAllowedSelfUIElement(el)) {
          return BLOCK_TAGS.has(el.tagName) || Boolean(el.firstElementChild && el.querySelector && el.querySelector(ext.BLOCK_SELECTOR));
        }

        const cls = typeof el.className === 'string' ? el.className : '';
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

    for (let ci = 0; ci < containers.length; ci++) {
      collectAllTargets(containers[ci]);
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
      // 数字を含まないブロックは変換対象が無いのでテキストノード走査ごとスキップする
      if (!HAS_NUM_REGEX.test(currentText)) {
        block._egov_horizDone = currentText;
        return;
      }

      if (ext.saveOriginalHTML) {
        ext.saveOriginalHTML(block);
      }

      const isBlockInSidebar = leafSidebarMap.has(block)
        ? leafSidebarMap.get(block)
        : Boolean(block.closest && ext.SIDEBAR_SELECTOR && block.closest(ext.SIDEBAR_SELECTOR));

      const visitTextNodes = (node, inTitle) => {
        const children = node.childNodes;
        for (let i = 0; i < children.length; i++) {
          const ch = children[i];
          if (ch.nodeType === 3) {
            if (inTitle) continue;
            // 目次（サイドバー）のテキストノードは、イベントリスナ破壊防止のためテキストのインプレース書き戻しで復元する
            if (isBlockInSidebar && ch._originalText === undefined) {
              ch._originalText = ch.textContent;
            }
            const newVal = convertLawTextToHorizontal(ch.textContent);
            if (ch.textContent !== newVal) {
              ch.textContent = newVal;
            }
          } else if (ch.nodeType === 1) {
            if (ext.SELF_UI_SELECTOR && ch.matches && ch.matches(ext.SELF_UI_SELECTOR)) {
              if (!(targetContainer && (targetContainer === ch || ch.contains(targetContainer)))) {
                continue;
              }
            }
            let nextInTitle = inTitle;
            if (!nextInTitle) {
              const cls = typeof ch.className === 'string' ? ch.className : '';
              if (SKIP_INLINE_TITLE_RE.test(cls) && ch.matches && ch.matches('.ItemTitle, ._div_ItemTitle, .itemtitle, .ParagraphNum, ._div_ParagraphNum, .paragraphtitle')) {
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
      block._egov_horizDone = block.textContent;
    };

    if (targetContainer) {
      leafBlocks.forEach(processLeaf);
    } else {
      ext.runTaskInChunks('horizontal_leaf', leafBlocks, processLeaf, 100);
    }

    // 2. 号の見出しの変換（既収集の itemTitles を利用）

    const processItem = (el) => {
      if (ext.saveOriginalHTML) {
        ext.saveOriginalHTML(el);
      }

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
        const newVal = convertItemTitleToHorizontal(node.textContent);
        if (node.textContent !== newVal) {
          node.textContent = newVal;
        }
      });

      // 号番号要素の末尾と直後の兄弟ノード（または次要素）との境界空白を正規化
      // el の末尾に空白があるのに直後のテキストノード先頭にも空白がある場合、二重空白（(1)　　）を防止
      const nextNode = el.nextSibling;
      if (nextNode && nextNode.nodeType === Node.TEXT_NODE) {
        if (el.textContent.endsWith('　') || el.textContent.endsWith(' ')) {
          if (/^[　 ]+/.test(nextNode.nodeValue)) {
            if (ext.saveOriginalHTML && nextNode.parentNode) {
              ext.saveOriginalHTML(nextNode.parentNode);
            }
            nextNode.nodeValue = nextNode.nodeValue.replace(/^[　 ]+/, '');
          }
        }
      }
    };

    if (targetContainer) {
      itemTitles.forEach(processItem);
    } else {
      ext.runTaskInChunks('horizontal_item', itemTitles, processItem, 100);
    }

    // 3. 古い法令などの項番号見出しの変換（既収集の paragraphNums を利用）

    const processPara = (el) => {
      if (ext.saveOriginalHTML) {
        ext.saveOriginalHTML(el);
      }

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
        const newVal = convertParagraphNumToHorizontal(node.textContent);
        if (node.textContent !== newVal) {
          node.textContent = newVal;
        }
      });
    };

    if (targetContainer) {
      paragraphNums.forEach(processPara);
    } else {
      ext.runTaskInChunks('horizontal_para', paragraphNums, processPara, 100);
    }
  };

  /**
   * 横書き表記変換を解除する関数。
   * 進行中タスクの停止と、サイドバーのテキストのインプレース復元のみを行う。
   * 本文側の DOM の巻き戻しは content.js が3機能ぶんをまとめて1回だけ実行する。
   */
  ext.removeHorizontalConversion = function() {
    ext.cancelTask('horizontal_leaf');
    ext.cancelTask('horizontal_item');
    ext.cancelTask('horizontal_para');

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
