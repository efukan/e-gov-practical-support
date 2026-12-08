/**
 * test_delegation.js
 *
 * 「政令で定める」の委任先（js/delegation.js）のテスト。jsdom で content script 一式を読み込み、
 *   1. 本文の文（e-Gov の DOM）から、照合の単位の住所（条|項|号|細分の並び）を作れるか
 *   2. 法令の XML から作る単位の住所が、本文の住所と同じ形になるか
 *   3. 下位法令の略称の宣言（「以下「法」という。」）を読めるか
 *   4. 通信を差し替えて、開いている法律 → 施行令・施行規則の照合結果を「住所#何番目」で引けるか
 * を確かめる。照合の決まりそのもの（js/vendor/delegation_core.js）は法令ひもとき側でテストしている。
 */
process.env.NODE_ENV = 'test';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const scripts = manifest.content_scripts[0].js;

// e-Gov の本文の作り（2026-12 時点）。項は div#…-Pr_N の中に文ごとの p.sentence、細分は ID の無い div.subitem の入れ子
const HTML = `<!DOCTYPE html><html><head><title>テスト法 | e-Gov 法令検索</title></head><body>
<div class="main-content"><div class="LawBody">
  <article id="Mp-Ch_1-At_6" class="article"><div class="articlecontent">
    <div id="Mp-Ch_1-At_6-Pr_1" class="paragraph">
      <div class="istitle"><span class="paragraphtitle">第六条　</span>
        <p class="sentence">工場（政令で定める業種に属するものを除く。）を設置しようとする者は、主務省令で定めるところにより、</p>
        <p class="sentence">次の事項を届け出なければならない。</p>
      </div>
      <div id="Mp-Ch_1-At_6-Pr_1-It_1" class="item istitle"><span class="itemtitle">一　</span><p class="sentence">氏名</p></div>
      <div id="Mp-Ch_1-At_6-Pr_1-It_2" class="item istitle"><span class="itemtitle">二　</span><p class="sentence">次に掲げる施設</p>
        <div class="portion subitem istitle"><em class="portiontitle">イ　</em><p class="sentence">主務省令で定める施設</p>
          <div class="portion subitem istitle"><em class="portiontitle">（１）　</em><p class="sentence">緑地</p></div>
          <div class="portion subitem istitle"><em class="portiontitle">（２）　</em><p class="sentence">政令で定める基準に適合する施設</p></div>
        </div>
        <div class="portion subitem istitle"><em class="portiontitle">ロ　</em><p class="sentence">その他の施設</p></div>
        <table><tr><td><p class="sentence">表の中の政令で定めるもの</p></td></tr></table>
      </div>
    </div>
    <div id="Mp-Ch_1-At_6-Pr_2" class="paragraph"><div class="istitle"><p class="sentence">前項の届出の様式は、主務省令で定める。</p></div></div>
  </div></article>
  <article id="Sp-At_1" class="article"><div id="Sp-At_1-Pr_1" class="paragraph"><p class="sentence">附則の政令で定める日</p></div></article>
</div></div>
</body></html>`;

const dom = new JSDOM(HTML, { url: 'https://laws.e-gov.go.jp/law/501AC0000000001', pretendToBeVisual: true });
const { window } = dom;
window.chrome = {
  storage: {
    // 被引用は読み込みと同時に e-Gov へ問い合わせるので切っておく（このテストでは使わない）
    sync: { get: async () => ({ egovSettings: { citation: false } }), set: async () => {} },
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    onChanged: { addListener() {} }
  },
  runtime: { onMessage: { addListener() {} } },
  tabs: { query: async () => [], sendMessage: async () => {} }
};
window.HTMLElement.prototype.scrollIntoView = function() {};
if (!window.IntersectionObserver) window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };

// 開いている法律・施行令・施行規則の XML（実際の法令の書きぶりを縮めたもの）
const ACT_XML = `<?xml version="1.0" encoding="UTF-8"?><Law LawType="Act"><LawNum>令和元年法律第一号</LawNum><LawBody><LawTitle>テスト法</LawTitle><MainProvision>
<Chapter Num="1"><Article Num="6"><ArticleTitle>第六条</ArticleTitle>
  <Paragraph Num="1"><ParagraphNum/><ParagraphSentence><Sentence>工場（政令で定める業種に属するものを除く。）を設置しようとする者は、主務省令で定めるところにより、</Sentence><Sentence>次の事項を届け出なければならない。</Sentence></ParagraphSentence>
    <Item Num="1"><ItemTitle>一</ItemTitle><ItemSentence><Sentence>氏名</Sentence></ItemSentence></Item>
    <Item Num="2"><ItemTitle>二</ItemTitle><ItemSentence><Sentence>次に掲げる施設</Sentence></ItemSentence>
      <Subitem1 Num="1"><Subitem1Title>イ</Subitem1Title><Subitem1Sentence><Sentence>主務省令で定める施設</Sentence></Subitem1Sentence>
        <Subitem2 Num="1"><Subitem2Title>（１）</Subitem2Title><Subitem2Sentence><Sentence>緑地</Sentence></Subitem2Sentence></Subitem2>
        <Subitem2 Num="2"><Subitem2Title>（２）</Subitem2Title><Subitem2Sentence><Sentence>政令で定める基準に適合する施設</Sentence></Subitem2Sentence></Subitem2>
      </Subitem1>
      <Subitem1 Num="2"><Subitem1Title>ロ</Subitem1Title><Subitem1Sentence><Sentence>その他の施設</Sentence></Subitem1Sentence></Subitem1>
    </Item>
  </Paragraph>
  <Paragraph Num="2"><ParagraphNum>２</ParagraphNum><ParagraphSentence><Sentence>前項の届出の様式は、主務省令で定める。</Sentence></ParagraphSentence></Paragraph>
</Article></Chapter></MainProvision></LawBody></Law>`;

const ORDER_XML = `<?xml version="1.0" encoding="UTF-8"?><Law LawType="CabinetOrder"><LawNum>令和元年政令第一号</LawNum><LawBody><LawTitle>テスト法施行令</LawTitle><MainProvision>
<Article Num="1"><ArticleTitle>第一条</ArticleTitle><Paragraph Num="1"><ParagraphSentence><Sentence>テスト法（令和元年法律第一号。以下「法」という。）第六条第一項の政令で定める業種は、電気供給業とする。</Sentence></ParagraphSentence></Paragraph></Article>
<Article Num="2"><ArticleTitle>第二条</ArticleTitle><Paragraph Num="1"><ParagraphSentence><Sentence>法第六条第一項第二号イ（２）の政令で定める基準は、次のとおりとする。</Sentence></ParagraphSentence></Paragraph></Article>
</MainProvision></LawBody></Law>`;

const RULE_XML = `<?xml version="1.0" encoding="UTF-8"?><Law LawType="MinisterialOrdinance"><LawNum>令和元年経済産業省令第一号</LawNum><LawBody><LawTitle>テスト法施行規則</LawTitle><MainProvision>
<Article Num="1"><ArticleTitle>第一条</ArticleTitle><Paragraph Num="1"><ParagraphSentence><Sentence>法第六条第一項第二号イの主務省令で定める施設は、緑地とする。</Sentence></ParagraphSentence></Paragraph></Article>
<Article Num="2"><ArticleTitle>第二条</ArticleTitle><Paragraph Num="1"><ParagraphSentence><Sentence>法第六条第二項の主務省令で定める様式は、様式第一とする。</Sentence></ParagraphSentence></Paragraph></Article>
</MainProvision></LawBody></Law>`;

const fetchLog = [];
/** 開いている法律の XML の返事を止めておく（並べて読んでいるかを確かめるとき） */
let actXmlGate = null;
window.fetch = async (url) => {
  fetchLog.push(String(url));
  const u = String(url);
  const xml = (body) => ({ ok: true, status: 200, text: async () => body });
  if (u.includes('/law_file/xml/501AC0000000001')) {
    if (actXmlGate) await actXmlGate;
    return xml(ACT_XML);
  }
  if (u.includes('/law_file/xml/501CO0000000001')) return xml(ORDER_XML);
  if (u.includes('/law_file/xml/501M60000400001')) return xml(RULE_XML);
  if (u.includes('/laws?law_title=')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        laws: [
          { law_info: { law_id: '501AC0000000002', law_num: '令和元年法律第二号', law_type: 'Act' }, revision_info: { law_title: 'テスト法施行法', repeal_status: 'None' } },
          { law_info: { law_id: '501M60000400001', law_num: '令和元年経済産業省令第一号', law_type: 'MinisterialOrdinance' }, revision_info: { law_title: 'テスト法施行規則', repeal_status: 'None' } },
          { law_info: { law_id: '501CO0000000001', law_num: '令和元年政令第一号', law_type: 'CabinetOrder' }, revision_info: { law_title: 'テスト法施行令', repeal_status: 'None' } },
          { law_info: { law_id: '401CO0000000009', law_num: '平成元年政令第九号', law_type: 'CabinetOrder' }, revision_info: { law_title: 'テスト法施行令', repeal_status: 'Repeal' } }
        ]
      })
    };
  }
  return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
};

global.window = window;
global.document = window.document;
global.chrome = window.chrome;
global.Node = window.Node;
global.NodeFilter = window.NodeFilter;
global.MutationObserver = window.MutationObserver;
global.IntersectionObserver = window.IntersectionObserver;
// jsdom の中から見える fetch は Node のもの。差し替えないと実際の e-Gov に問い合わせてしまう
global.fetch = window.fetch;

for (const src of scripts) {
  window.eval(fs.readFileSync(path.join(ROOT, src), 'utf8'));
}
const ext = window.egovExt;
ext.settings = Object.assign({}, ext.DEFAULT_SETTINGS);
const T = ext._testDelegation;

// 照合（js/vendor/delegation_core.js）は法令ひもときのコードで、公開リポジトリには入れていない。
// 空の版（npm test の前に置かれる）のときは、このテストを飛ばす
if (!ext.delegCore) {
  console.log('=== 「政令で定める」の委任先 ===\n  - js/vendor/delegation_core.js が空の版なので飛ばします（HIMOTOKI_DIR=<法令ひもときのフォルダ> npm run sync:delegation で作れます）');
  process.exit(0);
}

let total = 0;
let failed = 0;
async function test(name, fn) {
  total++;
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.error(`  ✗ ${name}\n    ${e.message}`);
  }
}

const sentence = (text) => Array.from(document.querySelectorAll('p.sentence')).find(p => p.textContent.includes(text));
const parseXml = (s) => new window.DOMParser().parseFromString(s, 'text/xml');

(async () => {
  console.log('=== 「政令で定める」の委任先 ===');

  await test('照合のコア（法令ひもときの共通コード）が読み込まれている', () => {
    assert(ext.delegCore && typeof ext.delegCore.matchDelegations === 'function');
    assert(/^[0-9a-f]{12}\+?$|^unknown/.test(ext.delegCore.SOURCE_COMMIT), '元にしたコミットが入っている');
  });

  await test('本文の文から単位の住所を作る（項の 2 つの文・号・細分の入れ子）', () => {
    assert.strictEqual(T.unitOfBlock(sentence('工場（政令で定める')).addr, '6|1||');
    assert.strictEqual(T.unitOfBlock(sentence('次の事項を届け出')).addr, '6|1||');
    assert.strictEqual(T.unitOfBlock(sentence('氏名')).addr, '6|1|1|');
    assert.strictEqual(T.unitOfBlock(sentence('次に掲げる施設')).addr, '6|1|2|');
    assert.strictEqual(T.unitOfBlock(sentence('主務省令で定める施設')).addr, '6|1|2|0');
    assert.strictEqual(T.unitOfBlock(sentence('緑地')).addr, '6|1|2|0.0');
    assert.strictEqual(T.unitOfBlock(sentence('政令で定める基準')).addr, '6|1|2|0.1');
    assert.strictEqual(T.unitOfBlock(sentence('その他の施設')).addr, '6|1|2|1');
    assert.strictEqual(T.unitOfBlock(sentence('様式は')).addr, '6|2||');
  });

  await test('表の中・附則の文は単位にしない', () => {
    assert.strictEqual(T.unitOfBlock(sentence('表の中の')), null);
    assert.strictEqual(T.unitOfBlock(sentence('附則の')), null);
  });

  await test('XML の単位の住所が本文の住所と同じ形になる（細分は兄弟の中の順番）', () => {
    const units = T.xmlUnits(parseXml(ACT_XML));
    const addrs = units.map(u => u.addr);
    ['6|1||', '6|1|1|', '6|1|2|', '6|1|2|0', '6|1|2|0.0', '6|1|2|0.1', '6|1|2|1', '6|2||'].forEach(a => assert(addrs.includes(a), `${a} がある`));
    const p1 = units.find(u => u.addr === '6|1||');
    assert(p1.text.includes('主務省令で定めるところにより、次の事項'), '項の文はつないで 1 つの単位にする');
    const sub = units.find(u => u.addr === '6|1|2|0.1');
    assert.strictEqual(sub.sub, '（２）', '細分の見出しは最も内側のもの');
  });

  await test('下位法令の略称の宣言を読み、宣言の無い「法」は施行令・施行規則の法律とみなす', () => {
    const opened = { title: 'テスト法', lawNum: '令和元年法律第一号', lawType: 'Act' };
    const a1 = T.aliasesFor(parseXml(ORDER_XML), opened, { title: 'テスト法施行令' });
    assert.strictEqual(a1['法'], 'SRC');
    assert.strictEqual(a1['テスト法'], 'SRC');
    const other = `<Law LawType="CabinetOrder"><LawBody><LawTitle>テスト法施行令</LawTitle><MainProvision><Article Num="1"><Paragraph Num="1"><ParagraphSentence><Sentence>別法（平成元年法律第九号。以下「法」という。）第一条</Sentence></ParagraphSentence></Paragraph></Article></MainProvision></LawBody></Law>`;
    const a2 = T.aliasesFor(parseXml(other), opened, { title: 'テスト法施行令' });
    assert.strictEqual(a2['法'], undefined, '「法」が別の法律を指すと宣言していれば、開いている法律に当てない');
    const fromOrder = T.aliasesFor(parseXml(RULE_XML), { title: 'テスト法施行令', lawNum: '令和元年政令第一号', lawType: 'CabinetOrder' }, { title: 'テスト法施行規則' });
    assert.strictEqual(fromOrder['令'], 'SRC', '施行令から見た施行規則の「令」');
    assert.strictEqual(fromOrder['法'], undefined);
  });

  await test('委任先を探す題名（法律 → 施行令・施行規則、施行令 → 施行規則）', () => {
    assert.deepStrictEqual(T.childTitles({ title: 'テスト法', lawType: 'Act' }), ['テスト法施行令', 'テスト法施行規則']);
    assert.deepStrictEqual(T.childTitles({ title: 'テスト法施行令', lawType: 'CabinetOrder' }), ['テスト法施行規則']);
    assert.deepStrictEqual(T.childTitles({ title: '危険物の規制に関する政令', lawType: 'CabinetOrder' }), []);
  });

  await test('条・項・号の呼び名（枝番は「第二十二条の二」）', () => {
    ext.settings.horizontal = false;
    assert.strictEqual(T.provisionLabel('22_2', 1, null), '第二十二条の二');
    assert.strictEqual(T.provisionLabel('6', 2, null), '第六条第二項');
    assert.strictEqual(T.provisionLabel('6', 1, '2_3'), '第六条第一項第二号の三');
  });

  await test('開いている法律と施行令・施行規則を取り、「住所#何番目」で委任先を引ける', async () => {
    const res = await T.resolveFresh('501AC0000000001', '');
    assert.deepStrictEqual(res.children.map(c => c.title), ['テスト法施行令', 'テスト法施行規則'], '題名が一致し、廃止されていない施行令・施行規則だけ（施行法は除く）');
    const at = (key) => res.hits[key];
    const t = (key) => {
      const h = at(key);
      return h && h.target ? `${res.children[h.target.c].title}:${h.target.art}` : null;
    };
    assert.strictEqual(at('6|1||#0').w, '政令');
    assert.strictEqual(t('6|1||#0'), 'テスト法施行令:1', '「政令で定める業種」→ 施行令第一条');
    assert.strictEqual(at('6|1||#1').w, '主務省令', '同じ項の 2 つ目の文言');
    assert.strictEqual(t('6|1|2|0#0'), 'テスト法施行規則:1', '細分イの「主務省令で定める施設」→ 施行規則第一条');
    // 細分の 2 段目（イ（２））の文言も住所で引ける。受け参照の「イ（２）」の（２）は括弧書きとして外して読むのが照合のコアの決まりなので、
    // 委任先が付くかどうかはここでは見ない（法令ひもときと同じ結果になる）
    assert.strictEqual(at('6|1|2|0.1#0').w, '政令', '細分イ（２）の「政令で定める基準」を住所で引ける');
    assert.strictEqual(t('6|2||#0'), 'テスト法施行規則:2', '文末で委任する形');
    assert.strictEqual(at('6|1||#0').noun, undefined, '照合の名詞句（語の途中で切れることがある）は控えに入れない');
    assert(fetchLog.some(u => u.includes('law_title=' + encodeURIComponent('テスト法施行'))), '下位法令は「◯◯施行」で一度に探す');
  });

  await test('施行令・施行規則は、開いている法律の XML を待たずに探して読み始める', async () => {
    if (ext.citationXmlCache) ext.citationXmlCache.clear();
    fetchLog.length = 0;
    let open;
    actXmlGate = new Promise(r => { open = r; });
    const p = T.resolveFresh('501AC0000000001', '');
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0));
    assert(fetchLog.some(u => u.includes('law_title=')), '法律の XML が届く前に施行令・施行規則を探している');
    assert(fetchLog.some(u => u.includes('/law_file/xml/501CO0000000001')), '法律の XML が届く前に施行令を読み始めている');
    open();
    actXmlGate = null;
    const res = await p;
    assert.deepStrictEqual(res.children.map(c => c.title), ['テスト法施行令', 'テスト法施行規則']);
    assert.strictEqual(fetchLog.filter(u => u.includes('law_title=')).length, 1, '題名が合っていれば探し直さない');
  });

  await test('本文と XML で数がずれたときは、同じ単位の同じ語で一番近いものを使う', () => {
    const res = { hits: { 'a|1||#0': { w: '政令' }, 'a|1||#1': { w: '主務省令' }, 'a|1||#2': { w: '政令', mark: 'x' } } };
    assert.strictEqual(T.lookupHit(res, 'a|1||', 1, '主務省令').w, '主務省令');
    assert.strictEqual(T.lookupHit(res, 'a|1||', 3, '政令').mark, 'x');
    assert.strictEqual(T.lookupHit(res, 'b|1||', 0, '政令'), null);
  });

  await test('印を付ける種別（法律は全部・施行令は省令と規則・その他の政令には付けない）', () => {
    assert.deepStrictEqual(T.currentKinds(), ['CabinetOrder', 'MinisterialOrdinance', 'Rule']);
  });

  console.log(`\n${total - failed}/${total} PASS`);
  if (failed) process.exit(1);
})();
