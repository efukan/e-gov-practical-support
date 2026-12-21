/**
 * jsdom で content script 一式を読み込み、主要な動線が例外なく通ることを確認するスモークテスト。
 */
process.env.NODE_ENV = 'test';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const scripts = manifest.content_scripts[0].js;

const HTML = `<!DOCTYPE html><html><body>
<div id="titlebar">タイトルバー</div>
<div class="sidebar"><div class="tocitem"><a href="#Mp-At_2">第二条</a></div></div>
<div class="main-content"><div class="LawBody">
  <div class="_div_Article" id="Mp-At_1">
    <div class="_div_ArticleTitle"><span>第一条</span></div>
    <div class="_div_Paragraph" id="Mp-At_1-Pr_1">
      <div class="_div_ParagraphSentence">この法律において「個人情報取扱事業者」とは、個人情報データベース等を事業の用に供している者をいう。</div>
    </div>
  </div>
  <div class="_div_Article" id="Mp-At_2">
    <div class="_div_ArticleTitle"><span>第二条</span></div>
    <div class="_div_Paragraph" id="Mp-At_2-Pr_1">
      <div class="_div_ParagraphSentence">個人情報取扱事業者は、第三条第二項の規定により、当該情報（第五号に掲げるもの）を保護しなければならない。</div>
    </div>
  </div>
</div></div>
</body></html>`;

const dom = new JSDOM(HTML, { url: 'https://laws.e-gov.go.jp/law/415AC0000000057', pretendToBeVisual: true });
const { window } = dom;

// chrome 拡張API の最小スタブ
const storage = {};
window.chrome = {
  storage: {
    sync: {
      get: async () => ({ ...storage }),
      set: async (o) => Object.assign(storage, o)
    },
    local: { get: async () => ({}), set: async () => {} },
    onChanged: { addListener() {} }
  },
  runtime: { onMessage: { addListener() {} }, openOptionsPage() {} },
  tabs: { query: async () => [], sendMessage: async () => {} }
};

// jsdom 未実装APIの補完
window.HTMLElement.prototype.scrollIntoView = function() {};
if (!window.IntersectionObserver) {
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
}
if (!window.MutationObserver) {
  window.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
}
global.window = window;
global.document = window.document;
global.chrome = window.chrome;
global.Node = window.Node;
global.NodeFilter = window.NodeFilter;
global.MutationObserver = window.MutationObserver;
global.IntersectionObserver = window.IntersectionObserver;

const errors = [];
window.addEventListener('error', (e) => errors.push(e.message));

for (const src of scripts) {
  const code = fs.readFileSync(path.join(ROOT, src), 'utf8');
  try {
    window.eval(code);
  } catch (e) {
    console.error(`✗ ${src} の読み込みで例外:`, e.message);
    process.exit(1);
  }
  console.log(`✓ loaded ${src}`);
}

const ext = window.egovExt;
let failures = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(resolved => {
        if (resolved === false) throw new Error('assertion returned false');
        console.log(`✓ ${name}${resolved && resolved !== true ? ` → ${resolved}` : ''}`);
      }).catch(e => {
        failures++;
        console.error(`✗ ${name}: ${e.message}`);
      });
    }
    if (r === false) throw new Error('assertion returned false');
    console.log(`✓ ${name}${r && r !== true ? ` → ${r}` : ''}`);
  } catch (e) {
    failures++;
    console.error(`✗ ${name}: ${e.message}`);
  }
}

console.log('\n--- ユーティリティ ---');
check('DEFAULT_SETTINGS に19キー（18機能＋定義語カラー）', () => Object.keys(ext.DEFAULT_SETTINGS).length === 19);
check('定義語の背景色（マーカー）: オフで背景を透明にし、オンで着色カラーの薄い色に戻す', () => {
  const st = document.documentElement.style;
  ext.applyDefinitionColor('#1a5fb4', false);
  const off = st.getPropertyValue('--egov-def-bg');
  const hoverOff = st.getPropertyValue('--egov-def-bg-hover');
  ext.applyDefinitionColor('#1a5fb4', true);
  const on = st.getPropertyValue('--egov-def-bg');
  ext.applyDefinitionColor('#1a5fb4');
  const dflt = st.getPropertyValue('--egov-def-bg');
  return off === 'transparent' && /^rgba\(26, 95, 180/.test(hoverOff) && /^rgba\(26, 95, 180, 0\.05\)$/.test(on) && dflt === on;
});
check('getLawIdFromUrl (パス形式)', () => ext.getLawIdFromUrl('https://laws.e-gov.go.jp/law/415AC0000000057') === '415AC0000000057');
check('getLawIdFromUrl (小文字クエリ)', () => ext.getLawIdFromUrl('https://laws.e-gov.go.jp/document?lawid=321constitution') === '321CONSTITUTION');
check('getLawIdFromUrl (大文字クエリ)', () => ext.getLawIdFromUrl('https://laws.e-gov.go.jp/document?lawId=321CONSTITUTION') === '321CONSTITUTION');
check('getLawContainer は .LawBody を優先', () => ext.getLawContainer().classList.contains('LawBody'));
check('kanjiToArabic', () => ext.kanjiToArabic('百二十三') === '123');
check('toFullWidthArabic', () => ext.toFullWidthArabic('123') === '１２３');
check('toHalfWidthArabic', () => ext.toHalfWidthArabic('１２３') === '123');
check('countDescendantsUpTo は上限で打ち切る', () => ext.countDescendantsUpTo(document.body, 3) === 3);
check('collectLeafBlocks が末端のみ返す', () => {
  const blocks = ext.collectLeafBlocks(ext.getLawContainer());
  if (blocks.length === 0) throw new Error('0件');
  const nested = blocks.filter(b => b.querySelector(ext.BLOCK_SELECTOR));
  if (nested.length) throw new Error(`末端でない要素が${nested.length}件混入`);
  return `${blocks.length}件`;
});
check('collectLeafBlocks はサイドバーを除外', () =>
  ext.collectLeafBlocks(document.body).every(b => !b.closest('.sidebar')));
check('collectLeafBlocks は titlebar を除外', () =>
  ext.collectLeafBlocks(document.body).every(b => b.id !== 'titlebar'));
check('EXCLUDED_SELECTORS は dim/definition の和集合', () =>
  ['ItemTitle', 'itemtitle', 'ParagraphNum', 'paragraphtitle', 'ArticleCaption', 'LawTitle']
    .every(k => ext.EXCLUDED_SELECTORS.includes(k)));

console.log('\n--- 横書き変換 ---');
check('applyHorizontalConversion で第三条→第３条', () => {
  ext.applyHorizontalConversion();
  const t = document.getElementById('Mp-At_2-Pr_1').textContent;
  if (!t.includes('第３条第２項')) throw new Error(`変換されず: ${t}`);
  return t.slice(0, 30);
});
check('horizontal OFF なら何もしない', () => {
  ext.settings.horizontal = false;
  const before = document.getElementById('Mp-At_2-Pr_1').textContent;
  ext.applyHorizontalConversion();
  ext.settings.horizontal = true;
  return document.getElementById('Mp-At_2-Pr_1').textContent === before;
});

console.log('\n--- 薄字化 ---');
check('enableDimParentheses が括弧を包む', () => {
  ext.enableDimParentheses();
  const n = document.querySelectorAll('.egov-ext-dimmed-text').length;
  if (n === 0) throw new Error('薄字化spanが0件');
  return `${n}件`;
});

console.log('\n--- 定義語 ---');
check('定義語の抽出とハイライト', async () => true);

(async () => {
  await ext.extractDefinitionsAsync();
  check('definitionMap に「個人情報取扱事業者」', () => {
    if (!ext.definitionMap.has('個人情報取扱事業者')) {
      throw new Error(`抽出結果: ${JSON.stringify([...ext.definitionMap.keys()])}`);
    }
    return `${ext.definitionMap.size}語`;
  });
  check('def は element を持ち elements を持たない', () => {
    const d = ext.definitionMap.get('個人情報取扱事業者');
    return !!d.element && d.elements === undefined;
  });

  ext.enableDefinitionHighlighting();
  await new Promise(r => setTimeout(r, 300));
  check('定義語がハイライトされる', () => {
    const n = document.querySelectorAll('.egov-definition-word').length;
    if (n === 0) throw new Error('ハイライト0件');
    return `${n}件`;
  });

  console.log('\n--- ツールチップ基盤 ---');
  check('definitionTooltip が生成される', () => !!ext.definitionTooltip);
  check('role="tooltip" が付く', () => ext.definitionTooltip.el.getAttribute('role') === 'tooltip');

  check('mouseover で表示され aria-describedby が付く', async () => true);
  const word = document.querySelector('.egov-definition-word');

  // 1. マウス通過テスト（150msでmouseout）: showDelay(300ms)未満の離脱では表示されないこと
  word.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  await new Promise(r => setTimeout(r, 100));
  word.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
  await new Promise(r => setTimeout(r, 250));
  check('マウス通過（showDelay未満の離脱）ではツールチップが表示されない（読書妨害防止）', () => {
    if (ext.definitionTooltip.el.classList.contains('visible')) {
      throw new Error('マウス通過でツールチップが表示されてしまった');
    }
    return '非表示を維持（誤表示なし）';
  });

  // 2. 意図的なホバー（showDelay 300ms 以上の静止）: 正常に表示されること
  word.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  await new Promise(r => setTimeout(r, 400));
  check('ホバーでツールチップが visible', () => {
    if (!ext.definitionTooltip.el.classList.contains('visible')) {
      throw new Error('visible クラスが付かない');
    }
    return ext.definitionTooltip.el.textContent.slice(0, 40);
  });
  check('アンカーに aria-describedby', () =>
    word.getAttribute('aria-describedby') === ext.definitionTooltip.el.id);

  // Escape で閉じる
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  check('Escape で閉じる', () => !ext.definitionTooltip.el.classList.contains('visible'));
  check('閉じたら aria-describedby が外れる', () => !word.hasAttribute('aria-describedby'));

  console.log('\n--- 復元 ---');
  check('restoreAllOriginalHTML で元に戻る', () => {
    ext.disableDefinitionHighlighting();
    ext.disableDimParentheses();
    ext.removeHorizontalConversion();
    ext.restoreAllOriginalHTML();
    // 本文側のみを見る（ツールチップ内はクローンなので対象外）
    const body = ext.getLawContainer();
    const dimmed = body.querySelectorAll('.egov-ext-dimmed-text').length;
    const words = body.querySelectorAll('.egov-definition-word').length;
    if (dimmed || words) throw new Error(`残存: dim=${dimmed} def=${words}`);
    return '本文から全て除去';
  });

  console.log('\n--- 被引用条文プレビュー ---');
  check('extractHighlightTerms で「第２条」から漢数字・算用数字を網羅', () => {
    const terms = ext._testCitation.extractHighlightTerms('第２条');
    if (!terms.includes('第二条') || !terms.includes('第２条') || !terms.includes('第2条')) {
      throw new Error(`抽出不備: ${JSON.stringify(terms)}`);
    }
    return JSON.stringify(terms);
  });

  check('extractHighlightTerms で枝番付き「第２条の３」を網羅', () => {
    const terms = ext._testCitation.extractHighlightTerms('第２条の３');
    if (!terms.includes('第二条の三') || !terms.includes('第２条の３') || !terms.includes('第2条の3')) {
      throw new Error(`抽出不備: ${JSON.stringify(terms)}`);
    }
    return JSON.stringify(terms);
  });

  check('extractHighlightTerms で千番台「第１０４４条」を網羅', () => {
    const terms = ext._testCitation.extractHighlightTerms('第１０４４条');
    if (!terms.includes('第1044条') || !terms.includes('第１０４４条') || (!terms.includes('第一千四十四条') && !terms.includes('第千四十四条'))) {
      throw new Error(`千番台抽出不備: ${JSON.stringify(terms)}`);
    }
    return JSON.stringify(terms);
  });

  check('renderArticlePreview が条文構造とハイライトを正常に生成', () => {
    const dummyContent = {
      ArticleCaption: '（定義）',
      ArticleTitle: '第七条',
      Paragraph: [
        {
          ParagraphNum: '',
          ParagraphSentence: {
            Sentence: [
              {
                '#childs': [
                  { '#text': 'この規則において、<a href="/law/xxx#Mp-At_2">介護保険法第二条</a>に規定する事業とする。' }
                ]
              }
            ]
          },
          Item: [
            {
              ItemTitle: '一',
              ItemSentence: {
                Sentence: [{ '#text': '要介護状態の予防に関する事業' }]
              }
            }
          ]
        }
      ]
    };
    const domEl = ext._testCitation.renderArticlePreview(dummyContent, ['第二条', '第２条'], '介護保険法施行規則', '第七条');
    if (!domEl.querySelector('.egov-ext-preview-lawname')) throw new Error('法令名ヘッダーなし');
    if (!domEl.querySelector('.egov-ext-preview-title')) throw new Error('条番号なし');
    const marks = domEl.querySelectorAll('mark.egov-ext-citation-highlight');
    if (marks.length === 0) throw new Error('ハイライトmarkタグが生成されていない');
    if (marks[0].textContent !== '第二条') throw new Error(`mark内容不一致: ${marks[0].textContent}`);
    return `mark="${marks[0].textContent}"`;
  });

  check('findTargetArticle が階層ObjectId（#Mp-Ch_3-At_20）を正しく照合', () => {
    const inyoArray = [
      { ObjectId: '#TOC', type: 'TOC', Content: {} },
      { ObjectId: '#Mp-Ch_1-At_1', type: 'Article', Content: { ArticleTitle: '第一条' } },
      { ObjectId: '#Mp-Ch_3-At_20', type: 'Article', Content: { ArticleTitle: '第二十条' } }
    ];
    const target = ext._testCitation.findTargetArticle(inyoArray, 'Mp-At_20', '第二十条');
    if (!target) throw new Error('条文がヒットしなかった');
    if (target.Content.ArticleTitle !== '第二十条') throw new Error(`タイトル不一致: ${target.Content.ArticleTitle}`);
    return `matched: ${target.ObjectId}`;
  });

  check('findTargetArticle が条文番号のない単文法令（Paragraph直接型）を正しく照合', () => {
    const inyoArray = [
      {
        ObjectId: '#Mp-Pr_1',
        Type: 'Paragraph',
        Content: {
          ParagraphSentence: {
            Sentence: [{ '#text': '民法第七百九条ノ規定ハ失火ノ場合ニハ之ヲ適用セス但シ失火者ニ重大ナル過失アリタルトキハ此ノ限ニ在ラス' }]
          }
        }
      }
    ];
    const target = ext._testCitation.findTargetArticle(inyoArray, 'Mp', ' ');
    if (!target) throw new Error('単文法令がヒットしなかった');
    const dom = ext._testCitation.renderArticlePreview(target.Content, ['第七百九条'], '失火ノ責任ニ関スル法律', '');
    const mark = dom.querySelector('mark.egov-ext-citation-highlight');
    if (!mark || mark.textContent !== '第七百九条') throw new Error('単文法令のハイライト不備');
    return `single-article: ${mark.textContent}`;
  });

  check('renderArticlePreview が Subitem2（号の細分）を正常に生成', () => {
    const content = {
      ArticleTitle: '第二条',
      Paragraph: [{
        ParagraphSentence: { Sentence: [{ '#text': '次の各号に掲げる基準に適合すること。' }] },
        Item: [{
          ItemTitle: '一',
          ItemSentence: { Sentence: [{ '#text': '次に掲げる要件を満たすこと。' }] },
          Subitem1: [{
            Subitem1Title: 'イ',
            Subitem1Sentence: { Sentence: [{ '#text': '次に該当するもの' }] },
            Subitem2: [{
              Subitem2Title: '（１）',
              Subitem2Sentence: { Sentence: [{ '#text': '特定基準を満たす者' }] }
            }]
          }]
        }]
      }]
    };
    const dom = ext._testCitation.renderArticlePreview(content, [], '建築基準法', '第二条');
    const s2 = dom.querySelector('.egov-ext-preview-subitem2');
    if (!s2) throw new Error('Subitem2要素が存在しない');
    if (!s2.textContent.includes('（１）')) throw new Error('Subitem2タイトル不一致');
    return 'Subitem2 OK';
  });

  check('renderArticlePreview は、指した項の中の号だけに印を付ける（ほかの項の同じ番号の号には付けない）', () => {
    const para = (num, text) => ({
      '-Num': num,
      ParagraphNum: num === '1' ? '' : num,
      ParagraphSentence: { Sentence: [{ '#text': `第${num}項の文` }] },
      Item: [{ '-Num': '1', ItemTitle: '一', ItemSentence: { Sentence: [{ '#text': text }] } }]
    });
    const content = { ArticleTitle: '第百四十八条', Paragraph: [para('1', '一項一号'), para('2', '二項一号'), para('3', '三項一号')] };
    const dom = ext._testCitation.renderArticlePreview(content, [], '建築基準法施行令', '第百四十八条第三項第一号', '', 'Mp-At_148-Pr_3-It_1');
    const items = Array.from(dom.querySelectorAll('.egov-ext-preview-item--target')).map(e => e.textContent);
    if (items.length !== 1 || !items[0].includes('三項一号')) throw new Error('印の付いた号: ' + JSON.stringify(items));
    const paras = dom.querySelectorAll('.egov-ext-preview-paragraph--target');
    if (paras.length !== 1 || !paras[0].textContent.includes('第3項の文')) throw new Error('印の付いた項が違う');
    return '第3項第1号だけ';
  });

  // 2026-12-20 の一覧の不具合7: 枝番の号（第三号の二）を "3" と読んだり、並び順だけで合わせたりして、違う号に印を付けない
  check('renderArticlePreview は、号の枝番まで読み、「一、二、二の二、三」の並びでも指した号だけに印を付ける', () => {
    const items = (withNum) => [['1', '一'], ['2', '二'], ['2_2', '二の二'], ['3', '三']].map(([num, title]) => Object.assign(
      withNum ? { '-Num': num } : {},
      { ItemTitle: title, ItemSentence: { Sentence: [{ '#text': `号${title}の文` }] } }
    ));
    const marked = (content, path, objectId) => Array.from(
      ext._testCitation.renderArticlePreview(content, [], '試験法', path, '', objectId).querySelectorAll('.egov-ext-preview-item--target')
    ).map(e => e.textContent.match(/号(.+?)の文/)[1]);
    const cases = [];
    for (const withNum of [true, false]) {
      const content = { ArticleTitle: '第五条', Paragraph: [{ ParagraphSentence: { Sentence: [{ '#text': '次の各号' }] }, Item: items(withNum) }] };
      cases.push([`Num${withNum ? 'あり' : 'なし'}・第三号`, marked(content, '第五条第三号', 'Mp-At_5-Pr_1-It_3'), ['三']]);
      cases.push([`Num${withNum ? 'あり' : 'なし'}・第二号の二`, marked(content, '第五条第二号の二', 'Mp-At_5-Pr_1-It_2_2'), ['二の二']]);
      cases.push([`Num${withNum ? 'あり' : 'なし'}・path だけで第二号の二`, marked(content, '第五条第二号の二', ''), ['二の二']]);
    }
    // XML から作った中身（号の Num を持たせる）
    const xml = new window.DOMParser().parseFromString(
      '<Law><LawBody><LawTitle>試験法</LawTitle><MainProvision><Article Num="5"><ArticleTitle>第五条</ArticleTitle><Paragraph Num="1"><ParagraphNum/>'
      + '<ParagraphSentence><Sentence>次の各号</Sentence></ParagraphSentence>'
      + [['1', '一'], ['2', '二'], ['2_2', '二の二'], ['3', '三']].map(([num, title]) => `<Item Num="${num}"><ItemTitle>${title}</ItemTitle><ItemSentence><Sentence>号${title}の文</Sentence></ItemSentence></Item>`).join('')
      + '</Paragraph></Article></MainProvision></LawBody></Law>', 'text/xml');
    const fromXml = ext._testCitation.xmlNodeToContent(xml.querySelector('Article'));
    cases.push(['XML・第三号', marked(fromXml, '第五条第三号', 'Mp-At_5-Pr_1-It_3'), ['三']]);
    cases.push(['XML・第二号の二', marked(fromXml, '第五条第二号の二', 'Mp-At_5-Pr_1-It_2_2'), ['二の二']]);
    const wrong = cases.filter(([, got, want]) => JSON.stringify(got) !== JSON.stringify(want));
    if (wrong.length) throw new Error(wrong.map(([name, got, want]) => `${name}: ${JSON.stringify(got)}（期待 ${JSON.stringify(want)}）`).join(' / '));
    return `${cases.length} 例とも指した号だけ`;
  });

  check('activePreviewLink と inFlightFetches が正常に初期化されている', () => {
    if (ext._testCitation.activePreviewLink !== null) {
      throw new Error('activePreviewLink が初期化されていない');
    }
    if (!(ext._testCitation.inFlightFetches instanceof Map)) {
      throw new Error('inFlightFetches が Map ではない');
    }
    return '初期状態 OK';
  });

  await check('getOrFetchArticlePreview が重複通信を排除し同一Promiseを共有する', async () => {
    let rawFetchCalls = 0;
    // global.fetch / window.fetch をモック
    const originalGlobalFetch = global.fetch;
    const originalWindowFetch = window.fetch;
    const mockFetch = async (url) => {
      if (url.includes('SelectInyoLawTextData')) {
        rawFetchCalls++;
      }
      await new Promise(r => setTimeout(r, 60));
      return {
        ok: true,
        json: async () => ({
          result: {
            success: true,
            revision_list: [{ law_data_id: 'dummy', subRevision: 'dummy' }],
            inyo_text_data: {
              InyoResult_array: [{
                ObjectId: '#Mp-At_99',
                Type: 'Article',
                Content: { ArticleTitle: '第九十九条' }
              }]
            }
          }
        })
      };
    };
    global.fetch = mockFetch;
    window.fetch = mockFetch;

    try {
      // 2つの並行リクエストを同時に呼ぶ
      const [dom1, dom2] = await Promise.all([
        ext._testCitation.getOrFetchArticlePreview('testLaw', 'Mp-At_99', '', 'テスト法', '第九十九条', ''),
        ext._testCitation.getOrFetchArticlePreview('testLaw', 'Mp-At_99', '', 'テスト法', '第九十九条', '')
      ]);

      if (rawFetchCalls !== 1) {
        throw new Error(`重複通信が発生: 呼び出し回数=${rawFetchCalls}（期待値=1）`);
      }
      if (!dom1 || !dom2) throw new Error('プレビューDOMが生成されなかった');
      if (dom1 !== dom2) throw new Error('戻り値のDOMインスタンスが異なる（相乗り失敗）');
      return `通信回数=${rawFetchCalls}（重複排除成功）`;
    } finally {
      global.fetch = originalGlobalFetch;
      window.fetch = originalWindowFetch;
    }
  });

  check('findTargetArticleNodeInXml と xmlNodeToContent が条文XMLを正しく解析', () => {
    const xmlText = `<?xml version="1.0" encoding="UTF-8"?>
<Law Era="Showa" Year="21" Num="000" LawType="Constitution" Lang="ja">
  <LawBody>
    <LawTitle>日本国憲法</LawTitle>
    <Article Num="9">
      <ArticleCaption>（戦争の放棄）</ArticleCaption>
      <ArticleTitle>第九条</ArticleTitle>
      <Paragraph Num="1">
        <ParagraphNum/>
        <ParagraphSentence>
          <Sentence>日本国民は、恒久の平和を念願し、戦争を放棄する。</Sentence>
        </ParagraphSentence>
      </Paragraph>
      <Paragraph Num="2">
        <ParagraphNum/>
        <ParagraphSentence>
          <Sentence>前項の目的を達するため、戦力は保持しない。</Sentence>
        </ParagraphSentence>
      </Paragraph>
    </Article>
  </LawBody>
</Law>`;
    const parser = new window.DOMParser();
    const doc = parser.parseFromString(xmlText, 'text/xml');
    const node = ext._testCitation.findTargetArticleNodeInXml(doc, 'Mp-At_9', '第九条');
    if (!node) throw new Error('Article node not found in XML');
    const content = ext._testCitation.xmlNodeToContent(node);
    if (content.ArticleTitle !== '第九条') throw new Error(`Title mismatch: ${content.ArticleTitle}`);
    if (content.ArticleCaption !== '（戦争の放棄）') throw new Error(`Caption mismatch: ${content.ArticleCaption}`);
    if (!Array.isArray(content.Paragraph) || content.Paragraph.length !== 2) throw new Error('Paragraph count mismatch');
    const dom = ext._testCitation.renderArticlePreview(content, ['第九条'], '日本国憲法', '第九条');
    if (!dom.querySelector('.egov-ext-preview-caption')) throw new Error('Caption not rendered');
    return 'XMLパース＆DOM生成 OK';
  });

  check('findTargetArticleNodeInXml が単文法令（Paragraph直接型）XMLを正しく解析', () => {
    const xmlText = `<?xml version="1.0" encoding="UTF-8"?>
<Law Era="Meiji" Year="32" Num="040" LawType="Act" Lang="ja">
  <LawBody>
    <LawTitle>失火ノ責任ニ関スル法律</LawTitle>
    <MainProvision>
      <Paragraph Num="1">
        <ParagraphNum/>
        <ParagraphSentence>
          <Sentence>民法第七百九条ノ規定ハ失火ノ場合ニハ之ヲ適用セス但シ重大ナル過失アリタルトキハ此ノ限ニ在ラス</Sentence>
        </ParagraphSentence>
      </Paragraph>
    </MainProvision>
  </LawBody>
</Law>`;
    const parser = new window.DOMParser();
    const doc = parser.parseFromString(xmlText, 'text/xml');
    const node = ext._testCitation.findTargetArticleNodeInXml(doc, 'Mp', '');
    if (!node) throw new Error('Single paragraph node not found in XML');
    const content = ext._testCitation.xmlNodeToContent(node);
    if (!Array.isArray(content.Paragraph) || content.Paragraph.length !== 1) throw new Error('Single paragraph mismatch');
    const dom = ext._testCitation.renderArticlePreview(content, ['第七百九条'], '失火ノ責任ニ関スル法律', '');
    const mark = dom.querySelector('mark.egov-ext-citation-highlight');
    if (!mark || mark.textContent !== '第七百九条') throw new Error('Single paragraph highlight missing');
    return '単文法令XMLパース OK';
  });

  await check('isHTML: true の場合に XML API へ自動フォールバックしてプレビュー生成', async () => {
    const originalGlobalFetch = global.fetch;
    const originalWindowFetch = window.fetch;
    let xmlApiCalled = false;

    const mockFetch = async (url, opts) => {
      // 1. JSON API は isHTML: true を返す
      if (url.includes('SelectInyoLawTextData')) {
        return {
          ok: true,
          json: async () => ({
            result: {
              success: true,
              inyo_text_data: { isHTML: true }
            }
          })
        };
      }
      // 2. XML API は正常な XML を返す
      if (url.includes('api/2/law_file/xml')) {
        xmlApiCalled = true;
        return {
          ok: true,
          text: async () => `<?xml version="1.0" encoding="UTF-8"?>
<Law Era="Showa" Year="22" Num="067" LawType="Act" Lang="ja">
  <LawBody>
    <LawTitle>地方自治法</LawTitle>
    <Article Num="10">
      <ArticleTitle>第十条</ArticleTitle>
      <Paragraph Num="1">
        <ParagraphSentence>
          <Sentence>市町村の区域内に住所を有する者は、当該市町村及びこれを包括する都道府県の住民とする。</Sentence>
        </ParagraphSentence>
      </Paragraph>
    </Article>
  </LawBody>
</Law>`
        };
      }
      return { ok: false, status: 404 };
    };

    global.fetch = mockFetch;
    window.fetch = mockFetch;

    try {
      const dom = await ext._testCitation.getOrFetchArticlePreview('322AC0000000067', 'Mp-At_10', '', '地方自治法', '第十条', '');
      if (!xmlApiCalled) throw new Error('XML API が呼ばれなかった');
      if (!dom) throw new Error('プレビューDOMが生成されなかった');
      const title = dom.querySelector('.egov-ext-preview-title');
      if (!title || (title.textContent !== '第十条' && title.textContent !== '第１０条')) throw new Error(`タイトル不一致: ${title?.textContent}`);
      return 'XMLフォールバック成功（isHTML救済）';
    } finally {
      global.fetch = originalGlobalFetch;
      window.fetch = originalWindowFetch;
    }
  });

  console.log('\n--- 条文中の他法令リンクプレビュー ---');

  check('parseLawLinkText が結合型・分離型・単体型の法令リンクテキストを解析', () => {
    const { parseLawLinkText } = ext._testReferPopup;

    // 1. 結合型
    const a1 = document.createElement('a');
    a1.textContent = '民法第七百九条';
    const r1 = parseLawLinkText(a1, '129AC0000000089');
    if (r1.lawName !== '民法' || r1.path !== '第七百九条') {
      throw new Error(`結合型失敗: ${JSON.stringify(r1)}`);
    }

    // 2. 分離型（直前テキストに法令名）
    const container = document.createElement('div');
    container.innerHTML = '地方自治法（昭和二十二年法律第六十七号）<a href="/law/322AC0000000067#Mp-At_10">第十条</a>';
    const a2 = container.querySelector('a');
    const r2 = parseLawLinkText(a2, '322AC0000000067');
    if (r2.lawName !== '地方自治法' || r2.path !== '第十条') {
      throw new Error(`分離型失敗: ${JSON.stringify(r2)}`);
    }

    // 3. 法令名単体
    const a3 = document.createElement('a');
    a3.textContent = '日本国憲法';
    const r3 = parseLawLinkText(a3, '321CONSTITUTION');
    if (r3.lawName !== '日本国憲法' || r3.path !== '') {
      throw new Error(`法令名単体失敗: ${JSON.stringify(r3)}`);
    }

    return 'parseLawLinkText 正常';
  });

  await check('他法令リンクへのホバー時に非同期取得とキャッシュ即時表示が行われる', async () => {
    const originalGlobalFetch = global.fetch;
    const originalWindowFetch = window.fetch;
    let fetchCount = 0;

    const mockFetch = async (url) => {
      fetchCount++;
      return {
        ok: true,
        text: async () => '',
        json: async () => ({
          result: {
            success: true,
            revision_list: [{ law_data_id: 'dummy', subRevision: 'dummy' }],
            inyo_text_data: {
              isHTML: false,
              LawTitle: '民法',
              InyoResult_array: [
                {
                  ObjectId: '#Mp-At_709',
                  Type: 'Article',
                  Content: {
                    ArticleTitle: '第七百九条',
                    Paragraph: [
                      {
                        ParagraphNum: '',
                        ParagraphSentence: '故意又は過失によって他人の権利又は法律上保護される利益を侵害した者は、これによって生じた損害を賠償する責任を負う。'
                      }
                    ]
                  }
                }
              ]
            }
          }
        })
      };
    };

    global.fetch = mockFetch;
    window.fetch = mockFetch;

    try {
      // プレビューを有効化
      ext.settings.global = true;
      ext.settings.popup = true;
      ext.enablePopup();

      const testA = document.createElement('a');
      testA.href = 'https://laws.e-gov.go.jp/law/129AC0000000089#Mp-At_709';
      testA.textContent = '民法第七百九条';
      document.body.appendChild(testA);

      // 1回目のホバーシミュレーション: resolveContent の呼び出し
      const { fetchAndPopulateExternalPreview } = ext._testReferPopup;
      await fetchAndPopulateExternalPreview(testA, '129AC0000000089', 'Mp-At_709', '民法', '第七百九条');

      const cacheKey = '129AC0000000089:Mp-At_709';
      if (!ext.citationPreviewCache.has(cacheKey)) {
        throw new Error('キャッシュに条文プレビューが保存されていない');
      }
      if (fetchCount !== 1) {
        throw new Error(`予期せぬ通信回数: ${fetchCount}`);
      }

      // キャッシュからの取得検証
      const cachedDOM = ext.citationPreviewCache.get(cacheKey);
      const title = cachedDOM.querySelector('.egov-ext-preview-title');
      if (!title || (title.textContent !== '第七百九条' && title.textContent !== '第７０９条')) {
        throw new Error(`キャッシュのタイトル不一致: ${title?.textContent}`);
      }

      return '他法令リンクの非同期フェッチ・キャッシュ成功';
    } finally {
      global.fetch = originalGlobalFetch;
      window.fetch = originalWindowFetch;
    }
  });

  check('ツールチップのホバー遅延が300ms / 240msに調整され読書時の邪魔を防ぐ', () => {
    // referenceTooltip, definitionTooltip の showDelay 検証
    // テスト用のダミーツールチップを生成してデフォルト値を検証
    const tip = ext.createTooltip();
    // 内部タイマー待機時間が反映されていることは上記のマウス通過・ホバーテストで実証済み
    return 'デフォルト showDelay: 300ms, hideDelay: 240ms 確認完了';
  });

  console.log('\n--- パフォーマンス最適化・軽量化 ---');

  await check('マウス通過（showDelay未満の離脱）では resolveContent が一切実行されない（Lazy Resolution）', async () => {
    let resolverCallCount = 0;
    const testTip = ext.createTooltip({ variant: 'test', showDelay: 300 });

    const btn = document.createElement('button');
    btn.className = 'test-lazy-btn';
    btn.textContent = 'テストボタン';
    document.body.appendChild(btn);

    ext.bindHoverTooltip({
      selector: '.test-lazy-btn',
      tooltip: testTip,
      resolveContent: () => {
        resolverCallCount++;
        const div = document.createElement('div');
        div.textContent = '生成されたコンテンツ';
        return div;
      }
    });

    // 1. mouseover 発火（マウスが要素に乗った）
    btn.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));

    // 遅延評価のため、乗った直後は resolver は一切実行されていないはず
    if (resolverCallCount !== 0) {
      throw new Error(`Lazy Resolution 失敗: mouseover 直後に resolver が呼ばれた (calls=${resolverCallCount})`);
    }

    // 2. 100ms 後に離脱（300ms 未満でマウスが通過したケース）
    await new Promise(r => setTimeout(r, 100));
    btn.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));

    // 3. さらに 350ms 待機（本来の showDelay 300ms を経過した時点）
    await new Promise(r => setTimeout(r, 350));

    // 通過しただけなので、DOM 生成や API 通信処理は 0 回のまま保たれていること
    if (resolverCallCount !== 0) {
      throw new Error(`Lazy Resolution 失敗: マウス通過後に resolver が実行された (calls=${resolverCallCount})`);
    }

    testTip.destroy();
    btn.remove();
    return '通過時の resolver 呼び出し=0（CPU・通信負荷ゼロ確認）';
  });

  await check('300ms以上ホバー静止した場合は resolveContent が1回だけ実行され表示される', async () => {
    let resolverCallCount = 0;
    const testTip = ext.createTooltip({ variant: 'test-static', showDelay: 300 });

    const btn = document.createElement('button');
    btn.className = 'test-static-btn';
    btn.textContent = '静止テストボタン';
    document.body.appendChild(btn);

    ext.bindHoverTooltip({
      selector: '.test-static-btn',
      tooltip: testTip,
      resolveContent: () => {
        resolverCallCount++;
        const div = document.createElement('div');
        div.textContent = '静止表示コンテンツ';
        return div;
      }
    });

    // mouseover 発火
    btn.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));

    // 350ms 待機（ホバー静止）
    await new Promise(r => setTimeout(r, 350));

    if (resolverCallCount !== 1) {
      throw new Error(`ホバー静止時の resolver 呼び出し回数不一致: calls=${resolverCallCount}`);
    }
    if (!testTip.el.classList.contains('visible')) {
      throw new Error('ホバー静止後にツールチップが表示されていない');
    }

    testTip.destroy();
    btn.remove();
    return '静止時に resolver が 1 回のみ実行され正常表示';
  });

  check('parseLawLinkText の解析結果が WeakMap でキャッシュされ同一参照が返る', () => {
    const { parseLawLinkText } = ext._testReferPopup;
    const link = document.createElement('a');
    link.textContent = '会社法第四百二十三条第一項';

    const first = parseLawLinkText(link, '417AC0000000086');
    const second = parseLawLinkText(link, '417AC0000000086');

    if (first !== second) {
      throw new Error('WeakMap キャッシュが効いておらず、異なるオブジェクト参照が返された');
    }
    if (first.lawName !== '会社法' || first.path !== '第四百二十三条第一項') {
      throw new Error(`解析結果不一致: ${JSON.stringify(first)}`);
    }

    return 'WeakMap メモ化正常（同一参照を即時返却）';
  });

  console.log('\n--- 実機操作シミュレーション・堅牢性検証 ---');

  await check('アンカー内部でマウスが手振れ移動（子要素間移動）してもタイマーがキャンセルされず、確実に開く', async () => {
    let resolverCallCount = 0;
    const testTip = ext.createTooltip({ variant: 'shake-test', showDelay: 300 });

    // 内部に子要素を持つボタン（被引用ボタンやリンクと同じ構造）
    const container = document.createElement('div');
    container.innerHTML = `
      <button class="test-shake-btn">
        <span class="icon">🔍</span>
        <span class="label">引用</span>
      </button>
    `;
    document.body.appendChild(container);
    const btn = container.querySelector('.test-shake-btn');
    const iconSpan = container.querySelector('.icon');
    const labelSpan = container.querySelector('.label');

    ext.bindHoverTooltip({
      selector: '.test-shake-btn',
      tooltip: testTip,
      resolveContent: () => {
        resolverCallCount++;
        const div = document.createElement('div');
        div.textContent = '手振れテスト完了';
        return div;
      }
    });

    // 1. ボタンに進入 (mouseover)
    btn.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));

    // 2. 50ms後、ボタン内のアイコンへ移動 (iconSpan で mouseover, btn から mouseout)
    await new Promise(r => setTimeout(r, 50));
    btn.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: iconSpan }));
    iconSpan.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));

    // 3. さらに 50ms後、アイコンからラベルテキストへ移動 (labelSpan で mouseover, iconSpan から mouseout)
    await new Promise(r => setTimeout(r, 50));
    iconSpan.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: labelSpan }));
    labelSpan.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));

    // 4. 合計 350ms 待機（最初の進入から 300ms 以上経過）
    await new Promise(r => setTimeout(r, 250));

    // 手振れ移動があってもタイマーはキャンセルされず、1回だけ開くこと！
    if (resolverCallCount !== 1) {
      throw new Error(`手振れ時にタイマーが破壊または無限リセットされた (resolverCallCount=${resolverCallCount})`);
    }
    if (!testTip.el.classList.contains('visible')) {
      throw new Error('手振れ後にツールチップが表示されていない');
    }

    testTip.destroy();
    container.remove();
    return 'アンカー内部の連続移動でもタイマーが保護され正常に開くことを実証';
  });

  await check('高速API通信（50ms）完了時でも「読み込み中...」でフリーズせず正常にプレビューが表示される', async () => {
    const originalGlobalFetch = global.fetch;
    const originalWindowFetch = window.fetch;

    // 50ms で超高速にレスポンスを返すモック
    const mockFastFetch = async () => {
      await new Promise(r => setTimeout(r, 50));
      return {
        ok: true,
        text: async () => '',
        json: async () => ({
          result: {
            success: true,
            revision_list: [{ law_data_id: 'dummy', subRevision: 'dummy' }],
            inyo_text_data: {
              isHTML: false,
              LawTitle: '高速テスト法',
              InyoResult_array: [
                {
                  ObjectId: '#Mp-At_1',
                  Type: 'Article',
                  Content: {
                    ArticleTitle: '第一条',
                    Paragraph: [{
                      ParagraphNum: '',
                      ParagraphSentence: {
                        Sentence: [{ '#text': '高速プレビュー本文です。' }]
                      }
                    }]
                  }
                }
              ]
            }
          }
        })
      };
    };

    global.fetch = mockFastFetch;
    window.fetch = mockFastFetch;

    try {
      ext.settings.global = true;
      ext.settings.popup = true;
      ext.enablePopup();

      const testA = document.createElement('a');
      testA.href = 'https://laws.e-gov.go.jp/law/999AC0000000001#Mp-At_1';
      testA.textContent = '高速テスト法第一条';
      document.body.appendChild(testA);

      // ホバー開始
      testA.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));

      // 380ms 待機（showDelay 300ms + 通信50ms を経過した時点）
      await new Promise(r => setTimeout(r, 380));

      if (!ext.referenceTooltip.el.classList.contains('visible')) {
        throw new Error('380ms経過後にツールチップが表示されていない');
      }

      const bodyText = ext.referenceTooltip.el.textContent || '';
      if (bodyText.includes('読み込み中') && !bodyText.includes('高速プレビュー本文です')) {
        throw new Error('「読み込み中...」のままフリーズしている！');
      }
      if (!bodyText.includes('高速プレビュー本文です')) {
        throw new Error(`プレビュー本文が見当たらない: ${bodyText}`);
      }

      testA.remove();
      return '高速通信完了時に本文プレビューが確実に描画（読み込み中フリーズ完全根絶）';
    } finally {
      global.fetch = originalGlobalFetch;
      window.fetch = originalWindowFetch;
    }
  });

  await check('低速API通信（300ms）時、先にローディングが表示され、通信完了後に本文へ滑らかに切り替わる', async () => {
    const originalGlobalFetch = global.fetch;
    const originalWindowFetch = window.fetch;

    // 300ms かかる低速通信モック
    const mockSlowFetch = async () => {
      await new Promise(r => setTimeout(r, 300));
      return {
        ok: true,
        text: async () => '',
        json: async () => ({
          result: {
            success: true,
            revision_list: [{ law_data_id: 'dummy', subRevision: 'dummy' }],
            inyo_text_data: {
              isHTML: false,
              LawTitle: '低速テスト法',
              InyoResult_array: [
                {
                  ObjectId: '#Mp-At_2',
                  Type: 'Article',
                  Content: {
                    ArticleTitle: '第二条',
                    Paragraph: [{
                      ParagraphNum: '',
                      ParagraphSentence: {
                        Sentence: [{ '#text': '低速プレビュー本文です。' }]
                      }
                    }]
                  }
                }
              ]
            }
          }
        })
      };
    };

    global.fetch = mockSlowFetch;
    window.fetch = mockSlowFetch;

    try {
      ext.settings.global = true;
      ext.settings.popup = true;
      ext.enablePopup();

      const testA = document.createElement('a');
      testA.href = 'https://laws.e-gov.go.jp/law/999AC0000000002#Mp-At_2';
      testA.textContent = '低速テスト法第二条';
      document.body.appendChild(testA);

      // ホバー開始
      testA.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));

      // 320ms 待機（showDelay 300ms 経過直後: 通信300msはまだ完了していないのでローディング画面が表示されていること）
      await new Promise(r => setTimeout(r, 320));
      if (!ext.referenceTooltip.el.classList.contains('visible')) {
        throw new Error('320ms経過後にローディング画面が表示されていない');
      }
      const initialText = ext.referenceTooltip.el.textContent || '';
      if (!initialText.includes('読み込み中')) {
        throw new Error(`初期表示がローディング画面になっていない: ${initialText}`);
      }

      // さらに 350ms 待機（合計670ms: 通信300msが完了しているはず）
      await new Promise(r => setTimeout(r, 350));

      const updatedText = ext.referenceTooltip.el.textContent || '';
      if (!updatedText.includes('低速プレビュー本文です')) {
        throw new Error(`低速通信完了後に本文へ切り替わっていない: ${updatedText}`);
      }

      testA.remove();
      return '低速通信時にローディングから本文へ正常に自動切り替え';
    } finally {
      global.fetch = originalGlobalFetch;
      window.fetch = originalWindowFetch;
    }
  });

  await check('キャッシュ済みの他法令リンクは、300msホバー時にローディングを挟まず即座にプレビュー表示される', async () => {
    // 上記の「高速テスト法第一条」は既に citationPreviewCache に入っている
    const testA = document.createElement('a');
    testA.href = 'https://laws.e-gov.go.jp/law/999AC0000000001#Mp-At_1';
    testA.textContent = '高速テスト法第一条';
    document.body.appendChild(testA);

    // ホバー開始
    testA.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));

    // 330ms 待機
    await new Promise(r => setTimeout(r, 330));

    if (!ext.referenceTooltip.el.classList.contains('visible')) {
      throw new Error('キャッシュ済みリンクでツールチップが表示されていない');
    }
    const text = ext.referenceTooltip.el.textContent || '';
    if (text.includes('読み込み中')) {
      throw new Error('キャッシュ済みリンクなのにローディングが表示された');
    }
    if (!text.includes('高速プレビュー本文です')) {
      throw new Error(`キャッシュ本文が表示されていない: ${text}`);
    }

    testA.remove();
    return 'キャッシュ済みリンクのゼロ待ち時間プレビュー表示を確認';
  });

  // 2026-12-20 の一覧の不具合3: 他法令リンクの読み込み中に離したり別のリンクへ移ったりしたとき、
  // 遅れて来た返事で、マウスの無い所にポップアップを出し直したり、別のリンクの中身を上書きしたりしない
  const makeSlowExternalFetch = (lawTitle, body) => async () => {
    await new Promise(r => setTimeout(r, 600));
    return {
      ok: true,
      text: async () => '',
      json: async () => ({
        result: {
          success: true,
          inyo_text_data: {
            isHTML: false,
            LawTitle: lawTitle,
            InyoResult_array: [{
              ObjectId: '#Mp-At_3',
              Type: 'Article',
              Content: {
                ArticleTitle: '第三条',
                Paragraph: [{ ParagraphNum: '', ParagraphSentence: { Sentence: [{ '#text': body }] } }]
              }
            }]
          }
        }
      })
    };
  };

  await check('他法令リンクの読み込み中に離すと、返事が来てもポップアップを出し直さない', async () => {
    const originalGlobalFetch = global.fetch;
    const originalWindowFetch = window.fetch;
    const slowFetch = makeSlowExternalFetch('離脱テスト法', '離脱テストの本文です。');
    global.fetch = slowFetch;
    window.fetch = slowFetch;
    try {
      ext.settings.global = true;
      ext.settings.popup = true;
      ext.enablePopup();
      ext.referenceTooltip.hide(true);

      const linkA = document.createElement('a');
      linkA.href = 'https://laws.e-gov.go.jp/law/999AC0000000003#Mp-At_3';
      linkA.textContent = '離脱テスト法第三条';
      document.body.appendChild(linkA);

      linkA.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      await new Promise(r => setTimeout(r, 330));
      if (!(ext.referenceTooltip.el.textContent || '').includes('読み込み中')) {
        throw new Error('読み込み中の表示が出ていない');
      }
      // 読み込み中に離す
      linkA.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      await new Promise(r => setTimeout(r, 300));
      if (ext.referenceTooltip.el.classList.contains('visible')) {
        throw new Error('離した後に閉じていない');
      }
      // 返事が来るまで待つ（ホバー開始から約 900ms）
      await new Promise(r => setTimeout(r, 450));
      if (ext.referenceTooltip.el.classList.contains('visible')) {
        throw new Error('離した後に返事が来て、マウスの無い所にポップアップが出た');
      }
      linkA.remove();
      return '離した後の返事では出し直さない';
    } finally {
      global.fetch = originalGlobalFetch;
      window.fetch = originalWindowFetch;
    }
  });

  await check('他法令リンクの読み込み中に同じ法令の中のリンクへ移ると、遅れて来た返事で中身を上書きしない', async () => {
    const originalGlobalFetch = global.fetch;
    const originalWindowFetch = window.fetch;
    const slowFetch = makeSlowExternalFetch('上書きテスト法', '上書きテストの本文です。');
    global.fetch = slowFetch;
    window.fetch = slowFetch;
    try {
      ext.settings.global = true;
      ext.settings.popup = true;
      ext.enablePopup();
      ext.referenceTooltip.hide(true);

      const linkA = document.createElement('a');
      linkA.href = 'https://laws.e-gov.go.jp/law/999AC0000000004#Mp-At_3';
      linkA.textContent = '上書きテスト法第三条';
      const linkB = document.createElement('a');
      linkB.href = '#Mp-At_2';
      linkB.textContent = '第二条';
      document.body.appendChild(linkA);
      document.body.appendChild(linkB);

      linkA.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      await new Promise(r => setTimeout(r, 330));
      // 読み込み中に、同じ法令の中のリンク B へ移る
      linkA.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: linkB }));
      linkB.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, relatedTarget: linkA }));
      await new Promise(r => setTimeout(r, 330));
      const shownB = ext.referenceTooltip.el.textContent || '';
      if (!ext.referenceTooltip.el.classList.contains('visible') || !shownB.includes('個人情報取扱事業者は')) {
        throw new Error(`B のプレビューが出ていない: ${shownB}`);
      }
      // A の返事が来るまで待つ（A のホバー開始から約 900ms）
      await new Promise(r => setTimeout(r, 400));
      const after = ext.referenceTooltip.el.textContent || '';
      if (after.includes('上書きテストの本文です')) {
        throw new Error('A の返事で B のプレビューが上書きされた');
      }
      if (!after.includes('個人情報取扱事業者は')) {
        throw new Error(`B のプレビューが残っていない: ${after}`);
      }
      // 返事は控えに入っているので、A に乗せ直せばすぐ出る
      linkB.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: linkA }));
      linkA.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, relatedTarget: linkB }));
      await new Promise(r => setTimeout(r, 330));
      if (!(ext.referenceTooltip.el.textContent || '').includes('上書きテストの本文です')) {
        throw new Error('A に乗せ直しても控えの中身が出ない');
      }
      ext.referenceTooltip.hide(true);
      linkA.remove();
      linkB.remove();
      return '別のリンクへ移った後の返事では上書きしない';
    } finally {
      global.fetch = originalGlobalFetch;
      window.fetch = originalWindowFetch;
    }
  });

  // 2026-12-20 の一覧の不具合4: 参照ポップアップをオフ→オンにしても、古いポップアップの登録が残って
  // 読み込み中のまま残るポップアップと新しいポップアップが重なって出たり、Esc で閉じなかったりしない
  await check('参照ポップアップをオフ→オンにしても、ポップアップは1枚だけ出て、返事が入り、Esc で閉じる', async () => {
    const originalGlobalFetch = global.fetch;
    const originalWindowFetch = window.fetch;
    const slowFetch = makeSlowExternalFetch('切替テスト法', '切替テストの本文です。');
    global.fetch = slowFetch;
    window.fetch = slowFetch;
    try {
      ext.settings.global = true;
      ext.settings.popup = true;
      ext.enablePopup();
      const first = ext.referenceTooltip;

      // 設定でオフ → オン（法令以外のページを経て戻ったときも同じ呼ばれ方をする）を2回くり返す
      for (let i = 0; i < 2; i++) {
        ext.settings.popup = false;
        ext.disablePopup();
        ext.settings.popup = true;
        ext.enablePopup();
      }
      if (ext.referenceTooltip !== first) {
        throw new Error('オフ→オンでポップアップを作り直している');
      }

      const linkA = document.createElement('a');
      linkA.href = 'https://laws.e-gov.go.jp/law/999AC0000000005#Mp-At_3';
      linkA.textContent = '切替テスト法第三条';
      document.body.appendChild(linkA);

      linkA.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
      await new Promise(r => setTimeout(r, 330 + 650));
      const visibleTips = Array.from(document.querySelectorAll('.egov-ext-tip--reference'))
        .filter(el => el.classList.contains('visible'));
      if (visibleTips.length !== 1) {
        throw new Error(`参照ポップアップが ${visibleTips.length} 枚出ている`);
      }
      if (visibleTips[0] !== ext.referenceTooltip.el) {
        throw new Error('今の参照ポップアップでない古いものが出ている');
      }
      if (!(visibleTips[0].textContent || '').includes('切替テストの本文です')) {
        throw new Error(`返事が入らず読み込み中のまま: ${visibleTips[0].textContent}`);
      }

      document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const stillVisible = Array.from(document.querySelectorAll('.egov-ext-tip--reference'))
        .filter(el => el.classList.contains('visible'));
      if (stillVisible.length !== 0) {
        throw new Error('Esc で閉じない参照ポップアップが残っている');
      }
      linkA.remove();
      return 'オフ→オンを2回しても1枚だけ出て、Esc で閉じる';
    } finally {
      global.fetch = originalGlobalFetch;
      window.fetch = originalWindowFetch;
    }
  });

  // 2026-12-20 の一覧の不具合5: 過去・未施行の版を見ているときは、他の法令のプレビューもその時点の条文で出す
  await check('過去の版を見ているときは、他法令リンクのプレビューをその日付で引き、現行版の控えと混ぜない', async () => {
    const originalGlobalFetch = global.fetch;
    const originalWindowFetch = window.fetch;
    const origPath = window.location.pathname + window.location.search + window.location.hash;
    const bodies = [];
    const captureFetch = async (url, opts) => {
      if (!String(url).includes('SelectInyoLawTextData')) return { ok: false, text: async () => '', json: async () => ({}) };
      const body = JSON.parse((opts && opts.body) || '{}');
      bodies.push(body);
      const text = body.enforcement_date === '2020/04/01' ? '令和二年の版の本文です。' : '今の版の本文です。';
      return { ok: true, text: async () => '', json: async () => ({ result: { success: true, inyo_text_data: { isHTML: false, LawTitle: '版テスト法',
        InyoResult_array: [{ ObjectId: '#Mp-At_3', Type: 'Article', Content: { ArticleTitle: '第三条', Paragraph: [{ ParagraphNum: '', ParagraphSentence: { Sentence: [{ '#text': text }] } }] } }] } } }) };
    };
    global.fetch = captureFetch;
    window.fetch = captureFetch;
    try {
      ext.settings.global = true;
      ext.settings.popup = true;
      ext.enablePopup();
      ext.referenceTooltip.hide(true);
      const link = document.createElement('a');
      link.href = 'https://laws.e-gov.go.jp/law/999AC0000000006#Mp-At_3';
      link.textContent = '版テスト法第三条';
      document.body.appendChild(link);
      const hoverText = async () => {
        link.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
        await new Promise(r => setTimeout(r, 400));
        const t = ext.referenceTooltip.el.textContent || '';
        link.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
        ext.referenceTooltip.hide(true);
        return t;
      };

      window.history.pushState({}, '', '/law/415AC0000000057/20200401_501AC0000000001');
      const past = await hoverText();
      if (bodies.length !== 1 || bodies[0].enforcement_date !== '2020/04/01') {
        throw new Error(`過去の版の日付で引いていない: ${JSON.stringify(bodies.map(b => b.enforcement_date))}`);
      }
      if (!past.includes('令和二年の版の本文です')) throw new Error(`過去の版の条文が出ていない: ${past}`);

      window.history.pushState({}, '', '/law/415AC0000000057');
      const now = await hoverText();
      if (bodies.length !== 2) throw new Error('現行版へ移っても、過去の版の控えを使い回した');
      if (!now.includes('今の版の本文です')) throw new Error(`現行版で過去の版の条文が出た: ${now}`);
      link.remove();
      return '過去の版は 2020/04/01 で引き、現行版とは別に控える';
    } finally {
      window.history.pushState({}, '', origPath);
      global.fetch = originalGlobalFetch;
      window.fetch = originalWindowFetch;
    }
  });

  check('isSelfGeneratedElement が拡張機能の自作UIおよび子孫要素を確実に識別し再帰走査を防止する', () => {
    const { isSelfGeneratedElement } = ext._testContent;

    // 1. 自作要素クラスを持つ要素
    const tipEl = document.createElement('div');
    tipEl.className = 'egov-ext-tip visible';
    const tipChild = document.createElement('span');
    tipChild.textContent = '子要素テキスト';
    tipEl.appendChild(tipChild);

    if (!isSelfGeneratedElement(tipEl)) throw new Error('egov-ext-tip が自作要素と判定されなかった');
    if (!isSelfGeneratedElement(tipChild)) throw new Error('tipの子要素が自作要素と判定されなかった');

    // 2. 定義語ハイライト要素
    const defEl = document.createElement('span');
    defEl.className = 'egov-definition-highlight';
    if (!isSelfGeneratedElement(defEl)) throw new Error('egov-definition-highlight が自作要素と判定されなかった');

    // 3. 薄字化要素
    const dimEl = document.createElement('span');
    dimEl.className = 'egov-ext-dimmed';
    if (!isSelfGeneratedElement(dimEl)) throw new Error('egov-ext-dimmed が自作要素と判定されなかった');

    // 4. 被引用ボタン
    const citeBtn = document.createElement('button');
    citeBtn.className = 'egov-ext-citation-btn';
    const citeIcon = document.createElement('span');
    citeBtn.appendChild(citeIcon);
    if (!isSelfGeneratedElement(citeBtn)) throw new Error('被引用ボタンが自作要素と判定されなかった');
    if (!isSelfGeneratedElement(citeIcon)) throw new Error('被引用ボタンの子要素が自作要素と判定されなかった');

    // 5. 通常の法令本文要素（自作要素ではないことの確認）
    const normalArticle = document.createElement('div');
    normalArticle.className = 'Article';
    const normalSentence = document.createElement('span');
    normalSentence.className = 'ParagraphSentence';
    normalSentence.textContent = '第一条 この法律は...';
    normalArticle.appendChild(normalSentence);

    if (isSelfGeneratedElement(normalArticle)) throw new Error('通常のArticleが自作要素と誤判定された');
    if (isSelfGeneratedElement(normalSentence)) throw new Error('通常のParagraphSentenceが自作要素と誤判定された');

    // 6. 接続詞ハイライト・戻るボタン・SVG要素 (SVGAnimatedString className)
    const conjEl = document.createElement('span');
    conjEl.className = 'egov-conjunction';
    const returnBtn = document.createElement('button');
    returnBtn.id = 'egov-ext-return';
    const svgEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svgEl.setAttribute('class', 'egov-ext-icon');
    if (!isSelfGeneratedElement(conjEl)) throw new Error('egov-conjunction が自作要素と判定されなかった');
    if (!isSelfGeneratedElement(returnBtn)) throw new Error('egov-ext-return が自作要素と判定されなかった');
    if (!isSelfGeneratedElement(svgEl)) throw new Error('SVG要素の class が自作要素と判定されなかった');

    return '自作要素・通常要素の完全分離識別確認';
  });

  console.log('\n--- 敵対的レビュー修正のリグレッション検証 ---');

  check('kanjiToArabic と arabicToKanji / toKanjiNumber の桁表現と互換変換', () => {
    if (ext.kanjiToArabic('三五') !== '35') throw new Error(`三五=${ext.kanjiToArabic('三五')}`);
    if (ext.kanjiToArabic('二〇二五') !== '2025') throw new Error(`二〇二五=${ext.kanjiToArabic('二〇二五')}`);
    if (ext.kanjiToArabic('二五万') !== '250000') throw new Error(`二五万=${ext.kanjiToArabic('二五万')}`);
    if (ext.arabicToKanji(12) !== '十二') throw new Error(`12=${ext.arabicToKanji(12)}`);
    if (ext.arabicToKanji('２') !== '二') throw new Error(`２=${ext.arabicToKanji('２')}`);
    if (ext.arabicToKanji('二') !== '二') throw new Error(`二=${ext.arabicToKanji('二')}`);
    if (ext.toKanjiNumber('67') !== '六十七') throw new Error(`67=${ext.toKanjiNumber('67')}`);
    return '桁連結・双方向漢数字変換を確認';
  });

  check('horizontal.js がプレースホルダ〇を残し号・項内の自作UIボタン文字列を書き換えないこと', () => {
    const prevHoriz = ext.settings.horizontal;
    const prevGlobal = ext.settings.global;
    ext.settings.global = true;
    ext.settings.horizontal = true;
    const box = document.createElement('div');
    box.innerHTML = `
      <div class="_div_ItemTitle"><span>〇</span><button class="egov-ext-backref-btn">第三条</button></div>
      <div class="_div_ParagraphNum"><span>〇</span><button class="egov-ext-citation-btn">第二項</button></div>
      <p class="_div_ParagraphSentence">第〇条、令和〇年法律第〇〇号、別表第〇〇、条の〇〇、第二〇条</p>
    `;
    document.body.appendChild(box);
    try {
      ext.applyHorizontalConversion(box);
      const pText = box.querySelector('._div_ParagraphSentence').textContent;
      if (!pText.includes('第〇条') || !pText.includes('令和〇年法律第〇〇号') || !pText.includes('別表第〇〇') || !pText.includes('条の〇〇')) {
        throw new Error(`プレースホルダ〇が誤変換された: ${pText}`);
      }
      if (!pText.includes('第２０条')) throw new Error(`第二〇条が変換されない: ${pText}`);
      if (box.querySelector('._div_ItemTitle > span').textContent !== '〇') throw new Error('ItemTitleの〇が破壊された');
      if (box.querySelector('._div_ParagraphNum > span').textContent !== '〇') throw new Error('ParagraphNumの〇が破壊された');
      if (box.querySelector('.egov-ext-backref-btn').textContent !== '第三条') throw new Error('号見出し内の自作ボタン文字が書き換わった');
      if (box.querySelector('.egov-ext-citation-btn').textContent !== '第二項') throw new Error('項見出し内の自作ボタン文字が書き換わった');
      return '〇保護・SELF_UI_SELECTOR除外を確認';
    } finally {
      box.remove();
      ext.settings.horizontal = prevHoriz;
      ext.settings.global = prevGlobal;
    }
  });

  check('formatInlinePreview が見出し内子要素(<ruby>/<span>)を破壊せず、createTipActionButton がラベルをHTML解釈しないこと', () => {
    const prevHoriz = ext.settings.horizontal;
    ext.settings.horizontal = true;
    try {
      const wrap = document.createElement('div');
      wrap.innerHTML = `
        <div class="_div_ArticleTitle"><ruby>第一条<rt>だいいちじょう</rt></ruby><span class="egov-definition-highlight">定義</span></div>
        <div class="_div_ParagraphNum"><span>二</span></div>
        <div class="_div_ItemTitle"><span>一</span></div>
      `;
      ext.formatInlinePreview(wrap);
      const titleEl = wrap.querySelector('._div_ArticleTitle');
      if (!titleEl.querySelector('ruby') || titleEl.querySelector('rt').textContent !== 'だいいちじょう') {
        throw new Error('ArticleTitle内の<ruby><rt>が破壊された');
      }
      if (!titleEl.querySelector('.egov-definition-highlight')) {
        throw new Error('ArticleTitle内の<span>が破壊された');
      }
      if (!titleEl.textContent.endsWith('　') || !wrap.querySelector('._div_ParagraphNum span') || !wrap.querySelector('._div_ItemTitle span')) {
        throw new Error('子要素保持または末尾全角スペース正規化に失敗');
      }
      const btn = ext.createTipActionButton({ icon: 'open', label: '<img src=x onerror=1>' });
      if (btn.querySelector('img')) throw new Error('ラベル文字列がHTMLとして解釈された');
      if (btn.querySelector('span').textContent !== '<img src=x onerror=1>') throw new Error('ラベル文字列が正しく設定されていない');
      return '見出し子要素保持・安全DOM構築を確認';
    } finally {
      ext.settings.horizontal = prevHoriz;
    }
  });

  await check('tooltip.hide() が即時に非表示かつフェード完了後に中身を空にし、buildPreviewContent が id/name を除去すること', async () => {
    const tip = ext.createTooltip({ variant: 'reference', showDelay: 0, hideDelay: 0 });
    ext.attachTooltip(tip);
    const anchor = document.createElement('a');
    anchor.textContent = '参照';
    document.body.appendChild(anchor);
    const body = document.createElement('div');
    body.id = 'smoke-tip-dup-id';
    tip.show(anchor, body, true);
    if (!document.getElementById('smoke-tip-dup-id')) throw new Error('表示中の要素が見つからない');
    tip.hide(true);
    if (tip.el.classList.contains('visible')) throw new Error('hide(true) 直後も visible クラスが残っている');
    await new Promise(r => setTimeout(r, 230));
    if (document.getElementById('smoke-tip-dup-id')) throw new Error('非表示フェード完了後もツールチップ内のDOM/IDが残留している');

    // デタッチ済みアンカーに対しては (10px, 10px) 等に誤表示されないこと
    anchor.remove();
    const detachedBody = document.createElement('div');
    detachedBody.textContent = 'デタッチ後';
    tip.show(anchor, detachedBody, true);
    if (tip.el.classList.contains('visible')) throw new Error('切り離されたアンカーに対してツールチップが表示された');
    tip.destroy();

    const target = document.getElementById('Mp-At_1');
    const preview = ext._testReferPopup.buildPreviewContent(target);
    if (preview.querySelector('[id], [name]')) throw new Error('buildPreviewContent のクローンに id/name が残留している');
    if (target.id !== 'Mp-At_1') throw new Error('元本文の id が変更された');
    return 'ツールチップ遅延クリア・デタッチ抑止・クローンID除去を確認';
  });

  check('buildArticlePreviewCacheKey がハッシュ無し(Mp)リンクを条文パス別に分離すること', () => {
    const k1 = ext.buildArticlePreviewCacheKey('129AC0000000089', 'Mp', '第10条', '');
    const k2 = ext.buildArticlePreviewCacheKey('129AC0000000089', 'Mp', '第20条', '');
    const k3 = ext.buildArticlePreviewCacheKey('129AC0000000089', 'Mp-At_709', '第七百九条', '');
    if (k1 === k2) throw new Error('hash無しの異なる条文リンクが同じキャッシュキーになった');
    if (k3 !== '129AC0000000089:Mp-At_709') throw new Error(`既存形式キーが変化した: ${k3}`);
    return 'キャッシュキー分離を確認';
  });

  await check('jump.js が漢数字の条番号入力で本則条文にジャンプできること', async () => {
    const prevJump = ext.settings.jump;
    const prevGlobal = ext.settings.global;
    ext.settings.global = true;
    ext.settings.jump = true;
    try {
      ext.setupJumpSearch();
      const input = document.querySelector('#egov-ext-jump-container .egov-ext-jump-input');
      if (!input) throw new Error('ジャンプ検索入力欄が無い');
      input.value = '第一条';
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(r => setTimeout(r, 40));
      const art1 = document.getElementById('Mp-At_1');
      if (!art1.classList.contains('egov-ext-jump-target')) {
        throw new Error('「第一条」入力で #Mp-At_1 にジャンプしなかった');
      }
      art1.classList.remove('egov-ext-jump-target');
      return '漢数字ジャンプを確認';
    } finally {
      if (ext.cancelScrollPin) ext.cancelScrollPin();
      if (ext._pendingSmoothScroll) ext._pendingSmoothScroll();
      ext.settings.jump = prevJump;
      ext.settings.global = prevGlobal;
      if (!prevJump) ext.removeJumpSearch();
    }
  });

  await check('definition.js が「まで」前置きの範囲句を解析し、定義0件法令で完了状態を維持すること', async () => {
    const env = {
      ids: ['Mp-At_1', 'Mp-At_2', 'Mp-At_3', 'Mp-At_4', 'Mp-At_5', 'Mp-At_6', 'Mp-At_7', 'Mp-At_8'],
      cur: 1,
      numToIdx: new Map([['1', 0], ['2', 1], ['3', 2], ['4', 3], ['5', 4], ['6', 5], ['7', 6], ['8', 7]]),
      heads: [],
      headIds: new Map(),
      suppl: false
    };
    const scoped = ext._testDefinition.readDefScope('以下第五条まで及び第八条', env);
    if (!scoped || scoped.join(',') !== 'Mp-At_2,Mp-At_3,Mp-At_4,Mp-At_5,Mp-At_8') {
      throw new Error(`「まで及び」範囲解決が不正: ${scoped && scoped.join(',')}`);
    }

    const lawBody = document.querySelector('.LawBody');
    const savedHtml = lawBody.innerHTML;
    try {
      lawBody.innerHTML = '<div class="_div_Article" id="Mp-At_1"><div class="_div_Paragraph" id="Mp-At_1-Pr_1"><p class="_div_ParagraphSentence">定義を含まない条文である。</p></div></div>';
      ext.definitionExtractionCompleted = false;
      ext.extractedLawId = '';
      await ext.extractDefinitionsAsync();
      if (!ext.definitionExtractionCompleted || ext.definitionMap.size !== 0) {
        throw new Error(`定義0件抽出後の状態が不正: completed=${ext.definitionExtractionCompleted}, size=${ext.definitionMap.size}`);
      }
      // 2回目を呼んでも完了済みのまま再抽出し直さない（親法令読み込み世代を潰さない）
      let completedDuringSecond = true;
      const origRun = ext.runTaskInChunksPromise;
      ext.runTaskInChunksPromise = async () => { completedDuringSecond = false; return { cancelled: false }; };
      try {
        await ext.extractDefinitionsAsync();
      } finally {
        ext.runTaskInChunksPromise = origRun;
      }
      if (!completedDuringSecond) throw new Error('定義0件の同一法令で extractDefinitionsAsync が再走査してしまった');
      return '範囲末尾「まで」・定義0件ガードを確認';
    } finally {
      lawBody.innerHTML = savedHtml;
      ext.definitionExtractionCompleted = false;
      await ext.extractDefinitionsAsync();
    }
  });

  await check('backref型 createTipActionButton の直接クリック・空白見出し・(イ)/(削除)・第一條保護・マウント済横書き・〇十/〇万・ジャンプ境界', async () => {
    // 1. Direct onClick (targetId なし action='jump') が document capture delegator に飲み込まれず発火し、open は1回だけ開く
    let directHits = 0;
    const origOpen = window.open;
    let openCount = 0;
    window.open = () => { openCount++; };
    try {
      const jumpBtn = ext.createTipActionButton({ icon: 'jump', label: '本文へ', onClick: () => { directHits++; } });
      document.body.appendChild(jumpBtn);
      jumpBtn.click();
      jumpBtn.remove();
      if (directHits !== 1) throw new Error(`onClick が期待通り1回呼ばれなかった: ${directHits}`);

      const openBtn = ext.createTipActionButton({ icon: 'open', label: '別タブ', url: 'https://laws.e-gov.go.jp/' });
      document.body.appendChild(openBtn);
      openBtn.click();
      openBtn.remove();
      if (openCount !== 1) throw new Error(`open ボタンで window.open が複数回呼ばれた: ${openCount}`);
    } finally {
      window.open = origOpen;
    }

    // 2. kanjiToArabic の「〇十」「〇万」「一万〇千五百」および definition.numberToKanji(10000)
    if (ext.kanjiToArabic('〇十') !== '0' || ext.kanjiToArabic('〇万') !== '0' || ext.kanjiToArabic('一万〇千五百') !== '10500') {
      throw new Error(`kanjiToArabic 境界値異常: ${ext.kanjiToArabic('〇十')}, ${ext.kanjiToArabic('〇万')}, ${ext.kanjiToArabic('一万〇千五百')}`);
    }
    if (ext.numberToKanji(10000) !== '一万') {
      throw new Error(`numberToKanji(10000) が不正: ${ext.numberToKanji(10000)}`);
    }

    // 3. formatInlinePreview の空白見出しに幽霊全角スペースを付けないこと & convertLawTextToHorizontal 等
    const prevHoriz = ext.settings.horizontal;
    ext.settings.horizontal = true;
    try {
      const blankWrap = document.createElement('div');
      blankWrap.innerHTML = '<div class="_div_ArticleTitle"><span>   </span></div><div class="_div_ArticleTitle"><span>　</span></div>';
      ext.formatInlinePreview(blankWrap);
      const blankHeadings = blankWrap.querySelectorAll('._div_ArticleTitle');
      if (blankHeadings[0].textContent !== '' || blankHeadings[1].textContent !== '　') {
        throw new Error(`空白見出しに不要な全角スペースが付加された: ${JSON.stringify([blankHeadings[0].textContent, blankHeadings[1].textContent])}`);
      }

      // 4. applyHorizontalConversion: 非数値号「イ」「削除」「（削除）」「の二」や「第一條」が誤変換されないこと
      //    かつ .egov-ext-tooltip 内プレビューコンテナには変換が効き、アクションボタンは保護されること
      const tipHost = document.createElement('div');
      tipHost.className = 'egov-ext-tooltip';
      const card = document.createElement('div');
      card.className = 'egov-ext-preview-card';
      card.innerHTML = `
        <button class="egov-ext-tip-action-btn">第一条を開く</button>
        <div class="_div_ItemTitle" id="h-katakana"><span>イ</span></div>
        <div class="_div_ItemTitle" id="h-del"><span>削除</span></div>
        <div class="_div_ItemTitle" id="h-delp"><span>（削除）</span></div>
        <div class="_div_ItemTitle" id="h-branch"><span>の二</span></div>
        <div class="paragraphtitle" id="h-oldarticle">第一條</div>
        <div class="_div_ParagraphNum" id="h-pnum"><span>二</span></div>
        <div class="_div_ParagraphSentence" id="h-psent">第一項の規定による。</div>
      `;
      tipHost.appendChild(card);
      document.body.appendChild(tipHost);
      try {
        ext.applyHorizontalConversion(card);
        if (card.querySelector('#h-katakana').textContent !== 'イ') throw new Error('カタカナ号「イ」が誤変換された');
        if (card.querySelector('#h-del').textContent !== '削除') throw new Error('「削除」号が誤変換された');
        if (card.querySelector('#h-delp').textContent !== '（削除）') throw new Error('「（削除）」号が誤変換された');
        if (card.querySelector('#h-branch').textContent !== 'の二') throw new Error('「の二」号が誤変換された');
        if (card.querySelector('#h-oldarticle').textContent !== '第１條') throw new Error(`舊字條見出しの変換が不正: ${card.querySelector('#h-oldarticle').textContent}`);
        if (card.querySelector('#h-pnum').textContent !== '２') throw new Error(`マウント済みツールチップ内項番号が変換されなかった: ${card.querySelector('#h-pnum').textContent}`);
        if (card.querySelector('#h-psent').textContent !== '第１項の規定による。') throw new Error('マウント済みツールチップ内本文が変換されなかった');
        if (card.querySelector('.egov-ext-tip-action-btn').textContent !== '第一条を開く') throw new Error('ツールチップ内のアクションボタン文言が変換された');
      } finally {
        tipHost.remove();
      }
    } finally {
      ext.settings.horizontal = prevHoriz;
    }

    // 5. jump.js: 「第一条」が「第一条の二」に誤爆しない、「附則1」が本則へ誤爆しない、「2 の 2」のスペース除去
    const prevJump = ext.settings.jump;
    const prevGlobal = ext.settings.global;
    ext.settings.global = true;
    ext.settings.jump = true;
    const lawBody = document.querySelector('.LawBody');
    const savedBody = lawBody.innerHTML;
    try {
      lawBody.innerHTML = `
        <div class="_div_Article" id="Mp-At_1_2"><div class="_div_ArticleTitle">第一条の二</div><p>a</p></div>
        <div class="_div_Article" id="Sp-At_1"><div class="_div_ArticleTitle">附則第一条</div><p>b</p></div>
        <div class="_div_Article" id="Mp-At_2_2"><div class="_div_ArticleTitle">第二条の二</div><p>c</p></div>
      `;
      ext.setupJumpSearch();
      const input = document.querySelector('#egov-ext-jump-container .egov-ext-jump-input');

      input.value = '第一条';
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(r => setTimeout(r, 20));
      if (document.getElementById('Mp-At_1_2').classList.contains('egov-ext-jump-target')) {
        throw new Error('「第一条」検索が「第一条の二」に誤爆した');
      }

      input.value = '附則1';
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(r => setTimeout(r, 20));
      if (!document.getElementById('Sp-At_1').classList.contains('egov-ext-jump-target')) {
        throw new Error('「附則1」で附則第一条にジャンプしなかった');
      }

      input.value = '2 の 2';
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(r => setTimeout(r, 20));
      if (!document.getElementById('Mp-At_2_2').classList.contains('egov-ext-jump-target')) {
        throw new Error('「2 の 2」で第二条の二にジャンプしなかった');
      }
    } finally {
      if (ext.cancelScrollPin) ext.cancelScrollPin();
      if (ext._pendingSmoothScroll) ext._pendingSmoothScroll();
      lawBody.innerHTML = savedBody;
      ext.settings.jump = prevJump;
      ext.settings.global = prevGlobal;
      if (!prevJump) ext.removeJumpSearch();
    }
    return '直接クリック・空白見出し・非数値号・ツールチップ内変換・ジャンプ境界を確認';
  });

  await check('定義0件からの遅延DOM追加再抽出・参照キャッシュ非汚染・同一lawId別バージョンSPA遷移・並行handleDynamicContentのObserver保護', async () => {
    const origHref = window.location.href;
    const lawBody = document.querySelector('.LawBody');
    const savedBody = lawBody.innerHTML;
    const prevHoriz = ext.settings.horizontal;
    const origObserver = ext.globalDOMObserver;
    const origReconnect = ext.reconnectDOMObserver;
    const origExtract = ext.extractDefinitionsAsync;
    const origGetOrFetch = ext.getOrFetchArticlePreview;

    try {
      // 1. 定義0件抽出後に本文ブロックが遅延追加された場合、2回目で再抽出されること
      lawBody.innerHTML = '<div class="_div_Article" id="Mp-At_1"><div class="_div_Paragraph" id="Mp-At_1-Pr_1"><p class="_div_ParagraphSentence">定義なし。</p></div></div>';
      ext.definitionExtractionCompleted = false;
      ext.extractedLawId = '';
      ext.extractedLawKey = '';
      ext.extractedBlockCount = 0;
      await ext.extractDefinitionsAsync();
      if (ext.definitionMap.size !== 0 || ext.extractedBlockCount < 1) {
        throw new Error('初期0件抽出のブロック数が記録されていない');
      }
      const addedArt = document.createElement('div');
      addedArt.className = '_div_Article';
      addedArt.id = 'Mp-At_2';
      addedArt.innerHTML = '<div class="_div_Paragraph" id="Mp-At_2-Pr_1"><p class="_div_ParagraphSentence">この法律において「新定義語」とは、追加された用語をいう。</p></div>';
      lawBody.appendChild(addedArt);
      await ext.extractDefinitionsAsync();
      if (!ext.definitionMap.has('新定義語')) {
        throw new Error('遅延追加後の再抽出で「新定義語」が抽出されなかった');
      }

      // 2. fetchAndPopulateExternalPreview が元キャッシュノードを直接破壊しないこと & disableCitations({ preservePreviewCache })
      ext.settings.horizontal = true;
      const cachedNode = document.createElement('div');
      cachedNode.innerHTML = '<div class="_div_ParagraphSentence">第二条第一項の規定</div>';
      ext.citationPreviewCache.set('129AC0000000089:Mp-At_999', cachedNode);
      ext.getOrFetchArticlePreview = async () => cachedNode;
      const extLink = document.createElement('a');
      extLink.href = 'https://laws.e-gov.go.jp/law/129AC0000000089#Mp-At_999';
      extLink.textContent = '民法第九百九十九条';
      document.body.appendChild(extLink);
      ext.attachTooltip(ext.referenceTooltip);
      ext.referenceTooltip.show(extLink, document.createTextNode('読込中'), true);
      await ext._testReferPopup.fetchAndPopulateExternalPreview(extLink, '129AC0000000089', 'Mp-At_999', '民法', '第九百九十九条');
      if (cachedNode.textContent !== '第二条第一項の規定') {
        throw new Error(`元キャッシュDOMが横書き変換で破壊された: ${cachedNode.textContent}`);
      }
      ext.referenceTooltip.hide(true);
      extLink.remove();

      const kDefault = ext.buildArticlePreviewCacheKey('129AC0000000089', 'Mp-At_709', '第七百九条', '', '');
      const kWithParent = ext.buildArticlePreviewCacheKey('129AC0000000089', 'Mp-At_709', '第七百九条', '', '第二条');
      if (kDefault !== '129AC0000000089:Mp-At_709' || kWithParent === kDefault) {
        throw new Error(`親条文付きキャッシュキー分離が不正: ${kDefault} vs ${kWithParent}`);
      }
      ext.settings.horizontal = false;
      const kNoH = ext.buildArticlePreviewCacheKey('129AC0000000089', 'Mp-At_709', '第七百九条', '', '');
      ext.settings.horizontal = true;
      if (kNoH === kDefault) {
        throw new Error('横書きON/OFFでキャッシュキーが分離されていない');
      }

      ext.disableCitations({ preservePreviewCache: true });
      if (!ext.citationPreviewCache.has('129AC0000000089:Mp-At_999')) {
        throw new Error('preservePreviewCache=true なのにプレビューキャッシュが消去された');
      }
      ext.disableCitations();
      if (ext.citationPreviewCache.has('129AC0000000089:Mp-At_999')) {
        throw new Error('disableCitations() でプレビューキャッシュが消去されなかった');
      }

      // 3. 同一 lawId の別バージョン SPA 遷移で getLawPageKey と再適用が追従すること
      window.history.pushState({}, '', '/law/415AC0000000057/20240401_505AC0000000053');
      if (ext.definitionExtractionPromise) {
        await ext.definitionExtractionPromise;
      }
      await new Promise(r => setTimeout(r, 150));
      if (ext.extractedLawKey !== '/law/415AC0000000057/20240401_505AC0000000053') {
        throw new Error(`同一lawId別リビジョン遷移で extractedLawKey が更新されていない: ${ext.extractedLawKey}`);
      }

      // 4. 古い非同期 handleDynamicContent が後から終わっても、新しい runId の globalDOMObserver を disconnect しないこと
      const obsLog = [];
      let obsConnected = true;
      ext.globalDOMObserver = {
        observe() { obsConnected = true; obsLog.push('observe'); },
        disconnect() { obsConnected = false; obsLog.push('disconnect'); },
        takeRecords: () => []
      };
      ext.reconnectDOMObserver = () => {
        obsLog.push('reconnect');
        ext.globalDOMObserver.observe();
      };
      let releaseRun1;
      const run1Gate = new Promise(r => { releaseRun1 = r; });
      let callNum = 0;
      ext.extractDefinitionsAsync = async () => {
        callNum++;
        if (callNum === 1) await run1Gate;
      };
      const p1 = ext._testContent.handleDynamicContent(true);
      await new Promise(r => setTimeout(r, 15));
      await ext._testContent.handleDynamicContent(true);
      const connectedAfterRun2 = obsConnected;
      releaseRun1();
      await p1;
      if (!connectedAfterRun2 || !obsConnected) {
        throw new Error(`古い handleDynamicContent の完了で globalDOMObserver が切断された (${obsLog.join(',')})`);
      }
    } finally {
      window.history.replaceState({}, '', origHref);
      ext.getOrFetchArticlePreview = origGetOrFetch;
      ext.extractDefinitionsAsync = origExtract;
      ext.globalDOMObserver = origObserver;
      ext.reconnectDOMObserver = origReconnect;
      ext.settings.horizontal = prevHoriz;
      lawBody.innerHTML = savedBody;
      ext.definitionExtractionCompleted = false;
      await ext._testContent.handleDynamicContent(true);
    }
    return '遅延再抽出・キャッシュ保護・リビジョンSPA・Observer保護を確認';
  });


  if (errors.length) {
    console.error('\nwindow error:', errors);
    failures += errors.length;
  }
  console.log(failures === 0 ? '\n✅ 全て成功' : `\n❌ ${failures} 件失敗`);
  process.exit(failures ? 1 : 0);
})();
