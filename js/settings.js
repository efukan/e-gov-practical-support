/**
 * settings.js
 *
 * 拡張機能の設定に関する唯一の情報源（single source of truth）。
 * content script・popup・options ページのすべてから読み込まれる。
 *
 * - DEFAULT_SETTINGS : 全機能のデフォルト値
 * - loadSettings()   : chrome.storage.sync から読み込み、デフォルト値とマージして返す
 * - saveSettings()   : chrome.storage.sync へ保存する
 * - initSettingsUI() : popup.html / options.html 共通のトグルUI初期化
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  /**
   * 設定の保存先となる chrome.storage.sync のキー名
   * @type {string}
   */
  ext.SETTINGS_STORAGE_KEY = 'egovSettings';

  /**
   * 全機能のデフォルト値。すべて true（オン）。
   * 機能を追加する場合はここだけを変更すればよい。
   * @type {Readonly<Object<string, boolean>>}
   */
  ext.DEFAULT_SETTINGS = Object.freeze({
    global: true,
    scrollspy: true,
    popup: true,
    definition: true,
    // 政令・省令で、親の法律（「以下「法」という」の法律）の定義語も引く。定義語ホバー辞書がオンのときだけ働く
    parentDefinition: true,
    // 定義語の薄い背景色（マーカー）。オフのときは色と点線の下線だけで示す。
    // 初期値はオフ（3.0.0 から）。それより前から使っている人はオンのまま（LEGACY_DEFAULTS と background.js）
    definitionMarker: false,
    newtab: true,
    dim: true,
    jump: true,
    horizontal: true,
    conjunction: true,
    fastrender: true,
    citation: true,
    // 条文ページ右上の「☆ お気に入り追加」ボタン。お気に入りの一覧はポップアップから開く
    favorite: true,
    // 条文ページ右上の切り替えボタンの組（算用数字・括弧・接続詞・定義語・被引用・参照元・マーカーをその場でオン・オフ）
    quickToggle: true,
    // 同じ法令の中の参照元（逆引き）。条・項・号の番号の横に、そこを参照している箇所の数の印を付ける
    backref: true,
    // 条文へのマーカー・メモ（語句に色を付ける・項や号にメモを残す）。オフにしても保存したものは消えない
    marker: true,
    // 「政令で定める」「◯◯省令で定める」に印を付け、押すと施行令・施行規則の委任を受けている条を出す
    delegation: true,
    definitionColor: '#00695c'
  });

  /**
   * 後から足した設定のうち、初期値をオフにしたもの。それより前に保存した設定（このキーが無い）では、
   * これまでの見た目を変えないよう、ここの値を使う
   */
  ext.LEGACY_DEFAULTS = Object.freeze({
    definitionMarker: true
  });

  /**
   * 保存してある設定を、初期値に重ねる。保存した設定に無いキーのうち LEGACY_DEFAULTS にあるものは、その値にする
   * @param {Object} [stored]
   * @returns {Object<string, boolean|string>}
   */
  ext.mergeStoredSettings = function(stored) {
    const merged = Object.assign({}, ext.DEFAULT_SETTINGS);
    if (!stored) return merged;
    for (const key in ext.LEGACY_DEFAULTS) {
      if (!(key in stored)) merged[key] = ext.LEGACY_DEFAULTS[key];
    }
    return Object.assign(merged, stored);
  };

  /**
   * 保存済みの設定を読み込み、デフォルト値にマージした新しいオブジェクトを返す。
   * 読み込みに失敗した場合はデフォルト値のコピーを返す。
   * @returns {Promise<Object<string, boolean>>}
   */
  ext.loadSettings = async function() {
    const defaults = Object.assign({}, ext.DEFAULT_SETTINGS);
    try {
      const result = await chrome.storage.sync.get(ext.SETTINGS_STORAGE_KEY);
      const stored = result && result[ext.SETTINGS_STORAGE_KEY];
      if (stored) {
        // デフォルトをベースにマージし、新機能追加時の undefined を防ぐ
        return ext.mergeStoredSettings(stored);
      }
    } catch (e) {
      console.error('egov-ext: 設定の読み込みに失敗しました。デフォルト値を使用します:', e);
    }
    return defaults;
  };

  /**
   * 設定を chrome.storage.sync へ保存する
   * @param {Object<string, boolean>} settings - 保存する設定オブジェクト
   * @returns {Promise<boolean>} 保存できたか（同期の書き込みの上限に当たったときなどは false）
   */
  ext.saveSettings = async function(settings) {
    try {
      await chrome.storage.sync.set({ [ext.SETTINGS_STORAGE_KEY]: settings });
      return true;
    } catch (e) {
      console.error('egov-ext: 設定の保存に失敗しました:', e);
      return false;
    }
  };

  /**
   * 16進数カラーコードを rgba 文字列に変換する
   * @param {string} hex
   * @param {number} alpha
   * @returns {string}
   */
  ext.hexToRgba = function(hex, alpha) {
    if (!hex || typeof hex !== 'string') return `rgba(0, 105, 92, ${alpha})`;
    let c = hex.replace('#', '');
    if (c.length === 3) {
      c = c.split('').map(x => x + x).join('');
    }
    const r = parseInt(c.substring(0, 2), 16) || 0;
    const g = parseInt(c.substring(2, 4), 16) || 105;
    const b = parseInt(c.substring(4, 6), 16) || 92;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  };

  /**
   * 定義語ハイライト用のCSS変数をルート要素に適用する
   * @param {string} [color]
   * @param {boolean} [marker=true] - false なら背景色（マーカー）を付けない。マウスを乗せたときの背景は残す
   */
  let lastAppliedDefColor = null;
  let lastAppliedDefMarker = null;

  ext.applyDefinitionColor = function(color, marker) {
    const safeColor = color || (ext.DEFAULT_SETTINGS && ext.DEFAULT_SETTINGS.definitionColor) || '#00695c';
    const safeMarker = marker !== false;
    const root = document.documentElement;
    if (root && root.style) {
      if (lastAppliedDefColor === safeColor && lastAppliedDefMarker === safeMarker &&
          root.style.getPropertyValue('--egov-def-color') === safeColor) {
        return;
      }
      lastAppliedDefColor = safeColor;
      lastAppliedDefMarker = safeMarker;
      root.style.setProperty('--egov-def-color', safeColor);
      root.style.setProperty('--egov-def-bg', safeMarker ? ext.hexToRgba(safeColor, 0.05) : 'transparent');
      root.style.setProperty('--egov-def-bg-hover', ext.hexToRgba(safeColor, 0.12));
    }
  };

  /**
   * popup.html / options.html 共通のトグルUIおよびカラー選択UIを初期化する。
   * DEFAULT_SETTINGS の各キーに対応する `#feature-<キー>` のチェックボックスを自動で束ねる。
   *
   * @param {Object} [config]
   * @param {boolean} [config.allTabs=false] - true なら全タブへ、false ならアクティブタブのみへ設定変更を通知する
   * @param {boolean} [config.syncFromStorage=false] - true なら他画面での変更を storage.onChanged で逆同期する
   * @returns {Promise<void>}
   */
  ext.initSettingsUI = async function(config) {
    const { allTabs = false, syncFromStorage = false } = config || {};

    /** @type {Object<string, HTMLInputElement>} */
    const toggles = {};
    for (const key in ext.DEFAULT_SETTINGS) {
      if (key === 'definitionColor') continue; // カラー設定は別途バインド
      const el = document.getElementById(`feature-${key}`);
      if (el) toggles[key] = el;
    }

    let settings = await ext.loadSettings();

    // カラーUI要素の取得
    const swatches = Array.from(document.querySelectorAll('.def-color-swatch'));
    const colorPicker = document.getElementById('def-color-picker');
    const colorPreview = document.getElementById('def-color-preview-sample');

    /**
     * 親の設定（data-depends-on に書いたキー）がオフのあいだ、中の設定を薄くし、操作できないようにする
     */
    function syncDependents() {
      document.querySelectorAll('[data-depends-on]').forEach(el => {
        const parent = toggles[el.dataset.dependsOn];
        const inactive = !!parent && !parent.checked;
        el.classList.toggle('is-inactive', inactive);
        el.querySelectorAll('input, button').forEach(control => { control.disabled = inactive; });
      });
    }

    /** 現在の settings をチェックボックスおよびカラーUIへ反映する */
    function syncUI() {
      for (const key in toggles) {
        if (settings[key] !== undefined) {
          toggles[key].checked = settings[key];
        }
      }
      // グローバルスイッチが OFF のときは画面全体をグレーアウトする
      document.body.classList.toggle('global-off', !(toggles.global && toggles.global.checked));
      syncDependents();

      // 定義語カラーの反映
      const currentColor = settings.definitionColor || ext.DEFAULT_SETTINGS.definitionColor;
      ext.applyDefinitionColor(currentColor, settings.definitionMarker);

      if (colorPicker) {
        colorPicker.value = currentColor.startsWith('#') ? currentColor : '#6a1b9a';
      }
      if (swatches.length > 0) {
        swatches.forEach(swatch => {
          const match = swatch.getAttribute('data-color').toLowerCase() === currentColor.toLowerCase();
          swatch.classList.toggle('active', match);
        });
      }
      if (colorPreview) {
        colorPreview.style.setProperty('--egov-def-color', currentColor);
      }
    }

    syncUI();

    /**
     * 変更後の設定を、対象となる e-Gov タブへ通知する
     * @param {Object<string, boolean|string>} newSettings
     */
    async function broadcast(newSettings) {
      const message = { type: 'SETTINGS_CHANGED', settings: newSettings };
      const tabs = await chrome.tabs.query(allTabs ? {} : { active: true, currentWindow: true });
      tabs.forEach(tab => {
        // アクティブタブのみへ送る場合は、権限の都合で url が取れないことがあるため無条件で試行する
        const isEgovTab = allTabs ? (tab.url && tab.url.includes('e-gov.go.jp'))
                                  : (!tab.url || tab.url.includes('e-gov.go.jp'));
        if (isEgovTab) {
          chrome.tabs.sendMessage(tab.id, message).catch(() => {});
        }
      });
    }

    for (const key in toggles) {
      toggles[key].addEventListener('change', async (e) => {
        settings[key] = e.target.checked;
        if (key === 'global') {
          document.body.classList.toggle('global-off', !e.target.checked);
        }
        if (key === 'definitionMarker') syncUI(); // 見本の背景色を合わせる
        syncDependents();
        await ext.saveSettings(settings);
        await broadcast(settings);
      });
    }

    // カラーパレットスウォッチのイベント登録
    if (swatches.length > 0) {
      swatches.forEach(swatch => {
        swatch.addEventListener('click', async () => {
          const selectedColor = swatch.getAttribute('data-color');
          if (!selectedColor) return;
          settings.definitionColor = selectedColor;
          syncUI();
          await ext.saveSettings(settings);
          await broadcast(settings);
        });
      });
    }

    // カラーピッカーのイベント登録。
    // ドラッグ中は input が続けて起きるので、そのたびに storage.sync へ保存すると同期の書き込みの上限
    // （1分120回）を超え、最後の色が保存されず、お気に入り・同期のマーカーの保存まで失敗していた。
    // input では見本の色と開いているタブの見た目だけを変え（タブへの知らせは間引く）、保存は選び終えた change で1回だけにする
    if (colorPicker) {
      const PICKER_BROADCAST_INTERVAL = 150;
      let lastPickerBroadcast = 0;
      let pickerBroadcastTimer = null;
      const broadcastPicked = () => {
        const wait = PICKER_BROADCAST_INTERVAL - (Date.now() - lastPickerBroadcast);
        if (wait <= 0) {
          lastPickerBroadcast = Date.now();
          broadcast(settings);
          return;
        }
        if (pickerBroadcastTimer === null) {
          pickerBroadcastTimer = setTimeout(() => {
            pickerBroadcastTimer = null;
            lastPickerBroadcast = Date.now();
            broadcast(settings);
          }, wait);
        }
      };
      colorPicker.addEventListener('input', (e) => {
        settings.definitionColor = e.target.value;
        syncUI();
        broadcastPicked();
      });
      colorPicker.addEventListener('change', async (e) => {
        settings.definitionColor = e.target.value;
        syncUI();
        if (pickerBroadcastTimer !== null) {
          clearTimeout(pickerBroadcastTimer);
          pickerBroadcastTimer = null;
        }
        await ext.saveSettings(settings);
        await broadcast(settings);
      });
    }

    if (syncFromStorage) {
      // popup 等、他の画面で設定が変更されたことを検知してスイッチ表示を同期する
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'sync' || !changes[ext.SETTINGS_STORAGE_KEY]) return;
        const newSettings = changes[ext.SETTINGS_STORAGE_KEY].newValue;
        if (!newSettings) return;
        settings = ext.mergeStoredSettings(newSettings);
        syncUI();
      });
    }
  };

})(window.egovExt);
