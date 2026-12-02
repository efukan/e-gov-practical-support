/**
 * scripts/perf/lib/session.js
 *
 * 拡張を読み込んで法令を開き、拡張の処理が落ち着くまで待った状態のページを用意する（ext-toggle / ext-popups / scroll-perf で共通）。
 *   --reuse を付けると、拡張の読み込みと開き直しをせず、いま開いている e-Gov のタブをそのまま使う
 */

'use strict';

const { sleep, connectPage } = require('./cdp');
const { loadExtensionFromArgs } = require('./extension');
const { DEFAULT_PORT, DEFAULT_LAW, DEFAULT_ARTICLE, lawUrl } = require('./defaults');

/**
 * @param {Object} args - parseArgs の戻り値（port, law, article, reuse, ext, ref）
 * @returns {Promise<{page: Object, port: string|number, law: string, article: string}>}
 */
async function openLawPage(args) {
  const port = args.port || DEFAULT_PORT;
  const law = args.law || DEFAULT_LAW;
  const article = args.article || DEFAULT_ARTICLE;
  if (args.reuse) {
    const page = await connectPage(port, { urlMatch: /laws\.e-gov\.go\.jp/ });
    // Runtime.enable の直後に届く既存の世界の通知を待つ
    for (let i = 0; i < 20 && !page.extensionContextId; i++) await sleep(100);
    return { page, port, law, article };
  }
  const { id } = await loadExtensionFromArgs(port, args);
  const page = await connectPage(port);
  page.expectExtension(id);
  await page.navigate(lawUrl(law, article));
  const waited = await page.waitForExtensionIdle();
  page.warnIfOtherExtensions();
  console.log(`opened ${law} (${waited}ms)`);
  return { page, port, law, article };
}

module.exports = { openLawPage };
