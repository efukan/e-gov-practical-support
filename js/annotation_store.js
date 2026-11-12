/**
 * annotation_store.js
 *
 * マーカー・メモの保存。条文ページ（content script）・ポップアップ・設定画面の3か所から読み込まれる。
 *
 * 保存先は2つから選ぶ（どちらを使うかは端末ごとに chrome.storage.local の egovAnnotationMode に置く）。
 * - 端末の中（初期値）: chrome.storage.local に、法令ごとに1つの配列（egovNotes:<法令ID>）で置く。量の上限はほぼ無い
 * - 同期: chrome.storage.sync に、1件ずつ別の項目（egovMk:<法令ID>:<ID>）で置く。同期ストレージは全体で約100KB・
 *   1項目8KB・最大512項目しかなく、お気に入り（最大300件）と分け合うので、マーカー・メモの枠を
 *   ANNOTATION_SYNC_BUDGET バイト・ANNOTATION_SYNC_MAX_ITEMS 件に決め、メモの長さにも上限を設ける
 *
 * 1件の形（同期の容量を節約するため短い名前にしている）:
 *   { id, k: 'text'|'provision', p: 条・項・号の要素ID, l: 「第6条第1項」のような名前,
 *     q: 選んだ語句, b: その前の数文字, f: その後の数文字, o: 語句の位置の目安, c: 色(1〜3), m: メモ, a: 作った日時, u: 直した日時 }
 */

window.egovExt = window.egovExt || {};

(function(ext) {

  /** 保存先（'local' | 'sync'）を置く chrome.storage.local のキー。端末ごとに選ぶ */
  ext.ANNOTATION_MODE_KEY = 'egovAnnotationMode';

  const LOCAL_PREFIX = 'egovNotes:';
  const SYNC_PREFIX = 'egovMk:';

  /** 同期のときに、マーカー・メモに使ってよい大きさ（バイト）と件数 */
  ext.ANNOTATION_SYNC_BUDGET = 60 * 1024;
  ext.ANNOTATION_SYNC_MAX_ITEMS = 180;

  /** chrome.storage.sync 全体（お気に入り・設定等を含む）のブラウザ上限 */
  const CHROME_SYNC_TOTAL_BYTES = 102400;
  const CHROME_SYNC_TOTAL_ITEMS = 512;

  /** メモの長さの上限（文字）。同期のときは1項目8KBに収まるよう短くする */
  ext.ANNOTATION_MEMO_MAX = Object.freeze({ local: 5000, sync: 500 });

  /** 選んだ語句の長さの上限（文字） */
  ext.ANNOTATION_QUOTE_MAX = 300;

  /** 書き出したファイルの形式名 */
  const EXPORT_FORMAT = 'egov-himotoki-annotations';

  /**
   * 法令名の控え（法令ID → {t: 法令名, n: 法令番号}）を置く chrome.storage.local のキー。
   * マーカー・メモには容量を節約するため法令名を入れていないので、一覧で法令名を出すためにこの端末で覚えておく
   */
  const LAW_TITLES_KEY = 'egovLawTitles';
  const LAW_TITLES_MAX = 1000;

  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const FORBIDDEN_LAW_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  let annotationWriteQueue = Promise.resolve();
  function withAnnotationLock(fn) {
    const next = annotationWriteQueue.then(fn, fn);
    annotationWriteQueue = next.catch(() => {});
    return next;
  }

  let titleWriteQueue = Promise.resolve();
  function withTitleLock(fn) {
    const next = titleWriteQueue.then(fn, fn);
    titleWriteQueue = next.catch(() => {});
    return next;
  }

  /**
   * 同期ストレージでの大きさ（キーの長さ＋値を JSON にした長さ。UTF-8 のバイト数で数える）
   * @param {string} key
   * @param {*} value
   * @returns {number}
   */
  function byteSize(key, value) {
    const text = key + JSON.stringify(value);
    return encoder ? encoder.encode(text).length : unescape(encodeURIComponent(text)).length;
  }
  ext.annotationByteSize = byteSize;

  /**
   * 失敗したときの利用者向けの説明
   * @param {{reason?: string}} result
   * @returns {string}
   */
  ext.describeAnnotationError = function(result) {
    switch (result && result.reason) {
      case 'tooLong':
        return `メモが長すぎます（同期しているときは${ext.ANNOTATION_MEMO_MAX.sync}字、していないときは${ext.ANNOTATION_MEMO_MAX.local}字まで）`;
      case 'quoteTooLong':
        return `選んだ範囲が長すぎます（${ext.ANNOTATION_QUOTE_MAX}字まで）`;
      case 'full':
        return '同期できるマーカー・メモの量がいっぱいです。使わないものを消すか、設定画面で保存先を「この端末の中」にしてください';
      case 'quota':
        return 'ブラウザの同期の保存容量がいっぱいで保存できませんでした';
      default:
        return 'マーカー・メモを保存できませんでした。もう一度お試しください';
    }
  };

  /**
   * いまの保存先
   * @returns {Promise<'local'|'sync'>}
   */
  ext.getAnnotationMode = async function() {
    try {
      const result = await chrome.storage.local.get(ext.ANNOTATION_MODE_KEY);
      return result && result[ext.ANNOTATION_MODE_KEY] === 'sync' ? 'sync' : 'local';
    } catch (e) {
      return 'local';
    }
  };

  /** 短い ID（同期の容量を節約するため8文字） */
  ext.newAnnotationId = function() {
    return (Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 6)).slice(0, 8);
  };

  function syncKey(lawId, id) {
    return `${SYNC_PREFIX}${lawId}:${id}`;
  }

  function stripId(ann) {
    const v = Object.assign({}, ann);
    delete v.id;
    return v;
  }

  /**
   * ある保存先から、法令ごとのマーカー・メモをすべて読む
   * @param {'local'|'sync'} mode
   * @returns {Promise<Map<string, Object[]>>} 法令ID → 一覧
   */
  async function readAll(mode) {
    const byLaw = new Map();
    const area = mode === 'sync' ? chrome.storage.sync : chrome.storage.local;
    const all = (await area.get(null)) || {};
    Object.keys(all).forEach(key => {
      if (mode === 'local' && key.startsWith(LOCAL_PREFIX) && Array.isArray(all[key])) {
        byLaw.set(key.slice(LOCAL_PREFIX.length), all[key].filter(a => a && a.id));
      } else if (mode === 'sync' && key.startsWith(SYNC_PREFIX) && all[key]) {
        const rest = key.slice(SYNC_PREFIX.length);
        const sep = rest.lastIndexOf(':');
        if (sep <= 0) return;
        const lawId = rest.slice(0, sep);
        const list = byLaw.get(lawId) || [];
        list.push(Object.assign({ id: rest.slice(sep + 1) }, all[key]));
        byLaw.set(lawId, list);
      }
    });
    byLaw.forEach(list => list.sort((x, y) => (x.a || 0) - (y.a || 0)));
    return byLaw;
  }

  /**
   * 法令のマーカー・メモを読む（作った順）
   * @param {string} lawId
   * @returns {Promise<Object[]>}
   */
  ext.loadAnnotations = async function(lawId) {
    if (!lawId) return [];
    try {
      const mode = await ext.getAnnotationMode();
      if (mode === 'local') {
        const key = LOCAL_PREFIX + lawId;
        const result = await chrome.storage.local.get(key);
        const list = result && result[key];
        return Array.isArray(list) ? list.filter(a => a && a.id) : [];
      }
      return (await readAll('sync')).get(lawId) || [];
    } catch (e) {
      console.error('egov-ext: マーカー・メモの読み込みに失敗しました:', e);
      return [];
    }
  };

  /**
   * すべての法令のマーカー・メモを読む
   * @returns {Promise<Map<string, Object[]>>}
   */
  ext.loadAllAnnotations = async function() {
    try {
      return await readAll(await ext.getAnnotationMode());
    } catch (e) {
      console.error('egov-ext: マーカー・メモの読み込みに失敗しました:', e);
      return new Map();
    }
  };

  /**
   * 同期ストレージでマーカー・メモが使っている量
   * @param {Object} [all] - chrome.storage.sync.get(null) の結果（あれば読み直さない）
   * @returns {Promise<{bytes: number, items: number, budget: number, maxItems: number}>}
   */
  ext.getAnnotationSyncUsage = async function(all) {
    const data = all || (await chrome.storage.sync.get(null)) || {};
    let bytes = 0;
    let items = 0;
    Object.keys(data).forEach(key => {
      if (!key.startsWith(SYNC_PREFIX)) return;
      bytes += byteSize(key, data[key]);
      items++;
    });
    return { bytes, items, budget: ext.ANNOTATION_SYNC_BUDGET, maxItems: ext.ANNOTATION_SYNC_MAX_ITEMS };
  };

  /**
   * 保存できる形か（長さ）を確かめる
   * @param {Object} ann
   * @param {'local'|'sync'} mode
   * @returns {string|null} だめな理由
   */
  function validate(ann, mode) {
    if ((ann.m || '').length > ext.ANNOTATION_MEMO_MAX[mode]) return 'tooLong';
    if ((ann.q || '').length > ext.ANNOTATION_QUOTE_MAX) return 'quoteTooLong';
    return null;
  }

  /**
   * マーカー・メモを1件保存する（同じ ID があれば置き換える）
   * @param {string} lawId
   * @param {Object} ann
   * @returns {Promise<{ok: boolean, reason?: string}>}
   */
  ext.saveAnnotation = function(lawId, ann) {
    return withAnnotationLock(async () => {
      try {
        const mode = await ext.getAnnotationMode();
        const invalid = validate(ann, mode);
        if (invalid) return { ok: false, reason: invalid };
        const value = Object.assign({}, ann, { u: Date.now() });
        if (!value.a) value.a = value.u;

        if (mode === 'local') {
          const key = LOCAL_PREFIX + lawId;
          const result = await chrome.storage.local.get(key);
          const list = Array.isArray(result && result[key]) ? result[key] : [];
          const index = list.findIndex(a => a.id === value.id);
          if (index >= 0) list[index] = value;
          else list.push(value);
          await chrome.storage.local.set({ [key]: list });
          return { ok: true };
        }

        const key = syncKey(lawId, value.id);
        const all = (await chrome.storage.sync.get(null)) || {};
        const usage = await ext.getAnnotationSyncUsage(all);
        const stored = stripId(value);
        const before = all[key] ? byteSize(key, all[key]) : 0;
        const after = byteSize(key, stored);
        const allKeys = Object.keys(all);
        const totalBytes = allKeys.reduce((sum, k) => sum + byteSize(k, all[k]), 0);
        const totalItems = allKeys.length + (all[key] ? 0 : 1);
        if (!all[key] && usage.items >= ext.ANNOTATION_SYNC_MAX_ITEMS) return { ok: false, reason: 'full' };
        if (usage.bytes - before + after > ext.ANNOTATION_SYNC_BUDGET) return { ok: false, reason: 'full' };
        if (totalItems > CHROME_SYNC_TOTAL_ITEMS || (totalBytes - before + after) > CHROME_SYNC_TOTAL_BYTES) {
          return { ok: false, reason: 'full' };
        }
        await chrome.storage.sync.set({ [key]: stored });
        return { ok: true };
      } catch (e) {
        const quota = /quota/i.test(String(e && e.message));
        (quota ? console.debug : console.error)('egov-ext: マーカー・メモの保存に失敗しました:', e);
        return { ok: false, reason: quota ? 'quota' : 'error' };
      }
    });
  };

  /**
   * マーカー・メモを1件消す
   * @param {string} lawId
   * @param {string} id
   * @returns {Promise<{ok: boolean}>}
   */
  ext.removeAnnotation = function(lawId, id) {
    return withAnnotationLock(async () => {
      try {
        const mode = await ext.getAnnotationMode();
        if (mode === 'local') {
          const key = LOCAL_PREFIX + lawId;
          const result = await chrome.storage.local.get(key);
          const list = (Array.isArray(result && result[key]) ? result[key] : []).filter(a => a.id !== id);
          if (list.length > 0) await chrome.storage.local.set({ [key]: list });
          else await chrome.storage.local.remove(key);
        } else {
          await chrome.storage.sync.remove(syncKey(lawId, id));
        }
        return { ok: true };
      } catch (e) {
        console.error('egov-ext: マーカー・メモの削除に失敗しました:', e);
        return { ok: false, reason: 'error' };
      }
    });
  };

  /**
   * 法令ごとの一覧を、指定した保存先へ書く（同期の枠・長さを確かめてから）
   * @param {Map<string, Object[]>} byLaw
   * @param {'local'|'sync'} mode
   * @returns {Promise<{ok: boolean, reason?: string, mode?: 'local'|'sync', bytes?: number, items?: number, tooLong?: number}>}
   */
  async function writeAll(byLaw, mode) {
    let tooLong = 0;
    let quoteTooLong = 0;
    byLaw.forEach(list => list.forEach(a => {
      const reason = validate(a, mode);
      if (reason === 'tooLong') tooLong++;
      else if (reason === 'quoteTooLong') quoteTooLong++;
    }));
    if (tooLong > 0) return { ok: false, reason: 'tooLong', mode, tooLong };
    if (quoteTooLong > 0) return { ok: false, reason: 'quoteTooLong', mode, tooLong: quoteTooLong };

    if (mode === 'local') {
      const items = {};
      byLaw.forEach((list, lawId) => { if (list.length) items[LOCAL_PREFIX + lawId] = list; });
      if (Object.keys(items).length) await chrome.storage.local.set(items);
      return { ok: true };
    }
    const items = {};
    let bytes = 0;
    let count = 0;
    byLaw.forEach((list, lawId) => list.forEach(a => {
      const key = syncKey(lawId, a.id);
      const value = stripId(a);
      items[key] = value;
      bytes += byteSize(key, value);
      count++;
    }));
    const existingAll = (await chrome.storage.sync.get(null)) || {};
    let otherBytes = 0;
    let otherItems = 0;
    Object.keys(existingAll).forEach(k => {
      if (k.startsWith(SYNC_PREFIX)) return;
      otherBytes += byteSize(k, existingAll[k]);
      otherItems++;
    });
    if (
      bytes > ext.ANNOTATION_SYNC_BUDGET ||
      count > ext.ANNOTATION_SYNC_MAX_ITEMS ||
      (otherBytes + bytes) > CHROME_SYNC_TOTAL_BYTES ||
      (otherItems + count) > CHROME_SYNC_TOTAL_ITEMS
    ) {
      return { ok: false, reason: 'full', bytes, items: count };
    }
    if (count) await chrome.storage.sync.set(items); // まとめて1回の書き込みにする（1分120回の上限）
    return { ok: true, bytes, items: count };
  }

  function mergeLawAnnotationMaps(baseMap, incomingMap) {
    incomingMap.forEach((inList, lawId) => {
      const existing = (baseMap.get(lawId) || []).slice();
      inList.forEach(item => {
        const idx = existing.findIndex(a => a.id === item.id);
        if (idx < 0) {
          existing.push(item);
        } else if ((existing[idx].u || existing[idx].a || 0) < (item.u || item.a || 0)) {
          existing[idx] = item;
        }
      });
      baseMap.set(lawId, existing);
    });
    return baseMap;
  }

  /**
   * 保存先を切り替え、いまある分をすべて移す。移せないとき（同期の枠を超える・メモが長すぎる）は切り替えない
   * @param {'local'|'sync'} target
   * @returns {Promise<{ok: boolean, reason?: string, mode?: 'local'|'sync', bytes?: number, items?: number, tooLong?: number}>}
   */
  ext.setAnnotationMode = function(target) {
    return withAnnotationLock(async () => {
      const current = await ext.getAnnotationMode();
      if (current === target) return { ok: true };
      try {
        const sourceByLaw = await readAll(current);
        const targetByLaw = await readAll(target);
        const merged = mergeLawAnnotationMaps(targetByLaw, sourceByLaw);
        const written = await writeAll(merged, target);
        if (!written.ok) return written;
        await chrome.storage.local.set({ [ext.ANNOTATION_MODE_KEY]: target });
        // 移し終えてから、元の保存先から消す
        if (current === 'local') {
          const keys = Array.from(sourceByLaw.keys()).map(id => LOCAL_PREFIX + id);
          if (keys.length) await chrome.storage.local.remove(keys);
        } else {
          const keys = [];
          sourceByLaw.forEach((list, lawId) => list.forEach(a => keys.push(syncKey(lawId, a.id))));
          if (keys.length) await chrome.storage.sync.remove(keys);
        }
        return Object.assign({ ok: true }, written);
      } catch (e) {
        const quota = /quota/i.test(String(e && e.message));
        (quota ? console.debug : console.error)('egov-ext: 保存先の切り替えに失敗しました:', e);
        return { ok: false, reason: quota ? 'quota' : 'error' };
      }
    });
  };

  // ---------------------------------------------------------------------------
  // 法令名の控え
  // ---------------------------------------------------------------------------

  /**
   * 法令名として使えるか（空や、サイトの名前「e-Gov 法令検索」でない）
   * @param {string} title
   * @returns {boolean}
   */
  function isUsableLawTitle(title) {
    const t = String(title || '').replace(/\s+/g, '');
    return !!t && !/^e-?Gov法令検索$/i.test(t);
  }
  ext.isUsableLawTitle = isUsableLawTitle;

  /**
   * 法令名を覚えておく（マーカー・メモを付けた法令を開いたとき・読み込んだときに呼ぶ）
   * @param {string} lawId
   * @param {string} title
   * @param {string} [lawNum]
   */
  ext.rememberLawTitle = function(lawId, title, lawNum) {
    if (!lawId || !isUsableLawTitle(title)) return Promise.resolve();
    return withTitleLock(async () => {
      try {
        const result = await chrome.storage.local.get(LAW_TITLES_KEY);
        const titles = (result && result[LAW_TITLES_KEY]) || {};
        const current = titles[lawId];
        if (current && current.t === title && (current.n || '') === (lawNum || current.n || '')) return;
        titles[lawId] = { t: title, n: lawNum || (current && current.n) || '', s: Date.now() };
        const ids = Object.keys(titles);
        if (ids.length > LAW_TITLES_MAX) {
          ids.sort((x, y) => (titles[x].s || 0) - (titles[y].s || 0)).slice(0, ids.length - LAW_TITLES_MAX).forEach(id => delete titles[id]);
        }
        await chrome.storage.local.set({ [LAW_TITLES_KEY]: titles });
      } catch (e) {
        console.debug('egov-ext: 法令名を覚えられませんでした:', e);
      }
    });
  };

  /**
   * 覚えている法令名（法令ID → {t, n}）
   * @returns {Promise<Object<string, {t: string, n: string}>>}
   */
  ext.getLawTitles = async function() {
    try {
      const result = await chrome.storage.local.get(LAW_TITLES_KEY);
      const titles = (result && result[LAW_TITLES_KEY]) || {};
      // 3.0.0 の開発中に、開いた直後のタブの題名「e-Gov 法令検索」を法令名として覚えてしまったものは使わない
      Object.keys(titles).forEach(id => {
        if (!titles[id] || !isUsableLawTitle(titles[id].t)) delete titles[id];
      });
      return titles;
    } catch (e) {
      return {};
    }
  };

  /**
   * 法令名が分からないときに、法令IDから法令番号を組み立てる（例: 325AC0000000201 → 昭和25年法律第201号）。
   * 法令IDの頭は「元号（1 明治・2 大正・3 昭和・4 平成・5 令和）＋年2桁＋種別」
   * @param {string} lawId
   * @returns {string}
   */
  ext.describeLawId = function(lawId) {
    const m = String(lawId || '').match(/^([1-5])(\d{2})(AC|CO|IO)0*(\d+)$/);
    if (!m) return `法令ID ${lawId}`;
    const era = { 1: '明治', 2: '大正', 3: '昭和', 4: '平成', 5: '令和' }[m[1]];
    const kind = { AC: '法律', CO: '政令', IO: '勅令' }[m[3]];
    return `${era}${Number(m[2])}年${kind}第${Number(m[4])}号`;
  };

  // ---------------------------------------------------------------------------
  // 一覧の検索
  // ---------------------------------------------------------------------------

  const KANJI_DIGITS = { '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  const KANJI_UNITS = { '十': 10, '百': 100, '千': 1000 };
  const KANJI_LARGE_UNITS = { '万': 10000, '億': 100000000, '兆': 1000000000000 };

  /** 漢数字の並び（「七十七」「二〇二六」「10万」など）を算用数字にする */
  function kanjiRunToArabic(run) {
    if (!/[十百千万億兆]/.test(run)) {
      return run.replace(/[〇一二三四五六七八九]/g, c => String(KANJI_DIGITS[c]));
    }
    let total = 0;
    let section = 0;
    let digit = 0;
    let hasDigit = false;
    let hasSection = false;
    let i = 0;
    const leadMatch = run.match(/^[0-9]+/);
    if (leadMatch) {
      digit = parseInt(leadMatch[0], 10);
      hasDigit = true;
      i = leadMatch[0].length;
    }
    for (; i < run.length; i++) {
      const c = run[i];
      if (KANJI_DIGITS[c] !== undefined) {
        digit = digit * 10 + KANJI_DIGITS[c];
        hasDigit = true;
      } else if (KANJI_UNITS[c]) {
        if (!hasDigit) digit = 1;
        section += digit * KANJI_UNITS[c];
        digit = 0;
        hasDigit = false;
        hasSection = true;
      } else if (KANJI_LARGE_UNITS[c]) {
        if (hasDigit) section += digit;
        if (!hasSection && !hasDigit) section = 1;
        total += section * KANJI_LARGE_UNITS[c];
        section = 0;
        digit = 0;
        hasDigit = false;
        hasSection = false;
      }
    }
    if (hasDigit) section += digit;
    const value = total + section;
    if (!Number.isSafeInteger(value)) return run;
    return String(value);
  }

  /**
   * 検索のために文字をそろえる（全角英数は半角に、大文字は小文字に、空白は除き、漢数字は算用数字に）。
   * 「第７７条」「第七十七条」「第77条」を同じものとして探せるようにする
   * @param {string} text
   * @returns {string}
   */
  ext.normalizeForSearch = function(text) {
    return String(text || '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/\s+/g, '')
      .replace(/(?:[0-9]+(?=[十百千万億兆]))?[〇一二三四五六七八九十百千万億兆]+/g, kanjiRunToArabic);
  };

  /**
   * すべてのマーカー・メモを書き出す形にする（法令名の控えも添える）
   * @returns {Promise<{format: string, version: number, exportedAt: string, laws: Object<string, Object[]>, titles: Object}>}
   */
  ext.exportAnnotations = async function() {
    const byLaw = await ext.loadAllAnnotations();
    const known = await ext.getLawTitles();
    const laws = {};
    const titles = {};
    byLaw.forEach((list, lawId) => {
      if (!list.length) return;
      laws[lawId] = list;
      if (known[lawId]) titles[lawId] = { t: known[lawId].t, n: known[lawId].n || '' };
    });
    return { format: EXPORT_FORMAT, version: 1, exportedAt: new Date().toISOString(), laws, titles };
  };

  /**
   * 書き出したものを読み込む。同じ ID は、直した日時の新しいほうを残す
   * @param {Object} data
   * @returns {Promise<{ok: boolean, reason?: string, added?: number, updated?: number}>}
   */
  ext.importAnnotations = function(data) {
    if (!data || data.format !== EXPORT_FORMAT || typeof data.laws !== 'object' || data.laws === null || Array.isArray(data.laws)) {
      return Promise.resolve({ ok: false, reason: 'format' });
    }
    return withAnnotationLock(async () => {
      try {
        const mode = await ext.getAnnotationMode();
        const byLaw = await readAll(mode);
        let added = 0;
        let updated = 0;
        const maxValidTimestamp = 8.64e15;
        const addedIdsByLaw = new Map();
        Object.keys(data.laws).forEach(lawId => {
          if (FORBIDDEN_LAW_KEYS.has(lawId) || !/^[0-9A-Za-z_]+$/.test(lawId) || !Array.isArray(data.laws[lawId])) return;
          const list = byLaw.get(lawId) || [];
          let addedSet = addedIdsByLaw.get(lawId);
          if (!addedSet) {
            addedSet = new Set();
            addedIdsByLaw.set(lawId, addedSet);
          }
          data.laws[lawId].forEach(incoming => {
            if (!incoming || typeof incoming.id !== 'string' || typeof incoming.p !== 'string') return;
            const cleanId = incoming.id.replace(/:/g, '').trim().slice(0, 16);
            const cleanP = incoming.p.trim().slice(0, 128);
            if (!cleanId || !cleanP) return;
            const now = Date.now();
            const oRaw = Number(incoming.o);
            const aRaw = Number(incoming.a);
            const uRaw = Number(incoming.u);
            const clean = {
              id: cleanId,
              k: incoming.k === 'provision' ? 'provision' : 'text',
              p: cleanP,
              l: String(incoming.l || '').slice(0, 128),
              q: String(incoming.q || ''),
              b: String(incoming.b || '').slice(0, 64),
              f: String(incoming.f || '').slice(0, 64),
              o: Number.isFinite(oRaw) && oRaw >= 0 ? Math.floor(oRaw) : 0,
              c: [1, 2, 3].includes(incoming.c) ? incoming.c : 1,
              m: String(incoming.m || ''),
              a: Number.isFinite(aRaw) && aRaw > 0 && aRaw <= maxValidTimestamp ? aRaw : now,
              u: Number.isFinite(uRaw) && uRaw > 0 && uRaw <= maxValidTimestamp ? uRaw : now
            };
            const index = list.findIndex(a => a.id === clean.id);
            if (index < 0) {
              list.push(clean);
              addedSet.add(clean.id);
              added++;
            } else if ((list[index].u || 0) < clean.u) {
              list[index] = clean;
              if (!addedSet.has(clean.id)) updated++;
            }
          });
          if (list.length > 0) {
            byLaw.set(lawId, list);
          }
        });
        if (added > 0 || updated > 0) {
          const written = await writeAll(byLaw, mode);
          if (!written.ok) return written;
        }
        // 書き出したときの法令名の控えも取り込む（この端末で開いたことのない法令の名前を出せるように）
        if (data.titles && typeof data.titles === 'object' && !Array.isArray(data.titles)) {
          for (const lawId of Object.keys(data.titles)) {
            if (FORBIDDEN_LAW_KEYS.has(lawId) || !/^[0-9A-Za-z_]+$/.test(lawId)) continue;
            const meta = data.titles[lawId];
            if (meta && typeof meta.t === 'string') {
              await ext.rememberLawTitle(lawId, meta.t.slice(0, 200), String(meta.n || '').slice(0, 100));
            }
          }
        }
        return { ok: true, added, updated };
      } catch (e) {
        const quota = /quota/i.test(String(e && e.message));
        (quota ? console.debug : console.error)('egov-ext: マーカー・メモの読み込みに失敗しました:', e);
        return { ok: false, reason: quota ? 'quota' : 'error' };
      }
    });
  };

  /**
   * マーカー・メモが（このタブ・別のタブ・同期している別の端末で）変わったら呼ぶ
   * @param {Function} callback
   */
  ext.onAnnotationsChanged = function(callback) {
    if (!chrome.storage || !chrome.storage.onChanged) return;
    chrome.storage.onChanged.addListener((changes, areaName) => {
      const keys = Object.keys(changes || {});
      const hit = keys.some(key =>
        (areaName === 'local' && (key.startsWith(LOCAL_PREFIX) || key === ext.ANNOTATION_MODE_KEY)) ||
        (areaName === 'sync' && key.startsWith(SYNC_PREFIX)));
      if (hit) callback();
    });
  };

})(window.egovExt);
