/**
 * background.js
 * 
 * 【役割】
 * このファイルは「Service Worker（サービスワーカー）」としてバックグラウンドで常に待機・実行されるプログラムです。
 * 拡張機能全体のオン・オフ状態を監視し、ツールバーのアイコンをカラーまたはグレーアウトさせる処理を行います。
 */

function updateIcon(isGlobalEnabled) {
  const suffix = isGlobalEnabled ? '' : '-off';
  chrome.action.setIcon({
    path: {
      "16": `/icons/icon16${suffix}.png`,
      "48": `/icons/icon48${suffix}.png`,
      "128": `/icons/icon128${suffix}.png`
    }
  }).catch(e => console.error("Error setting icon:", e));
}

// Initial set on startup
// ブラウザ起動時の初期化処理
chrome.runtime.onStartup.addListener(() => {
  chrome.storage.sync.get('egovSettings', (result) => {
    if (chrome.runtime.lastError) return;
    const settings = (result && result.egovSettings) || { global: true };
    updateIcon(settings.global !== false);
  });
});

/**
 * 3.0.0 より前の版から更新したか
 * @param {string} [previousVersion]
 * @returns {boolean}
 */
function isUpdateFromBefore3(previousVersion) {
  const major = parseInt(String(previousVersion || '').split('.')[0], 10);
  return Number.isFinite(major) && major < 3;
}

// Initial set on install/reload
// 拡張機能がインストール・更新された時の初期化処理
chrome.runtime.onInstalled.addListener((details) => {
  chrome.storage.sync.get('egovSettings', (result) => {
    if (chrome.runtime.lastError) return;
    const stored = result && result.egovSettings;
    const settings = stored || { global: true };
    updateIcon(settings.global !== false);
    // 定義語の背景色（3.0.0 で足した設定）は、初めて入れた人はオフ、それより前の版から使っている人はオンにする。
    // 設定を一度も変えていない人は保存した設定が無いので、ここでオンを書いておく
    if (details && details.reason === 'update' && isUpdateFromBefore3(details.previousVersion)
        && !(stored && 'definitionMarker' in stored)) {
      chrome.storage.sync.set({ egovSettings: Object.assign({ global: true }, stored, { definitionMarker: true }) })
        .catch(e => console.error('egov-ext: 設定の保存に失敗しました:', e));
    }
  });
});

// Service Worker 起動時（スリープ復帰時含む）のアイコン状態同調
chrome.storage.sync.get('egovSettings', (result) => {
  if (chrome.runtime.lastError) return;
  const settings = (result && result.egovSettings) || { global: true };
  updateIcon(settings.global !== false);
});

// Listen for settings changes to update the icon dynamically
// ストレージ（設定値）の変更を検知して、アイコンの表示状態を即座に更新する
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'sync' && changes.egovSettings) {
    const newSettings = changes.egovSettings.newValue;
    updateIcon(!newSettings || newSettings.global !== false);
  }
});

/** 虫眼鏡から開いたことをポップアップに伝える chrome.storage.session のキー（値は依頼した時刻） */
const FOCUS_SEARCH_KEY = 'egovPopupFocusSearch';

/**
 * ツールバーのポップアップを、法令名検索の欄にカーソルを入れた状態で開く。
 * action.openPopup() は Chrome 127 以降で使える。開けなかったとき（古い版・Firefox の条件など）は、
 * 同じ画面（popup.html）を、条文ページの右隣の新しいタブで開く
 * @param {chrome.runtime.MessageSender} sender
 */
async function openLawSearch(sender) {
  const tab = sender.tab;
  // await を挟むと Firefox/Chrome のユーザージェスチャ期限が切れるため、session 書き込みは待たずに openPopup() を先に呼ぶ
  const focusPromise = chrome.storage.session
    ? Promise.resolve(chrome.storage.session.set({ [FOCUS_SEARCH_KEY]: Date.now() })).catch(() => {})
    : Promise.resolve();
  try {
    if (!chrome.action.openPopup) throw new Error('action.openPopup is not available');
    await chrome.action.openPopup(tab && typeof tab.windowId === 'number' ? { windowId: tab.windowId } : undefined);
    await focusPromise;
  } catch (e) {
    console.debug('egov-ext: ポップアップを開けなかったので、新しいタブで開きます:', e);
    await focusPromise;
    try {
      if (chrome.storage.session) await chrome.storage.session.remove(FOCUS_SEARCH_KEY);
    } catch (err) {}
    const createProps = { url: chrome.runtime.getURL('popup.html?view=tab') };
    if (tab && typeof tab.windowId === 'number') createProps.windowId = tab.windowId;
    if (tab && typeof tab.index === 'number') createProps.index = tab.index + 1;
    if (tab && typeof tab.id === 'number') createProps.openerTabId = tab.id;
    try {
      await chrome.tabs.create(createProps);
    } catch (tabErr) {
      await chrome.tabs.create({ url: createProps.url }).catch(() => {});
    }
  }
}

// 条文ページ右上の歯車・虫眼鏡ボタン（js/quick_toggle.js）からの依頼。
// content script からは設定画面もポップアップも直接開けないので、ここで代わりに開く
chrome.runtime.onMessage.addListener((request, sender) => {
  if (!request || !sender || sender.id !== chrome.runtime.id) return; // この拡張の content script からの依頼だけ受ける
  if (request.type === 'OPEN_OPTIONS_PAGE') {
    chrome.runtime.openOptionsPage().catch(e => console.error('Error opening options page:', e));
  } else if (request.type === 'OPEN_LAW_SEARCH') {
    openLawSearch(sender);
  }
});
