/**
 * scripts/perf/lib/defaults.js
 *
 * 計測の既定の対象。地方税法（大きく、定義語・括弧・接続詞がどれも多い）の第三百八十二条。
 */

'use strict';

module.exports = {
  DEFAULT_PORT: 9333,
  DEFAULT_LAW: '325AC0000000226',
  DEFAULT_ARTICLE: 'Mp-Ch_3-Se_2-Ss_4-At_382',
  lawUrl: (law, article) => `https://laws.e-gov.go.jp/law/${law}${article ? '#' + article : ''}`
};
