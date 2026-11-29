/**
 * scrollspy.js
 * 
 * 目次ハイライト（ScrollSpy）のロジックを管理するモジュール。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  /**
   * 目次ハイライト監視用Observerの格納先
   * @type {IntersectionObserver|null}
   */
  ext.scrollSpyObserver = null;

  /**
   * 目次ハイライト監視用rAFのID
   * @type {number|null}
   */
  ext.scrollSpyRafId = null;

  /** 目次自動スクロールのデバウンス用タイマーID */
  let tocScrollTimer = null;
  /** 本文スクロール静止後にアクティブ項目を選び直すためのタイマーID */
  let spySettleTimer = null;
  /** スクロール静止待ちのために監視中のスクロール対象とリスナー */
  let scrollDeferTarget = null;
  let scrollDeferListener = null;
  /** 現在監視中のコンテナ・目次キャッシュ（同一構造時の無駄な再構築を防止） */
  let observedMainContent = null;
  let observedSidebar = null;
  let observedTocCount = -1;
  let observedFirstLink = null;
  let observedLastLink = null;
  let observedMissingCount = 0;
  let observedFirstTracked = null;
  let observedLastTracked = null;
  /** 前回ハイライトしていた目次リンクと親要素（全DOM querySelectorAll を廃止して O(1) 切替） */
  let prevActiveLink = null;
  let prevActiveParent = null;

  /**
   * ScrollSpy の監視・タイマー・キャッシュ状態を安全に解除する関数
   */
  ext.teardownScrollSpy = function() {
    if (ext.scrollSpyObserver) {
      ext.scrollSpyObserver.disconnect();
      ext.scrollSpyObserver = null;
    }
    if (ext.scrollSpyRafId) {
      (typeof cancelAnimationFrame !== 'undefined' ? cancelAnimationFrame : clearTimeout)(ext.scrollSpyRafId);
      ext.scrollSpyRafId = null;
    }
    if (tocScrollTimer !== null) {
      clearTimeout(tocScrollTimer);
      tocScrollTimer = null;
    }
    if (spySettleTimer !== null) {
      clearTimeout(spySettleTimer);
      spySettleTimer = null;
    }
    if (scrollDeferTarget && scrollDeferListener) {
      scrollDeferTarget.removeEventListener('scroll', scrollDeferListener, true);
      scrollDeferTarget = null;
      scrollDeferListener = null;
    }
    if (prevActiveLink) {
      prevActiveLink.classList.remove('active-spy');
      prevActiveLink = null;
    }
    if (prevActiveParent) {
      prevActiveParent.classList.remove('active-spy-parent');
      prevActiveParent = null;
    }
    observedMainContent = null;
    observedSidebar = null;
    observedTocCount = -1;
    observedFirstLink = null;
    observedLastLink = null;
    observedMissingCount = 0;
    observedFirstTracked = null;
    observedLastTracked = null;
  };

  /**
   * ScrollSpyのセットアップを行う関数。
   * 本文のスクロール位置に応じて、目次（サイドバー）の対応要素を自動ハイライトおよび追従スクロールさせます。
   */
  ext.setupScrollSpy = function() {
    // 条文の本文エリアと目次エリアを取得
    const mainContent = document.querySelector('.main-content, .provisiontext') || ext.deepQuerySelectorAll(document.body, '.main-content, .provisiontext')[0];
    const sidebar = ext.deepQuerySelectorAll(document.body, ext.SIDEBAR_SELECTOR)[0];
    if (!mainContent || !sidebar) {
      ext.teardownScrollSpy();
      return;
    }

    // すでに同一の本文・目次構造を過不足なく監視中であれば、数千要素の Observer 再構築を丸ごとスキップする
    // （未解決の目次先が残っていた場合や監視対象が差し替わった場合はスキップせず再構築する）
    if (ext.scrollSpyObserver && observedMainContent === mainContent && observedSidebar === sidebar &&
        mainContent.isConnected && sidebar.isConnected &&
        observedMissingCount === 0 &&
        (!observedFirstTracked || observedFirstTracked.isConnected) &&
        (!observedLastTracked || observedLastTracked.isConnected)) {
      const currentAnchors = !ext.hasShadowRoots
        ? sidebar.getElementsByTagName('a')
        : ext.deepQuerySelectorAll(sidebar, 'a');
      if (currentAnchors.length === observedTocCount &&
          (observedTocCount === 0 || (currentAnchors[0] === observedFirstLink && currentAnchors[observedTocCount - 1] === observedLastLink))) {
        return;
      }
    }

    // すでに監視中なら一旦解除する（二重登録防止）
    ext.teardownScrollSpy();

    // 目次の中にあるリンクを全て取得して、目印（id）ごとに整理する
    const allSidebarAnchors = !ext.hasShadowRoots
      ? sidebar.getElementsByTagName('a')
      : ext.deepQuerySelectorAll(sidebar, 'a');
    const tocMap = new Map();
    for (let i = 0; i < allSidebarAnchors.length; i++) {
      const link = allSidebarAnchors[i];
      const href = link.getAttribute('href');
      if (href && href.startsWith('#')) {
        tocMap.set(href.substring(1), link);
      }
    }

    if (tocMap.size === 0) return;

    observedMainContent = mainContent;
    observedSidebar = sidebar;
    observedTocCount = allSidebarAnchors.length;
    observedFirstLink = allSidebarAnchors[0] || null;
    observedLastLink = allSidebarAnchors[allSidebarAnchors.length - 1] || null;

    // 以前のハイライトが残っていればサイドバー内だけから取り除く
    sidebar.querySelectorAll('.active-spy').forEach(el => el.classList.remove('active-spy'));
    sidebar.querySelectorAll('.active-spy-parent').forEach(el => el.classList.remove('active-spy-parent'));

    // 目次再生成による再登録時、マウスが目次上にある場合は自動スクロールをサスペンドする
    if (sidebar.matches(':hover')) {
      ext.isTOCInteracting = true;
      if (ext.tocInteractionTimeout) clearTimeout(ext.tocInteractionTimeout);
    }

    // ユーザーが目次を操作中かどうかを判定するロジック（リスナーの重複登録を防ぐため、1回だけ登録する）
    if (!sidebar.dataset.scrollSpyEventsAdded) {
      const suspendAutoScroll = () => {
        ext.isTOCInteracting = true;
        if (ext.tocInteractionTimeout) clearTimeout(ext.tocInteractionTimeout);
      };
      
      const resumeAutoScroll = () => {
        if (ext.tocInteractionTimeout) clearTimeout(ext.tocInteractionTimeout);
        ext.tocInteractionTimeout = setTimeout(() => {
          ext.isTOCInteracting = false;
        }, 2000);
      };

      sidebar.addEventListener('mouseenter', suspendAutoScroll);
      sidebar.addEventListener('mouseleave', resumeAutoScroll);
      
      // マウスホイールやタッチでのスクロール操作時も一時停止し、2秒後に再開する
      sidebar.addEventListener('wheel', () => {
        suspendAutoScroll();
        resumeAutoScroll();
      }, { passive: true });
      sidebar.addEventListener('touchmove', () => {
        suspendAutoScroll();
        resumeAutoScroll();
      }, { passive: true });
      
      sidebar.dataset.scrollSpyEventsAdded = 'true';
    }

    // 画面に入っている要素を管理するセット
    const activeElements = new Set();
    let currentSpyId = null;

    const raf = typeof requestAnimationFrame !== 'undefined'
      ? requestAnimationFrame
      : (fn) => setTimeout(fn, 0);

    /**
     * 目次リンクが、実際に目次として見えている範囲に収まっているかを調べる。
     * e-Gov の目次は aside#sidebar そのものではなく、その中の #paneholder-toc（改正履歴欄の下）でスクロールする。
     * aside の枠だけで判定すると、改正履歴欄の裏に隠れた位置（目次枠の上側）を「見えている」と誤判定し、
     * 本文を上へスクロールしたときに目次が追従しなくなるため、リンクから aside までの
     * はみ出しを切り取る祖先（overflow が visible 以外）すべての枠と画面の枠を重ねて判定する。
     * スクロール静止後に1回だけ呼ばれるので、数段の getComputedStyle は負荷にならない。
     * @param {Element} link
     * @returns {boolean}
     */
    const isLinkVisibleInToc = (link) => {
      if (!link.getBoundingClientRect) return false;
      const linkRect = link.getBoundingClientRect();
      if (linkRect.height <= 0 && linkRect.width <= 0) return true; // 目次が非表示（狭い画面等）なら何もしない
      let top = 0;
      let bottom = window.innerHeight || Infinity;
      let node = link.parentElement || (link.parentNode && link.parentNode.host) || null;
      while (node && node.nodeType === 1) {
        const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(node) : null;
        if (cs && (cs.overflowY !== 'visible' || cs.overflowX !== 'visible')) {
          const r = node.getBoundingClientRect();
          if (r.height > 0) {
            if (r.top > top) top = r.top;
            if (r.bottom < bottom) bottom = r.bottom;
          }
        }
        if (node === sidebar) break;
        node = node.parentElement || (node.parentNode && node.parentNode.host) || null;
      }
      if (bottom - top <= 0) return true;
      // 目次枠より背の高いリンクは、上端が見えていれば十分とする（nearest で行ったり来たりしないように）
      if (linkRect.height >= bottom - top) return linkRect.top >= top - 1 && linkRect.top < bottom;
      return linkRect.top >= top - 1 && linkRect.bottom <= bottom + 1;
    };

    // 本文スクロール中は目次の scrollIntoView 発火を先送りし、スクロール静止後にまとめて追従させる。
    // （スクロール中に scrollIntoView を呼ぶと、content-visibility: auto 適用中の巨大法令全体へ
    //   1回70ms超の同期レイアウト再計算が波及するため）
    const scheduleTocAutoScroll = (activeLink) => {
      if (ext.isTOCInteracting || !activeLink) return;
      if (tocScrollTimer !== null) clearTimeout(tocScrollTimer);
      tocScrollTimer = setTimeout(() => {
        tocScrollTimer = null;
        if (ext.isTOCInteracting || prevActiveLink !== activeLink || !activeLink.isConnected) return;
        if (isLinkVisibleInToc(activeLink)) return;
        activeLink.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 180);
    };

    // capture: true で document に1回だけパッシブ登録することで、
    // section#revision 等の内側スクロール枠の scroll も getLawScrollContainer()（同期レイアウト）なしで確実に捕捉する
    scrollDeferTarget = document;
    scrollDeferListener = (e) => {
      const target = e && e.target;
      if (target && target.nodeType === 1 && (target === sidebar || (sidebar.contains && sidebar.contains(target)))) {
        return;
      }
      // 帯の出入りが起きない小さな移動（隣の条へのジャンプ等）でも、スクロール静止後に選び直す
      if (spySettleTimer !== null) clearTimeout(spySettleTimer);
      spySettleTimer = setTimeout(() => {
        spySettleTimer = null;
        if (activeElements.size > 1 && !ext.scrollSpyRafId) {
          ext.scrollSpyRafId = raf(updateActiveSpy);
        }
      }, 150);
      if (tocScrollTimer === null || !prevActiveLink) return;
      scheduleTocAutoScroll(prevActiveLink);
    };
    document.addEventListener('scroll', scrollDeferListener, { capture: true, passive: true });

    /**
     * ID名から目次要素の階層レベル（深さ優先度）を取得する内部関数
     * @param {string} id - HTML要素のID
     * @returns {number} 優先度レベル数値（高いほど優先）
     */
    const getLevel = (id) => {
      if (id.includes('At_')) return 5;
      if (id.includes('Ss_')) return 4;
      if (id.includes('Se_')) return 3;
      if (id.includes('Ch_')) return 2;
      if (id.includes('Pa_')) return 1;
      return 0;
    };

    /** 本文のスクロール枠（初回に1度だけ求めて使い回す） */
    let readingScroller = null;

    /**
     * 「いま読んでいる位置」の目安線（画面上端からの px）を返す。
     * 条文へ移動したとき条はスクロール枠の上端から --egov-header-offset の位置に置かれるので、その少し下とする。
     * @returns {number}
     */
    const getReadingLine = () => {
      if (!readingScroller || !readingScroller.isConnected) {
        readingScroller = ext.getLawScrollContainer ? ext.getLawScrollContainer() : null;
      }
      let base = 0;
      const isDoc = !readingScroller || readingScroller === document.scrollingElement ||
        readingScroller === document.documentElement || readingScroller === document.body;
      if (!isDoc && readingScroller.getBoundingClientRect) {
        base = Math.max(0, readingScroller.getBoundingClientRect().top);
      }
      const offsetStr = document.documentElement && document.documentElement.style
        ? document.documentElement.style.getPropertyValue('--egov-header-offset')
        : '';
      const offset = parseFloat(offsetStr);
      return base + (isFinite(offset) ? offset : 12) + 24;
    };

    /**
     * 最適な目次項目を判定し、ハイライトと自動スクロールを適用する内部関数
     * requestAnimationFrame でバッチ化され、同一フレーム内の連続呼び出しを合流する
     */
    const updateActiveSpy = () => {
      ext.scrollSpyRafId = null;
      if (!ext.settings.global || !ext.settings.scrollspy || activeElements.size === 0) return;

      // 1. 最深階層レベルだけを先に選別する（DOM読み取り・強制レイアウトなし）。
      //    最高レベルの候補が1件だけなら getBoundingClientRect() を一度も呼ばずに確定できる。
      let bestLevel = -1;
      const bestCandidates = [];

      activeElements.forEach(el => {
        const id = el.id || el.name;
        if (!id || !tocMap.has(id)) return;
        const level = getLevel(id);
        if (level > bestLevel) {
          bestLevel = level;
          bestCandidates.length = 0;
          bestCandidates.push(el);
        } else if (level === bestLevel) {
          bestCandidates.push(el);
        }
      });

      if (bestCandidates.length === 0) return;

      let bestTarget = bestCandidates[0];
      if (bestCandidates.length > 1) {
        // 同階層の複数要素が同時にビューポート帯域にある場合のみ Rect を比較する。
        // 「帯の中で一番大きく見えている要素」で選ぶと、短い条へジャンプしたときに
        // すぐ下の長い条（例: 第230条へ飛んだのに第230条の2）が光ってしまうため、
        // 読んでいる位置の目安線（ジャンプ時に条が置かれる位置の少し下）を最後に越えた要素を選ぶ。
        const readingLine = getReadingLine();
        let above = null;
        let aboveTop = -Infinity;
        let topmost = null;
        let topmostTop = Infinity;

        for (let i = 0; i < bestCandidates.length; i++) {
          const el = bestCandidates[i];
          const top = el.getBoundingClientRect().top;
          if (top <= readingLine && top > aboveTop) {
            above = el;
            aboveTop = top;
          }
          if (top < topmostTop) {
            topmost = el;
            topmostTop = top;
          }
        }
        bestTarget = above || topmost || bestTarget;
      }

      const id = bestTarget.id || bestTarget.name;
      // 前回のターゲットと同一の場合はDOM書き換えも自動スクロールもスキップ（Layout Thrashing防止）
      if (id === currentSpyId) return;
      currentSpyId = id;

      // 2. 書き込みフェーズ: 前回要素のキャッシュ参照を使って O(1) でクラスを付け替える
      if (prevActiveLink) {
        prevActiveLink.classList.remove('active-spy');
        prevActiveLink = null;
      }
      if (prevActiveParent) {
        prevActiveParent.classList.remove('active-spy-parent');
        prevActiveParent = null;
      }

      const activeLink = tocMap.get(id);
      if (activeLink) {
        activeLink.classList.add('active-spy');
        prevActiveLink = activeLink;
        const parent = ext.deepClosest(activeLink, '.tocitem');
        if (parent) {
          parent.classList.add('active-spy-parent');
          prevActiveParent = parent;
        }

        // 本文スクロール静止後に目次を追従させる（スクロール中の同期レイアウト波及を根絶）
        scheduleTocAutoScroll(activeLink);
      }
    };

    // IntersectionObserverで監視
    ext.scrollSpyObserver = new IntersectionObserver((entries) => {
      if (!ext.settings.global || !ext.settings.scrollspy) return;
      
      let changed = false;
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          activeElements.add(entry.target);
          changed = true;
        } else {
          activeElements.delete(entry.target);
          changed = true;
        }
      });
      
      if (!changed || activeElements.size === 0) return;

      // requestAnimationFrame で描画フレームごとに1回のみ実行（スクロール時の同期レイアウトを完全抑止）
      if (!ext.scrollSpyRafId) {
        ext.scrollSpyRafId = raf(updateActiveSpy);
      }
    }, {
      rootMargin: "-10% 0px -50% 0px"
    });

    const elementsToTrack = [];
    const missingIds = [];
    tocMap.forEach((_, id) => {
      const byId = document.getElementById(id);
      if (byId && mainContent.contains(byId)) {
        elementsToTrack.push(byId);
      } else {
        missingIds.push(id);
      }
    });
    if (missingIds.length > 0) {
      const missingSet = new Set(missingIds);
      const selector = ext.hasShadowRoots ? '[id], a[name]' : 'a[name]';
      const fallbackNodes = ext.hasShadowRoots
        ? ext.deepQuerySelectorAll(mainContent, selector)
        : mainContent.querySelectorAll(selector);
      for (let i = 0; i < fallbackNodes.length; i++) {
        const el = fallbackNodes[i];
        const fid = el.id || el.getAttribute('name') || el.name;
        if (fid && missingSet.has(fid)) {
          elementsToTrack.push(el);
          missingSet.delete(fid);
          if (missingSet.size === 0) break;
        }
      }
    }
    observedMissingCount = Math.max(0, tocMap.size - elementsToTrack.length);
    observedFirstTracked = elementsToTrack[0] || null;
    observedLastTracked = elementsToTrack[elementsToTrack.length - 1] || null;
    elementsToTrack.forEach(el => ext.scrollSpyObserver.observe(el));
  };

})(window.egovExt);
