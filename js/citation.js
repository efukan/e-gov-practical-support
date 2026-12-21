/**
 * citation.js
 * 
 * e-Gov法令検索の各条文に対して、他法令からの被引用情報を表示するモジュール。
 * ページ読み込み時に一括でe-Gov内部APIから被引用データを取得・キャッシュし、
 * 被引用データが存在する条文のタイトル横にのみ「被引用」ボタンを挿入します。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  /**
   * 被引用データのキャッシュ用Map (キー: objectId (例: Mp-At_4), 値: inyo_list 配列)
   * @type {Map<string, Array>}
   */
  ext.citationMap = new Map();

  /**
   * 条文要素を指すセレクタ（大文字・小文字やアンダースコア表記のブレを網羅）
   * @type {string}
   */
  const ARTICLE_SELECTOR = '.Article, ._div_Article, .article, ._div_article, article';

  /**
   * 被引用表示ポップアップのツールチップインスタンス（js/tooltip.js の createTooltip の戻り値）
   * @type {Object|null}
   */
  ext.citationTooltip = null;

  /**
   * 引用元条文のフライアウトプレビュー用ツールチップインスタンス
   * @type {Object|null}
   */
  ext.citationPreviewTooltip = null;

  /**
   * 法令の版の一覧のキャッシュ用Map (キー: lawId, 値: SelectLawRevisionData の版の配列)。
   * どの版を使うかは表示中の URL から選ぶので、版を切り替えても問い合わせ直さない
   * @type {Map<string, Array<Object>>}
   */
  ext.citationRevisionCache = new Map();

  /**
   * 引用元条文プレビューDOMのキャッシュ用Map (キー: `${lawId}:${objectId}`, 値: HTMLElement)
   * @type {Map<string, HTMLElement>}
   */
  ext.citationPreviewCache = new Map();

  /**
   * 法令XMLドキュメントのキャッシュ用Map (キー: `${lawId}:${asof}`, 値: Document)
   * @type {Map<string, Document>}
   */
  ext.citationXmlCache = new Map();

  /**
   * 法令 XML の控えの上限（件）。1件が数 MB〜十数 MB の文字から作った Document なので、ページにいる間ためこまない
   */
  ext.CITATION_XML_CACHE_MAX = 3;

  /**
   * 法令 XML の取得中 Promise（キー: citationXmlCache と同じ `${lawId}:${asof}`）
   * @type {Map<string, Promise<Document|null>>}
   */
  const xmlInFlight = new Map();

  /**
   * e-Gov への問い合わせの時間切れ（ms）。返事が止まると「読み込み中」のまま残り、取得中の印にも後のホバーが
   * 相乗りし続けて、ページを読み直すまで取り直せなかった。時間切れでも自分からは取り直さない（取り直すのは、
   * プレビューならマウスを乗せ直したとき、被引用の一覧なら FAILURE_RETRY_MS が過ぎた後に本文が描き足されたとき）。
   * テストで短くできるよう ext に置く
   */
  ext.CITATION_FETCH_TIMEOUT_MS = 15000;
  /** 法令全体の XML（数 MB〜十数 MB）を取るときの時間切れ（ms） */
  ext.CITATION_XML_FETCH_TIMEOUT_MS = 45000;
  /**
   * 版の一覧・被引用データの取得に失敗したとき、取り直さずに待つ時間（ms）。本文が描き足されるたびに
   * enableCitations が呼ばれるので、覚えておかないと失敗している間は問い合わせ直し続ける
   */
  ext.CITATION_FAILURE_RETRY_MS = 120000;

  /**
   * fetch に時間切れを付けて呼び、返事の本文まで読む。時間切れのときは name が 'TimeoutError' のエラーを投げる
   * （fetch を止められない環境でも、待つのはここで打ち切る）
   * @param {string} url
   * @param {Object} options - fetch の options
   * @param {number} timeoutMs
   * @param {(res: Response) => Promise<*>} readBody - res.ok のときだけ呼ぶ
   * @returns {Promise<{res: Response, body: *}>}
   */
  function fetchWithTimeout(url, options, timeoutMs, readBody) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('e-Gov からの返事が時間内に来ませんでした。もう一度マウスを乗せると取り直します');
        err.name = 'TimeoutError';
        reject(err);
        if (controller) controller.abort();
      }, timeoutMs);
    });
    const work = (async () => {
      const res = await fetch(url, controller ? Object.assign({}, options, { signal: controller.signal }) : options);
      const body = res.ok && readBody ? await readBody(res) : null;
      return { res, body };
    })();
    work.catch(() => {}); // 時間切れの後に止めた分の失敗は拾わない
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  }

  /** @param {*} e @returns {boolean} 時間切れのエラーか */
  function isTimeoutError(e) {
    return !!e && e.name === 'TimeoutError';
  }

  /**
   * 取得に失敗した時刻（キー: 版の一覧は `rev:${lawId}`、被引用データは `inyo:${lawId}:${ObjectId}`）。
   * 法令を替えたり機能をオフにしたりしても消さない（時間で切れる）
   * @type {Map<string, number>}
   */
  const failedAt = new Map();

  /** @param {string} key @returns {boolean} 失敗してから間もないので取り直さないか */
  function recentlyFailed(key) {
    const t = failedAt.get(key);
    if (t === undefined) return false;
    if (Date.now() - t < ext.CITATION_FAILURE_RETRY_MS) return true;
    failedAt.delete(key);
    return false;
  }

  /**
   * 現在表示中の法令ID (URLから取得)
   * @type {string|null}
   */
  let currentLawId = null;

  /**
   * 現在表示中の版の印（versionKey()。現行版なら ''）。版が替わったら被引用の控えを取り直す
   * @type {string}
   */
  let currentVersionKey = '';

  /**
   * 被引用機能の無効化・法令切替を識別する世代トークン
   * （古い非同期フェッチ/プリフェッチがキャッシュや状態を汚染するのを防止）
   * @type {number}
   */
  let citationGeneration = 0;

  /**
   * プレビューキャッシュの無効化世代（キャッシュクリア時にインクリメント）
   * @type {number}
   */
  let previewCacheGeneration = 0;

  /**
   * 現在の法令IDに対してすでに被引用API取得を実行済みの条文 ObjectId セット。
   * e-Gov が段階的に条文DOMを描画した場合でも、後から追加された条文のみ差分取得できるようにする。
   * @type {Set<string>}
   */
  const fetchedObjectIds = new Set();

  /**
   * 取得中の条文 ObjectId セット（本文の描き直しで enableCitations が続けて呼ばれても、同じ条文を二重に取りに行かない）
   * @type {Set<string>}
   */
  const pendingObjectIds = new Set();

  /**
   * 法令ごとのリビジョン情報の取得中 Promise（キー: lawId）。
   * e-Gov の内部APIは大きな法令ほど応答が遅い（地方税法で 4 秒前後）ため、本文の描画を待たずに先に取りに行き、
   * 条文が描かれたらすぐ被引用の取得へ進めるようにする。
   * @type {Map<string, Promise<{lawDataId: string, subRevision: *}|null>>}
   */
  const revisionInFlight = new Map();

  /**
   * 被引用データを1回の問い合わせで取る条文の数。条文が多い法令は分けて並行に取り、
   * 取れた分から「引用」ボタンを出す（地方税法 3,945 条を一括で取ると 5〜6 秒、分けると 3 秒前後）
   * @type {number}
   */
  const INYO_BATCH_SIZE = 500;

  /**
   * 被引用データの問い合わせを同時に走らせる上限（e-Gov のサーバーへの負荷を抑える）
   * @type {number}
   */
  const INYO_MAX_PARALLEL = 4;

  /**
   * 現在ホバー中の引用リンク要素
   * @type {HTMLElement|null}
   */
  let activePreviewLink = null;

  /**
   * 進行中の条文取得Promiseのキャッシュ（通信の重複排除・相乗り用）
   * (キー: `${lawId}:${objectId}`, 値: Promise<HTMLElement|null>)
   * @type {Map<string, Promise<HTMLElement|null>>}
   */
  const inFlightFetches = new Map();

  /**
   * 共通の初期化・適用関数
   * @param {{prefetchOnly?: boolean}} [options] - prefetchOnly=true のときは問い合わせを始めるだけで、
   *   取得済みのデータによるボタンの挿入をその場（同期）では行わない（content.js が本文を書き換えている最中に呼ぶため）
   */
  ext.enableCitations = async function(options = {}) {
    if (!ext.settings.global || !ext.settings.citation) {
      ext.disableCitations();
      return;
    }

    const isLawPage = ext.checkIfLawPage();
    if (!isLawPage) return;

    // URLからLawIDを抽出する
    const lawId = ext.getLawIdFromUrl(window.location.href);
    if (!lawId) return;

    setupCitationTooltip();

    const version = ext.citationViewedVersion();
    const vKey = versionKey(version);
    if (currentLawId !== lawId || currentVersionKey !== vKey) {
      citationGeneration++;
      currentLawId = lawId;
      currentVersionKey = vKey;
      // 前の版の被引用ボタンは、条番号のずれた改正があると別の条の一覧を指すので外す
      removeCitationButtons();
      ext.citationMap.clear();
      fetchedObjectIds.clear();
      pendingObjectIds.clear();
    }

    const gen = citationGeneration;
    const isStale = () => gen !== citationGeneration || currentLawId !== lawId || currentVersionKey !== vKey
      || !ext.settings.global || !ext.settings.citation;

    try {
      // 0. 本文がまだ描かれていなくても、リビジョン情報だけは先に取りに行く（応答が遅いため）
      getRevisionInfo(lawId, version).catch(() => {});

      // 1. DOMから全条文のObjectIdを収集し、未取得（かつ取得中でない）の条文IDのみを抽出する
      const objectIds = collectArticleObjectIds();
      if (objectIds.length === 0) return;

      const unfetchedIds = objectIds.filter(id => !fetchedObjectIds.has(id) && !pendingObjectIds.has(id)
        && !recentlyFailed(`inyo:${lawId}${vKey ? '@' + vKey : ''}:${id}`));
      if (unfetchedIds.length === 0) {
        if (!(options && options.prefetchOnly) && ext.citationMap.size > 0) {
          insertCitationButtons();
        }
        return;
      }

      // 2. 内部APIを叩いて未取得条文のデータを取得する。条文が多ければ分けて並行に取り、取れた分からボタンを出す
      unfetchedIds.forEach(id => pendingObjectIds.add(id));
      try {
        await fetchInyoData(lawId, unfetchedIds, version, (batchIds, inyoDataList) => {
          if (isStale()) return;
          batchIds.forEach(id => fetchedObjectIds.add(id));
          // 3. キャッシュに登録する
          for (let i = 0; i < inyoDataList.length; i++) {
            const item = inyoDataList[i];
            if (item.selText && item.inyo_list && item.inyo_list.length > 0) {
              ext.citationMap.set(item.selText, item.inyo_list);
            }
          }
          // 4. データが存在する条文にのみ「被引用」ボタンを挿入する
          if (ext.citationMap.size > 0) {
            insertCitationButtons();
          }
        });
      } finally {
        if (!isStale()) unfetchedIds.forEach(id => pendingObjectIds.delete(id));
      }
    } catch (e) {
      console.error("egov-ext: Error enabling citations:", e);
    }
  };

  /**
   * 条文プレビューの保存（算用数字化した後の文字で作ったもの）を捨てる。
   * 算用数字化のオン・オフを、本文を巻き戻さずに切り替えたときに content.js が呼ぶ（ボタンや被引用データはそのまま）
   */
  ext.clearCitationPreviewCache = function() {
    previewCacheGeneration++;
    ext.citationPreviewCache.clear();
    ext.citationXmlCache.clear();
    inFlightFetches.clear();
  };

  /**
   * 追加した被引用ボタンやポップアップを画面から消去し、機能を完全に停止する関数
   */
  ext.disableCitations = function(options = {}) {
    citationGeneration++;
    const preservePreviewCache = Boolean(options && options.preservePreviewCache);

    // ボタン削除に伴うMutationObserverの不要発火を防止
    const wasObserving = ext.globalDOMObserver !== null && ext.globalDOMObserver !== undefined;
    if (wasObserving) {
      ext.globalDOMObserver.disconnect();
    }

    try {
      // 挿入したボタンを削除
      const buttons = ext.deepQuerySelectorAll(document.body, '.egov-ext-citation-btn');
      buttons.forEach(btn => btn.remove());
    } finally {
      if (wasObserving && ext.reconnectDOMObserver) {
        ext.reconnectDOMObserver();
      }
    }

    // ポップアップを閉じる（インスタンス自体は再利用するため破棄しない）
    if (ext.citationTooltip) {
      ext.citationTooltip.hide(true);
    }
    if (ext.citationPreviewTooltip) {
      ext.citationPreviewTooltip.hide(true);
    }

    ext.citationMap.clear();
    if (!preservePreviewCache) {
      previewCacheGeneration++;
      ext.citationPreviewCache.clear();
      ext.citationXmlCache.clear();
      inFlightFetches.clear();
    }
    fetchedObjectIds.clear();
    pendingObjectIds.clear();
    activePreviewLink = null;
    currentLawId = null;
    currentVersionKey = '';
  };

  /**
   * 被引用ボタンだけを外す（版が替わったとき。一覧のポップアップも閉じる）
   */
  function removeCitationButtons() {
    if (ext.citationTooltip) ext.citationTooltip.hide(true);
    if (ext.citationPreviewTooltip) ext.citationPreviewTooltip.hide(true);
    if (!document.body || !ext.deepQuerySelectorAll) return;
    const buttons = ext.deepQuerySelectorAll(document.body, '.egov-ext-citation-btn');
    if (buttons.length === 0) return;
    const wasObserving = ext.globalDOMObserver !== null && ext.globalDOMObserver !== undefined;
    if (wasObserving) ext.globalDOMObserver.disconnect();
    try {
      buttons.forEach(btn => btn.remove());
    } finally {
      if (wasObserving && ext.reconnectDOMObserver) ext.reconnectDOMObserver();
    }
  }

  /**
   * いま表示している版（e-Gov の URL が /law/法令ID/20260527_508AC0000000023 の形のとき）
   * @param {string} [pathname] - 省略時は location.pathname
   * @returns {{date: string, amendmentId: string}|null} date は YYYY-MM-DD。現行版（日付の無い URL）なら null
   */
  ext.citationViewedVersion = function(pathname) {
    const p = pathname === undefined ? (window.location.pathname || '') : pathname;
    const m = p.match(/\/law\/[0-9A-Za-z]+\/(\d{4})(\d{2})(\d{2})(?:_([0-9A-Za-z]+))?(?:[/?#]|$)/);
    return m ? { date: `${m[1]}-${m[2]}-${m[3]}`, amendmentId: m[4] || '' } : null;
  };

  /**
   * 表示中の版の日付（YYYY/MM/DD。他の法令の条文のプレビューをこの時点で引く）。現行版なら ''
   * @returns {string}
   */
  ext.citationAsOfDate = function() {
    const v = ext.citationViewedVersion();
    return v ? v.date.replace(/-/g, '/') : '';
  };

  function versionKey(version) {
    return version ? `${version.date}_${version.amendmentId}` : '';
  }

  /**
   * 版の一覧から、表示中の版を選ぶ。日付と改正法ID が合う版、無ければその日に施行されている版、
   * それも無ければ（または現行版を見ているときは）今施行されている版
   * @param {Array<Object>} revisionList - SelectLawRevisionData の Amendment_History
   * @param {{date: string, amendmentId: string}|null} version
   * @returns {Object|null}
   */
  function selectRevision(revisionList, version) {
    if (!Array.isArray(revisionList) || revisionList.length === 0) return null;
    const current = revisionList.find(r => r.IsCurrentEnforcement || r.isCurrentEnforcement) || revisionList[0];
    if (!version || !version.date) return current;
    const startOf = (r) => String(r.EnforcementDate || r.enforcement_date || r.ScheduledEnforcementDate || r.scheduled_enforcement_date || '').slice(0, 10).replace(/\//g, '-');
    const endOf = (r) => String(r.EnforcementEndDate || r.enforcement_end_date || '').slice(0, 10).replace(/\//g, '-');
    const amendOf = (r) => String(r.AmendmentId || r.amendment_id || '');
    const d = version.date;
    // 同じ改正法でも施行日の違う版が並ぶので、改正法ID と日付の両方で合わせる
    const exact = revisionList.find(r => startOf(r) === d && (!version.amendmentId || amendOf(r) === version.amendmentId));
    if (exact) return exact;
    const inRange = revisionList.filter(r => {
      const start = startOf(r);
      const end = endOf(r);
      return start && start <= d && (!end || d <= end);
    });
    return inRange.find(r => version.amendmentId && amendOf(r) === version.amendmentId) || inRange[0] || current;
  }

  /**
   * 法令本文のDOMから、本則の各条文のObjectId（ID属性値）を収集する関数
   * @returns {Array<string>} ObjectIdの配列
   */
  function collectArticleObjectIds() {
    const objectIds = [];
    const container = ext.getLawContainer();

    // 本則の条文要素 (大文字・小文字、タグ名やアンダースコア表記のブレを網羅して広く探索)
    const articles = ext.deepQuerySelectorAll(container, ARTICLE_SELECTOR);
    articles.forEach(el => {
      if (el.id) {
        objectIds.push(el.id);
      }
    });

    return objectIds;
  }

  /**
   * 法令のリビジョン情報（被引用データの問い合わせに使う）を返す。表示中の版を選ぶ
   * @param {string} lawId - 法令ID
   * @param {{date: string, amendmentId: string}|null} [version] - 表示中の版（現行版なら null）
   * @returns {Promise<{lawDataId: string, subRevision: *, occasion: string}|null>}
   */
  async function getRevisionInfo(lawId, version) {
    const revisionList = await getRevisionList(lawId);
    const revision = selectRevision(revisionList, version || null);
    if (!revision) return null;
    // occasion は e-Gov の画面と同じく「いつの時点か」。過去・未施行の版を見ているときはその日付
    const date = new Date();
    const occasion = version && version.date
      ? version.date.replace(/-/g, '/')
      : `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`;
    return {
      lawDataId: revision.law_data_id || revision.LawDataId,
      subRevision: revision.subRevision || revision.SubRevision,
      occasion
    };
  }

  /**
   * 法令の版の一覧を返す。取得済みならキャッシュ、取得中なら同じ Promise を返す（版を切り替えても問い合わせ直さない）
   * @param {string} lawId - 法令ID
   * @returns {Promise<Array<Object>|null>}
   */
  function getRevisionList(lawId) {
    const cached = ext.citationRevisionCache.get(lawId);
    if (cached) return Promise.resolve(cached);
    const inFlight = revisionInFlight.get(lawId);
    if (inFlight) return inFlight;
    // 失敗した（版の一覧が空だった）ばかりなら問い合わせ直さない
    if (recentlyFailed('rev:' + lawId)) return Promise.resolve(null);

    const p = (async () => {
      const { res: revRes, body: revData } = await fetchWithTimeout('https://laws.e-gov.go.jp/internal-api/SelectLawRevisionData.json', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/plain, */*'
        },
        body: JSON.stringify({ law_id: lawId })
      }, ext.CITATION_FETCH_TIMEOUT_MS, r => r.json());
      if (!revRes.ok) throw new Error(`SelectLawRevisionData failed with status ${revRes.status}`);

      const revisionList = revData && revData.result && (revData.result.revision_list || revData.result.Amendment_History);
      if (!revisionList || revisionList.length === 0) {
        failedAt.set('rev:' + lawId, Date.now());
        return null;
      }

      ext.citationRevisionCache.set(lawId, revisionList);
      return revisionList;
    })();
    revisionInFlight.set(lawId, p);
    // 取得中の印は終わったら外す（成功分はキャッシュに残り、失敗は CITATION_FAILURE_RETRY_MS の間だけ覚える）
    p.then(() => revisionInFlight.delete(lawId), () => {
      revisionInFlight.delete(lawId);
      failedAt.set('rev:' + lawId, Date.now());
    });
    return p;
  }

  /**
   * e-Govの内部APIを叩いて、被引用データを取得する非同期関数。
   * 条文が INYO_BATCH_SIZE を超えるときは分けて最大 INYO_MAX_PARALLEL 本ずつ並行に問い合わせ、
   * 取れた組から onBatch に渡す（文書の先頭側の組から順に問い合わせる）。
   * @param {string} lawId - 法令ID
   * @param {Array<string>} objectIds - 収集したObjectIdの配列
   * @param {{date: string, amendmentId: string}|null} version - 表示中の版（現行版なら null）
   * @param {(batchIds: string[], inyoDataList: Array) => void} onBatch - 1組取れるたびに呼ばれる
   * @returns {Promise<void>}
   */
  async function fetchInyoData(lawId, objectIds, version, onBatch) {
    let revInfo;
    try {
      revInfo = await getRevisionInfo(lawId, version);
    } catch (e) {
      console.error("egov-ext: Failed to fetch inyo data:", e);
      return;
    }
    if (!revInfo) return;

    const { lawDataId, subRevision, occasion } = revInfo;
    const failKey = `inyo:${lawId}${version ? '@' + versionKey(version) : ''}`;

    const batches = [];
    for (let i = 0; i < objectIds.length; i += INYO_BATCH_SIZE) {
      batches.push(objectIds.slice(i, i + INYO_BATCH_SIZE));
    }

    const fetchBatch = async (batchIds) => {
      try {
        // API 2: 被引用データの取得
        const { res: inyoRes, body: inyoData } = await fetchWithTimeout('https://laws.e-gov.go.jp/internal-api/SelectInyoLawData.json', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/plain, */*'
          },
          body: JSON.stringify({
            law_data_id: lawDataId,
            subRevision: subRevision,
            occasion: occasion,
            selTextList: batchIds
          })
        }, ext.CITATION_FETCH_TIMEOUT_MS, r => r.json());
        if (!inyoRes.ok) throw new Error(`SelectInyoLawData failed with status ${inyoRes.status}`);

        if (inyoData && inyoData.result && inyoData.result.success) {
          onBatch(batchIds, inyoData.result.inyo_data || []);
        } else {
          throw new Error('SelectInyoLawData returned no data');
        }
      } catch (e) {
        // 失敗した条文は、しばらく問い合わせ直さない（本文が描き足されるたびに取り直さない）
        const now = Date.now();
        batchIds.forEach(id => failedAt.set(`${failKey}:${id}`, now));
        (isTimeoutError(e) ? console.warn : console.error)("egov-ext: Failed to fetch inyo data:", e);
      }
    };

    let next = 0;
    const worker = async () => {
      while (next < batches.length) {
        const batch = batches[next++];
        await fetchBatch(batch);
      }
    };
    const workers = [];
    for (let w = 0; w < Math.min(INYO_MAX_PARALLEL, batches.length); w++) {
      workers.push(worker());
    }
    await Promise.all(workers);
  }

  let citationBtnTemplate = null;
  function createCitationButton() {
    if (!citationBtnTemplate) {
      const tpl = document.createElement('button');
      tpl.className = 'egov-ext-citation-btn';
      tpl.type = 'button';
      tpl.title = 'この条文の被引用法令一覧を表示';
      tpl.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zM6 9h12v2H6V9zm8 5H6v-2h8v2zm4-6H6V6h12v2z"/></svg>引用`;
      citationBtnTemplate = tpl;
    }
    return citationBtnTemplate.cloneNode(true);
  }

  /**
   * 単一の条文要素に対して「被引用」ボタンを挿入する内部ヘルパー
   * @param {Element} articleEl
   */
  function attachCitationButtonToArticle(articleEl) {
    if (!articleEl) return;
    // すでにボタンが挿入されているかチェック
    if (articleEl.querySelector('.egov-ext-citation-btn')) return;

    // 条文のタイトル要素 (例: 「第１条」など) を探す (大文字・小文字・ハイフン表記等のバリエーションを網羅)
    const titleEl = articleEl.querySelector('.ArticleTitle, ._div_ArticleTitle, .articletitle, ._div_articletitle, .article-title, .paragraph-title, .paragraphtitle');
    if (!titleEl) return;

    // ボタン要素の作成 (テンプレートの cloneNode で SVG パースを1回に抑える)
    const btn = createCitationButton();

    // タイトルの直後に挿入 (インライン)
    // 公職選挙法などのように、_div_ArticleTitle の中に本文が同居しているケースに対応するため、
    // 内部の最初の span (「第一条」等の条数ラベル) の直後に挿入を試みる。
    const labelSpan = titleEl.querySelector('span');
    if (labelSpan && labelSpan.parentNode === titleEl) {
      labelSpan.parentNode.insertBefore(btn, labelSpan.nextSibling);
    } else {
      titleEl.appendChild(btn);
    }
  }

  /**
   * 被引用データが存在する条文タイトル（見出し）の直後に「被引用」ボタンを挿入する関数
   */
  function insertCitationButtons() {
    if (ext.citationMap.size === 0) return;

    // ボタンの一括挿入に伴うMutationObserverのカスケード発火（全ボタンへの不要走査）を完全に防止する
    const wasObserving = ext.globalDOMObserver !== null && ext.globalDOMObserver !== undefined;
    if (wasObserving) {
      ext.globalDOMObserver.disconnect();
    }

    try {
      if (!ext.hasShadowRoots) {
        // Shadow DOM が無い通常ケースでは、全条文を querySelectorAll せず citationMap のキーから O(1) で直接引き当てる
        ext.citationMap.forEach((_, objectId) => {
          const articleEl = document.getElementById(objectId);
          if (articleEl) {
            attachCitationButtonToArticle(articleEl);
          }
        });
      } else {
        const container = ext.getLawContainer();
        const articles = ext.deepQuerySelectorAll(container, ARTICLE_SELECTOR);
        articles.forEach(articleEl => {
          const objectId = articleEl.id;
          if (!objectId || !ext.citationMap.has(objectId)) return;
          attachCitationButtonToArticle(articleEl);
        });
      }
    } finally {
      if (wasObserving && ext.reconnectDOMObserver) {
        ext.reconnectDOMObserver();
      }
    }
  }

  /**
   * 被引用ポップアップおよびフライアウトプレビューを共通ツールチップ基盤に登録する（初回のみ）。
   */
  function setupCitationTooltip() {
    if (ext.citationTooltip) return;

    ext.citationTooltip = ext.createTooltip({ variant: 'citation' });
    ext.citationPreviewTooltip = ext.createTooltip({
      variant: 'preview',
      placement: 'side',
      parent: ext.citationTooltip,
      showDelay: 300,
      hideDelay: 300
    });

    ext.bindHoverTooltip({
      selector: '.egov-ext-citation-btn',
      tooltip: ext.citationTooltip,
      isEnabled: () => !!(ext.settings.global && ext.settings.citation && (!ext.checkIfLawPage || ext.checkIfLawPage())),
      resolveContent: (btn) => {
        const articleEl = btn.closest(ARTICLE_SELECTOR);
        if (!articleEl || !articleEl.id) return null;

        const inyoList = ext.citationMap.get(articleEl.id);
        if (!inyoList || inyoList.length === 0) return null;

        // 親条文のタイトル（例: 「第２条」など）を取得してプレビュー内のハイライトに活用
        const titleEl = articleEl.querySelector('.ArticleTitle, ._div_ArticleTitle, .articletitle, ._div_articletitle, .article-title, .paragraph-title, .paragraphtitle');
        const parentTitle = titleEl ? titleEl.textContent.trim() : '';

        const frag = buildCitationList(inyoList, parentTitle);
        // 一覧ポップアップが開いた直後に先頭数件をバックグラウンド先行取得（プリフェッチ）
        prefetchCitationArticles(frag, parentTitle);
        return frag;
      }
    });

    activePreviewLink = null;

    // 被引用一覧内の各リンクへのホバーによるフライアウト条文プレビュー表示
    ext.citationTooltip.el.addEventListener('mouseover', (e) => {
      const link = e.target.closest('.egov-ext-citation-link');
      if (!link) return;

      // 既に同じリンク上でホバー処理中なら何もしない（子要素間移動のバブリング重複防止）
      if (activePreviewLink === link) return;

      const lawId = link.dataset.lawId;
      const objectId = link.dataset.objectId;
      if (!lawId || !objectId) return;

      activePreviewLink = link;
      ext.citationPreviewTooltip.cancelHide();
      handleLinkHover(link);
    });

    ext.citationTooltip.el.addEventListener('mouseout', (e) => {
      const link = e.target.closest('.egov-ext-citation-link');
      if (!link) return;

      const related = e.relatedTarget;
      // 移動先が同じリンクの内部なら、リンクから離れていないので何もしない！
      if (related && (related === link || link.contains(related))) return;

      // 移動先が子ツールチップ（プレビュー）なら閉じない
      const previewEl = ext.citationPreviewTooltip ? ext.citationPreviewTooltip.el : null;
      if (related && previewEl && (related === previewEl || previewEl.contains(related))) return;

      if (activePreviewLink === link) {
        activePreviewLink = null;
      }

      if (ext.citationPreviewTooltip) {
        ext.citationPreviewTooltip.hide();
      }
    });
  }

  /**
   * キャッシュまたは進行中のリクエストから条文プレビューDOMを取得する。
   * 同一条文への重複通信を完全に排除し、先行するPromiseがあれば自動で相乗りする。
   * @param {string} lawId
   * @param {string} objectId
   * @param {string} parentTitle
   * @param {string} lawName
   * @param {string} path
   * @param {string} enforcementDate
   * @returns {Promise<HTMLElement|null>}
   */
  /**
   * 被引用・参照条文プレビューのキャッシュキーを生成する。
   * ハッシュ無しの法令全体リンク（objectId === 'Mp'）はリンク先の条番号（path）ごとに分離する。
   * @param {string} lawId
   * @param {string} objectId
   * @param {string} [path]
   * @param {string} [enforcementDate]
   * @returns {string}
   */
  /**
   * 条文見出しがターゲットの条文文字列と一致するか判定する。
   * allowBoundaryPrefix=true の場合は、直後が「の」や数字（「第一条」が「第一条の二」等に誤爆するケース）
   * でない先頭一致のみ許可する。
   */
  function matchesArticleTitleCandidate(titleText, cleanPath, altTitle, allowBoundaryPrefix) {
    if (!titleText) return false;
    if (titleText === cleanPath || (altTitle && titleText === altTitle)) {
      return true;
    }
    if (!allowBoundaryPrefix) return false;
    const isBoundaryAfter = (full, prefix) => {
      if (!full || !prefix || !full.startsWith(prefix)) return false;
      const tail = full.slice(prefix.length);
      return !/^[の0-9０-９〇一二三四五六七八九十百千万]/.test(tail);
    };
    if (isBoundaryAfter(cleanPath, titleText) || isBoundaryAfter(titleText, cleanPath)) {
      return true;
    }
    // altTitle（path の条を漢数字にしたもの）と条名を比べる。path と altTitle どうしは比べない
    // （比べると条名に関係なく成り立ち、最初の条を「第二条第二項」の条として返してしまう）
    if (altTitle && (isBoundaryAfter(altTitle, titleText) || isBoundaryAfter(titleText, altTitle))) {
      return true;
    }
    return false;
  }

  function buildArticlePreviewCacheKey(lawId, objectId, path, enforcementDate, parentTitle) {
    const objPart = objectId || 'Mp';
    const datePart = enforcementDate ? enforcementDate.replace(/\//g, '-') : '';
    const base = datePart ? `${lawId}:${objPart}@${datePart}` : `${lawId}:${objPart}`;
    let key = (objPart === 'Mp' && path) ? `${base}:${path}` : base;
    if (parentTitle) {
      key += `|pt=${parentTitle}`;
    }
    if (ext.settings && ext.settings.horizontal === false) {
      key += '|noh';
    }
    return key;
  }
  ext.buildArticlePreviewCacheKey = buildArticlePreviewCacheKey;

  async function getOrFetchArticlePreview(lawId, objectId, parentTitle, lawName, path, enforcementDate) {
    const cacheKey = buildArticlePreviewCacheKey(lawId, objectId, path, enforcementDate, parentTitle);

    // 1. 完了済みキャッシュがある場合
    if (ext.citationPreviewCache.has(cacheKey)) {
      return ext.citationPreviewCache.get(cacheKey);
    }

    // 2. 現在通信中のPromiseがある場合、その完了を待つ（重複リクエスト排除・相乗り）
    if (inFlightFetches.has(cacheKey)) {
      return await inFlightFetches.get(cacheKey);
    }

    // 3. 新規通信を開始し、Promiseを登録
    const fetchPreviewGen = previewCacheGeneration;
    const fetchPromise = (async () => {
      try {
        const dom = await fetchAndBuildArticlePreview(lawId, objectId, parentTitle, lawName, path, enforcementDate);
        if (dom && fetchPreviewGen === previewCacheGeneration) {
          ext.citationPreviewCache.set(cacheKey, dom);
        }
        return dom;
      } finally {
        inFlightFetches.delete(cacheKey);
      }
    })();

    inFlightFetches.set(cacheKey, fetchPromise);
    return await fetchPromise;
  }
  ext.getOrFetchArticlePreview = getOrFetchArticlePreview;

  /**
   * 被引用一覧の各リンクの条文をバックグラウンドで先行取得（プリフェッチ）する。
   * ユーザーの初回ホバーの通信帯域を阻害しないよう、少しディレイを置いてから順次取得を開始する。
   * @param {DocumentFragment|HTMLElement} container
   * @param {string} parentTitle
   */
  function prefetchCitationArticles(container, parentTitle) {
    const gen = citationGeneration;
    const links = container.querySelectorAll('.egov-ext-citation-link');
    const limit = Math.min(5, links.length);
    for (let i = 0; i < limit; i++) {
      const link = links[i];
      const lawId = link.dataset.lawId;
      const objectId = link.dataset.objectId;
      const enforcementDate = link.dataset.enforcementDate || '';
      const lawName = link.dataset.lawName || '';
      const path = link.dataset.path || '';
      const cacheKey = buildArticlePreviewCacheKey(lawId, objectId, path, enforcementDate, parentTitle);

      if (!lawId || !objectId || ext.citationPreviewCache.has(cacheKey) || inFlightFetches.has(cacheKey)) continue;

      setTimeout(async () => {
        if (gen !== citationGeneration || (ext.settings && (!ext.settings.global || !ext.settings.citation))) {
          return;
        }
        try {
          await getOrFetchArticlePreview(lawId, objectId, parentTitle, lawName, path, enforcementDate);
        } catch (e) {
          // プリフェッチの失敗は無視（ホバー時に再試行される）
        }
      }, 150 + i * 100);
    }
  }

  /**
   * 被引用法令一覧のDOMを組み立てる。
   * @param {Array<Object>} inyoList - 被引用データの配列
   * @param {string} parentTitle - 引用元の親条文タイトル
   * @returns {DocumentFragment}
   */
  function buildCitationList(inyoList, parentTitle) {
    const frag = document.createDocumentFragment();

    const header = document.createElement('div');
    header.className = 'egov-ext-tip-header';
    header.textContent = '被引用法令一覧';
    frag.appendChild(header);

    const list = document.createElement('ul');
    list.className = 'egov-ext-citation-list';

    inyoList.forEach(item => {
      const li = document.createElement('li');

      const link = document.createElement('a');
      link.className = 'egov-ext-citation-link';
      link.href = `https://laws.e-gov.go.jp${item.url || ''}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';

      // 条文プレビュー用のメタデータを保持
      let objectId = '';
      if (item.url) {
        const hashIdx = item.url.indexOf('#');
        if (hashIdx !== -1) {
          objectId = item.url.substring(hashIdx + 1);
        }
      }
      let enforcementDate = item.enforcement_date || item.scheduled_enforcement_date || '';
      if (!enforcementDate && item.url) {
        const dateMatch = item.url.match(/\/([0-9]{4})([0-9]{2})([0-9]{2})_/);
        if (dateMatch) {
          enforcementDate = `${dateMatch[1]}/${dateMatch[2]}/${dateMatch[3]}`;
        }
      }
      link.dataset.lawId = item.law_id || '';
      link.dataset.objectId = objectId;
      link.dataset.enforcementDate = enforcementDate;
      link.dataset.lawName = item.law_name || '';
      link.dataset.path = item.path || '';
      link.dataset.parentTitle = parentTitle || '';

      const lawName = document.createElement('span');
      lawName.className = 'egov-ext-citation-lawname';
      lawName.textContent = item.law_name || '';
      link.appendChild(lawName);

      const path = document.createElement('span');
      path.className = 'egov-ext-citation-path';
      path.textContent = item.path || '';
      link.appendChild(path);

      li.appendChild(link);
      list.appendChild(li);
    });

    frag.appendChild(list);
    return frag;
  }

  /**
   * 被引用リンクにホバーした際に条文プレビューを表示する処理
   * @param {HTMLAnchorElement} link
   */
  async function handleLinkHover(link) {
    const lawId = link.dataset.lawId;
    const objectId = link.dataset.objectId;
    const enforcementDate = link.dataset.enforcementDate || '';
    const lawName = link.dataset.lawName || '';
    const path = link.dataset.path || '';
    const parentTitle = link.dataset.parentTitle || '';
    const cacheKey = buildArticlePreviewCacheKey(lawId, objectId, path, enforcementDate, parentTitle);

    ext.attachTooltip(ext.citationPreviewTooltip);

    // 1. キャッシュが存在する場合、即時表示
    if (ext.citationPreviewCache.has(cacheKey)) {
      const cachedDOM = ext.citationPreviewCache.get(cacheKey);
      ext.citationPreviewTooltip.show(link, cachedDOM.cloneNode(true), false);
      return;
    }

    // 2. キャッシュが無い場合、ローディング表示をセットして表示予約。
    // 問い合わせは、表示の待ち（showDelay）が済んでプレビューを実際に出すときに始める。一覧の上をなぞって
    // 通り過ぎただけの行（待ちの間に離れた行）には問い合わせない
    const loadingFrag = createLoadingView(lawName, path, link.href);
    ext.citationPreviewTooltip.show(link, () => {
      populateLinkPreview(link, lawId, objectId, parentTitle, lawName, path, enforcementDate);
      return loadingFrag;
    }, false);
  }

  /**
   * 被引用リンクのプレビューの中身を取得し、まだそのリンクを見ていれば差し替える
   * @param {HTMLAnchorElement} link
   */
  async function populateLinkPreview(link, lawId, objectId, parentTitle, lawName, path, enforcementDate) {
    // 3. データを非同期取得（先行通信があれば重複リクエストせず自動相乗り）
    try {
      const previewDOM = await getOrFetchArticlePreview(lawId, objectId, parentTitle, lawName, path, enforcementDate);
      if (!previewDOM) throw new Error('条文データを取得できませんでした');

      // まだこのリンクがDOM上に存在し、ユーザーが注目している場合（ホバー中またはツールチップ表示中）
      const isTargetActive = link.isConnected && (
        (activePreviewLink === link) ||
        (ext.citationPreviewTooltip.anchor === link && ext.citationPreviewTooltip.el.classList.contains('visible'))
      );

      if (isTargetActive) {
        if (ext.citationPreviewTooltip.el.classList.contains('visible')) {
          ext.citationPreviewTooltip.update(previewDOM.cloneNode(true));
        } else {
          // まだディレイ待機中（または未表示）だった場合は即座にプレビューを表示
          ext.citationPreviewTooltip.show(link, previewDOM.cloneNode(true), true);
        }
      }
    } catch (err) {
      const isTargetActive = link.isConnected && (
        (activePreviewLink === link) ||
        (ext.citationPreviewTooltip.anchor === link && ext.citationPreviewTooltip.el.classList.contains('visible'))
      );

      if (isTargetActive) {
        const errorFrag = createErrorView(lawName, path, err.message, link.href);
        if (ext.citationPreviewTooltip.el.classList.contains('visible')) {
          ext.citationPreviewTooltip.update(errorFrag);
        } else {
          ext.citationPreviewTooltip.show(link, errorFrag, true);
        }
      }
    }

  }

  /**
   * e-Gov 公式 API v2（law_file/xml）から法令XMLを取得し、パース済み Document を返す
   * @param {string} lawId
   * @param {string} enforcementDate - YYYY/MM/DD 形式
   * @returns {Promise<Document|null>}
   */
  async function fetchLawXmlDocument(lawId, enforcementDate) {
    if (!lawId) return null;
    const asof = enforcementDate ? enforcementDate.replace(/\//g, '-') : '';
    const cacheKey = `${lawId}:${asof}`;

    if (ext.citationXmlCache.has(cacheKey)) {
      // 使った順に並べ直す（上限を超えたら古く使ったものから捨てる）
      const cachedDoc = ext.citationXmlCache.get(cacheKey);
      ext.citationXmlCache.delete(cacheKey);
      ext.citationXmlCache.set(cacheKey, cachedDoc);
      return cachedDoc;
    }
    // 同じ法令の XML を取っている最中なら相乗りする（先読みの5件が同じ法令の XML 全体を並行に取っていた）
    if (xmlInFlight.has(cacheKey)) {
      return xmlInFlight.get(cacheKey);
    }
    const p = fetchLawXmlDocumentUncached(lawId, asof, cacheKey);
    xmlInFlight.set(cacheKey, p);
    const clear = () => { if (xmlInFlight.get(cacheKey) === p) xmlInFlight.delete(cacheKey); };
    p.then(clear, clear);
    return p;
  }

  /**
   * fetchLawXmlDocument の本体（控えと取得中の相乗りは呼び出し元が見る）
   * @param {string} lawId
   * @param {string} asof - YYYY-MM-DD または ''
   * @param {string} cacheKey
   * @returns {Promise<Document|null>}
   */
  async function fetchLawXmlDocumentUncached(lawId, asof, cacheKey) {
    const url = asof
      ? `https://laws.e-gov.go.jp/api/2/law_file/xml/${encodeURIComponent(lawId)}?asof=${encodeURIComponent(asof)}`
      : `https://laws.e-gov.go.jp/api/2/law_file/xml/${encodeURIComponent(lawId)}`;

    try {
      const { res, body: xmlText } = await fetchWithTimeout(url, {
        headers: { 'Accept': 'application/xml, text/xml, */*' }
      }, ext.CITATION_XML_FETCH_TIMEOUT_MS, r => r.text());
      if (!res.ok) return null;
      const parser = new (window.DOMParser || DOMParser)();
      const doc = parser.parseFromString(xmlText, 'text/xml');
      if (doc.querySelector('parsererror')) {
        return null;
      }
      ext.citationXmlCache.set(cacheKey, doc);
      while (ext.citationXmlCache.size > ext.CITATION_XML_CACHE_MAX) {
        ext.citationXmlCache.delete(ext.citationXmlCache.keys().next().value);
      }
      return doc;
    } catch (e) {
      // 時間切れは呼び出し元へ伝え、「取得できませんでした」でなく時間切れと出す
      if (isTimeoutError(e)) throw e;
      console.warn('egov-ext: Failed to fetch law XML:', e);
      return null;
    }
  }

  /** 附則を指す ObjectId（"Sp"、"Sp-At_1"、"508AC0000000023-Sp-At_5"）。[1] は法令ID、[2] は附則の中の位置 */
  const SUPPL_OBJECT_ID_RE = /^(?:([0-9A-Za-z]+)-)?Sp(?:[-_](.+))?$/;

  const ERA_CODES = { '明治': 1, '大正': 2, '昭和': 3, '平成': 4, '令和': 5 };
  const POSITIONAL_KANJI_DIGITS = { '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };

  /**
   * 漢数字（「二十五」のような十・百の書き方と、XML の AmendLawNum の「二五」「一九五」のような位取りの書き方の両方）・
   * 算用数字・「元」を数にする
   * @param {string} text
   * @returns {number} 読めなければ NaN
   */
  function lawNumberValue(text) {
    const t = String(text || '').replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
    if (t === '元') return 1;
    if (/^[0-9]+$/.test(t)) return parseInt(t, 10);
    if (/[十百千]/.test(t)) return ext.kanjiToArabic ? Number(ext.kanjiToArabic(t)) : NaN;
    if (!/^[〇一二三四五六七八九]+$/.test(t)) return NaN;
    return Number(Array.from(t).map(ch => POSITIONAL_KANJI_DIGITS[ch]).join(''));
  }

  /**
   * 法律・政令の法令ID（"508AC0000000023" は令和8年法律第23号）を、法令番号と比べる形にする
   * @param {string} lawId
   * @returns {string|null} 「元号:年:種別:番号」。法律（AC）・政令（CO）以外は null
   */
  function lawNumKeyFromId(lawId) {
    const m = /^([1-5])([0-9]{2})(AC|CO)[0-9]([0-9]{9})$/.exec(lawId || '');
    return m ? `${m[1]}:${parseInt(m[2], 10)}:${m[3]}:${parseInt(m[4], 10)}` : null;
  }

  /**
   * 法令番号（「令和八年五月二七日法律第二三号」「昭和二十五年法律第二百一号」）を、lawNumKeyFromId と同じ形にする
   * @param {string} text
   * @returns {string|null}
   */
  function lawNumKeyFromText(text) {
    const m = /^(明治|大正|昭和|平成|令和)([^年]+)年(?:[^月]+月[^日]+日)?(法律|政令)第([^号]+)号/.exec(String(text || '').replace(/\s+/g, ''));
    if (!m) return null;
    const year = lawNumberValue(m[2]);
    const num = lawNumberValue(m[4]);
    if (!Number.isFinite(year) || !Number.isFinite(num)) return null;
    return `${ERA_CODES[m[1]]}:${year}:${m[3] === '法律' ? 'AC' : 'CO'}:${num}`;
  }

  /**
   * 法令 XML から、ObjectId の附則の部分が指す <SupplProvision> を探す
   * @param {Document} xmlDoc
   * @param {string} supplLawId - ObjectId の附則の前の法令ID（無ければ ''）
   * @param {string} ownLawId - この XML の法令ID（分かれば）
   * @returns {Element|null} 特定できなければ null
   */
  function findSupplProvisionInXml(xmlDoc, supplLawId, ownLawId) {
    const supps = Array.from(xmlDoc.querySelectorAll('SupplProvision'));
    const original = () => supps.find(sp => !sp.getAttribute('AmendLawNum')) || null;
    // 法令ID が無い（"Sp-At_1"）か、自分の ID なら原始附則
    if (!supplLawId || (ownLawId && supplLawId === ownLawId)) return original();
    const key = lawNumKeyFromId(supplLawId);
    if (!key) return null;
    const amend = supps.find(sp => lawNumKeyFromText(sp.getAttribute('AmendLawNum')) === key);
    if (amend) return amend;
    // この法令自身の番号なら原始附則
    const lawNumEl = xmlDoc.querySelector('LawNum');
    if (lawNumEl && lawNumKeyFromText(lawNumEl.textContent) === key) return original();
    return null;
  }

  /**
   * 法令XMLドキュメントから目的の条文ノード（<Article> または単文法令の <Paragraph>）を特定する
   * @param {Document} xmlDoc
   * @param {string} objectId
   * @param {string} path
   * @param {string} [lawId] - この XML の法令ID（原始附則と改正附則を見分けるのに使う）
   * @returns {Element|null}
   */
  function findTargetArticleNodeInXml(xmlDoc, objectId, path, lawId) {
    if (!xmlDoc) return null;
    const cleanId = (objectId || '').replace(/^#/, '');
    // 附則を指すか（"Sp-At_1"、"<法令ID>-Sp-At_1"。法令ID は原始附則なら自分の、改正附則なら改正した法令の ID）
    const spMatch = cleanId.match(SUPPL_OBJECT_ID_RE);

    // 1. objectId から条番号（Num属性）を抽出して照合
    // 項（-Pr_...）や号（-It_...）が付いていても確実に条番号のみを抽出
    // 例: "Mp-At_4-Pr_2" -> "4", "Mp-At_1_2" -> "1_2", "Mp-Ch_3-At_20" -> "20"
    const atMatch = cleanId.match(/(?:^|[-_])At_([0-9]+(?:_[0-9]+)*)/);
    if (atMatch) {
      const numAttr = atMatch[1];

      // 附則の条は、どの附則か（原始附則か、どの改正法の附則か）を特定できたときだけ、その中から取る。
      // 附則は改正のたびに足され、どれにも「第一条」があるので、最初に見つかった附則の同じ番号の条や、
      // 本則の同じ番号の条を出すと、違う条を指した見出しのまま出てしまう
      if (spMatch) {
        const suppl = findSupplProvisionInXml(xmlDoc, spMatch[1] || '', lawId || '');
        return suppl ? suppl.querySelector(`Article[Num="${numAttr}"]`) : null;
      }

      const mpArticle = xmlDoc.querySelector(`MainProvision Article[Num="${numAttr}"]`);
      if (mpArticle) return mpArticle;

      // 本則（Mp）とも附則とも書いていない ID のときだけ、どこの条でも探す
      if (!/(?:^|[-_])Mp(?:[-_]|$)/.test(cleanId)) {
        const target = xmlDoc.querySelector(`Article[Num="${numAttr}"]`);
        if (target) return target;
      }
    }
    // 附則そのもの（"Sp"）や、附則の条を特定できないときは、本則の条で代わりにしない
    if (spMatch) return null;

    // 2. path（例: "第四条", "第２条第２項", "第一条の二" など）から ArticleTitle のテキスト照合
    // 照合するのは本則の条だけ（「附則第五条」を本則の第五条と取り違えない）
    const cleanPath = (path || '').trim();
    if (cleanPath && !/^附\s*則/.test(cleanPath)) {
      const pathAtMatch = cleanPath.match(/第([0-9０-９一二三四五六七八九十百千万〇]+)[条條]((?:の[0-9０-９一二三四五六七八九十百千万〇]+)*)/);
      const kanjiTitle = pathAtMatch && ext.arabicToKanji
        ? '第' + ext.arabicToKanji(pathAtMatch[1]) + '条' + (pathAtMatch[2] ? pathAtMatch[2].replace(/[0-9０-９]+/g, d => ext.arabicToKanji(d)) : '')
        : null;
      const extractedRawTitle = pathAtMatch ? pathAtMatch[0].replace(/條/, '条') : null;

      const articles = xmlDoc.querySelector('MainProvision')
        ? xmlDoc.querySelectorAll('MainProvision Article')
        : xmlDoc.querySelectorAll('Article');
      for (const allowBoundaryPrefix of [false, true]) {
        for (let i = 0; i < articles.length; i++) {
          const titleEl = articles[i].querySelector(':scope > ArticleTitle');
          if (titleEl) {
            const tText = titleEl.textContent.trim();
            if (
              matchesArticleTitleCandidate(tText, cleanPath, kanjiTitle, allowBoundaryPrefix) ||
              (extractedRawTitle && matchesArticleTitleCandidate(tText, extractedRawTitle, null, allowBoundaryPrefix))
            ) {
              return articles[i];
            }
          }
        }
      }
    }

    // 3. 条文番号のない単文法令（Paragraph直接型）の場合
    const articlesCount = xmlDoc.querySelectorAll('Article').length;
    if (articlesCount === 0) {
      const singlePara = xmlDoc.querySelector('MainProvision > Paragraph') || xmlDoc.querySelector('Paragraph');
      if (singlePara) return singlePara;
    }

    return null;
  }

  /**
   * XMLの条文ノード（<Article> または <Paragraph>）を
   * renderArticlePreview が受け取れる Content 構造化オブジェクトに変換する
  /**
   * XMLコンテナノード（ParagraphSentence, ItemSentence等）から Sentence / Column 構造を抽出する
   * @param {Element} containerNode
   * @returns {Object|null}
   */
  function extractSentenceContainerFromXml(containerNode) {
    if (!containerNode) return null;
    const colNodes = containerNode.querySelectorAll(':scope > Column');
    if (colNodes.length > 0) {
      return {
        Column: Array.from(colNodes).map(colNode => ({
          Sentence: Array.from(colNode.querySelectorAll('Sentence')).map(s => ({
            '#text': s.textContent
          }))
        }))
      };
    }
    return {
      Sentence: Array.from(containerNode.querySelectorAll('Sentence')).map(s => ({
        '#text': s.textContent
      }))
    };
  }

  /**
   * e-Gov 公式 XML API の特定ノード（Article / Paragraph）を SelectInyoLawTextData 相当の JSON オブジェクトに変換
   * @param {Element} node
   * @returns {Object|null}
   */
  function xmlNodeToContent(node) {
    if (!node) return null;

    const lawTitleNode = node.ownerDocument ? node.ownerDocument.querySelector('LawTitle') : null;
    const lawTitle = lawTitleNode ? lawTitleNode.textContent.trim() : '';

    // 単文法令（Paragraph直接型）の場合
    if (node.tagName.toLowerCase() === 'paragraph') {
      const pSentenceNode = node.querySelector(':scope > ParagraphSentence');
      return {
        LawTitle: lawTitle,
        Paragraph: [
          {
            ParagraphNum: '',
            ParagraphSentence: extractSentenceContainerFromXml(pSentenceNode) || { Sentence: [] }
          }
        ]
      };
    }

    // 通常の <Article> の場合
    const content = {
      LawTitle: lawTitle
    };

    const captionNode = node.querySelector(':scope > ArticleCaption');
    if (captionNode) {
      content.ArticleCaption = captionNode.textContent.trim();
    }

    const titleNode = node.querySelector(':scope > ArticleTitle');
    if (titleNode) {
      content.ArticleTitle = titleNode.textContent.trim();
    }

    const paragraphNodes = node.querySelectorAll(':scope > Paragraph');
    if (paragraphNodes.length > 0) {
      content.Paragraph = Array.from(paragraphNodes).map(pNode => {
        const pObj = {};
        const numNode = pNode.querySelector(':scope > ParagraphNum');
        pObj.ParagraphNum = numNode ? numNode.textContent.trim() : '';
        // 古い法令は ParagraphNum が空で、項の番号は Num 属性にしか無い（e-Gov は「②」と出す）
        pObj['-Num'] = pNode.getAttribute('Num') || '';

        const pSentenceNode = pNode.querySelector(':scope > ParagraphSentence');
        if (pSentenceNode) {
          pObj.ParagraphSentence = extractSentenceContainerFromXml(pSentenceNode);
        }

        // Item（号）
        const itemNodes = pNode.querySelectorAll(':scope > Item');
        if (itemNodes.length > 0) {
          pObj.Item = Array.from(itemNodes).map(itNode => {
            // 号の番号（"3"、第三号の二は "3_2"）。無いとプレビューの印を並び順でしか合わせられない
            const itObj = { '-Num': itNode.getAttribute('Num') || '' };
            const itTitle = itNode.querySelector(':scope > ItemTitle');
            if (itTitle) itObj.ItemTitle = itTitle.textContent.trim();

            const itSentence = itNode.querySelector(':scope > ItemSentence');
            if (itSentence) {
              itObj.ItemSentence = extractSentenceContainerFromXml(itSentence);
            }

            // Subitem1（イ、ロ、ハ...）
            const sub1Nodes = itNode.querySelectorAll(':scope > Subitem1');
            if (sub1Nodes.length > 0) {
              itObj.Subitem1 = Array.from(sub1Nodes).map(sub1Node => {
                const sub1Obj = {};
                const s1Title = sub1Node.querySelector(':scope > Subitem1Title');
                if (s1Title) sub1Obj.Subitem1Title = s1Title.textContent.trim();

                const s1Sentence = sub1Node.querySelector(':scope > Subitem1Sentence');
                if (s1Sentence) {
                  sub1Obj.Subitem1Sentence = extractSentenceContainerFromXml(s1Sentence);
                }

                // Subitem2（（１）、（２）...）
                const sub2Nodes = sub1Node.querySelectorAll(':scope > Subitem2');
                if (sub2Nodes.length > 0) {
                  sub1Obj.Subitem2 = Array.from(sub2Nodes).map(sub2Node => {
                    const sub2Obj = {};
                    const s2Title = sub2Node.querySelector(':scope > Subitem2Title');
                    if (s2Title) sub2Obj.Subitem2Title = s2Title.textContent.trim();

                    const s2Sentence = sub2Node.querySelector(':scope > Subitem2Sentence');
                    if (s2Sentence) {
                      sub2Obj.Subitem2Sentence = extractSentenceContainerFromXml(s2Sentence);
                    }
                    return sub2Obj;
                  });
                }

                return sub1Obj;
              });
            }

            return itObj;
          });
        }

        return pObj;
      });
    }

    return content;
  }

  /**
   * XML APIから条文を取得してプレビューDOMを生成するフォールバック処理
   * @param {string} lawId
   * @param {string} objectId
   * @param {string} parentTitle
   * @param {string} lawName
   * @param {string} path
   * @param {string} enforcementDate
   * @returns {Promise<HTMLElement|null>}
   */
  async function fetchArticlePreviewFromXml(lawId, objectId, parentTitle, lawName, path, enforcementDate, targetUrl) {
    const xmlDoc = await fetchLawXmlDocument(lawId, enforcementDate);
    if (!xmlDoc) return null;

    const targetNode = findTargetArticleNodeInXml(xmlDoc, objectId, path, lawId);
    if (!targetNode) return null;

    const content = xmlNodeToContent(targetNode);
    if (!content) return null;

    const highlightTerms = extractHighlightTerms(parentTitle);
    return renderArticlePreview(content, highlightTerms, lawName, path, targetUrl, objectId);
  }

  /**
   * 条文テキストを取得しプレビュー用DOMを生成する統合関数。
   * まず軽量な e-Gov内部API（SelectInyoLawTextData.json）を試し、
   * HTML形式法令（isHTML: true）や未対応・エラー法令の場合は自動で公式XML API（law_file/xml）へフォールバックします。
   */
  async function fetchAndBuildArticlePreview(lawId, objectId, parentTitle, lawName, path, enforcementDate) {
    const date = new Date();
    const occasion = `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`;
    const targetUrl = 'https://laws.e-gov.go.jp/law/' + encodeURIComponent(lawId) + (objectId ? '#' + objectId : '');

    let isHtmlLaw = false;

    // 1. 軽量な SelectInyoLawTextData.json を試行
    try {
      const { res: textRes, body: data } = await fetchWithTimeout('https://laws.e-gov.go.jp/internal-api/SelectInyoLawTextData.json', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/plain, */*'
        },
        body: JSON.stringify({
          law_id: lawId,
          occasion: occasion,
          enforcement_date: enforcementDate || occasion,
          objectID: objectId
        })
      }, ext.CITATION_FETCH_TIMEOUT_MS, r => r.json());

      if (textRes.ok) {
        if (data && data.result && data.result.success && data.result.inyo_text_data) {
          const inyoTextData = data.result.inyo_text_data;
          if (inyoTextData.isHTML) {
            isHtmlLaw = true;
          } else {
            const inyoArray = inyoTextData.InyoResult_array || [];
            if (inyoArray.length > 0) {
              const target = findTargetArticle(inyoArray, objectId, path);
              if (target && target.Content) {
                if (inyoTextData.LawTitle && !target.Content.LawTitle) {
                  target.Content.LawTitle = inyoTextData.LawTitle;
                }
                const highlightTerms = extractHighlightTerms(parentTitle);
                return renderArticlePreview(target.Content, highlightTerms, lawName, path, targetUrl, objectId);
              }
            }
          }
        }
      }
    } catch (e) {
      // 時間切れのときは e-Gov の返事が止まっているので、大きな XML を取りに行かずに時間切れと出す
      if (isTimeoutError(e)) throw e;
      // 内部APIの失敗・JSONエラー時は XML フォールバックへ
    }

    // 2. 公式XML API（law_file/xml）へのフォールバック（HTML形式法令・JSON未対応法令の救済）
    try {
      const xmlPreviewDOM = await fetchArticlePreviewFromXml(lawId, objectId, parentTitle, lawName, path, enforcementDate, targetUrl);
      if (xmlPreviewDOM) {
        return xmlPreviewDOM;
      }
    } catch (e) {
      if (isTimeoutError(e)) throw e;
      console.warn('egov-ext: XML fallback failed:', e);
    }

    // 3. XMLからも取得できなかった場合
    if (isHtmlLaw) {
      return createHtmlNoticeView(lawName, path, targetUrl);
    }
    return null;
  }


  /**
   * 被引用条文一覧（InyoResult_array）から、目的の条文要素を特定する。
   * 階層構造（Chapter, Section）によるプレフィックスの違いや条タイトル・番号を柔軟に照合する。
   */
  function findTargetArticle(inyoArray, objectId, path) {
    if (!inyoArray || inyoArray.length === 0) return null;
    const cleanId = (objectId || '').replace(/^#/, '');

    // 1. ObjectId 完全一致
    let target = inyoArray.find(x => {
      const xId = (x.ObjectId || '').replace(/^#/, '');
      return xId === cleanId;
    });
    if (target && target.Content) return target;

    // 2. 項（-Pr_...）や号（-It_...）を取り除いた条レベルのベースIDでの照合
    // 例: "Mp-At_2-Pr_2" -> "Mp-At_2", "Mp-Ch_1-At_2-Pr_2" -> "Mp-Ch_1-At_2"
    const baseId = cleanId.replace(/-(?:Pr|It|Subit)_[0-9_].*$/, '');
    if (baseId && baseId !== cleanId) {
      target = inyoArray.find(x => {
        const xId = (x.ObjectId || '').replace(/^#/, '');
        return xId === baseId;
      });
      if (target && target.Content) return target;
    }

    // 2b. 附則の中の条。e-Gov の返事（法令全体）では附則は「#<法令ID>-Sp」の1件ずつで、条はその中の Article にある。
    // どの附則か（原始附則か、どの改正法の附則か）を特定し、その中から取る。見つからなければ本則の同じ番号の条では代えない
    const spMatch = cleanId.match(SUPPL_OBJECT_ID_RE);
    const spAtMatch = spMatch && baseId.match(/(?:^|[-_])At_([0-9]+(?:_[0-9]+)*)$/);
    if (spMatch && spAtMatch) {
      return findArticleInSupplEntry(inyoArray, spMatch[1] || '', baseId, spAtMatch[1]);
    }

    // 3. 階層ObjectId（#Mp-Ch_3-At_20, #Sp など）の後方一致（baseId も対象）
    const candidateIds = [cleanId, baseId].filter(Boolean);
    for (const cId of candidateIds) {
      target = inyoArray.find(x => {
        const xId = (x.ObjectId || '').replace(/^#/, '');
        return xId.endsWith('-' + cId) ||
               (cId.startsWith('Mp-') && xId.endsWith('-' + cId.slice(3)));
      });
      if (target && target.Content) return target;
    }

    // 4. 条番号識別子（At_...）と 本則(Mp)/附則(Sp) 区分による直接照合
    // 例: cleanId="Mp-At_2-Pr_2" -> atPart="At_2", isSp=false
    //     xId="Mp-Ch_1-At_2" -> atPart="At_2", isSp=false => 一致！
    const atMatch = cleanId.match(/(?:^|[-_])(At_[0-9]+(?:_[0-9]+)*)/);
    if (atMatch) {
      const atPart = atMatch[1];
      const isSp = cleanId.includes('Sp');

      // 本則/附則の一致を優先して探索
      target = inyoArray.find(x => {
        const xId = (x.ObjectId || '').replace(/^#/, '');
        const xAtMatch = xId.match(/(?:^|[-_])(At_[0-9]+(?:_[0-9]+)*)/);
        const xIsSp = xId.includes('Sp');
        return xAtMatch && xAtMatch[1] === atPart && xIsSp === isSp && x.Content;
      });
      if (target && target.Content) return target;

      // 本則/附則問わず atPart が一致する Article を探索（附則を指しているときは、本則の条で代えない）
      if (!isSp) {
        target = inyoArray.find(x => {
          const xId = (x.ObjectId || '').replace(/^#/, '');
          const xAtMatch = xId.match(/(?:^|[-_])(At_[0-9]+(?:_[0-9]+)*)/);
          return xAtMatch && xAtMatch[1] === atPart && x.Content;
        });
        if (target && target.Content) return target;
      }
    }

    // 附則を指しているのにここまでで見つからなければ、ほかの条では代えない
    if (spMatch) return null;

    // 5. path による照合（「附則第五条」を本則の第五条と取り違えないよう、附則の path では照合しない）
    const cleanPath = (path || '').trim();
    if (cleanPath && !/^附\s*則/.test(cleanPath)) {
      // 5.1 ArticleTitle と完全一致（例: "第二十条" === "第二十条"）
      target = inyoArray.find(x => x.Content && x.Content.ArticleTitle && x.Content.ArticleTitle === cleanPath);
      if (target && target.Content) return target;

      // 5.2 cleanPath に含まれる「第X条...」を抽出して照合
      // 例: cleanPath が "第２条第２項" や "第二条第二項" の場合 -> "第二条" または "第2条"
      const pathAtMatch = cleanPath.match(/第([0-9０-９一二三四五六七八九十百千万〇]+)[条條]((?:の[0-9０-９一二三四五六七八九十百千万〇]+)*)/);
      if (pathAtMatch) {
        const kanjiPart = ext.arabicToKanji
          ? '第' + ext.arabicToKanji(pathAtMatch[1]) + '条' + (pathAtMatch[2] ? pathAtMatch[2].replace(/[0-9０-９]+/g, d => ext.arabicToKanji(d)) : '')
          : null;
        const extractedRawTitle = pathAtMatch[0].replace(/條/, '条');

        for (const allowBoundaryPrefix of [false, true]) {
          target = inyoArray.find(x => {
            const title = x.Content?.ArticleTitle;
            if (!title) return false;
            return (
              matchesArticleTitleCandidate(title, extractedRawTitle, kanjiPart, allowBoundaryPrefix) ||
              matchesArticleTitleCandidate(title, cleanPath, kanjiPart, allowBoundaryPrefix)
            );
          });
          if (target && target.Content) return target;
        }
      }

      // 5.3 path が ArticleTitle を含む場合（例: "第二十条第一項" と "第二十条"）
      for (const allowBoundaryPrefix of [false, true]) {
        target = inyoArray.find(x => {
          const type = x.type || x.Type;
          return type === 'Article' && x.Content?.ArticleTitle &&
            matchesArticleTitleCandidate(x.Content.ArticleTitle, cleanPath, null, allowBoundaryPrefix);
        });
        if (target && target.Content) return target;
      }
    }

    // 6. 単文法令（条文番号がなく本則・項が直接書かれている法令）のフォールバック。
    // 条が1つも無い法令のときだけ（e-Gov の返事は法令全体なので、条のある法令でここへ来ると、目次や第一条など
    // 指していない所を、指した条の見出しのまま出してしまう。見つからないときは「見つかりませんでした」と出す）
    const hasArticle = inyoArray.some(x => (x.type || x.Type) === 'Article');
    if (!hasArticle) {
      target = inyoArray.find(x => {
        const xId = (x.ObjectId || '').replace(/^#/, '');
        return !SUPPL_OBJECT_ID_RE.test(xId) && x.Content && (x.Content.Paragraph || x.Content.ParagraphSentence);
      });
      if (target && target.Content) return target;
    }

    return null;
  }

  /**
   * 附則の中の条を、e-Gov の返事（InyoResult_array）から取り出す
   * @param {Array<Object>} inyoArray
   * @param {string} supplLawId - ObjectId の附則の前の法令ID（"Sp-At_1" のように無ければ ''）
   * @param {string} baseId - 項・号を除いた ObjectId（"508AC0000000023-Sp-At_5"）
   * @param {string} atNum - 条の番号（"5"、"1_2"）
   * @returns {Object|null} findTargetArticle と同じ形（{ObjectId, Type, Content}）
   */
  function findArticleInSupplEntry(inyoArray, supplLawId, baseId, atNum) {
    const idOf = (x) => String((x && (x.ObjectId || x['-ObjectId'])) || '').replace(/^#/, '');
    const entries = inyoArray.filter(x => x && x.Content && SUPPL_OBJECT_ID_RE.test(idOf(x)) && !SUPPL_OBJECT_ID_RE.exec(idOf(x))[2]);
    let entry = null;
    if (supplLawId) {
      entry = entries.find(x => idOf(x) === `${supplLawId}-Sp`) || null;
    } else {
      // 法令ID の無い "Sp-At_1" は原始附則
      entry = entries.find(x => (x.type || x.Type) === 'EnactSupplProvision' || x.Content['-Type'] === 'Enact')
        || entries.find(x => idOf(x) === 'Sp') || null;
    }
    if (!entry) return null;
    const articles = Array.isArray(entry.Content.Article) ? entry.Content.Article : (entry.Content.Article ? [entry.Content.Article] : []);
    const article = articles.find(a => idOf(a) === baseId) || articles.find(a => String(a['-Num'] || '') === atNum);
    if (!article) return null;
    return { ObjectId: '#' + baseId, Type: 'Article', Content: Object.assign({}, article) };
  }

  /**
   * 親条文タイトルから検索・ハイライト用の用語リストを生成
   * 例: "第２条" → ["第二条", "第２条", "第2条"]
   * 例: "第六十七条の十五の二" → ["第六十七条の十五の二", "第６７条の１５の２", "第67条の15の2"]
   */
  function extractHighlightTerms(parentTitle) {
    if (!parentTitle) return [];
    const match = parentTitle.match(/第([一二三四五六七八九十百千万0-9０-９]+)条((?:の[一二三四五六七八九十百千万0-9０-９]+)*)/);
    if (!match) {
      return [parentTitle.trim()].filter(Boolean);
    }

    const fullMatched = match[0];
    const mainNumStr = match[1];
    const branchPart = match[2] || '';
    const branchTokens = branchPart ? branchPart.split('の').filter(Boolean) : [];

    const terms = new Set();
    terms.add(fullMatched);

    try {
      function getRepresentations(numStr) {
        const isDigits = /^[0-9０-９]+$/.test(numStr);
        let half = '';
        let full = '';
        let kanji = '';

        if (isDigits) {
          half = ext.toHalfWidthArabic ? ext.toHalfWidthArabic(numStr) : numStr;
          full = ext.toFullWidthArabic ? ext.toFullWidthArabic(half) : numStr;
          kanji = convertDigitsToKanji(half);
        } else {
          half = ext.kanjiToArabic ? ext.kanjiToArabic(numStr) : numStr;
          full = ext.toFullWidthArabic ? ext.toFullWidthArabic(half) : half;
          kanji = numStr;
        }
        return { half, full, kanji };
      }

      const mainReps = getRepresentations(mainNumStr);
      const branchReps = branchTokens.map(t => getRepresentations(t));

      // 1. 漢数字組み合わせ
      const kanjiCombined = `第${mainReps.kanji}条${branchReps.map(b => 'の' + b.kanji).join('')}`;
      terms.add(kanjiCombined);
      if (kanjiCombined.includes('千')) {
        terms.add(kanjiCombined.replace(/千/g, '一千'));
        terms.add(kanjiCombined.replace(/一千/g, '千'));
      }

      // 2. 全角アラビア数字組み合わせ
      const fullCombined = `第${mainReps.full}条${branchReps.map(b => 'の' + b.full).join('')}`;
      terms.add(fullCombined);

      // 3. 半角アラビア数字組み合わせ
      const halfCombined = `第${mainReps.half}条${branchReps.map(b => 'の' + b.half).join('')}`;
      terms.add(halfCombined);

    } catch (e) {
      // フォールバック
    }

    return Array.from(terms).filter(t => t && t.length >= 2);
  }

  function convertDigitsToKanji(str) {
    return str.replace(/[0-9０-９]+/g, (m) => {
      const half = ext.toHalfWidthArabic ? ext.toHalfWidthArabic(m) : m;
      if (ext.arabicToKanji) {
        return ext.arabicToKanji(half);
      }
      const num = parseInt(half, 10);
      if (isNaN(num)) return m;
      return arabicToKanjiNumber(num);
    });
  }

  function arabicToKanjiNumber(n) {
    if (n <= 0) return String(n);
    const kanjiDigits = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
    if (n < 10) return kanjiDigits[n];
    if (n < 100) {
      const tens = Math.floor(n / 10);
      const ones = n % 10;
      return (tens === 1 ? '' : kanjiDigits[tens]) + '十' + kanjiDigits[ones];
    }
    if (n < 1000) {
      const hundreds = Math.floor(n / 100);
      const rest = n % 100;
      const tens = Math.floor(rest / 10);
      const ones = rest % 10;
      let res = (hundreds === 1 ? '' : kanjiDigits[hundreds]) + '百';
      if (tens > 0) res += (tens === 1 ? '' : kanjiDigits[tens]) + '十';
      if (ones > 0) res += kanjiDigits[ones];
      return res;
    }
    if (n < 10000) {
      const thousands = Math.floor(n / 1000);
      const rest = n % 1000;
      const hundreds = Math.floor(rest / 100);
      const rest2 = rest % 100;
      const tens = Math.floor(rest2 / 10);
      const ones = rest2 % 10;
      let res = (thousands === 1 ? '千' : kanjiDigits[thousands] + '千');
      if (hundreds > 0) res += (hundreds === 1 ? '' : kanjiDigits[hundreds]) + '百';
      if (tens > 0) res += (tens === 1 ? '' : kanjiDigits[tens]) + '十';
      if (ones > 0) res += kanjiDigits[ones];
      return res;
    }
    return String(n);
  }

  /**
   * 数値 → 丸数字（①〜㊿）。51 以上は (51)
   * @param {number} n
   * @returns {string}
   */
  function circledNumber(n) {
    if (n >= 1 && n <= 20) return String.fromCharCode(0x2460 + n - 1);
    if (n >= 21 && n <= 35) return String.fromCharCode(0x3251 + n - 21);
    if (n >= 36 && n <= 50) return String.fromCharCode(0x32B1 + n - 36);
    return `(${n})`;
  }

  function stripHtmlTags(str) {
    if (!str) return '';
    return str.replace(/<[^>]*>/g, '');
  }

  /**
   * テキスト内のキーワードをハイライト（<mark>）したDocumentFragmentを生成
   */
  function highlightTextNode(text, terms) {
    if (!terms || terms.length === 0 || !text) {
      return document.createTextNode(text);
    }
    const escaped = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
    if (escaped.length === 0) return document.createTextNode(text);

    const regex = new RegExp(`(${escaped.join('|')})`, 'g');
    const frag = document.createDocumentFragment();
    let lastIdx = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      if (match.index > lastIdx) {
        frag.appendChild(document.createTextNode(text.substring(lastIdx, match.index)));
      }
      const mark = document.createElement('mark');
      mark.className = 'egov-ext-citation-highlight';
      mark.textContent = match[0];
      frag.appendChild(mark);
      lastIdx = regex.lastIndex;
    }
    if (lastIdx < text.length) {
      frag.appendChild(document.createTextNode(text.substring(lastIdx)));
    }
    return frag;
  }

  /**
   * 文章（Sentence構造）からテキストを抽出してDOMに変換
   */
  function parseSentenceToDOM(sentenceContainer, terms) {
    const frag = document.createDocumentFragment();
    if (!sentenceContainer) return frag;

    if (typeof sentenceContainer === 'string') {
      const cleanText = stripHtmlTags(sentenceContainer);
      if (cleanText) {
        frag.appendChild(highlightTextNode(cleanText, terms));
      }
      return frag;
    }

    // Column構造（表形式・二段組等の複数列）に対応（例: 建築基準法第52条第1項各号など）
    if (sentenceContainer.Column) {
      const cols = Array.isArray(sentenceContainer.Column)
        ? sentenceContainer.Column
        : [sentenceContainer.Column];
      cols.forEach((col, idx) => {
        if (!col) return;
        if (idx > 0) {
          frag.appendChild(document.createTextNode('\u3000'));
        }
        frag.appendChild(parseSentenceToDOM(col, terms));
      });
      return frag;
    }

    const sentences = Array.isArray(sentenceContainer.Sentence)
      ? sentenceContainer.Sentence
      : (sentenceContainer.Sentence ? [sentenceContainer.Sentence] : (Array.isArray(sentenceContainer) ? sentenceContainer : []));

    for (const s of sentences) {
      if (!s) continue;
      if (typeof s === 'string') {
        const cleanText = stripHtmlTags(s);
        if (cleanText) {
          frag.appendChild(highlightTextNode(cleanText, terms));
        }
        continue;
      }
      let fullText = '';
      if (s['#childs']) {
        for (const c of s['#childs']) {
          if (c['#text']) fullText += c['#text'];
        }
      } else if (s['#text']) {
        fullText += s['#text'];
      }
      const cleanText = stripHtmlTags(fullText);
      if (cleanText) {
        frag.appendChild(highlightTextNode(cleanText, terms));
      }
    }
    return frag;
  }

  /**
   * 条文構造化JSONからプレビュー用DOM要素を生成
   */
  /**
   * 号の番号を、ObjectId と同じ形（"3"、第三号の二なら "3_2"）にそろえる。
   * Num 属性（"3_2"）・号の見出し（"三の二"、"３"）・path の「三の二」を受ける
   * @param {*} value
   * @returns {string} 読めなければ ''
   */
  function itemNumKey(value) {
    const raw = (value === undefined || value === null ? '' : String(value)).trim()
      .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
    if (!raw) return '';
    if (/^[0-9]+(?:_[0-9]+)*$/.test(raw)) return raw;
    if (!/^[0-9〇一二三四五六七八九十百千]+(?:の[0-9〇一二三四五六七八九十百千]+)*$/.test(raw)) return '';
    const parts = raw.split('の').map(part => (/^[0-9]+$/.test(part) ? String(parseInt(part, 10))
      : (ext.kanjiToArabic ? String(ext.kanjiToArabic(part)) : '')));
    return parts.every(part => /^[0-9]+$/.test(part)) ? parts.join('_') : '';
  }

  function renderArticlePreview(content, terms, lawName, path, targetUrl, objectId) {
    const container = document.createElement('div');
    container.className = 'egov-ext-preview-container';

    // 法令名: APIからの正式名称があればそれを最優先（略称「法」「令」等ではなく正式法令名を表示）
    let finalLawName = (content && content.LawTitle) || lawName || '';

    // ヘッダー
    const header = document.createElement('div');
    header.className = 'egov-ext-tip-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'egov-ext-tip-header-title';

    // lawName にすでに path が末尾に含まれている場合の重複除去
    if (path) {
      const cleanPath = path.trim();
      if (finalLawName.endsWith(cleanPath)) {
        finalLawName = finalLawName.slice(0, -cleanPath.length).trim();
      }
    }

    const lawTitleEl = document.createElement('span');
    lawTitleEl.className = 'egov-ext-preview-lawname';
    lawTitleEl.textContent = finalLawName;
    titleWrap.appendChild(lawTitleEl);

    if (path) {
      const pathEl = document.createElement('span');
      pathEl.className = 'egov-ext-preview-path';
      pathEl.textContent = ` ${path}`;
      titleWrap.appendChild(pathEl);
    }
    header.appendChild(titleWrap);

    // 別タブで開くボタン
    if (targetUrl && ext.createTipActionButton) {
      const openBtn = ext.createTipActionButton({
        icon: 'open',
        label: '開く',
        title: '別タブでこの条文を開く',
        url: targetUrl,
        onClick: () => {
          window.open(targetUrl, '_blank', 'noopener,noreferrer');
        }
      });
      header.appendChild(openBtn);
    }

    container.appendChild(header);

    // 本文ブロック
    const body = document.createElement('div');
    body.className = 'egov-ext-preview-body';


    if (content) {
      // 見出し（ArticleCaption）
      if (content.ArticleCaption) {
        const caption = document.createElement('div');
        caption.className = 'egov-ext-preview-caption';
        caption.appendChild(highlightTextNode(content.ArticleCaption, terms));
        body.appendChild(caption);
      }

      // 条番号（ArticleTitle）テキストの取得と横書き変換
      let titleText = (content.ArticleTitle || '').trim();
      if (titleText && ext.settings && ext.settings.horizontal && ext.convertLawTextToHorizontal) {
        titleText = ext.convertLawTextToHorizontal(titleText);
      }

      // 目的の項番号・号番号を特定（指定されている場合）
      let targetPrNum = null;
      let targetItNum = null;
      if (objectId) {
        const prM = objectId.match(/(?:^|[-_])Pr_([0-9]+)/);
        if (prM) targetPrNum = prM[1];
        // 号は枝番まで読む（It_3_2 は第三号の二。"3" と読むと第三号にも印が付く）
        const itM = objectId.match(/(?:^|[-_])It_([0-9]+(?:_[0-9]+)*)/);
        if (itM) targetItNum = itM[1];
      }
      if (!targetPrNum && path) {
        const pathPrM = path.match(/第([0-9０-９一二三四五六七八九十]+)項/);
        if (pathPrM) {
          targetPrNum = ext.kanjiToArabic ? String(ext.kanjiToArabic(pathPrM[1])) : pathPrM[1];
        }
      }
      if (!targetItNum && path) {
        const pathItM = path.match(/第([0-9０-９一二三四五六七八九十百]+)号((?:の[0-9０-９一二三四五六七八九十百]+)*)/);
        if (pathItM) {
          targetItNum = itemNumKey(pathItM[1] + (pathItM[2] || ''));
        }
      }

      // 項（Paragraph）
      const paragraphs = Array.isArray(content.Paragraph)
        ? content.Paragraph
        : (content.Paragraph ? [content.Paragraph] : (content.ParagraphSentence ? [content] : []));

      // 項がない場合はフォールバックとして条番号のみをブロック配置
      if (paragraphs.length === 0 && titleText) {
        const title = document.createElement('div');
        title.className = 'egov-ext-preview-title';
        title.textContent = titleText;
        body.appendChild(title);
      }

      for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
        const p = paragraphs[pIdx];
        const pDiv = document.createElement('div');
        pDiv.className = 'egov-ext-preview-paragraph';

        // 目的の項と一致する場合、ハイライトクラスを付与
        const rawNum = (p['-Num'] || p.ParagraphNum || '').toString().trim();
        const normPNum = rawNum.replace(/[０-９]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0));
        const isTargetPr = targetPrNum && (normPNum === targetPrNum || (targetPrNum === '1' && pIdx === 0 && !normPNum));
        if (isTargetPr) {
          pDiv.classList.add('egov-ext-preview-paragraph--target');
        }

        // 第1項（pIdx === 0）かつ条番号が存在する場合、法令の正式表示に従い第1項先頭に条番号を全角1文字空けてインライン配置
        if (pIdx === 0 && titleText) {
          const titleSpan = document.createElement('span');
          titleSpan.className = 'egov-ext-preview-title';
          titleSpan.textContent = titleText;
          pDiv.appendChild(titleSpan);
          pDiv.appendChild(document.createTextNode('　'));
        }

        // 項番号。古い法令（ParagraphNum が空）は、e-Gov の本文と同じく丸数字（②）で出す。
        // 空のまま出さないと、第二項以降が前の項の続きに見える
        let rawParagraphNum = (p.ParagraphNum || '').toString().trim();
        if (!rawParagraphNum && pIdx > 0) {
          const n = parseInt(normPNum, 10) || (pIdx + 1);
          rawParagraphNum = circledNumber(n);
        }
        if (rawParagraphNum) {
          const numSpan = document.createElement('span');
          numSpan.className = 'egov-ext-preview-paragraph-num ParagraphNum' + (p.ParagraphNum ? '' : ' egov-ext-preview-paragraph-num--circled');
          let numText = rawParagraphNum;
          if (ext.settings && ext.settings.horizontal && ext.convertParagraphNumToHorizontal) {
            numText = ext.convertParagraphNumToHorizontal(numText).trim();
          }
          numSpan.textContent = `${numText}　`;
          pDiv.appendChild(numSpan);
        }

        if (p.ParagraphSentence) {
          const pSentence = document.createElement('span');
          pSentence.className = 'egov-ext-preview-sentence';
          pSentence.appendChild(parseSentenceToDOM(p.ParagraphSentence, terms));
          pDiv.appendChild(pSentence);
        }

        // 号（Item）
        if (p.Item) {
          const items = Array.isArray(p.Item) ? p.Item : [p.Item];
          for (let itIdx = 0; itIdx < items.length; itIdx++) {
            const it = items[itIdx];
            const itemDiv = document.createElement('div');
            itemDiv.className = 'egov-ext-preview-item';

            // 号の番号（Num 属性。無ければ号の見出し「三の二」から読む）。並び順で合わせるのは、どちらも無いときだけ
            // （号が「一、二、二の二、三」と並ぶ条で第三号を指したとき、並びで4番目の「三」だけに付ける）
            const normItNum = itemNumKey(it['-Num']) || itemNumKey(it.ItemTitle);
            const itMatches = normItNum ? normItNum === targetItNum : targetItNum === String(itIdx + 1);
            // 号は、目的の項の中のものだけに印を付ける（項を指していれば、ほかの項の同じ番号の号には付けない）
            if (targetItNum && (!targetPrNum || isTargetPr) && itMatches) {
              itemDiv.classList.add('egov-ext-preview-item--target');
            }

            if (it.ItemTitle) {
              const itTitle = document.createElement('span');
              itTitle.className = 'egov-ext-preview-item-title ItemTitle';
              let titleText = it.ItemTitle.trim();
              if (ext.settings && ext.settings.horizontal && ext.convertItemTitleToHorizontal) {
                titleText = ext.convertItemTitleToHorizontal(titleText).trim();
              }
              itTitle.textContent = `${titleText}　`;
              itemDiv.appendChild(itTitle);
            }

            if (it.ItemSentence) {
              const itSentence = document.createElement('span');
              itSentence.className = 'egov-ext-preview-sentence';
              itSentence.appendChild(parseSentenceToDOM(it.ItemSentence, terms));
              itemDiv.appendChild(itSentence);
            }

            // イ、ロ、ハ... (Subitem1)
            if (it.Subitem1) {
              const subitems = Array.isArray(it.Subitem1) ? it.Subitem1 : [it.Subitem1];
              for (const sub of subitems) {
                const subDiv = document.createElement('div');
                subDiv.className = 'egov-ext-preview-subitem';

                if (sub.Subitem1Title) {
                  const subTitle = document.createElement('span');
                  subTitle.className = 'egov-ext-preview-subitem-title';
                  subTitle.textContent = `${sub.Subitem1Title} `;
                  subDiv.appendChild(subTitle);
                }

                if (sub.Subitem1Sentence) {
                  const subSentence = document.createElement('span');
                  subSentence.className = 'egov-ext-preview-sentence';
                  subSentence.appendChild(parseSentenceToDOM(sub.Subitem1Sentence, terms));
                  subDiv.appendChild(subSentence);
                }

                // （１）、（２）... (Subitem2)
                if (sub.Subitem2) {
                  const sub2items = Array.isArray(sub.Subitem2) ? sub.Subitem2 : [sub.Subitem2];
                  for (const s2 of sub2items) {
                    const s2Div = document.createElement('div');
                    s2Div.className = 'egov-ext-preview-subitem2';

                    if (s2.Subitem2Title) {
                      const s2Title = document.createElement('span');
                      s2Title.className = 'egov-ext-preview-subitem-title';
                      s2Title.textContent = `${s2.Subitem2Title} `;
                      s2Div.appendChild(s2Title);
                    }

                    if (s2.Subitem2Sentence) {
                      const s2Sentence = document.createElement('span');
                      s2Sentence.className = 'egov-ext-preview-sentence';
                      s2Sentence.appendChild(parseSentenceToDOM(s2.Subitem2Sentence, terms));
                      s2Div.appendChild(s2Sentence);
                    }

                    subDiv.appendChild(s2Div);
                  }
                }

                itemDiv.appendChild(subDiv);
              }
            }

            pDiv.appendChild(itemDiv);
          }
        }

        body.appendChild(pDiv);
      }
    }

    container.appendChild(body);
    return container;
  }

  function buildPreviewHeader(lawName, path, targetUrl) {
    const header = document.createElement('div');
    header.className = 'egov-ext-tip-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'egov-ext-tip-header-title';

    let cleanLawName = (lawName || '').trim();
    const cleanPath = (path || '').trim();
    if (cleanPath && cleanLawName.endsWith(cleanPath)) {
      cleanLawName = cleanLawName.slice(0, -cleanPath.length).trim();
    }
    titleWrap.textContent = cleanPath ? `${cleanLawName} ${cleanPath}`.trim() : cleanLawName;
    header.appendChild(titleWrap);

    if (targetUrl && ext.createTipActionButton) {
      const openBtn = ext.createTipActionButton({
        icon: 'open',
        label: '開く',
        title: '別タブでこの条文を開く',
        url: targetUrl,
        onClick: () => {
          window.open(targetUrl, '_blank', 'noopener,noreferrer');
        }
      });
      header.appendChild(openBtn);
    }
    return header;
  }

  function createLoadingView(lawName, path, targetUrl) {
    const container = document.createElement('div');
    container.className = 'egov-ext-preview-container';
    container.appendChild(buildPreviewHeader(lawName, path, targetUrl));

    const loading = document.createElement('div');
    loading.className = 'egov-ext-tip-loading';
    loading.innerHTML = '<span class="egov-ext-tip-spinner"></span>条文を読み込み中...';
    container.appendChild(loading);

    return container;
  }

  function createErrorView(lawName, path, msg, targetUrl) {
    const container = document.createElement('div');
    container.className = 'egov-ext-preview-container';
    container.appendChild(buildPreviewHeader(lawName, path, targetUrl));

    const error = document.createElement('div');
    error.className = 'egov-ext-tip-error';
    error.textContent = msg || '条文データの取得に失敗しました';
    container.appendChild(error);

    return container;
  }

  function createHtmlNoticeView(lawName, path, targetUrl) {
    const container = document.createElement('div');
    container.className = 'egov-ext-preview-container';
    container.appendChild(buildPreviewHeader(lawName, path, targetUrl));

    const notice = document.createElement('div');
    notice.className = 'egov-ext-tip-error';
    notice.textContent = '本法令はHTML形式のためプレビューできません。クリックして直接ご覧ください。';
    container.appendChild(notice);

    return container;
  }


  // 外部モジュール（refer_popup.js 等）連携用に公開
  ext.createLoadingView = createLoadingView;
  ext.createErrorView = createErrorView;
  ext.renderArticlePreview = renderArticlePreview;
  ext.findTargetArticle = findTargetArticle;
  ext.findTargetArticleNodeInXml = findTargetArticleNodeInXml;
  ext.xmlNodeToContent = xmlNodeToContent;

  // テスト検証用に内部関数をエクスポート
  if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'test') {
    ext._testCitation = {
      extractHighlightTerms,
      renderArticlePreview,
      highlightTextNode,
      findTargetArticle,
      getOrFetchArticlePreview,
      fetchLawXmlDocument,
      findTargetArticleNodeInXml,
      xmlNodeToContent,
      fetchArticlePreviewFromXml,
      selectRevision,
      get inFlightFetches() { return inFlightFetches; },
      get activePreviewLink() { return activePreviewLink; }
    };
  }

})(window.egovExt);
