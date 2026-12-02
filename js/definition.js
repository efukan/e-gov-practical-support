/**
 * definition.js
 *
 * 定義語ホバー辞書：定義語の抽出、宣言の効く範囲の読み取り、本文への下線付けを受け持つモジュール。
 *
 * 語の見つけ方・語として採るか・範囲の読み方・本文で塗ってよいかの規則は、
 * 法令ひもとき（src/shared/defTerms.ts）から移したもの。そちらで実際の法令を使って確かめた判断
 * （「とは」のあとに読点を求めない、宣言された語は字数で疑わない、「同法」の「法」を塗らない、
 * 範囲を限った宣言は条どまりで読む、読めない範囲は広い方に倒す等）をそのまま引き継ぐ。
 * ここで足しているのは、e-Gov の画面（新旧 2 通りの表示）から条・項・号を読み取る部分。
 */

window.egovExt = window.egovExt || {};

(function(ext) {
  /**
   * 定義語ホバー辞書のツールチップインスタンス（js/tooltip.js の createTooltip の戻り値）
   * @type {Object|null}
   */
  ext.definitionTooltip = null;

  /**
   * 語 → その語の定義の一覧（範囲の違う同じ語を別々に持つ）。
   * ext.definitionMap（utils.js）には語ごとに代表の定義 1 つだけを置き、件数表示などに使う
   * @type {Map<string, Object[]>}
   */
  ext.definitionDefs = new Map();

  /**
   * 抽出した定義の通し番号順の一覧。本文の下線（span）は data-def-index でここを指す
   * @type {Object[]}
   */
  ext.definitionList = [];

  /* ------------------------------------------------------------------ */
  /* 数字                                                                 */
  /* ------------------------------------------------------------------ */

  const KAN_DIGIT = { '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  const KAN_UNIT = { '十': 10, '百': 100, '千': 1000 };

  /**
   * 漢数字（万未満）・算用数字（全角・半角）→ 数値。
   * 本文は横書き表記変換で算用数字に書き換わっていることがあるので、どちらも受ける
   * @param {string} s
   * @returns {number|null}
   */
  function numeralToNumber(s) {
    if (!s) return null;
    const half = s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
    if (/^[0-9]+$/.test(half)) return Number(half);
    let total = 0;
    let current = 0;
    for (const ch of s) {
      if (ch in KAN_DIGIT) {
        current = current * 10 + KAN_DIGIT[ch];
      } else if (ch in KAN_UNIT) {
        total += (current === 0 ? 1 : current) * KAN_UNIT[ch];
        current = 0;
      } else {
        return null;
      }
    }
    return total + current;
  }

  /**
   * 数値 → 漢数字（万未満）
   * @param {number} n
   * @returns {string}
   */
  function numberToKanji(n) {
    if (!n) return '〇';
    if (n >= 10000 && ext.arabicToKanji) return ext.arabicToKanji(n);
    const digits = '〇一二三四五六七八九';
    let out = '';
    let rest = n;
    [[1000, '千'], [100, '百'], [10, '十']].forEach(([u, label]) => {
      const q = Math.floor(rest / u);
      if (q > 0) {
        if (q > 1) out += digits[q];
        out += label;
        rest %= u;
      }
    });
    if (rest > 0) out += digits[rest];
    return out;
  }

  ext.numberToKanji = numberToKanji;

  /* ------------------------------------------------------------------ */
  /* 宣言の見つけ方（法令ひもとき defTerms.ts から）                       */
  /* ------------------------------------------------------------------ */

  /**
   * 定義語の宣言（鉤括弧「」）の形。
   * - 「以下「X」という」（「以下この節において」「以下単に」「と総称する」も）
   * - 「この法律において「X」という」
   * - 「「X」とは、…をいう」
   *
   * 「とは」のあとに読点を求めない。1 つの文で 2 つを定義する形は読点を置かない
   * （「「都市計画区域」とは次条の…区域を、「準都市計画区域」とは…区域をいう」）。
   * 並びは形の順。同じ括弧が 2 つの形に当たるとき、先の形（以下…）として扱う
   */
  const DECL_REGEXPS = [
    { re: /以下(?:この[^「」。]{0,30}?において)?(?:単に)?「([^「」]{1,60}?)」と(?:いう|総称する)/g, hereafter: true },
    { re: /において(?:単に)?「([^「」]{1,60}?)」という/g, hereafter: false },
    { re: /「([^「」]{1,60}?)」とは/g, hereafter: false, needsMeaning: true }
  ];

  /**
   * 鉤括弧を付けない宣言（「この法律で、児童とは、…をいい」）。昭和 20 年代の法律
   * （児童福祉法・建築基準法の一部など）はこの書き方をする。頭に「この法律で／において」が
   * 付いているものだけを採る（付いていない「Xとは」は、文の途中の言い換えや引用のことがある）
   */
  const BARE_DECL_RE = /(この(?:法律|政令|省令|府令|規則|命令|勅令|章|節|款|目|条|項)|本(?:法|令))(?:で|において)、?([^、。「」（）()\s　]{1,20}?)とは、/g;

  /**
   * 文の中の定義語の宣言。start・end は語を囲む括弧の位置（括弧の無い宣言は語の前後 1 字）。
   * phrase は括弧の無い宣言の範囲の句（「この法律」）。括弧の宣言は declScopePhrase で読む
   * @param {string} text
   * @returns {{start: number, end: number, term: string, hereafter: boolean, phrase?: string}[]}
   */
  function declSpans(text) {
    const out = [];
    const seen = new Set();
    for (const form of DECL_REGEXPS) {
      const re = form.re;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        const open = m[0].indexOf('「');
        if (open < 0) continue;
        const start = m.index + open;
        const close = text.indexOf('」', start);
        if (close < 0) continue;
        const end = close + 1;
        const key = `${start}:${end}`;
        if (seen.has(key)) continue;
        // 「「X」とは」は、同じ文の中で「…をいう」「…とする」と意味を与えているものに限る。
        // 読替え・引用（「「甲」とは「乙」と読み替える」の類）を定義語にしない
        if (form.needsMeaning) {
          const stop = text.indexOf('。', end);
          const rest = text.slice(end, stop < 0 ? undefined : stop);
          if (!/をい[うい]|とする|を含む|を除く|をいうもの/.test(rest)) continue;
        }
        seen.add(key);
        out.push({ start, end, term: m[1], hereafter: form.hereafter });
      }
    }
    BARE_DECL_RE.lastIndex = 0;
    let b;
    while ((b = BARE_DECL_RE.exec(text))) {
      const termStart = b.index + b[0].length - 'とは、'.length - b[2].length;
      const termEnd = termStart + b[2].length;
      const stop = text.indexOf('。', termEnd);
      const rest = text.slice(termEnd, stop < 0 ? undefined : stop);
      if (!/をい[うい]|とする|を含む|を除く/.test(rest)) continue;
      out.push({ start: termStart - 1, end: termEnd + 1, term: b[2], hereafter: false, phrase: b[1] });
    }
    return out;
  }

  /**
   * 宣言の範囲を言う句（括弧の無い宣言は宣言そのものが持っている）
   * @param {string} text
   * @param {{start: number, phrase?: string}} d
   * @returns {string|null}
   */
  function phraseOfDecl(text, d) {
    return d.phrase !== undefined ? d.phrase : declScopePhrase(text, d.start);
  }

  /* ------------------------------------------------------------------ */
  /* 語として採るか                                                       */
  /* ------------------------------------------------------------------ */

  /** 号・項の番号やイロハだけの語（号の見出しを誤って語にしない） */
  const ITEM_MARKER_REGEX = /^[()（）0-9０-９a-zA-Zａ-ｚＡ-Ｚ一二三四五六七八九十百イロハニホヘトチリヌルヲの]+$/;

  /**
   * 定義語らしさの判定。
   * 形で疑うのは号の Column（「用語｜意義」の 2 列）だけにする。附則の施行期日表など
   * 2 列の号だが定義でないもの（「第一条中…の改正規定｜公布の日」）を弾くための判定。
   * 「以下「X」という」「「X」とは」の宣言（declared）は、書き手が語を名指ししているので
   * 形では疑わない（「個人識別符号」「第一号被保険者」「建築基準法令の規定」も語になる）。
   * 句読点・括弧を含むものだけは、宣言でも語として扱えないので落とす
   * @param {string} term
   * @param {boolean} [declared=false]
   * @returns {boolean}
   */
  function isDefinitionTerm(term, declared = false) {
    const t = term.trim();
    if (!t || /[、。（）「」\s　]/.test(t)) return false;
    if (ITEM_MARKER_REGEX.test(t)) return false;
    if (declared) return true;
    if (t.length > 20) return false;
    if (/(とき|場合)$/.test(t)) return false;
    if (/^(次|前|附則)/.test(t)) return false;
    // 条・項・号を引く語（「第一条中…の改正規定」「前条」）は定義語ではない。
    // 「第一種低層住居専用地域」のような「第」で始まる名称は通す
    if (/第[〇一二三四五六七八九十百千0-9０-９]+[条項号]|[前次同各][条項号]|規定|附則/.test(t)) return false;
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* 宣言の効く範囲（法令ひもとき defTerms.ts から）                       */
  /* ------------------------------------------------------------------ */

  /*
   * 「以下この条において「指定」という」のように範囲を限った宣言を法令全体に塗ると、
   * 関係の無い条のふつうの言葉が定義語の色になり、乗せると別の条の定義が出る
   * （建築基準法の「指定」は第七十七条の十八から始まる節の中の語なのに、87 か所に色が付いていた）。
   * 条・項・号を限った宣言は条までを範囲にする（同じ条の中で別の意味に使われることはまず無い）。
   * 章・節・款は、要素 id に含まれる段（Mp-Pa_2-Ch_1-Se_1-At_22）から引く。
   *
   * ScopeEnv: { ids: 条 id の並び, cur: 宣言のある条の添字, numToIdx: 条番号（'77_18'）→ 添字,
   *             heads: 宣言のある条を囲む段 [{tag, key}]（外から順）, headIds: 段の key → 条 id の並び,
   *             suppl: 附則の中の宣言か }
   */

  const SCOPE_NUM = '[〇一二三四五六七八九十百千0-9０-９]+';
  const SCOPE_HEAD_TAG = { '編': 'Part', '章': 'Chapter', '節': 'Section', '款': 'Subsection', '目': 'Division' };
  const SCOPE_HEAD_RE = /^(?:この|本)(編|章|節|款|目)/;
  const SCOPE_IROHA = '[イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセス]';
  const SCOPE_CUR_RE = new RegExp(
    `^(?:(?:この|本)(?:条|項|号|表)|前(?:${SCOPE_NUM}|各)?項|次項|前号|次号|第${SCOPE_NUM}項|第${SCOPE_NUM}号(?:の${SCOPE_NUM})*|(?:この)?${SCOPE_IROHA}(?=$|及び|並びに|、|から|まで|${SCOPE_IROHA}))(?:${SCOPE_IROHA})?`
  );
  const SCOPE_ART_RE = new RegExp(`^(附則)?第(${SCOPE_NUM})条((?:の${SCOPE_NUM})*)`);
  const SCOPE_NEAR_RE = new RegExp(`^(?:(次|前)条|前(${SCOPE_NUM})条)`);
  const SCOPE_SUB_RE = new RegExp(`^(?:第${SCOPE_NUM}項)?(?:第${SCOPE_NUM}号(?:の${SCOPE_NUM})*)?(?:各号)?`);
  const SCOPE_BRANCH_RE = new RegExp(`の(${SCOPE_NUM})`, 'g');

  const SCOPE_HEAD_ABBR = { '編': 'Pa', '章': 'Ch', '節': 'Se', '款': 'Ss', '目': 'Di' };
  const SCOPE_HEAD_PARENT = { 'Part': null, 'Chapter': 'Part', 'Section': 'Chapter', 'Subsection': 'Section', 'Division': 'Subsection' };
  const SCOPE_HEADNUM_RE = new RegExp(`^第(${SCOPE_NUM})(編|章|節|款|目)((?:の${SCOPE_NUM})*)`);

  /**
   * 「第三章」「第三章第二節」「第二節」のように番号で名指しした段を、段の key（Mp-Ch_3-Se_2）に直す。
   * 上の段を省いた「第二節」は、宣言のある条と同じ章の中の節として読む
   * （租税特別措置法第二条第二項「第三章において、次の各号に掲げる用語の意義は」）
   * @returns {{len: number, key: string}|null}
   */
  function readHeadByNumber(q, env) {
    let rest = q;
    let key = null;
    let len = 0;
    let m;
    while ((m = rest.match(SCOPE_HEADNUM_RE))) {
      const base = numeralToNumber(m[1]);
      const br = [];
      let b;
      SCOPE_BRANCH_RE.lastIndex = 0;
      while ((b = SCOPE_BRANCH_RE.exec(m[3]))) br.push(numeralToNumber(b[1]));
      if (base === null || br.some(x => x === null)) return null;
      const seg = `${SCOPE_HEAD_ABBR[m[2]]}_${[base, ...br].join('_')}`;
      if (key === null) {
        // 最初の段：宣言のある条の、一つ上の段の中で探す（無ければ本則の直下）
        const tag = SCOPE_HEAD_TAG[m[2]];
        const parentTag = SCOPE_HEAD_PARENT[tag];
        const parent = parentTag ? env.heads.find(h => h.tag === parentTag) : null;
        const candidate = `${parent ? parent.key : env.root}-${seg}`;
        if (env.headIds.has(candidate)) {
          key = candidate;
        } else {
          // 上の段が違う（編をまたいで章を名指しした）ときは、同じ番号の段が一つだけなら採る
          const found = Array.from(env.headIds.keys()).filter(k => k.endsWith(`-${seg}`));
          if (found.length !== 1) return null;
          key = found[0];
        }
      } else {
        key = `${key}-${seg}`;
        if (!env.headIds.has(key)) return null;
      }
      len += m[0].length;
      rest = rest.slice(m[0].length);
    }
    return key === null ? null : { len, key };
  }

  function readScopeItem(q, env, supplCarry) {
    const one = (len, at, bare = false) => {
      if (at < 0 || at >= env.ids.length) return null;
      const subMatch = q.slice(len).match(SCOPE_SUB_RE);
      const sub = subMatch ? subMatch[0].length : 0;
      return { len: len + sub, at, ids: [env.ids[at]], bare };
    };
    let m = q.match(SCOPE_HEAD_RE);
    if (m) {
      const tag = SCOPE_HEAD_TAG[m[1]];
      const h = env.heads.slice().reverse().find((n) => n.tag === tag);
      const ids = h ? env.headIds.get(h.key) : undefined;
      return ids ? { len: m[0].length, at: null, ids, bare: false } : null;
    }
    const head = !env.suppl ? readHeadByNumber(q, env) : null;
    if (head) {
      return { len: head.len, at: null, ids: env.headIds.get(head.key), bare: false };
    }
    m = q.match(SCOPE_ART_RE);
    if (m) {
      if (env.suppl ? !m[1] && !supplCarry : !!m[1]) return null;
      const base = numeralToNumber(m[2]);
      const br = [];
      let b;
      SCOPE_BRANCH_RE.lastIndex = 0;
      while ((b = SCOPE_BRANCH_RE.exec(m[3]))) br.push(numeralToNumber(b[1]));
      if (base === null || br.some((x) => x === null)) return null;
      const at = env.numToIdx.get([base, ...br].join('_'));
      return at === undefined ? null : one(m[0].length, at);
    }
    m = q.match(SCOPE_NEAR_RE);
    if (m) {
      if (m[1] === '次') return one(m[0].length, env.cur + 1);
      if (m[1] === '前') return one(m[0].length, env.cur - 1);
      const n = numeralToNumber(m[2]) || 0;
      if (n < 1 || env.cur - n < 0) return null;
      const subMatch = q.slice(m[0].length).match(SCOPE_SUB_RE);
      const sub = subMatch ? subMatch[0].length : 0;
      return { len: m[0].length + sub, at: null, ids: env.ids.slice(env.cur - n, env.cur), bare: false };
    }
    m = q.match(SCOPE_CUR_RE);
    if (m) return one(m[0].length, env.cur, !/^(?:この|本)条/.test(m[0]));
    return null;
  }

  function readScopeList(q, env, fromHere) {
    const out = new Set();
    let rest = q;
    let from = null;
    let carry = false;
    let first = true;
    while (rest) {
      const it = readScopeItem(rest, env, carry);
      if (!it) return null;
      carry = carry || (env.suppl && rest.startsWith('附則'));
      rest = rest.slice(it.len);
      if (first && fromHere && from === null && rest.startsWith('まで')) {
        // 「以下第三項まで」「以下附則第五条まで」：宣言のある条から、その条まで
        const to = it.bare ? env.cur : it.at;
        if (to === null) return null;
        from = env.cur;
        it.at = to;
        it.bare = false;
      }
      first = false;
      if (from !== null) {
        if (!rest.startsWith('まで')) return null;
        const to = it.bare ? from : it.at;
        if (to === null) return null;
        const a = Math.min(from, to);
        const b = Math.max(from, to);
        for (let k = a; k <= b; k++) out.add(env.ids[k]);
        rest = rest.slice(2);
        from = null;
      } else if (rest.startsWith('から')) {
        if (it.at === null) return null;
        from = it.at;
        rest = rest.slice(2);
        continue;
      } else {
        it.ids.forEach(id => out.add(id));
      }
      if (!rest) break;
      const sep = rest.match(/^(?:、|及び|並びに)/);
      if (!sep || sep[0].length === rest.length) return null;
      rest = rest.slice(sep[0].length);
    }
    return from === null && out.size ? Array.from(out) : null;
  }

  /**
   * 「…において」の「…」から範囲（条 id の並び）を読む。null は既定の範囲
   * （「この法律」、読めない書き方）——本則の宣言なら法令全体、附則ならその附則全体。
   * 読めないものは既定の範囲に倒す（狭く読み違えると、効くはずの条で色が消える）
   * @param {string} phrase
   * @param {Object} env
   * @returns {string[]|null}
   */
  function readDefScope(phrase, env) {
    const p = phrase.replace(/^以下/, '');
    if (/^この(?:法律|法|政令|省令|府令|規則|命令|附則|勅令|条例)$/.test(p)) return null;
    const starts = [0];
    for (let i = 0; i < p.length; i++) if (p[i] === '、') starts.push(i + 1);
    for (const s of starts) {
      const q = s === 0 ? phrase : p.slice(s);
      const r = readScopeList(q.replace(/^以下/, ''), env, q.startsWith('以下'));
      if (r) return r;
    }
    return null;
  }

  /**
   * text の end より前、文や括弧の切れ目までの句（「以下この節において」の「以下この節」）。
   * 空白でも切る。e-Gov の旧表示では条・項の見出し（「第二条　」）が本文と同じ要素に入っており、
   * 切らないと「第二条　第三章」を範囲として読もうとして失敗する（範囲の句に空白は入らない）
   */
  function phraseBefore(text, end) {
    const p = text.slice(Math.max(0, end - 80), end);
    const cut = Math.max(
      p.lastIndexOf('。'), p.lastIndexOf('「'), p.lastIndexOf('」'), p.lastIndexOf('（'), p.lastIndexOf('）'),
      p.lastIndexOf('　'), p.lastIndexOf(' '), p.lastIndexOf('\n'), p.lastIndexOf('\t')
    );
    return p.slice(cut + 1);
  }

  /** 宣言「X」（start は「の位置）の範囲を言う句。「…において」が前に無ければ null */
  function declScopePhrase(text, start) {
    const head = text.slice(Math.max(0, start - 80), start);
    const m = head.match(/において、?(?:単に)?$/);
    return m ? phraseBefore(head, m.index) : null;
  }

  /** 号の Column 定義の前置き（「この条において次の各号に掲げる用語の意義は」）の範囲を言う句 */
  function columnScopePhrase(lead) {
    const m = lead.match(/において、?(?:次の各号|次|同項各号|前項各号|各号)に掲げる用語の意義/);
    return m ? phraseBefore(lead, m.index) : null;
  }

  /* ------------------------------------------------------------------ */
  /* 本文の中で塗ってよいか（法令ひもとき defTerms.ts から）               */
  /* ------------------------------------------------------------------ */

  const KANJI_RE = /[一-鿿々]/;
  const KATAKANA_RE = /[ァ-ヺー]/;

  /**
   * 直前が漢字でもハイライトを許す接頭辞（定義語を修飾するだけで複合語を作らない語）。
   * 「当該建築物」「その他空家等」「各建築物」など
   */
  const DEF_PREFIX_ALLOW = [
    '当該', '同一', '同等', '同種', '共同', '連帯', '第三', '代表', '社外',
    '同', '本', '各', '前', '次', '新', '旧', '元', '全', '現', '根', '他', '等'
  ];

  /**
   * 定義語が法令の種類そのもの（「以下「法」という」の「法」）。
   * これに漢字が前に付いた形（「同法」「旧法」）は、定義の「法」ではなく別の法令を指す
   */
  const LAW_KIND_TERM_RE = /^(?:法|法律|令|政令|省令|府令|勅令|規則|条例)$/;

  /** 直後が漢字でもハイライトを許す接続詞 */
  const DEF_SUFFIX_CONJ = ['若しくは', '並びに', '又は', '及び'];

  /**
   * 直後が条の参照（「第二条」）。略称で呼ぶ法令のあとの条（「番号利用法第二条第五項」）は、
   * 「第」から始まる別の語なので複合語ではない（横書き表記変換後の「第２条」も受ける）
   */
  const DEF_ARTICLE_AFTER_RE = /^第[〇一二三四五六七八九十百千0-9０-９]+条/;

  /**
   * 直後が漢字でもハイライトを許す接尾辞（範囲・位置＋汎用の後続名詞）。
   * これらは「さらに漢字が 2 文字以上続くなら複合名詞」の例外判定を受ける
   */
  const DEF_SUFFIX_ALLOW = [
    '以外', '以上', '以下', '以内', '内', '外', '後', '前', '等',
    '対策', '対応', '活用', '管理', '整備', '設計', '設置', '関係', '行政', '支援', '推進'
  ].sort((a, b) => b.length - a.length);

  /**
   * 定義語の出現 [start,end) をハイライトしてよいか。
   * - 直前が漢字: DEF_PREFIX_ALLOW で終わるときのみ許可（複合名詞の途中を避ける）。
   *   法令の種類そのものの語（「法」）は、前に漢字が付いたら許可しない（「同法」）
   * - 直後が漢字: 接続詞・条の参照・DEF_SUFFIX_ALLOW で始まるときのみ許可。ただしその接尾辞の
   *   さらに後ろに漢字が 2 文字以上続く場合は複合名詞とみなして不許可（「空家等管理活用支援法人」）
   * - カタカナ語の途中（語の端と隣の字がどちらもカタカナ）は不許可（「データ」と「データベース」）
   * @param {string} text
   * @param {number} start
   * @param {number} end
   * @returns {boolean}
   */
  function isDefUseAllowed(text, start, end) {
    const term = text.slice(start, end);
    const before = start > 0 ? text[start - 1] : '';
    const after = text[end] || '';
    if (before && KATAKANA_RE.test(before) && KATAKANA_RE.test(term[0])) return false;
    if (after && KATAKANA_RE.test(after) && KATAKANA_RE.test(term[term.length - 1])) return false;
    if (before && KANJI_RE.test(before)) {
      if (LAW_KIND_TERM_RE.test(term)) return false;
      const head = text.slice(0, start);
      if (!DEF_PREFIX_ALLOW.some((p) => head.endsWith(p))) return false;
    }
    if (!after || !KANJI_RE.test(after)) return true;
    const rest = text.slice(end);
    if (DEF_SUFFIX_CONJ.some((s) => rest.startsWith(s))) return true;
    if (DEF_ARTICLE_AFTER_RE.test(rest)) return true;
    const sfx = DEF_SUFFIX_ALLOW.find((s) => rest.startsWith(s));
    if (!sfx) return false;
    let k = 0;
    while (k < 2 && KANJI_RE.test(rest[sfx.length + k] || '')) k++;
    return k < 2;
  }

  /* ------------------------------------------------------------------ */
  /* e-Gov の画面から条・項・号を読む                                     */
  /* ------------------------------------------------------------------ */

  /*
   * e-Gov の本文には 2 通りの表示がある。
   * - 新しい表示（article.article > div.paragraph > div.item > div.column > p.sentence）。号は項の中に入れ子
   * - 大きな法令の旧表示（section.Article > div._div_ArticleTitle / _div_ParagraphSentence /
   *   _div_ItemSentence）。項と号は兄弟として平らに並び、号の Column は span で並ぶ
   * どちらも要素 id は同じ形（Mp-Pa_1-Ch_1-At_2-Pr_1-It_9_2。附則は「法令番号-Sp-At_1」、
   * 別表は「Mpat_1」）で、号の枝番も id に入っている（It_9_2 が「九の二」）。
   * 位置と見出しは id から読む。
   */

  /** 条・項・号などの単位を表す要素 id */
  const UNIT_ID_RE = /^(?:Mp-|Mpat_|[0-9A-Za-z]+-Sp(?:-|$)|EnactStatement|Preamble)/;

  /** 旧表示で号の細分（イ・ロ）を表す要素（id を持たず、直前の号の後ろに兄弟として並ぶ） */
  const OLD_SUBITEM_RE = /(?:^|\s)_div_Subitem\d*Sentence(?:\s|$)/;

  /**
   * 要素の属する単位（id を持つ条・項・号の要素）を返す
   * @param {Element} el
   * @returns {Element|null}
   */
  function locateUnit(el) {
    let cur = el && el.nodeType === 1 ? el : (el ? el.parentElement : null);
    while (cur && cur !== document.body) {
      if (cur.id && UNIT_ID_RE.test(cur.id)) return cur;
      if (typeof cur.className === 'string' && OLD_SUBITEM_RE.test(cur.className)) {
        let p = cur.previousElementSibling;
        while (p) {
          if (p.id && UNIT_ID_RE.test(p.id)) return p;
          p = p.previousElementSibling;
        }
      }
      cur = cur.parentElement;
    }
    return null;
  }

  /**
   * 単位の id を読む
   * @param {string} id
   * @returns {{group: string, articleId: string|null, articleNum: string|null, para: number|null, items: number[]|null, heads: {tag: string, key: string}[]}}
   */
  function parseUnitId(id) {
    const out = { group: id, articleId: null, articleNum: null, para: null, items: null, heads: [] };
    let rest = '';
    let m;
    if (id.startsWith('Mp-')) {
      out.group = 'Mp';
      rest = id.slice(3);
    } else if ((m = id.match(/^([0-9A-Za-z]+-Sp)(?:-(.*))?$/))) {
      out.group = m[1];
      rest = m[2] || '';
      out.articleId = m[1];
    } else if ((m = id.match(/^(Mpat_[0-9_]+)(?:-(.*))?$/))) {
      out.group = m[1];
      rest = m[2] || '';
    } else {
      return out;
    }
    const HEAD_TAG = { Pa: 'Part', Ch: 'Chapter', Se: 'Section', Ss: 'Subsection', Di: 'Division' };
    const segs = rest ? rest.split('-') : [];
    let prefix = out.group;
    for (const seg of segs) {
      const sm = seg.match(/^([A-Za-z]+\d*)_([0-9_]+)$/);
      prefix += '-' + seg;
      if (!sm) continue;
      const kind = sm[1];
      const nums = sm[2].split('_').map(Number);
      if (HEAD_TAG[kind] && !out.articleNum) {
        out.heads.push({ tag: HEAD_TAG[kind], key: prefix });
      } else if (kind === 'At') {
        out.articleId = prefix;
        out.articleNum = nums.join('_');
      } else if (kind === 'Pr') {
        out.para = nums[0];
      } else if (kind === 'It') {
        out.items = nums;
      }
    }
    return out;
  }

  /**
   * 附則の見出しを短くする（「附　則　（昭和二二年四月一六日法律第六一号）　抄」→「附則（昭和二二年法律第六一号）」）
   * @param {Element} supplEl
   * @returns {string}
   */
  function supplLabelOf(supplEl, groupId) {
    const lawId = ext.getLawIdFromUrl ? ext.getLawIdFromUrl(window.location.href) : '';
    if (!supplEl || (lawId && groupId === `${lawId}-Sp`)) return '附則';
    const labelEl = supplEl.querySelector('.SupplProvisionLabel, ._div_SupplProvisionLabel, .supplprovisionlabel');
    const raw = labelEl ? labelEl.textContent.replace(/[\s　]+/g, '') : '';
    const m = raw.match(/（((?:明治|大正|昭和|平成|令和)[〇一二三四五六七八九十元0-9０-９]+年)[^）]*?((?:法律|政令|勅令|省令|府令|規則|告示|命令)第[^）]+?号)）/);
    return m ? `附則（${m[1]}${m[2]}）` : '附則';
  }

  /**
   * 附則・別表の呼び名（「附則」「附則（平成一五年法律第一三四号）」「別表第二」）
   * @param {string} group - parseUnitId の group
   * @param {Element} [near] - id で引けないときに祖先をたどる起点
   * @returns {string}
   */
  function groupLabel(group, near) {
    if (group.endsWith('-Sp')) {
      return supplLabelOf(document.getElementById(group) || (near ? ext.deepClosest(near, '.SupplProvision, .supplprovision') : null), group);
    }
    if (group.startsWith('Mpat_')) {
      const appdx = document.getElementById(group);
      const title = appdx ? appdx.querySelector('.AppdxTableTitle, ._div_AppdxTableTitle, .appdxtable-title, [class*="AppdxTableTitle"]') : null;
      return title ? title.textContent.trim().split(/[\s　（(]/)[0] : '別表';
    }
    return '';
  }

  /**
   * 条の見出し（「（用語の定義）」）
   * @param {Element|null} article
   * @returns {string}
   */
  function captionOf(article) {
    if (!article) return '';
    const headingEl = article.querySelector('.ArticleCaption, ._div_ArticleCaption, .articleheading, em.articleheading');
    return headingEl ? headingEl.textContent.trim() : '';
  }

  /**
   * 条がいくつの項を持つか（項が一つの条は、引用で「第一項」を書かない）
   * @param {string} articleId
   * @returns {number}
   */
  function paragraphCountOf(articleId) {
    if (paragraphCountCache && paragraphCountCache.has(articleId)) return paragraphCountCache.get(articleId);
    const re = new RegExp(`^${articleId.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')}-Pr_\\d+$`);
    // 条の要素の中だけを探す（文書全体を定義の数だけ探すと、大きな法令で数秒止まる）
    const scope = document.getElementById(articleId) || document.body;
    const nodes = scope.querySelectorAll(`[id^="${articleId}-Pr_"]`);
    let n = 0;
    for (let i = 0; i < nodes.length; i++) if (re.test(nodes[i].id)) n++;
    if (paragraphCountCache) paragraphCountCache.set(articleId, n);
    return n;
  }

  /**
   * 抽出の間だけ使う、条ごとの項の数の控え（抽出が終われば捨てる）
   * @type {Map<string, number>|null}
   */
  let paragraphCountCache = null;

  /**
   * 要素の位置を「（見出し）第二条第九号の二」の形で言う（定義語ポップアップの見出し）。
   * 番号は id から作る。号の見出しの文字（横書き変換で「(9の2)」になっていることがある）や
   * 並び順からは作らない（枝番の号があると、並び順と号番号がずれる）
   * @param {Element} element
   * @returns {string}
   */
  function getSourceClauseNumber(element) {
    const unit = locateUnit(element) || element;
    if (!unit || !unit.id) return '';
    const info = parseUnitId(unit.id);

    let base = '';
    if (info.group.endsWith('-Sp') || info.group.startsWith('Mpat_')) {
      base = groupLabel(info.group, unit);
    } else if (/^EnactStatement/.test(info.group)) {
      return '制定文';
    } else if (/^Preamble/.test(info.group)) {
      return '前文';
    }

    let clause = '';
    let article = null;
    if (info.articleNum) {
      const nums = info.articleNum.split('_').map(Number);
      clause += `第${numberToKanji(nums[0])}条` + nums.slice(1).map(n => `の${numberToKanji(n)}`).join('');
      article = document.getElementById(info.articleId) || ext.deepClosest(unit, '.Article, ._div_Article, section.Article, .article, article');
    }
    if (info.para !== null) {
      const scopeId = info.articleNum ? info.articleId : info.group;
      if (info.para > 1 || paragraphCountOf(scopeId) > 1) {
        clause += `第${numberToKanji(info.para)}項`;
      }
    }
    if (info.items) {
      clause += `第${numberToKanji(info.items[0])}号` + info.items.slice(1).map(n => `の${numberToKanji(n)}`).join('');
    }

    const heading = info.articleNum ? captionOf(article) : '';
    return heading + base + clause;
  }

  /* ------------------------------------------------------------------ */
  /* 範囲の手がかり（条の並び・段）                                        */
  /* ------------------------------------------------------------------ */

  /**
   * 本文中の条を、本則・附則ごとに並べる
   * @param {Element} container
   * @returns {Map<string, {ids: string[], numToIdx: Map<string, number>, idToIdx: Map<string, number>, headIds: Map<string, string[]>}>}
   */
  function buildArticleIndex(container) {
    const groups = new Map();
    const getGroup = (key) => {
      let g = groups.get(key);
      if (!g) {
        g = { ids: [], numToIdx: new Map(), idToIdx: new Map(), headIds: new Map() };
        groups.set(key, g);
      }
      return g;
    };
    const registerNode = (el) => {
      const id = el.id;
      if (!id || id.indexOf('At_') < 0 || !/-At_[0-9_]+$/.test(id) || !UNIT_ID_RE.test(id)) return;
      const info = parseUnitId(id);
      const g = getGroup(info.group);
      if (g.idToIdx.has(id)) return;
      g.idToIdx.set(id, g.ids.length);
      if (!g.numToIdx.has(info.articleNum)) g.numToIdx.set(info.articleNum, g.ids.length);
      g.ids.push(id);
      info.heads.forEach(h => {
        const list = g.headIds.get(h.key);
        if (list) list.push(id); else g.headIds.set(h.key, [id]);
      });
    };
    const hasShadows = Boolean(ext.hasShadowRoots);
    const walk = (root) => {
      const children = root.children;
      if (!children) return;
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        const tag = el.tagName;
        if (tag === 'SPAN' || tag === 'A' || tag === 'BUTTON' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'SVG' || tag === 'TEXTAREA' || tag === 'BR' || tag === 'RT' || tag === 'RP') {
          continue;
        }
        if (el.id) registerNode(el);
        if (el.firstElementChild) walk(el);
        if (hasShadows && el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(container);
    return groups;
  }

  /**
   * 宣言の範囲を決める
   * @param {string|null} phrase - 範囲を言う句（無ければ null）
   * @param {Object} info - parseUnitId の結果
   * @param {Map} index - buildArticleIndex の結果
   * @returns {{kind: 'global'}|{kind: 'group', group: string}|{kind: 'articles', ids: Set<string>}}
   */
  function resolveScope(phrase, info, index) {
    const suppl = info.group.endsWith('-Sp');
    // 附則・別表の中の宣言は、既定ではその附則・別表の中だけで効く。改正附則は「新法」「施行日」の
    // ようなその改正だけの語を宣言し、別表は他の法令の条を並べる中で語を宣言するので、
    // 法令全体に塗るとふつうの言葉に色が付く（地方自治法の別表第一の「施行日」）
    const fallback = (suppl || info.group.startsWith('Mpat_'))
      ? { kind: 'group', group: info.group, label: groupLabel(info.group) }
      : { kind: 'global' };
    if (phrase === null || !info.articleId) return fallback;
    const g = index.get(info.group);
    const cur = g ? g.idToIdx.get(info.articleId) : undefined;
    if (!g || cur === undefined) return fallback;
    const env = { ids: g.ids, cur, numToIdx: g.numToIdx, heads: info.heads, headIds: g.headIds, suppl, root: info.group };
    const ids = readDefScope(phrase, env);
    if (!ids) return fallback;
    return { kind: 'articles', ids: new Set(ids), label: articlesScopeLabel(ids, g, headKeyOfPhrase(phrase, env), info.group) };
  }

  /**
   * 範囲の句が段（編・章・節・款・目）一つだけを指していれば、その段の key
   * （「以下この節」「第三章」）。条を並べた句なら null
   * @param {string} phrase
   * @param {Object} env
   * @returns {string|null}
   */
  function headKeyOfPhrase(phrase, env) {
    const p = phrase.replace(/^以下/, '');
    const m = p.match(SCOPE_HEAD_RE);
    if (m && m[0] === p) {
      const tag = SCOPE_HEAD_TAG[m[1]];
      const h = env.heads.slice().reverse().find(n => n.tag === tag);
      return h ? h.key : null;
    }
    if (!env.suppl) {
      const head = readHeadByNumber(p, env);
      if (head && head.len === p.length) return head.key;
    }
    return null;
  }

  /**
   * 段の key（Mp-Pa_2-Ch_3-Se_2_2）を「第二編第三章第二節の二」にする
   * @param {string} key
   * @returns {string}
   */
  function headKeyLabel(key) {
    const NAME = { Pa: '編', Ch: '章', Se: '節', Ss: '款', Di: '目' };
    return key.split('-').map(seg => {
      const m = seg.match(/^(Pa|Ch|Se|Ss|Di)_([0-9_]+)$/);
      if (!m) return '';
      const nums = m[2].split('_').map(Number);
      return `第${numberToKanji(nums[0])}${NAME[m[1]]}` + nums.slice(1).map(n => `の${numberToKanji(n)}`).join('');
    }).join('');
  }

  /**
   * 条を限った範囲を、どこから読んでも分かる形で言う。
   * 宣言の文の「この節」「次条」は宣言した条から見た言い方で、別の条で語に乗せた人には
   * どこのことか分からないので、段の名前と条番号に直す
   * （「第三章第二節（第七十七条の十八から第七十七条の三十五まで）」「第三条の二、第四十五条の三」）
   * @param {string[]} ids - 範囲の条 id
   * @param {Object} g - buildArticleIndex のその本則・附則の分
   * @param {string|null} headKey - 範囲が段一つなら、その key
   * @param {string} group
   * @returns {string}
   */
  function articlesScopeLabel(ids, g, headKey, group) {
    const prefix = group.endsWith('-Sp') ? groupLabel(group) : '';
    const articleName = (id) => {
      const num = parseUnitId(id).articleNum;
      if (!num) return '';
      const nums = num.split('_').map(Number);
      return `第${numberToKanji(nums[0])}条` + nums.slice(1).map(n => `の${numberToKanji(n)}`).join('');
    };
    // 並び順で続いている条をまとめる（第十条から第十二条まで）
    const idx = ids.map(id => g.idToIdx.get(id)).filter(n => n !== undefined).sort((a, b) => a - b);
    const runs = [];
    idx.forEach(n => {
      const last = runs[runs.length - 1];
      if (last && n === last[1] + 1) last[1] = n; else runs.push([n, n]);
    });
    const parts = runs.map(([a, b]) => a === b
      ? articleName(g.ids[a])
      : `${articleName(g.ids[a])}から${articleName(g.ids[b])}まで`);
    let list = parts.slice(0, 3).join('、');
    if (parts.length > 3) list += `ほか（${ids.length}か条）`;
    if (headKey) return `${prefix}${headKeyLabel(headKey)}（${list}）`;
    return prefix + list;
  }

  /* ------------------------------------------------------------------ */
  /* 抽出                                                                 */
  /* ------------------------------------------------------------------ */

  /**
   * 定義語抽出処理の進行中 Promise（重複起動防止・共有用）
   * @type {Promise<void>|null}
   */
  ext.definitionExtractionPromise = null;

  /**
   * 定義語抽出が全パターン完走して成功したかどうかのフラグ
   * @type {boolean}
   */
  ext.definitionExtractionCompleted = false;

  /**
   * 抽出完了時の法令ID
   * @type {string}
   */
  ext.extractedLawId = '';

  /**
   * 抽出完了時の法令ページキー（リビジョン・クエリ含む）とブロック数
   * @type {string}
   */
  ext.extractedLawKey = '';
  ext.extractedBlockCount = 0;

  function getDefinitionLawKey() {
    if (ext.getLawPageKey) return ext.getLawPageKey(window.location.href) || '';
    return ext.getLawIdFromUrl ? (ext.getLawIdFromUrl(window.location.href) || '') : '';
  }

  function getDefinitionBlockCount(root) {
    if (!root || !root.querySelectorAll) return 0;
    return root.querySelectorAll('._div_Article, .Article, article.article, ._div_Paragraph, .Paragraph, .paragraph').length;
  }
  ext.getDefinitionBlockCount = getDefinitionBlockCount;

  /**
   * 号の Column 定義の 1 列目（定義される語そのもの）→ その定義。
   * 本文の下線は付けず（乗せても同じ号が出るだけ）、定義している箇所として色を付ける
   * @type {WeakMap<Element, Object>}
   */
  let termCells = new WeakMap();
  /** 旧様式で子要素に termCells を持つ末端ブロック（語セル内に空白があってもスキップしないため） */
  let termCellBlocks = new WeakSet();

  /**
   * 鉤括弧で宣言した箇所（「以下「X」という」の X）。ブロック → [{start, end, def}]（ブロックの文字列の中の位置）。
   * 宣言は括弧書きの中にあることが多く、薄字化で灰色になると、どこで定義しているか見つけにくい
   * @type {WeakMap<Element, {start: number, end: number, def: Object}[]>}
   */
  let declSites = new WeakMap();

  /**
   * 号の 2 列を定義として読む前置き。「次の各号に掲げる用語の意義は」のほか、
   * 古い法律の「児童を左のように分ける」（一 乳児 満一歳に満たない者）も語を定める
   */
  const LEAD_DEFINES_RE = /用語の意義|意義は|を(?:左|次)のように分ける/;

  /**
   * 括弧書き（入れ子も含む）を取り除く
   * @param {string} text
   * @returns {string}
   */
  function stripParentheticals(text) {
    let out = '';
    let depth = 0;
    for (const ch of text) {
      if (ch === '（') depth++;
      else if (ch === '）') depth = Math.max(0, depth - 1);
      else if (depth === 0) out += ch;
    }
    return out;
  }

  /**
   * 号（Item・Subitem）の要素から、Column の 1 列目と残りを取り出す
   * @param {Element} item
   * @returns {{termEl: Element, term: string, body: string}|null}
   */
  function readColumns(item) {
    // 新しい表示：div.column が 2 つ以上
    let cols = item.querySelectorAll(':scope > .column, :scope > .Column, :scope > ._div_Column');
    if (cols.length < 2) {
      // 旧表示：<span 太字>号番号</span><span>用語</span><span>意義</span>
      cols = Array.from(item.children).filter(c =>
        c.tagName === 'SPAN' &&
        !(c.style && c.style.fontWeight === 'bold') &&
        !/egov-|itemtitle|ItemTitle/.test(c.className || '')
      );
    } else {
      cols = Array.from(cols);
    }
    if (cols.length < 2) return null;
    const term = cols[0].textContent.replace(/[\s　]+/g, '');
    const body = cols.slice(1).map(c => c.textContent).join('').trim();
    return { termEl: cols[0], term, body };
  }

  /**
   * 号の属する項の本文（前置き「次の各号に掲げる用語の意義は…」）
   * @param {Element} item
   * @param {Object} info
   * @returns {string}
   */
  function leadOf(item, info) {
    const base = info.articleId || (info.group.endsWith('-Sp') ? info.group : null);
    const para = (base && info.para !== null) ? document.getElementById(`${base}-Pr_${info.para}`) : null;
    if (para && !para.contains(item) && para.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING && !/item/i.test(para.className)) {
      // 旧表示：項と号が兄弟として平らに並ぶ
      return para.textContent;
    }
    if (para) {
      // 新しい表示では号が項の中に入れ子になっているので、項自身の文だけを読む
      const own = para.querySelectorAll(':scope > .istitle p.sentence, :scope > p.sentence, :scope > .istitle .sentence');
      if (own.length) return Array.from(own).map(p => p.textContent).join('');
    }
    // id で項を引けない形：号より前にある兄弟（条見出し・項の本文）を読む
    let text = '';
    let prev = item.previousElementSibling;
    while (prev) {
      if (!/item|Item/.test(prev.className || '')) text = prev.textContent + text;
      prev = prev.previousElementSibling;
    }
    return text;
  }

  // =====================================================================
  // 定義語の抽出結果の保存と使い回し
  //
  // 抽出は、法令全体の算用数字化が終わるのを待ってから始まる（地方税法で本文が出てから約 0.6 秒）。
  // 同じ法令を開き直したときは、前に抽出した結果を端末の中（chrome.storage.local）から読んで、
  // 括弧・接続詞と同時に定義語の印を付ける。抽出は後ろでいつもどおり行い、結果が違えば差し替えて付け直す。
  //
  // 抽出結果は本文の要素を直接指しているので、保存するときは「ID を持ついちばん近い祖先の ID」と
  // そこからの子要素の番号（この拡張が足したボタンなどは数えない）に置き換える。
  // 容量を抑えるため、位置・条の ID・範囲は表に 1 度だけ置いて番号で指し、出典の見出しは保存せずに
  // 使うときに本文から作る（地方税法で 1 法令あたり約 1.1MB → 約 0.28MB。2026-12-02 測定）。
  // 使い回すのは、法令のページ・算用数字化のオン・オフ・保存の形式が同じで、本文の版（Law RevisionID）・
  // 文の数・条の ID の並びが一致するときだけ（改正などで本文が変わっていれば使わない）。
  // =====================================================================

  const DEF_CACHE_PREFIX = 'egovDefsCache:';
  const DEF_CACHE_INDEX = 'egovDefsCacheIndex';
  /** 保存の形式・抽出の仕組みを変えたら上げる（古い保存は使わない） */
  const DEF_CACHE_VERSION = 2;
  /** 保存しておく法令の数の上限（古いものから消す） */
  const DEF_CACHE_MAX_ENTRIES = 12;
  /** 保存の合計の上限（マーカー・メモなど他の保存のために、chrome.storage.local の枠を使い切らない） */
  const DEF_CACHE_MAX_TOTAL_CHARS = 4 * 1024 * 1024;
  /** 1 法令あたりの上限（これより大きい結果は保存しない） */
  const DEF_CACHE_MAX_ENTRY_CHARS = 1536 * 1024;

  /**
   * 保存した抽出結果で印を付けたときの、その結果（後ろの抽出と比べるため）
   * @type {{lawKey: string, horizontal: boolean, json: string, list: Object[]}|null}
   */
  let restoredDefinitionCache = null;

  /**
   * 子要素のうち、この拡張が足した要素（ボタン・印など）を除いたもの。保存したときと開いたときで
   * 足した要素の有無が違っても、番号がずれないようにする
   * @param {Element} parent
   * @returns {Element[]}
   */
  function cacheChildren(parent) {
    const out = [];
    const kids = parent.children;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      const cls = typeof k.className === 'string' ? k.className : '';
      if (cls.indexOf('egov-ext-') >= 0 || (k.id && k.id.indexOf('egov-ext-') === 0)) continue;
      out.push(k);
    }
    return out;
  }

  /**
   * 要素の位置を「ID を持ついちばん近い祖先（自分を含む）の ID | そこからの子要素の番号」で表す
   * @param {Element} el
   * @param {Element} container
   * @param {Map<Element, string|null>} memo
   * @returns {string|null}
   */
  function locateForCache(el, container, memo) {
    if (!el) return null;
    if (memo.has(el)) return memo.get(el);
    const path = [];
    let cur = el;
    while (cur && cur !== container && !cur.id) {
      const parent = cur.parentElement;
      if (!parent) { memo.set(el, null); return null; }
      const idx = cacheChildren(parent).indexOf(cur);
      if (idx < 0) { memo.set(el, null); return null; }
      path.push(idx);
      cur = parent;
    }
    if (!cur) { memo.set(el, null); return null; }
    const loc = `${cur === container ? '' : cur.id}|${path.reverse().join('.')}`;
    memo.set(el, loc);
    return loc;
  }

  /**
   * 保存した位置から要素を引く
   * @param {string} loc
   * @param {Element} container
   * @param {Map<string, Element|null>} memo
   * @returns {Element|null}
   */
  function resolveCacheLocator(loc, container, memo) {
    if (typeof loc !== 'string') return null;
    if (memo.has(loc)) return memo.get(loc);
    const bar = loc.indexOf('|');
    const id = loc.slice(0, bar);
    const rest = loc.slice(bar + 1);
    let cur = id ? document.getElementById(id) : container;
    if (cur && id && !container.contains(cur)) cur = null;
    if (cur && rest) {
      const steps = rest.split('.');
      for (let i = 0; i < steps.length && cur; i++) {
        cur = cacheChildren(cur)[Number(steps[i])] || null;
      }
    }
    memo.set(loc, cur || null);
    return cur || null;
  }

  /**
   * 本文の版と形（改正などで変わっていないか）を表す短い文字列。算用数字化の進み具合には左右されない
   * @param {Element} container
   * @returns {string}
   */
  function definitionFingerprint(container) {
    const revEl = document.querySelector('.revisionid');
    const rev = revEl ? revEl.textContent.replace(/\s+/g, '') : '';
    const leaves = ext.collectLeafBlocks ? ext.collectLeafBlocks(container).length : 0;
    const targets = container.querySelectorAll(ext.FASTRENDER_TARGET_SELECTOR || '._div_Article, .Article');
    let hash = 0;
    for (let i = 0; i < targets.length; i++) {
      const id = targets[i].id || '';
      for (let k = 0; k < id.length; k++) hash = (hash * 31 + id.charCodeAt(k)) | 0;
      hash = (hash * 31 + 124) | 0;
    }
    return `${rev}#${leaves}#${targets.length}#${hash}`;
  }

  /**
   * 範囲を保存用の形にする
   * @param {Object} scope
   * @returns {Array|number}
   */
  function encodeScope(scope) {
    if (!scope || scope.kind === 'global') return 0;
    if (scope.kind === 'group') return ['g', scope.group, scope.label || ''];
    if (scope.kind === 'articles') return ['a', Array.from(scope.ids), scope.label || ''];
    return null;
  }

  function decodeScope(enc) {
    if (enc === 0) return { kind: 'global' };
    if (Array.isArray(enc) && enc[0] === 'g') return { kind: 'group', group: enc[1], label: enc[2] };
    if (Array.isArray(enc) && enc[0] === 'a') return { kind: 'articles', ids: new Set(enc[1]), label: enc[2] };
    return null;
  }

  const scopeKeyForCache = (scope) => scope.kind === 'articles' ? Array.from(scope.ids).join(',') : scope.kind + ':' + (scope.group || '');

  /**
   * 抽出結果を保存用の形にする（要素を位置に置き換える）。置き換えられない要素があれば null
   * @param {Object[]} list - 文書順に並べ、index を振った定義
   * @param {Array<[Element, Object]>} declList - [文, 宣言の位置]
   * @param {Array<[Element, Object, Element]>} cellList - [1 列目, 定義, 号]
   * @param {Element} container
   * @returns {Object|null}
   */
  function serializeDefinitionResult(list, declList, cellList, container) {
    try {
      const memo = new Map();
      // 位置・条の ID は表（s）に 1 度だけ置き、番号で指す。表は直前の文字列と共通の頭を省いて書く
      // （地方税法: 位置と条の ID の文字列だけで保存全体の約 3 割あった）
      const strings = [];
      const stringIndex = new Map();
      const str = (s) => {
        let i = stringIndex.get(s);
        if (i === undefined) { i = strings.length; strings.push(s); stringIndex.set(s, i); }
        return i;
      };
      const loc = (el) => {
        const l = locateForCache(el, container, memo);
        return l === null ? -1 : str(l);
      };
      // 範囲も表（sc）に 1 度だけ置く（同じ範囲の定義が多い。0 番は法令全体）
      const scopes = [0];
      const scopeIndex = new Map([['0', 0]]);
      const scopeRef = (scope) => {
        const enc = encodeScope(scope);
        if (enc === null) return -1;
        if (enc === 0) return 0;
        const packed = enc[0] === 'a' ? ['a', enc[1].map(str), enc[2]] : enc;
        const key = JSON.stringify(packed);
        let i = scopeIndex.get(key);
        if (i === undefined) { i = scopes.length; scopes.push(packed); scopeIndex.set(key, i); }
        return i;
      };
      // 出典の見出し（「（用語）第一条第一項第一号」）は保存しない。本文から作り直せるので、使うときに作る
      // （地方税法: 保存全体の約 4 分の 1 だった）
      const defs = [];
      for (let i = 0; i < list.length; i++) {
        const d = list[i];
        const scope = scopeRef(d.scope);
        const el = loc(d.element);
        const block = d.block === d.element ? el : loc(d.block);
        if (scope < 0 || el < 0 || block < 0) return null;
        defs.push([d.term, el, block === el ? -1 : block, d.leadOnly ? 1 : 0, scope, d.after ? 1 : 0, d.afterOffset || 0, d.pattern || 0]);
      }
      const decl = [];
      for (let i = 0; i < declList.length; i++) {
        const [block, site] = declList[i];
        const b = loc(block);
        if (b < 0 || !(site.def.index >= 0)) return null;
        decl.push([b, site.start, site.end, site.def.index]);
      }
      const cells = [];
      for (let i = 0; i < cellList.length; i++) {
        const [termEl, def, item] = cellList[i];
        const t = loc(termEl);
        const it = loc(item);
        if (t < 0 || it < 0 || !(def.index >= 0)) return null;
        cells.push([t, def.index, it]);
      }
      return { s: packStrings(strings), sc: scopes, defs, decl, cells };
    } catch (e) {
      return null;
    }
  }

  /**
   * 文字列の並びを、直前の文字列と共通の頭を省いた形にする（[共通の字数, 残り]。共通が短ければそのまま）
   * @param {string[]} strings
   * @returns {Array<string|[number, string]>}
   */
  function packStrings(strings) {
    const out = [];
    let prev = '';
    for (let i = 0; i < strings.length; i++) {
      const s = strings[i];
      const max = Math.min(s.length, prev.length);
      let n = 0;
      while (n < max && s.charCodeAt(n) === prev.charCodeAt(n)) n++;
      out.push(n >= 4 ? [n, s.slice(n)] : s);
      prev = s;
    }
    return out;
  }

  /**
   * packStrings の逆。形が違えば null
   * @param {Array} packed
   * @returns {string[]|null}
   */
  function unpackStrings(packed) {
    if (!Array.isArray(packed)) return null;
    const out = [];
    let prev = '';
    for (let i = 0; i < packed.length; i++) {
      const p = packed[i];
      let s;
      if (typeof p === 'string') s = p;
      else if (Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'string' && p[0] <= prev.length) s = prev.slice(0, p[0]) + p[1];
      else return null;
      out.push(s);
      prev = s;
    }
    return out;
  }

  /**
   * 出典の見出しを、初めて使うときに本文から作る（保存から戻した定義用）
   * @param {Object} def
   */
  function defineLazySource(def) {
    let value;
    Object.defineProperty(def, 'source', {
      configurable: true,
      enumerable: true,
      get() {
        if (value === undefined) value = def.element ? getSourceClauseNumber(def.element) : '';
        return value;
      },
      set(v) { value = v; }
    });
  }

  /**
   * 保存用の形から抽出結果を組み立てる（位置を要素に戻す）。戻せない要素があれば null
   * @param {Object} data
   * @param {Element} container
   * @returns {{defsByTerm: Map, list: Object[], termCells: WeakMap, termCellBlocks: WeakSet, declSites: WeakMap}|null}
   */
  function deserializeDefinitionResult(data, container) {
    if (!data || !Array.isArray(data.defs) || !Array.isArray(data.decl) || !Array.isArray(data.cells) || !Array.isArray(data.sc)) return null;
    const strings = unpackStrings(data.s);
    if (!strings) return null;
    const memo = new Map();
    const el = (i) => (typeof i === 'number' && i >= 0 && i < strings.length) ? resolveCacheLocator(strings[i], container, memo) : null;
    // 範囲は同じものを何度も使うので、表の番号ごとに 1 度だけ組み立てる（定義どうしで同じ範囲を共有する）
    const scopeCache = new Map();
    const scopeAt = (i) => {
      if (scopeCache.has(i)) return scopeCache.get(i);
      const enc = data.sc[i];
      let scope = null;
      if (enc === 0) scope = decodeScope(0);
      else if (Array.isArray(enc) && enc[0] === 'a' && Array.isArray(enc[1])) {
        const ids = enc[1].map(k => strings[k]);
        scope = ids.every(id => typeof id === 'string') ? decodeScope(['a', ids, enc[2]]) : null;
      } else if (Array.isArray(enc)) scope = decodeScope(enc);
      const entry = scope ? { scope, key: scopeKeyForCache(scope) } : null;
      scopeCache.set(i, entry);
      return entry;
    };
    const list = [];
    const defsByTerm = new Map();
    for (let i = 0; i < data.defs.length; i++) {
      const [term, elRef, blockRef, leadOnly, scopeRef, afterIsBlock, afterOffset, pattern] = data.defs[i];
      const element = el(elRef);
      const block = blockRef === -1 ? element : el(blockRef);
      const sc = scopeAt(scopeRef);
      if (!element || !block || !sc || typeof term !== 'string') return null;
      const def = {
        term, index: i, element, block, leadOnly: !!leadOnly, scope: sc.scope, scopeKey: sc.key,
        after: afterIsBlock ? block : null, afterOffset, pattern
      };
      defineLazySource(def);
      list.push(def);
      const arr = defsByTerm.get(term);
      if (arr) arr.push(def); else defsByTerm.set(term, [def]);
    }
    const declSitesMap = new WeakMap();
    for (let i = 0; i < data.decl.length; i++) {
      const [blockLoc, start, end, idx] = data.decl[i];
      const block = el(blockLoc);
      const def = list[idx];
      if (!block || !def) return null;
      const site = { start, end, def };
      const sites = declSitesMap.get(block);
      if (sites) sites.push(site); else declSitesMap.set(block, [site]);
    }
    const cellsMap = new WeakMap();
    const cellBlocks = new WeakSet();
    for (let i = 0; i < data.cells.length; i++) {
      const [termLoc, idx, itemLoc] = data.cells[i];
      const termEl = el(termLoc);
      const item = el(itemLoc);
      const def = list[idx];
      if (!termEl || !item || !def) return null;
      cellsMap.set(termEl, def);
      cellBlocks.add(item);
    }
    // 横書き表記変換の前に読んだ語は、変換後の形でも引けるようにする（抽出と同じ）
    if (ext.settings && ext.settings.horizontal && ext.convertLawTextToHorizontal) {
      Array.from(defsByTerm.keys()).forEach(term => {
        if (!/[〇一二三四五六七八九十百千]/.test(term)) return;
        const variant = ext.convertLawTextToHorizontal(term);
        if (variant && variant !== term && !defsByTerm.has(variant)) defsByTerm.set(variant, defsByTerm.get(term));
      });
    }
    return { defsByTerm, list, termCells: cellsMap, termCellBlocks: cellBlocks, declSites: declSitesMap };
  }

  /**
   * 抽出結果を、定義語の印付け・ポップアップが使う形で反映する
   * @param {{defsByTerm: Map, list: Object[], termCells: WeakMap, termCellBlocks: WeakSet, declSites: WeakMap}} result
   */
  function applyDefinitionResult(result) {
    ext.definitionMap.clear();
    result.defsByTerm.forEach((arr, term) => {
      // 代表：法令全体に効く定義を優先し、なければ最初の定義
      ext.definitionMap.set(term, arr.find(d => d.scope.kind === 'global') || arr[0]);
    });
    ext.definitionDefs = result.defsByTerm;
    ext.definitionList = result.list;
    termCells = result.termCells;
    termCellBlocks = result.termCellBlocks;
    declSites = result.declSites;
    defHighlightGen++;
  }

  /**
   * 抽出結果を端末の中に保存する（古いもの・大きすぎるものは消す）
   * @param {string} lawKey
   * @param {boolean} horizontal
   * @param {Object} payload
   * @param {string} fingerprint
   */
  async function saveDefinitionCache(lawKey, horizontal, payload, fingerprint) {
    const store = localStore();
    if (!store || !lawKey) return;
    const key = `${DEF_CACHE_PREFIX}${lawKey}:${horizontal ? 'h' : 'k'}`;
    try {
      const size = JSON.stringify(payload).length;
      if (size > DEF_CACHE_MAX_ENTRY_CHARS) return;
      const got = await store.get(DEF_CACHE_INDEX);
      const prevIndex = (got && got[DEF_CACHE_INDEX]) || [];
      // 同じ版で、より多くの文から抽出した保存があれば、描きかけの本文での結果で上書きしない
      const prev = prevIndex.find(e => e && e.key === key);
      if (prev && typeof prev.fp === 'string') {
        const [prevRev, prevLeaves] = prev.fp.split('#');
        const [newRev, newLeaves] = fingerprint.split('#');
        if (prevRev === newRev && Number(prevLeaves) > Number(newLeaves)) return;
      }
      let index = prevIndex.filter(e => e && e.key !== key);
      index.push({ key, size, t: Date.now(), fp: fingerprint });
      const drop = [];
      let total = index.reduce((a, e) => a + (e.size || 0), 0);
      while (index.length > DEF_CACHE_MAX_ENTRIES || (total > DEF_CACHE_MAX_TOTAL_CHARS && index.length > 1)) {
        const old = index.shift();
        total -= old.size || 0;
        drop.push(old.key);
      }
      if (drop.length) await store.remove(drop);
      const entry = { v: DEF_CACHE_VERSION, fp: fingerprint, data: payload };
      await store.set({ [key]: entry, [DEF_CACHE_INDEX]: index });

    } catch (e) {
      // 保存できなくても、次に開いたときにいつもどおり抽出するだけ
      console.warn('egov-ext: Failed to save definition cache:', e);
    }
  }

  /**
   * 先に読み込んだ保存（法令のページ・算用数字化のオン・オフごとに 1 つ）
   * @type {{key: string, promise: Promise<Object|null>}|null}
   */
  let definitionCachePrefetch = null;

  /**
   * 保存した抽出結果を、本文が描かれる前に読み込んでおく（content.js が法令のページを開いたときに呼ぶ）
   * @param {string} [lawKey]
   * @param {boolean} [horizontal]
   * @returns {Promise<Object|null>}
   */
  function prefetchDefinitionCache(lawKey, horizontal) {
    const store = localStore();
    const k = lawKey || getDefinitionLawKey();
    const h = horizontal === undefined ? Boolean(ext.settings && ext.settings.horizontal) : horizontal;
    if (!store || !k) return Promise.resolve(null);
    const key = `${DEF_CACHE_PREFIX}${k}:${h ? 'h' : 'k'}`;
    if (definitionCachePrefetch && definitionCachePrefetch.key === key) return definitionCachePrefetch.promise;
    const promise = (async () => {
      try {
        const got = await store.get(key);
        return (got && got[key]) || null;
      } catch (e) {
        return null;
      }
    })();
    definitionCachePrefetch = { key, promise };
    return promise;
  }
  ext.prefetchDefinitionCache = function() {
    if (!ext.settings || !ext.settings.global || !ext.settings.definition) return;
    prefetchDefinitionCache();
  };

  /**
   * 開き直した法令なら、保存した抽出結果で定義語を使えるようにする（抽出は後ろで行う）。
   * 使えたら true。同じページで 1 度だけ試す
   * @returns {Promise<boolean>}
   */
  ext.restoreDefinitionsFromCache = async function() {
    if (!ext.settings || !ext.settings.global || !ext.settings.definition) return false;
    const store = localStore();
    const lawKey = getDefinitionLawKey();
    if (!store || !lawKey) return false;
    // 既に保存した結果を使っていて、後ろの抽出を待っているところ
    // （抽出済みかどうかでは断らない。e-Gov は本文を何段かに分けて描くので、描きかけの本文で抽出が
    //   済んだ後に全文がそろうことがある。抽出し直すかどうかは呼ぶ側（content.js）が決める）
    if (restoredDefinitionCache && restoredDefinitionCache.lawKey === lawKey) return false;
    const horizontal = Boolean(ext.settings.horizontal);
    const key = `${DEF_CACHE_PREFIX}${lawKey}:${horizontal ? 'h' : 'k'}`;
    const startGen = definitionGeneration;
    const container = ext.getLawContainer ? ext.getLawContainer() : null;
    if (!container) return false;
    // 保存の読み込みは、本文が描かれる前に始めてある（prefetchDefinitionCache）。ここで初めて読むと、
    // 返事を待つ間に Chrome の長い処理（アクセシビリティ機能が有効なときの約 10 秒の固まり）が始まり、
    // 定義語の印がその後まで遅れることがあるため
    const entry = await prefetchDefinitionCache(lawKey, horizontal);
    if (!entry || entry.v !== DEF_CACHE_VERSION || !entry.data) return false;
    // 読んでいる間に法令・設定・本文が変わっていたら使わない
    if (startGen !== definitionGeneration || getDefinitionLawKey() !== lawKey ||
        !ext.settings.definition || Boolean(ext.settings.horizontal) !== horizontal) return false;
    if (entry.fp !== definitionFingerprint(container)) return false;
    const result = deserializeDefinitionResult(entry.data, container);
    if (!result) return false;
    applyDefinitionResult(result);
    restoredDefinitionCache = { lawKey, horizontal, json: JSON.stringify(entry.data), list: result.list };
    ext.log('Definitions restored from cache:', result.list.length);
    return true;
  };

  /**
   * e-Govの法令本文から定義語および定義文・出典番号を抽出し、メモリ上に保持する関数（非同期チャンク分割版）
   * @returns {Promise<void>}
   */
  ext.extractDefinitionsAsync = async function() {
    const currentLawId = ext.getLawIdFromUrl ? ext.getLawIdFromUrl(window.location.href) : '';
    const currentLawKey = getDefinitionLawKey();
    const containerEl = ext.getLawContainer ? ext.getLawContainer() : document.body;
    const currentBlockCount = getDefinitionBlockCount(containerEl);

    // 既に同一法令ページで抽出が完了しており、0件のままDOM増加もなければ再抽出不要
    if (
      ext.definitionExtractionCompleted &&
      ext.extractedLawId === currentLawId &&
      ext.extractedLawKey === currentLawKey &&
      ((ext.definitionMap && ext.definitionMap.size > 0) || currentBlockCount <= (ext.extractedBlockCount || 0))
    ) {
      return;
    }

    // 既に抽出処理が走っている最中であれば、新規タスクを作らず既存の Promise を共有・待機する
    if (ext.definitionExtractionPromise) {
      return ext.definitionExtractionPromise;
    }

    const startGen = definitionGeneration;
    ext.definitionExtractionCompleted = false;
    let extractionResultChanged = true;
    const selfPromise = (async () => {
      try {
        // 横書き表記変換（分割して少しずつ進む）が終わってから読む。途中で読むと、変換前の
        // 「第一号被保険者」を語にしてしまい、変換後の本文（「第１号被保険者」）と一致しない。
        // 宣言の位置もずれる。大きな法令では待ちきれないので、下で変換後の形も語として足す
        if (ext.waitForTasks) await ext.waitForTasks(['horizontal_leaf', 'horizontal_item', 'horizontal_para']);

        // 待機中に設定無効化・世代更新・別法令ページ遷移が起きた場合は結果を破棄して終了
        if (
          startGen !== definitionGeneration ||
          (ext.settings && (!ext.settings.global || !ext.settings.definition)) ||
          getDefinitionLawKey() !== currentLawKey
        ) {
          return;
        }

        const defsByTerm = new Map();
        const list = [];
        const newTermCells = new WeakMap();
        const newTermCellBlocks = new WeakSet();
        const newDeclSites = new WeakMap();
        const seen = new WeakMap();
        // 抽出結果を保存するために、宣言の位置と 2 列の定義の 1 列目を一覧でも控える（WeakMap は列挙できない）
        const declList = [];
        const cellList = [];

        const addDefinition = (term, data) => {
          // 同じ箇所・同じ範囲の同じ語は 1 つにまとめる（同じ括弧が 2 つの形に当たる等）
          const key = `${term}\u0000${data.scopeKey}`;
          let keys = seen.get(data.element);
          if (!keys) { keys = new Map(); seen.set(data.element, keys); }
          if (keys.has(key)) return keys.get(key);
          const def = Object.assign({ term, index: -1 }, data);
          keys.set(key, def);
          const arr = defsByTerm.get(term);
          if (arr) arr.push(def); else defsByTerm.set(term, [def]);
          list.push(def);
          return def;
        };

        const container = ext.getLawContainer();
        const index = buildArticleIndex(container);
        paragraphCountCache = new Map();
        const labelCache = new WeakMap();
        const labelOf = (el) => {
          let label = labelCache.get(el);
          if (label === undefined) {
            label = getSourceClauseNumber(el);
            labelCache.set(el, label);
          }
          return label;
        };
        const scopeKeyOf = (scope) => scope.kind === 'articles' ? Array.from(scope.ids).join(',') : scope.kind + ':' + (scope.group || '');

        // 1. 鉤括弧で宣言された語（「以下「X」という」「この法律において「X」という」「「X」とは…をいう」）
        const blocks = ext.collectLeafBlocks(container);
        const state1 = await ext.runTaskInChunksPromise('definitionExtract', blocks, (block) => {
          const text = block.textContent;
          // 宣言の無い文は読まない（鉤括弧の宣言か、括弧の無い「この法律で、Xとは」）
          if (!text || (text.indexOf('「') < 0 && text.indexOf('とは') < 0)) return;
          const spans = declSpans(text);
          if (!spans.length) return;
          const unit = locateUnit(block);
          const info = unit ? parseUnitId(unit.id) : null;
          // 表の中の宣言は、表全体ではなくそのセルを出す
          const cell = block.closest ? block.closest('td, th') : null;
          const element = cell || unit || block;
          for (const d of spans) {
            const term = d.term.replace(/[\s　]+/g, '');
            if (!isDefinitionTerm(term, true)) continue;
            const scope = info ? resolveScope(phraseOfDecl(text, d), info, index) : { kind: 'global' };
            const def = addDefinition(term, {
              source: labelOf(element),
              element,
              block,
              leadOnly: !!(unit && info && info.para !== null && !info.items),
              scope,
              scopeKey: scopeKeyOf(scope),
              after: d.hereafter ? block : null,
              // 同じブロックの中では、宣言の閉じ括弧より後ろだけ（「者を指定する（以下「指定」という。）」の
              // 前の「指定」は、まだ定義されていない）
              afterOffset: d.hereafter ? d.end : 0,
              pattern: d.hereafter ? 1 : 2
            });
            const sites = newDeclSites.get(block);
            const site = { start: d.start + 1, end: d.end - 1, def };
            if (sites) sites.push(site); else newDeclSites.set(block, [site]);
            declList.push([block, site]);
          }
        }, 150, { readOnly: true });
        if (state1 && state1.cancelled) {
          ext.definitionExtractionCompleted = false;
          return;
        }

        // 2. 号の 2 列（「用語｜意義」）で定義された語
        // 大規模DOMでの [class*="_div_Subitem"] 全体走査を避け、'tem' を含むクラスだけ matches() 検証する
        const items = [];
        const hasShadowsForItems = Boolean(ext.hasShadowRoots);
        const collectItems = (root) => {
          const children = root.children;
          if (!children) return;
          for (let i = 0; i < children.length; i++) {
            const el = children[i];
            const tag = el.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' || tag === 'SVG' || tag === 'BUTTON') continue;
            const cls = typeof el.className === 'string' ? el.className : '';
            if (cls.includes('tem') && el.matches && el.matches('.item, .subitem, .Item, ._div_ItemSentence, [class*="_div_Subitem"]')) {
              if (!el.id || UNIT_ID_RE.test(el.id)) {
                items.push(el);
              }
            }
            if (el.firstElementChild) collectItems(el);
            if (hasShadowsForItems && el.shadowRoot) collectItems(el.shadowRoot);
          }
        };
        collectItems(container);
        const state2 = await ext.runTaskInChunksPromise('definitionExtract', items, (item) => {
          const cols = readColumns(item);
          if (!cols) return;
          const unit = item.id ? item : locateUnit(item);
          const info = unit ? parseUnitId(unit.id) : null;
          const lead = info ? leadOf(unit, info) : '';
          // 施行期日の表・「◯◯に掲げる者」の一覧など、2 列でも定義でない号を弾く。
          // 意義の側の「をいう」は括弧書きの中のもの（「委員（…の委員をいう。）」）を数えない
          const bodyMain = stripParentheticals(cols.body);
          const isSubitem = !(unit && unit === item && /-It_[0-9_]+$/.test(unit.id));
          if (isSubitem) {
            // 号の細分（イ・ロ）は、定義の号の下で区分を並べていることが多い
            // （会社法第二条第二十六号「組織変更」のイ「株式会社｜合名会社…」）。意義を述べるものだけ採る
            if (!/をい[うい]/.test(bodyMain)) return;
          } else if (!LEAD_DEFINES_RE.test(lead) && !/をい[うい]/.test(bodyMain)) {
            return;
          }

          let terms = [cols.term];
          // 「都市計画区域又は準都市計画区域　それぞれ、…」は並んだ語をそれぞれ定義している
          if (/^それぞれ/.test(cols.body) && /又は|及び|並びに|若しくは|、/.test(cols.term)) {
            terms = cols.term.split(/、|又は|及び|並びに|若しくは/).filter(Boolean);
          }
          const scope = info ? resolveScope(columnScopePhrase(lead), info, index) : { kind: 'global' };
          let firstDef = null;
          for (const term of terms) {
            if (!isDefinitionTerm(term, false)) continue;
            const def = addDefinition(term, {
              source: labelOf(unit || item),
              element: unit || item,
              block: item,
              leadOnly: false,
              scope,
              scopeKey: scopeKeyOf(scope),
              after: null,
              pattern: 4
            });
            if (!firstDef) firstDef = def;
          }
          if (firstDef) {
            newTermCells.set(cols.termEl, firstDef);
            newTermCellBlocks.add(item);
            cellList.push([cols.termEl, firstDef, item]);
          }
        }, 150, { readOnly: true });
        if (state2 && state2.cancelled) {
          ext.definitionExtractionCompleted = false;
          return;
        }

        // 文書の順に並べる（代表の定義と、同じ範囲で重なったときの優先を決めるため）
        list.sort((a, b) => {
          if (a.element === b.element) return 0;
          return (a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1;
        });
        list.forEach((def, i) => { def.index = i; });
        defsByTerm.forEach(arr => arr.sort((a, b) => a.index - b.index));

        // 横書き表記変換の前に読んだ語（「第一号被保険者」）は、変換後の本文の形（「第１号被保険者」）でも引けるようにする
        if (ext.settings && ext.settings.horizontal && ext.convertLawTextToHorizontal) {
          Array.from(defsByTerm.keys()).forEach(term => {
            if (!/[〇一二三四五六七八九十百千]/.test(term)) return;
            const variant = ext.convertLawTextToHorizontal(term);
            if (variant && variant !== term && !defsByTerm.has(variant)) defsByTerm.set(variant, defsByTerm.get(term));
          });
        }

        // 保存した抽出結果で先に印を付けていたなら、同じ結果のときは付け直さない（違えば差し替えて付け直す）
        const horizontalOn = Boolean(ext.settings && ext.settings.horizontal);
        const payload = serializeDefinitionResult(list, declList, cellList, container);
        const payloadJson = payload ? JSON.stringify(payload) : null;
        const sameAsRestored = Boolean(restoredDefinitionCache && payloadJson &&
          restoredDefinitionCache.lawKey === currentLawKey && restoredDefinitionCache.horizontal === horizontalOn &&
          restoredDefinitionCache.json === payloadJson && ext.definitionList === restoredDefinitionCache.list);
        extractionResultChanged = !sameAsRestored;
        if (!sameAsRestored) {
          applyDefinitionResult({ defsByTerm, list, termCells: newTermCells, termCellBlocks: newTermCellBlocks, declSites: newDeclSites });
        }
        // 開き直したときに使い回すため、端末の中に保存する（保存済みと同じなら書かない）。
        // 定義が 0 件の結果（本文がまだ描かれていない）は保存しない
        const usedRestored = sameAsRestored;
        if (payload && list.length > 0 && !(restoredDefinitionCache && restoredDefinitionCache.json === payloadJson)) {
          saveDefinitionCache(currentLawKey, horizontalOn, payload, definitionFingerprint(container));
        }
        restoredDefinitionCache = null;
        // 先に読み込んだ保存は、使えたか全文の結果を保存したらもう要らない（大きな法令で 1MB 前後あるので手放す）。
        // 描きかけの本文での抽出の後は手放さない（全文がそろったときに、読み直しを待たずに使うため）
        if (usedRestored || list.length > 0) definitionCachePrefetch = null;

        ext.definitionExtractionCompleted = true;
        ext.extractedLawId = currentLawId;
        ext.extractedLawKey = currentLawKey;
        ext.extractedBlockCount = getDefinitionBlockCount(container);
        ext.log('Extraction complete (async). Total terms extracted:', ext.definitionMap.size, list.length);

        // 政令・省令なら、親の法律の定義語を後から足す（自分の定義語の表示は待たせない）
        definitionGeneration++;
        scheduleParentDefinitions(definitionGeneration, currentLawId, container);
        return { changed: extractionResultChanged };
      } finally {
        paragraphCountCache = null;
        if (ext.definitionExtractionPromise === selfPromise) {
          ext.definitionExtractionPromise = null;
        }
      }
    })();

    ext.definitionExtractionPromise = selfPromise;
    return selfPromise;
  };

  /* ------------------------------------------------------------------ */
  /* 親の法律の定義語（政令・省令）                                        */
  /* ------------------------------------------------------------------ */

  /*
   * 施行令・施行規則は、親の法律が定義した語をそのままの意味で使う（「児童福祉法（…。以下「法」
   * という。）」の下で「児童」「障害児」を定義し直さない）。政令・省令を開いたときは、親の法律の
   * 条文を e-Gov の法令API から取ってきて、法律全体に効く定義だけを引き継ぐ。
   *
   * 重くしないために：
   * - この法令の定義語を先に出し、親の定義語は取れてから 2 回目の下線付けで足す
   * - 取った定義（語・見出し・定義文）はブラウザに保存し、次からは通信も XML の読み込みもしない
   * - 法律を開いたときは何もしない
   */

  /** 抽出の世代（法令を移ったり設定を変えたりして抽出し直したら、古い親の定義を捨てる） */
  let definitionGeneration = 0;

  const PARENT_CACHE_PREFIX = 'egovParentDefs:';
  const PARENT_CACHE_INDEX = 'egovParentDefsIndex';
  /** 抜き出し方を変えたら上げる（古い保存を使わないように） */
  const PARENT_CACHE_VERSION = 1;
  /** 保存した定義を使う期間。法律の改正で定義が変わることがあるので、長くは持たない */
  const PARENT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  /** 保存しておく法令の数（古いものから消す） */
  const PARENT_CACHE_MAX = 20;
  /** 一つの定義文として保存する長さの上限 */
  const PARENT_TEXT_MAX = 600;

  /**
   * 法令IDが法律・憲法ではない（政令・省令・規則など）か
   * @param {string} lawId
   * @returns {boolean}
   */
  function isOrdinanceLawId(lawId) {
    return !!lawId && !/AC|CONSTITUTION/i.test(lawId);
  }

  /**
   * リンクの href から法令IDを読む
   * @param {Element} a
   * @returns {string}
   */
  function lawIdOfLink(a) {
    const m = (a.getAttribute('href') || '').match(/\/law\/([0-9A-Za-z]+)/);
    return m ? m[1].toUpperCase() : '';
  }

  /**
   * 親の法律を探す。
   * 1. 「児童福祉法（昭和二十二年法律第百六十四号。以下「法」という。）」の宣言（e-Gov はこの部分を法律へのリンクにしている）。
   *    施行規則では「…施行令（以下「令」という。）」の施行令も親にする
   * 2. 1 が無ければ、制定文で最初に挙がる法律
   * @param {Element} container
   * @param {string} selfId
   * @returns {{lawId: string, alias: string}[]}
   */
  function findParentLaws(container, selfId) {
    const found = [];
    const add = (lawId, alias) => {
      if (!lawId || lawId === selfId || found.some(f => f.lawId === lawId)) return;
      if (!/AC|CO/.test(lawId)) return;
      found.push({ lawId, alias });
    };
    const aliasOf = new Map();
    const links = ext.deepQuerySelectorAll(container, 'a[href*="/law/"]');
    for (let i = 0; i < links.length && aliasOf.size < 2; i++) {
      const a = links[i];
      // 附則（改正法の附則）の「以下「法」という」は、改正のもとになった別の法律を指すことがある
      const unit = locateUnit(a);
      if (unit && parseUnitId(unit.id).group.endsWith('-Sp')) continue;
      let m = a.textContent.match(/以下「(法|令)」という/);
      if (!m) {
        // リンクの外に宣言が続く形（「<a>児童福祉法</a>（昭和…。以下「法」という。）」）
        const next = a.nextSibling;
        const tail = next && next.nodeType === 3 ? next.nodeValue.slice(0, 60) : '';
        m = /^（[^）]*?以下「(法|令)」という/.exec(tail);
      }
      if (m && !aliasOf.has(m[1])) aliasOf.set(m[1], lawIdOfLink(a));
    }
    if (aliasOf.has('法')) add(aliasOf.get('法'), '法');
    if (aliasOf.has('令')) add(aliasOf.get('令'), '令');
    if (!found.length) {
      const enact = ext.deepQuerySelectorAll(document.body, '[id^="EnactStatement"] a[href*="/law/"], .enactstatement a[href*="/law/"], ._div_EnactStatement a[href*="/law/"]');
      for (const a of enact) {
        const id = lawIdOfLink(a);
        if (/AC/.test(id)) { add(id, ''); break; }
      }
    }
    return found.slice(0, 2);
  }

  /**
   * いま表示している版の日付（e-Gov の URL が /law/法令ID/20260701_… の形のとき）
   * @returns {string} YYYY-MM-DD。現行版なら ''
   */
  function currentAsOf() {
    const m = (window.location.pathname || '').match(/\/law\/[0-9A-Za-z]+\/(\d{4})(\d{2})(\d{2})_/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
  }

  /**
   * XML の要素の文字（ルビの読み Rt は除く）
   * @param {Element} node
   * @returns {string}
   */
  function xmlText(node) {
    if (!node) return '';
    let out = '';
    const walk = (n) => {
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) out += c.nodeValue;
        else if (c.nodeType === 1 && c.tagName !== 'Rt') walk(c);
      }
    };
    walk(node);
    return out.trim();
  }

  /** 番号の属性（'9_2'）→「九の二」の形の数字の並び */
  function numLabel(num, unit) {
    const nums = String(num || '').split('_').map(Number).filter(n => n > 0);
    if (!nums.length) return '';
    return `第${numberToKanji(nums[0])}${unit}` + nums.slice(1).map(n => `の${numberToKanji(n)}`).join('');
  }

  /** 範囲の句が「この法律」相当（法律全体に効く）か。句が無い宣言も法律全体に効く */
  function isLawWidePhrase(phrase) {
    return phrase === null || /^(?:以下)?この(?:法律|法|政令|省令|府令|規則|命令|勅令)$/.test(phrase);
  }

  /**
   * 親の法律の XML から、法律全体に効く定義を抜き出す
   * @param {Document} doc
   * @param {string} lawId
   * @returns {{lawTitle: string, defs: {term: string, label: string, text: string, anchor: string}[]}}
   */
  function extractParentDefinitions(doc, lawId) {
    const lawTitle = xmlText(doc.querySelector('LawTitle')) || lawId;
    const main = doc.querySelector('MainProvision');
    const defs = [];
    const seen = new Set();
    const push = (term, label, text, anchor) => {
      const t = term.replace(/[\s　]+/g, '');
      if (!t || seen.has(t)) return;
      seen.add(t);
      defs.push({ term: t, label, text: text.length > PARENT_TEXT_MAX ? text.slice(0, PARENT_TEXT_MAX) + '…' : text, anchor });
    };
    if (!main) return { lawTitle, defs };

    const scanParagraph = (para, artNum, multi) => {
      const pNum = para.getAttribute('Num') || '1';
      const pLabel = numLabel(artNum, '条') + (multi ? numLabel(pNum, '項') : '');
      const pAnchor = artNum ? `Mp-At_${artNum}-Pr_${pNum}` : `Mp-Pr_${pNum}`;
      const lead = xmlText(para.querySelector(':scope > ParagraphSentence'));

      // 項の本文の宣言（「この法律において「X」とは」「以下「X」という」）
      declSpans(lead).forEach(d => {
        if (!isDefinitionTerm(d.term, true) || !isLawWidePhrase(phraseOfDecl(lead, d))) return;
        push(d.term, pLabel, lead, pAnchor);
      });

      const columnsLawWide = isLawWidePhrase(columnScopePhrase(lead));
      para.querySelectorAll(':scope > Item').forEach(item => {
        const iNum = item.getAttribute('Num') || '';
        const iLabel = pLabel + numLabel(iNum, '号');
        const iAnchor = `${pAnchor}-It_${iNum}`;
        const title = xmlText(item.querySelector(':scope > ItemTitle'));
        const cols = Array.from(item.querySelectorAll(':scope > ItemSentence > Column'));
        if (cols.length >= 2 && columnsLawWide) {
          const term = xmlText(cols[0]).replace(/[\s　]+/g, '');
          const body = cols.slice(1).map(xmlText).join('');
          if (LEAD_DEFINES_RE.test(lead) || /をい[うい]/.test(stripParentheticals(body))) {
            let terms = [term];
            if (/^それぞれ/.test(body) && /又は|及び|並びに|若しくは|、/.test(term)) {
              terms = term.split(/、|又は|及び|並びに|若しくは/).filter(Boolean);
            }
            terms.forEach(t => {
              if (isDefinitionTerm(t, false)) push(t, iLabel, `${title}　${term}　${body}`, iAnchor);
            });
          }
        }
        // 号の中の宣言（号の細分の文も含める）
        const itemText = Array.from(item.querySelectorAll('Sentence')).map(xmlText).join('');
        declSpans(itemText).forEach(d => {
          if (!isDefinitionTerm(d.term, true) || !isLawWidePhrase(phraseOfDecl(itemText, d))) return;
          push(d.term, iLabel, `${title}　${itemText}`, iAnchor);
        });
      });
    };

    const articles = main.querySelectorAll('Article');
    if (articles.length) {
      articles.forEach(article => {
        const artNum = article.getAttribute('Num') || '';
        const paras = article.querySelectorAll(':scope > Paragraph');
        paras.forEach(para => scanParagraph(para, artNum, paras.length > 1));
      });
    } else {
      const paras = main.querySelectorAll(':scope > Paragraph');
      paras.forEach(para => scanParagraph(para, '', paras.length > 1));
    }
    return { lawTitle, defs };
  }

  /** ブラウザの保存領域（chrome.storage.local）。使えなければ null */
  function localStore() {
    try {
      return (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) ? chrome.storage.local : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 親の法律の定義を、保存があればそこから、無ければ取ってきて返す
   * @param {string} lawId
   * @param {string} asof
   * @returns {Promise<{lawTitle: string, defs: Object[]}|null>}
   */
  async function loadParentLaw(lawId, asof) {
    const key = `${PARENT_CACHE_PREFIX}${lawId}:${asof || 'current'}`;
    const store = localStore();
    if (store) {
      try {
        const got = await store.get(key);
        const hit = got && got[key];
        if (hit && hit.v === PARENT_CACHE_VERSION && Date.now() - hit.t < PARENT_CACHE_TTL_MS) {
          return { lawTitle: hit.lawTitle, defs: hit.defs };
        }
      } catch (e) {}
    }

    const url = `https://laws.e-gov.go.jp/api/2/law_file/xml/${encodeURIComponent(lawId)}` + (asof ? `?asof=${encodeURIComponent(asof)}` : '');
    let parsed;
    try {
      const res = await fetch(url, { headers: { 'Accept': 'application/xml, text/xml, */*' } });
      if (!res.ok) return null;
      const doc = new (window.DOMParser || DOMParser)().parseFromString(await res.text(), 'text/xml');
      if (doc.querySelector('parsererror')) return null;
      parsed = extractParentDefinitions(doc, lawId);
    } catch (e) {
      console.warn('egov-ext: Failed to load parent law definitions:', e);
      return null;
    }

    if (store) {
      try {
        const idxGot = await store.get(PARENT_CACHE_INDEX);
        let index = (idxGot && idxGot[PARENT_CACHE_INDEX]) || [];
        index = index.filter(e => e.key !== key);
        index.push({ key, t: Date.now() });
        const drop = index.length > PARENT_CACHE_MAX ? index.splice(0, index.length - PARENT_CACHE_MAX) : [];
        if (drop.length) await store.remove(drop.map(e => e.key));
        await store.set({ [key]: { v: PARENT_CACHE_VERSION, t: Date.now(), lawTitle: parsed.lawTitle, defs: parsed.defs }, [PARENT_CACHE_INDEX]: index });
      } catch (e) {
        // 保存できなくても、この表示では使える
      }
    }
    return parsed;
  }

  /**
   * 親の法律の定義語を取りに行き、取れたら今の定義に足して下線を付け直す
   * @param {number} generation
   * @param {string} lawId
   * @param {Element} container
   */
  function scheduleParentDefinitions(generation, lawId, container) {
    if (!ext.settings || !ext.settings.definition || ext.settings.parentDefinition === false) return;
    if (!isOrdinanceLawId(lawId)) return;
    const parents = findParentLaws(container, lawId);
    if (!parents.length) return;
    const asof = currentAsOf();

    (async () => {
      const loaded = [];
      for (const p of parents) {
        const law = await loadParentLaw(p.lawId, asof);
        if (law) loaded.push({ lawId: p.lawId, alias: p.alias, law });
      }
      // 待っている間に抽出し直された・法令を移った・設定を切ったなら捨てる
      if (generation !== definitionGeneration || !loaded.length) return;
      if (!ext.settings.global || !ext.settings.definition || ext.settings.parentDefinition === false) return;
      if ((ext.getLawIdFromUrl ? ext.getLawIdFromUrl(window.location.href) : '') !== lawId) return;

      let added = 0;
      loaded.forEach(({ lawId: parentId, law }) => {
        law.defs.forEach(d => {
          const def = {
            term: d.term,
            index: ext.definitionList.length,
            source: d.label,
            element: null,
            block: null,
            scope: { kind: 'parent', lawId: parentId, label: law.lawTitle },
            pattern: 5,
            parent: {
              lawId: parentId,
              lawTitle: law.lawTitle,
              text: d.text,
              url: `https://laws.e-gov.go.jp/law/${parentId}${d.anchor ? '#' + d.anchor : ''}`
            }
          };
          ext.definitionList.push(def);
          // 横書き表記変換の後の本文（「第１号被保険者」）でも引けるようにする
          const forms = [d.term];
          if (ext.settings.horizontal && ext.convertLawTextToHorizontal && /[〇一二三四五六七八九十百千]/.test(d.term)) {
            const variant = ext.convertLawTextToHorizontal(d.term);
            if (variant && variant !== d.term) forms.push(variant);
          }
          forms.forEach(form => {
            const arr = ext.definitionDefs.get(form);
            if (arr) arr.push(def); else ext.definitionDefs.set(form, [def]);
            if (!ext.definitionMap.has(form)) ext.definitionMap.set(form, def);
          });
          added++;
        });
      });
      if (!added) return;
      defHighlightGen++;
      ext.log('parent definitions merged:', added, loaded.map(l => l.law.lawTitle));
      // まだ下線の無い所にだけ付け足す（付けた下線はそのまま）
      ext.enableDefinitionHighlighting();
    })();
  }

  /* ------------------------------------------------------------------ */
  /* 本文への下線付け                                                     */
  /* ------------------------------------------------------------------ */

  /**
   * 語の定義の一覧（テストや旧形式で definitionMap に直接入れられた定義も受ける）
   * @param {string} term
   * @returns {Object[]}
   */
  function defsOf(term) {
    const arr = ext.definitionDefs.get(term);
    if (arr && arr.length) return arr;
    const single = ext.definitionMap.get(term);
    return single ? [single] : [];
  }

  /**
   * 定義の範囲の広さ（小さいほど狭い＝優先）
   * @param {Object} def
   * @returns {number}
   */
  function scopeRank(def) {
    const scope = def.scope;
    // 親の法律の定義は、この法令の定義が効かない場所でだけ使う
    if (scope && scope.kind === 'parent') return 2e9;
    if (!scope || scope.kind === 'global') return 1e9;
    if (scope.kind === 'group') return 1e8;
    return scope.ids.size;
  }

  /**
   * 本文のある場所（block）で、その語がどの定義を指すか。効く定義が無ければ null
   * @param {string} term
   * @param {{group: string|null, articleId: string|null}} ctx
   * @param {Element} block
   * @returns {Object|null}
   */
  function resolveDefAt(term, ctx, block, blockOrderMap, blockOrder) {
    const defs = defsOf(term);
    let best = null;
    for (let i = 0; i < defs.length; i++) {
      const def = defs[i];
      const scope = def.scope;
      if (scope && scope.kind === 'group' && scope.group !== ctx.group) continue;
      if (scope && scope.kind === 'articles' && !(ctx.articleId && scope.ids.has(ctx.articleId))) continue;
      // 「以下「X」という」は宣言より後ろでだけ効く（旧形式の pattern 1 も同じ扱い）
      const after = def.after || (def.pattern === 1 && !def.scope ? def.element : null);
      if (after && after !== block) {
        const afterOrder = blockOrderMap ? blockOrderMap.get(after) : undefined;
        if (afterOrder !== undefined && blockOrder !== undefined) {
          if (blockOrder < afterOrder) continue;
        } else if (!after.contains(block) &&
            !(after.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING)) {
          continue;
        }
      }
      if (!best || scopeRank(def) < scopeRank(best)) best = def;
    }
    return best;
  }

  /**
   * 定義語ハイライト用の Trie ＋ 先頭文字コードビットマップキャッシュ。
   * 定義語が 1,200 語を超える地方税法のような大規模法令でも、O(テキスト長) で高速照合できる。
   */
  let cachedTrieRoot = null;
  let cachedHeadBitmap = null;
  let cachedTrieSize = -1;
  let cachedTrieKeySet = new Set();
  let defHighlightGen = 1;

  function makeTrieNode() {
    return { singleCode: -1, singleChild: null, children: null, term: null };
  }

  function getTrieChild(node, code) {
    if (node.singleCode === code) return node.singleChild;
    return node.children ? node.children.get(code) : undefined;
  }

  function insertTrieTerm(root, term) {
    let node = root;
    for (let i = 0; i < term.length; i++) {
      const code = term.charCodeAt(i);
      let next;
      if (node.singleCode === code) {
        next = node.singleChild;
      } else if (node.singleCode === -1 && !node.children) {
        next = makeTrieNode();
        node.singleCode = code;
        node.singleChild = next;
      } else {
        if (!node.children) {
          node.children = new Map();
          node.children.set(node.singleCode, node.singleChild);
          node.singleCode = -2;
          node.singleChild = null;
        }
        next = node.children.get(code);
        if (!next) {
          next = makeTrieNode();
          node.children.set(code, next);
        }
      }
      node = next;
    }
    node.term = term;
  }

  function ensureDefinitionTrie() {
    let needsRebuild = !cachedTrieRoot || cachedTrieSize !== ext.definitionMap.size;
    if (!needsRebuild) {
      for (const term of ext.definitionMap.keys()) {
        if (!cachedTrieKeySet.has(term)) {
          needsRebuild = true;
          break;
        }
      }
    }
    if (needsRebuild) {
      cachedTrieRoot = makeTrieNode();
      cachedHeadBitmap = new Uint8Array(65536);
      cachedTrieKeySet = new Set();
      ext.definitionMap.forEach((_, term) => {
        if (!term) return;
        cachedTrieKeySet.add(term);
        cachedHeadBitmap[term.charCodeAt(0)] = 1;
        insertTrieTerm(cachedTrieRoot, term);
      });
      cachedTrieSize = ext.definitionMap.size;
      defHighlightGen++;
    }
  }

  /**
   * テキスト内に定義語が1語でも出現するかを Trie + ビットマップで高速判定する
   * @param {string} text
   * @param {Object} root
   * @param {Uint8Array} headBitmap
   * @returns {boolean}
   */
  function hasAnyTermInText(text, root, headBitmap) {
    const len = text.length;
    for (let i = 0; i < len; i++) {
      const c0 = text.charCodeAt(i);
      if (headBitmap[c0] === 0) continue;
      let node = getTrieChild(root, c0);
      if (!node) continue;
      if (node.term !== null) return true;
      for (let j = i + 1; j < len; j++) {
        node = getTrieChild(node, text.charCodeAt(j));
        if (!node) break;
        if (node.term !== null) return true;
      }
    }
    return false;
  }

  // =====================================================================
  // 定義語の印を CSS Custom Highlight API で付ける（span を入れない）
  //
  // span を入れる方式は、Chrome のアクセシビリティ機能が働いていると 1 要素ごとに約 30µs かかり、
  // 地方税法（約 3.3 万語）では印を付けるだけで約 1 秒以上かかっていた。
  // 印が要素でなくなるので、次のように作り直している。
  // - マウスを乗せたときのポップアップ: マウス位置の文字（caretPositionFromPoint）から、印の範囲を引く
  // - キーボード: 定義語を選択（マウスでも Shift+矢印でも）すると、その定義のポップアップを出す
  // - 「定義へ」で光らせるのは、定義している語の範囲（Highlight）
  // - ポップアップに出す本文の複製には、印を span として写す（copyDefinitionMarksToClone）
  // Highlight API が使えない環境・Shadow DOM の中は、従来の span 方式のまま
  // =====================================================================

  /**
   * Highlight の名前と優先度。括弧の薄字（-3）・接続詞（-2）より上、マーカー・メモ（0）より下
   * @type {Object<string, number>}
   */
  const DEF_HIGHLIGHT_NAMES = {
    'egov-def-word': -1,      // 定義語（色・点線の下線・薄い背景）
    'egov-def-word-link': -1, // リンクの中の定義語（色はリンクのまま。下線と背景だけ）
    'egov-def-decl': -1       // 定義している箇所（色と太字）
  };

  /**
   * テキストノード → その中の印 [{a, b, kind: 'word'|'decl', joined, inLink, occ, defIndex}]（Highlight 方式のとき）
   * @type {WeakMap<Text, Array<Object>>}
   */
  let defNodeMarks = new WeakMap();

  /**
   * ブロック → 印を付けたテキストノード（引き直すときに古い印を外すため）
   * @type {WeakMap<Element, Text[]>}
   */
  let defBlockMarkedNodes = new WeakMap();

  /**
   * いまの enableDefinitionHighlighting のブロック処理（ブロックの中身が変わったときの引き直しに使う）
   * @type {((block: Element) => void)|null}
   */
  let currentDefBlockProcessor = null;

  const defLayer = ext.createTextHighlightLayer({
    names: DEF_HIGHLIGHT_NAMES,
    hideWhenPrinting: ['egov-def-decl'],
    recompute: (block) => {
      if (!ext.settings || !ext.settings.global || !ext.settings.definition || !block.isConnected || !currentDefBlockProcessor) {
        clearDefBlockMarks(block);
        return;
      }
      delete block._egov_defGen;
      delete block._egov_defText;
      currentDefBlockProcessor(block);
    }
  });

  /**
   * ブロックの印（Highlight の範囲と、マウス位置から引くための対応表）を外す
   * @param {Element} block
   */
  function clearDefBlockMarks(block) {
    const old = defBlockMarkedNodes.get(block);
    if (old) {
      for (let i = 0; i < old.length; i++) defNodeMarks.delete(old[i]);
      defBlockMarkedNodes.delete(block);
    }
    defLayer.setBlock(block, null);
  }

  /**
   * ブロックの印を差し替える
   * @param {Element} block
   * @param {Array<[string, StaticRange]>} entries
   * @param {Map<Text, Array<Object>>} marksByNode
   */
  function setDefBlockMarks(block, entries, marksByNode) {
    const old = defBlockMarkedNodes.get(block);
    if (old) {
      for (let i = 0; i < old.length; i++) defNodeMarks.delete(old[i]);
    }
    if (marksByNode.size > 0) {
      marksByNode.forEach((marks, node) => defNodeMarks.set(node, marks));
      defBlockMarkedNodes.set(block, Array.from(marksByNode.keys()));
    } else {
      defBlockMarkedNodes.delete(block);
    }
    defLayer.setBlock(block, entries.length ? entries : null);
  }

  /**
   * 定義語 1 つ（テキストノードをまたぐ語は複数の断片）を、ツールチップの基準として扱う仮の要素。
   * ツールチップの共通基盤（tooltip.js）が使うのは getBoundingClientRect と aria 属性の付け外しだけ
   * @param {{pieces: Array<{node: Text, a: number, b: number}>, anchor?: Object}} occ
   * @returns {Object}
   */
  function anchorForOccurrence(occ) {
    if (occ.anchor) return occ.anchor;
    occ.anchor = {
      nodeType: 0,
      /** 語のテキストノード（ツールチップが、どの枠のスクロールで閉じるかを決めるのに使う） */
      get anchorNode() {
        return occ.pieces.length > 0 ? occ.pieces[0].node : null;
      },
      get isConnected() {
        return occ.pieces.length > 0 && occ.pieces[0].node.isConnected;
      },
      getBoundingClientRect() {
        const first = occ.pieces[0];
        const last = occ.pieces[occ.pieces.length - 1];
        try {
          const range = document.createRange();
          range.setStart(first.node, first.a);
          range.setEnd(last.node, last.b);
          return range.getBoundingClientRect();
        } catch (e) {
          return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 };
        }
      },
      setAttribute() {},
      removeAttribute() {},
      contains() { return false; }
    };
    return occ.anchor;
  }

  /**
   * 画面上の点にある定義語（Highlight 方式の印）を返す
   * @param {number} x
   * @param {number} y
   * @returns {Object|null} occ
   */
  function definitionAtPoint(x, y) {
    let node = null;
    let offset = 0;
    try {
      if (typeof document.caretPositionFromPoint === 'function') {
        const pos = document.caretPositionFromPoint(x, y);
        if (pos) { node = pos.offsetNode; offset = pos.offset; }
      } else if (typeof document.caretRangeFromPoint === 'function') {
        const range = document.caretRangeFromPoint(x, y);
        if (range) { node = range.startContainer; offset = range.startOffset; }
      }
    } catch (e) {
      return null;
    }
    if (!node || node.nodeType !== 3) return null;
    const marks = defNodeMarks.get(node);
    if (!marks) return null;
    for (let i = 0; i < marks.length; i++) {
      const m = marks[i];
      if (m.kind !== 'word' || offset < m.a || offset > m.b) continue;
      // 文字の間の位置しか分からないので、点が語の文字の上にあるかを矩形で確かめる（行末の余白などを除く）
      try {
        const range = document.createRange();
        range.setStart(node, m.a);
        range.setEnd(node, m.b);
        const rects = range.getClientRects();
        for (let k = 0; k < rects.length; k++) {
          const r = rects[k];
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return m.occ;
        }
      } catch (e) {}
    }
    return null;
  }

  /**
   * 選択している範囲が、ちょうど 1 つの定義語の中に収まっていれば、その語を返す
   * @param {Range} range
   * @returns {Object|null} occ
   */
  function definitionOfSelection(range) {
    const find = (node, offset, isEnd) => {
      if (!node || node.nodeType !== 3) return null;
      const marks = defNodeMarks.get(node);
      if (!marks) return null;
      for (let i = 0; i < marks.length; i++) {
        const m = marks[i];
        if (m.kind !== 'word') continue;
        if (isEnd ? (offset > m.a && offset <= m.b) : (offset >= m.a && offset < m.b)) return m.occ;
      }
      return null;
    };
    const a = find(range.startContainer, range.startOffset, false);
    if (!a) return null;
    const b = find(range.endContainer, range.endOffset, true);
    return a === b ? a : null;
  }

  /**
   * ポップアップに出す本文の複製へ、定義語の印を span として写す（Highlight は複製に写らないため）。
   * cloneNode(true) した直後（複製から要素を取り除く前）に呼ぶこと。元と複製のテキストノードを同じ順に辿って対応させる
   * @param {Node} original - 複製元
   * @param {Node} clone - 複製
   */
  ext.copyDefinitionMarksToClone = function(original, clone) {
    if (!original || !clone || typeof document.createTreeWalker !== 'function') return;
    const walkA = document.createTreeWalker(original, NodeFilter.SHOW_TEXT);
    const walkB = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
    const jobs = [];
    if (original.nodeType === 3) {
      if (defNodeMarks.has(original)) jobs.push([original, clone]);
    } else {
      while (walkA.nextNode()) {
        if (!walkB.nextNode()) break;
        const marks = defNodeMarks.get(walkA.currentNode);
        if (marks) jobs.push([walkA.currentNode, walkB.currentNode]);
      }
    }
    for (let j = 0; j < jobs.length; j++) {
      const [src, dst] = jobs[j];
      const marks = defNodeMarks.get(src).slice().sort((x, y) => x.a - y.a);
      const text = dst.nodeValue;
      if (!dst.parentNode || text !== src.nodeValue) continue;
      const frag = document.createDocumentFragment();
      let last = 0;
      for (let i = 0; i < marks.length; i++) {
        const m = marks[i];
        if (m.a < last) continue;
        if (m.a > last) frag.appendChild(document.createTextNode(text.substring(last, m.a)));
        const span = document.createElement('span');
        if (m.kind === 'decl') {
          span.className = 'egov-definition-decl';
          if (m.defIndex >= 0) span.dataset.defIndex = String(m.defIndex);
        } else {
          span.className = m.joined ? 'egov-definition-word egov-definition-word--joined' : 'egov-definition-word';
          span.dataset.word = m.occ.word;
          if (m.occ.defIndex >= 0) span.dataset.defIndex = String(m.occ.defIndex);
        }
        span.textContent = text.substring(m.a, m.b);
        frag.appendChild(span);
        last = m.b;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.substring(last)));
      dst.parentNode.replaceChild(frag, dst);
    }
  };

  /**
   * 抽出された定義語を安全にハイライト処理する関数（非同期チャンク分割版）
   * @param {HTMLElement|null} [targetContainer=null] - 適用対象のDOMコンテナ
   */
  ext.enableDefinitionHighlighting = function(targetContainer = null) {
    if (!targetContainer) {
      ext.cancelTask('definitionHighlight');
    }
    if (ext.definitionMap.size === 0) {
      ext.log('no defined terms extracted. Skipping highlighting.');
      return;
    }

    ensureDefinitionTrie();
    const trieRoot = cachedTrieRoot;
    const headBitmap = cachedHeadBitmap;
    const currentGen = defHighlightGen;

    const container = targetContainer || ext.getLawContainer();
    const blocks = ext.collectLeafBlocks(container, targetContainer);
    const canHighlight = defLayer.isEnabled();
    if (canHighlight) {
      ext.watchTextHighlightRoot(targetContainer ? ext.getLawContainer() : container);
    }

    // 全体走査時は文書順インデックスを事前構築し、resolveDefAt 内の compareDocumentPosition を O(1) 化
    let blockOrderMap = null;
    if (!targetContainer && blocks.length > 0) {
      blockOrderMap = new WeakMap();
      for (let bi = 0; bi < blocks.length; bi++) {
        blockOrderMap.set(blocks[bi], bi);
      }
    }

    // 兄弟ブロック間で同一の単位要素・パース結果を共有するキャッシュ
    const unitByParent = new WeakMap();
    const parsedIdCache = new Map();
    const locateUnitCached = (el) => {
      const parent = el && el.parentElement;
      if (parent && !(el.id && UNIT_ID_RE.test(el.id)) &&
          !(typeof el.className === 'string' && OLD_SUBITEM_RE.test(el.className))) {
        if (unitByParent.has(parent)) return unitByParent.get(parent);
        const u = locateUnit(parent);
        unitByParent.set(parent, u);
        return u;
      }
      return locateUnit(el);
    };
    const parseUnitIdCached = (id) => {
      let info = parsedIdCache.get(id);
      if (info === undefined) {
        info = parseUnitId(id);
        parsedIdCache.set(id, info);
      }
      return info;
    };

    const matchedTermsBuf = [];
    let highlightedCount = 0;

    /**
     * ブロックが定義する側の 1 列目（termCells）の中にあれば、その定義を返す。
     * 新しい表示では 1 列目（div.column）の中に p.sentence があり、ブロックより外側にある。
     * 号の要素（id を持つ単位）に着いたら打ち切る
     * @param {Element} block
     * @returns {Object|null}
     */
    const cellDefOfBlock = (block) => {
      let el = block;
      while (el) {
        const def = termCells.get(el);
        if (def) return def;
        if (el.id && UNIT_ID_RE.test(el.id)) break;
        el = el.parentElement;
      }
      return null;
    };

    /**
     * ブロックの中のテキストノードを、文書の順に位置と状態つきで集める。
     * ノードごとに closest() で祖先を調べると、大きな法令では数十万回になり重い
     * @param {Element} block
     * @returns {{node: Text, start: number, skip: boolean, inLink: boolean, cellDef: Object|null}[]}
     */
    const collectTextNodes = (block) => {
      const out = [];
      let offset = 0;
      const visit = (el, inLink, skip, cellDef) => {
        for (let c = el.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === 3) {
            out.push({ node: c, start: offset, skip, inLink, cellDef });
            offset += c.nodeValue.length;
          } else if (c.nodeType === 1) {
            const tag = c.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA') {
              visit(c, inLink, true, null);
              continue;
            }
            const cls = typeof c.className === 'string' ? c.className : '';
            // 下線・宣言の印を付けた後の要素と、拡張機能自身の UI は触らない
            const childSkip = skip ||
              cls.indexOf('egov-definition-') >= 0 ||
              ((cls.indexOf('egov-ext') >= 0 || (c.id && c.id.indexOf('egov-ext') === 0)) && c.matches(ext.SELF_UI_SELECTOR));
            visit(c, inLink || tag === 'A', childSkip, cellDef || termCells.get(c) || null);
          }
        }
      };
      let startInLink = false;
      for (let p = block.parentElement; p && !(p.id && UNIT_ID_RE.test(p.id)); p = p.parentElement) {
        if (p.tagName === 'A') { startInLink = true; break; }
      }
      visit(block, startInLink, false, cellDefOfBlock(block));
      return out;
    };

    /**
     * 定義している箇所の印（色と太字。下線とポップアップは付けない）
     * @param {string} text
     * @param {Object} def
     * @returns {HTMLSpanElement}
     */
    const makeDeclSpan = (text, def) => {
      const span = document.createElement('span');
      span.className = 'egov-definition-decl';
      span.textContent = text;
      if (def && def.index >= 0) span.dataset.defIndex = String(def.index);
      return span;
    };

    const processHighlight = (block) => {
      const blockText = block.textContent;
      // Shadow DOM の中は文書のスタイル（::highlight）が届かないので span 方式にする
      const useHighlight = canHighlight && !(ext.hasShadowRoots && block.getRootNode && block.getRootNode() !== document);
      if (!blockText) {
        if (useHighlight) clearDefBlockMarks(block);
        return;
      }
      if (block._egov_defGen === currentGen && block._egov_defText === blockText) return;

      const hasDecl = declSites.has(block);
      const hasTerm = hasAnyTermInText(blockText, trieRoot, headBitmap);
      const isCellDef = (!hasDecl && !hasTerm) ? (termCellBlocks.has(block) || Boolean(cellDefOfBlock(block))) : false;
      if (!hasDecl && !hasTerm && !isCellDef) {
        if (useHighlight) clearDefBlockMarks(block);
        block._egov_defGen = currentGen;
        block._egov_defText = blockText;
        return;
      }

      const unit = locateUnitCached(block);
      const info = unit ? parseUnitIdCached(unit.id) : null;
      const ctx = { group: info ? info.group : null, articleId: info ? info.articleId : null };
      const blockOrder = blockOrderMap ? blockOrderMap.get(block) : undefined;
      const resolved = new Map();
      const defAt = (term) => {
        if (!resolved.has(term)) resolved.set(term, resolveDefAt(term, ctx, block, blockOrderMap, blockOrder));
        return resolved.get(term);
      };

      // 前後の字を見るため、ブロック全体の文字列の中での各テキストノードの位置を控える
      const nodes = collectTextNodes(block);
      const full = nodes.length === 1 ? nodes[0].node.nodeValue : nodes.map(n => n.node.nodeValue).join('');

      // この中で宣言している箇所。抽出のあとで本文が書き換わって位置がずれていたら使わない
      const sites = [];
      if (hasDecl) {
        (declSites.get(block) || []).forEach(site => {
          if (full.slice(site.start, site.end).replace(/[\s　]+/g, '') === site.def.term) {
            sites.push(site);
            return;
          }
          const forms = [site.def.term];
          if (ext.convertLawTextToHorizontal) forms.push(ext.convertLawTextToHorizontal(site.def.term));
          for (const form of forms) {
            const at = full.indexOf(`「${form}」`);
            if (at >= 0) {
              sites.push({ start: at + 1, end: at + 1 + form.length, def: site.def });
              break;
            }
          }
        });
        if (sites.length > 1) {
          sites.sort((a, b) => a.start - b.start);
        }
      }

      // ブロック全体の文字列の上で、塗る範囲を先に決める。語がテキストノードをまたぐことがある
      // （e-Gov は「第一号被保険者」の「第一号」を号への参照リンクにするので、<a>第１号</a>被保険者 になる）
      const singleNode = nodes.length === 1;
      const charNode = singleNode ? null : new Int32Array(full.length);
      if (!singleNode) {
        for (let k = 0; k < nodes.length; k++) {
          const n = nodes[k];
          charNode.fill(k, n.start, n.start + n.node.nodeValue.length);
        }
      }
      const usable = (k) => !nodes[k].skip && !nodes[k].cellDef;

      /** @type {{start: number, end: number, def: Object, kind: 'word'|'decl', term: string}[]} */
      const ranges = [];
      let i = 0;
      const fullLen = full.length;
      let nextSiteIdx = 0;
      while (i < fullLen) {
        if (sites.length > 0) {
          while (nextSiteIdx < sites.length && sites[nextSiteIdx].end <= i) nextSiteIdx++;
          const site = nextSiteIdx < sites.length ? sites[nextSiteIdx] : null;
          if (site && i >= site.start && i < site.end) {
            const kSite = singleNode ? 0 : charNode[i];
            if (usable(kSite)) {
              ranges.push({ start: i, end: site.end, def: site.def, kind: 'decl', term: site.def.term });
              i = site.end;
              continue;
            }
          }
        }
        const c0 = full.charCodeAt(i);
        if (headBitmap[c0] === 0) { i++; continue; }
        const k0 = singleNode ? 0 : charNode[i];
        if (!usable(k0)) { i++; continue; }

        let node = getTrieChild(trieRoot, c0);
        if (!node) { i++; continue; }

        matchedTermsBuf.length = 0;
        if (node.term !== null) matchedTermsBuf.push(node.term);
        for (let j = i + 1; j < fullLen; j++) {
          node = getTrieChild(node, full.charCodeAt(j));
          if (!node) break;
          if (node.term !== null) matchedTermsBuf.push(node.term);
        }

        let matched = null;
        // Trie は短い語から順に積まれるため、末尾（長い語）から順に試して最長一致を優先する
        for (let c = matchedTermsBuf.length - 1; c >= 0; c--) {
          const term = matchedTermsBuf[c];
          const end = i + term.length;
          let ok = true;
          let inLink = false;
          if (singleNode) {
            inLink = nodes[0].inLink;
          } else {
            for (let j = i; j < end; j++) {
              const k = charNode[j];
              if (!usable(k)) { ok = false; break; }
              if (nodes[k].inLink) inLink = true;
            }
          }
          if (!ok) continue;
          // 宣言の括弧の中（「建築物」とは）は語そのものなので塗らない
          if (full[i - 1] === '「' && full[end] === '」') continue;
          // 「法第二条」の「法」はリンクになっており、参照条文のポップアップが受け持つ
          if (inLink && LAW_KIND_TERM_RE.test(term)) continue;
          if (!isDefUseAllowed(full, i, end)) continue;
          const def = defAt(term);
          if (!def) continue;
          if (def.after === block && i < (def.afterOffset || 0)) continue;
          matched = { start: i, end, def, kind: 'word', term };
          break;
        }
        if (matched) {
          ranges.push(matched);
          i = matched.end;
        } else {
          i++;
        }
      }

      if (useHighlight) {
        const entries = [];
        const marksByNode = new Map();
        const addMark = (node, mark) => {
          let list = marksByNode.get(node);
          if (!list) marksByNode.set(node, list = []);
          list.push(mark);
        };
        const makeRange = (node, a, b) => new StaticRange({ startContainer: node, startOffset: a, endContainer: node, endOffset: b });
        let rr = 0;
        nodes.forEach(({ node, start: nodeStart, skip, cellDef, inLink }) => {
          if (skip) return;
          const text = node.nodeValue;
          if (!text) return;
          const nodeEnd = nodeStart + text.length;

          // 2 列の定義の 1 列目：語そのものに定義している箇所の印を付ける
          if (cellDef) {
            const m = text.match(/^([\s　]*)([\s\S]*?)([\s　]*)$/);
            if (!m || !m[2]) return;
            const a = m[1].length;
            const b = a + m[2].length;
            entries.push(['egov-def-decl', makeRange(node, a, b)]);
            addMark(node, { a, b, kind: 'decl', defIndex: cellDef.index });
            return;
          }

          while (rr < ranges.length && ranges[rr].end <= nodeStart) rr++;
          for (let q = rr; q < ranges.length && ranges[q].start < nodeEnd; q++) {
            const range = ranges[q];
            const a = Math.max(range.start, nodeStart) - nodeStart;
            const b = Math.min(range.end, nodeEnd) - nodeStart;
            if (b <= a) continue;
            if (range.kind === 'decl') {
              entries.push(['egov-def-decl', makeRange(node, a, b)]);
              addMark(node, { a, b, kind: 'decl', defIndex: range.def.index });
              continue;
            }
            // ノードをまたいだ語（一部がリンクの中）は、リンクの色に引っ張られず 1 語に見えるようにする
            const joined = range.start < nodeStart || range.end > nodeEnd;
            if (!range.occ) {
              // 語は定義の側の形で持つ（横書き変換の前後どちらの形で本文に出ていても、同じ定義を指す）
              range.occ = { word: range.def.term || range.term, defIndex: range.def.index, pieces: [] };
              highlightedCount++;
            }
            range.occ.pieces.push({ node, a, b });
            entries.push([(!joined && inLink) ? 'egov-def-word-link' : 'egov-def-word', makeRange(node, a, b)]);
            addMark(node, { a, b, kind: 'word', joined, inLink, occ: range.occ });
          }
        });
        setDefBlockMarks(block, entries, marksByNode);
        block._egov_defGen = currentGen;
        block._egov_defText = blockText;
        return;
      }

      let saved = false;
      const ensureSaved = () => {
        if (!saved && ext.saveOriginalHTML) {
          ext.saveOriginalHTML(block);
          saved = true;
        }
      };

      let r = 0;
      nodes.forEach(({ node, start: nodeStart, skip, cellDef }) => {
        if (skip || !node.parentNode) return;
        const text = node.nodeValue;
        if (!text) return;
        const nodeEnd = nodeStart + text.length;

        // 2 列の定義の 1 列目：語そのものに定義している箇所の印を付ける
        if (cellDef) {
          const m = text.match(/^([\s　]*)([\s\S]*?)([\s　]*)$/);
          if (!m || !m[2]) return;
          const frag = ext.createDetachedFragment();
          if (m[1]) frag.appendChild(document.createTextNode(m[1]));
          frag.appendChild(makeDeclSpan(m[2], cellDef));
          if (m[3]) frag.appendChild(document.createTextNode(m[3]));
          ensureSaved();
          node.parentNode.replaceChild(frag, node);
          return;
        }

        while (r < ranges.length && ranges[r].end <= nodeStart) r++;
        let frag = null;
        let last = 0;
        for (let q = r; q < ranges.length && ranges[q].start < nodeEnd; q++) {
          const range = ranges[q];
          const a = Math.max(range.start, nodeStart) - nodeStart;
          const b = Math.min(range.end, nodeEnd) - nodeStart;
          if (b <= a) continue;
          if (!frag) frag = ext.createDetachedFragment();
          if (a > last) frag.appendChild(document.createTextNode(text.substring(last, a)));
          const piece = text.substring(a, b);
          if (range.kind === 'decl') {
            frag.appendChild(makeDeclSpan(piece, range.def));
          } else {
            const span = document.createElement('span');
            // ノードをまたいだ語（一部がリンクの中）は、リンクの色に引っ張られず 1 語に見えるようにする
            span.className = (range.start < nodeStart || range.end > nodeEnd)
              ? 'egov-definition-word egov-definition-word--joined'
              : 'egov-definition-word';
            span.textContent = piece;
            // 語は定義の側の形で持つ（横書き変換の前後どちらの形で本文に出ていても、同じ定義を指す）
            span.dataset.word = range.def.term || range.term;
            if (range.def.index >= 0) span.dataset.defIndex = String(range.def.index);
            // キーボードのみの利用者も Tab で辿って定義を読めるようにする（ノードをまたいだ語は頭の 1 つだけ）
            if (range.start >= nodeStart) {
              span.tabIndex = 0;
              highlightedCount++;
            }
            frag.appendChild(span);
          }
          last = b;
        }
        if (frag) {
          ensureSaved();
          if (last < text.length) frag.appendChild(document.createTextNode(text.substring(last)));
          node.parentNode.replaceChild(frag, node);
        }
      });

      block._egov_defGen = currentGen;
      block._egov_defText = blockText;
    };

    // ブロックの中身が変わったときの引き直し（Highlight 方式）には、最新の処理を使う
    if (canHighlight && (!targetContainer || !currentDefBlockProcessor)) {
      currentDefBlockProcessor = processHighlight;
    }

    if (targetContainer) {
      blocks.forEach(processHighlight);
      setupDefinitionTooltipEvents();
    } else {
      // ポップアップは印を付けた語から順に使えるよう、全文を終える前に用意しておく
      // （地方税法などでは全文に印を付け終わるまで数秒かかる）
      setupDefinitionTooltipEvents();
      ext.runTaskInChunks('definitionHighlight', blocks, processHighlight, 100, (state) => {
        if (state.cancelled) return;
        ext.log('highlighting complete. Highlighted occurrences (async):', highlightedCount);
        setupDefinitionTooltipEvents();
      }, { viewportFirst: true });
    }
  };

  /**
   * 定義語ハイライトを無効化する。
   * 進行中タスクの停止・ツールチップの非表示・バッジのリセットのみを行い、
   * DOM の巻き戻しは content.js が3機能ぶんをまとめて1回だけ実行する。
   */
  ext.disableDefinitionHighlighting = function() {
    definitionGeneration++;
    defHighlightGen++;
    ext.cancelTask('definitionHighlight');
    ext.cancelTask('definitionExtract');
    ext.definitionExtractionCompleted = false;
    ext.definitionExtractionPromise = null;
    ext.extractedLawId = '';
    ext.extractedLawKey = '';
    ext.extractedBlockCount = 0;
    if (ext.definitionTooltip) {
      ext.definitionTooltip.hide(true);
    }
    restoredDefinitionCache = null;
    // Highlight 方式の印と、マウス位置から引くための対応表を外す
    defLayer.clear();
    defNodeMarks = new WeakMap();
    defBlockMarkedNodes = new WeakMap();
    currentDefBlockProcessor = null;
    resetDefinitionPointerState();
  };

  /**
   * 下線から、それが指す定義を引く
   * @param {HTMLElement} target
   * @returns {Object|null}
   */
  function defForAnchor(target) {
    return defForWord(target.dataset.word, target.dataset.defIndex);
  }

  /**
   * 語と定義の番号から、それが指す定義を引く
   * @param {string} word
   * @param {string|number|undefined} index
   * @returns {Object|null}
   */
  function defForWord(word, index) {
    if (index !== undefined && index !== null && index !== '' && Number(index) >= 0) {
      const def = ext.definitionList[Number(index)];
      if (def && def.term === word) return def;
    }
    return ext.definitionMap.get(word) || null;
  }

  /**
   * 定義している箇所（宣言のある項・号）。本文から外れていれば null。
   * 文（p.sentence）ではなく項・号を返す。2 列の号の 2 列目の文は行の途中から始まり、
   * そこを上端に置くと号の頭（1 列目）が画面の外に出る
   * @param {Object} def
   * @returns {Element|null}
   */
  function placeOfDefinition(def) {
    if (def.element && def.element.isConnected) return def.element;
    if (def.block && def.block.isConnected) return def.block;
    return null;
  }

  /**
   * 定義している箇所へ移動する（定義語ポップアップの「定義へ」）。
   * 項・号の頭を枠の上端に置き、光らせるのは定義している語だけにする
   * @param {number} index - ext.definitionList の添字
   */
  ext.jumpToDefinition = function(index) {
    const def = ext.definitionList[index];
    if (!def) return;
    const place = placeOfDefinition(def);
    if (!place) return;
    if (ext.definitionTooltip) ext.definitionTooltip.hide(true);
    const mark = place.querySelector(`.egov-definition-decl[data-def-index="${index}"]`);
    const declRanges = mark ? [] : declRangesIn(place, index);
    ext.fastSmoothScroll(place, { flashTarget: mark || (declRanges.length ? flashTargetForRanges(declRanges) : place) });
  };

  /**
   * 要素の中にある、定義している箇所の印（Highlight 方式）の範囲
   * @param {Element} place
   * @param {number} index
   * @returns {StaticRange[]}
   */
  function declRangesIn(place, index) {
    const out = [];
    if (typeof document.createTreeWalker !== 'function' || typeof StaticRange !== 'function') return out;
    const walker = document.createTreeWalker(place, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const marks = defNodeMarks.get(walker.currentNode);
      if (!marks) continue;
      for (let i = 0; i < marks.length; i++) {
        const m = marks[i];
        if (m.kind === 'decl' && m.defIndex === index) {
          out.push(new StaticRange({ startContainer: walker.currentNode, startOffset: m.a, endContainer: walker.currentNode, endOffset: m.b }));
        }
      }
    }
    return out;
  }

  /**
   * ext.flashJumpTarget に渡す、範囲を光らせる仮の要素（classList の付け外しで Highlight を出し入れする）
   * @param {StaticRange[]} ranges
   * @returns {{classList: {add: Function, remove: Function}}}
   */
  function flashTargetForRanges(ranges) {
    const toggle = (on) => {
      if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight !== 'function') return;
      if (on) {
        const h = new Highlight(...ranges);
        try { h.priority = 1; } catch (e) {}
        CSS.highlights.set('egov-def-flash', h);
      } else {
        CSS.highlights.delete('egov-def-flash');
      }
    };
    return {
      classList: {
        add: (cls) => { if (cls === 'egov-ext-jump-target') toggle(true); },
        remove: (cls) => { if (cls === 'egov-ext-jump-target') toggle(false); }
      }
    };
  }

  /**
   * 親の法律の定義のポップアップ。定義文はこのページに無いので、保存した文から組み立てる。
   * 「定義へ」の代わりに、親の法律の該当箇所を別タブで開く「開く」を置く
   * @param {Object} def
   * @returns {DocumentFragment}
   */
  function buildParentDefinitionContent(def) {
    const horizontal = ext.settings.horizontal && ext.convertLawTextToHorizontal;
    const conv = (t) => horizontal ? ext.convertLawTextToHorizontal(t) : t;
    const frag = document.createDocumentFragment();

    const header = document.createElement('div');
    header.className = 'egov-ext-tip-header';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'egov-ext-tip-header-title';
    titleWrap.textContent = conv(`${def.parent.lawTitle}${def.source}`);
    header.appendChild(titleWrap);
    if (ext.createTipActionButton) {
      header.appendChild(ext.createTipActionButton({
        icon: 'open',
        label: '開く',
        title: `${def.parent.lawTitle}の該当箇所を別タブで開く`,
        url: def.parent.url
      }));
    }
    frag.appendChild(header);

    const scopeEl = document.createElement('div');
    scopeEl.className = 'egov-ext-tip-scope';
    scopeEl.textContent = `${def.parent.lawTitle}で定義された語`;
    frag.appendChild(scopeEl);

    const body = document.createElement('div');
    body.className = 'egov-ext-tip-body';
    const text = document.createElement('div');
    text.className = 'egov-ext-parent-def-text';
    text.textContent = def.parent.text;
    body.appendChild(text);
    frag.appendChild(body);
    if (horizontal && ext.applyHorizontalConversion) ext.applyHorizontalConversion(body);
    return frag;
  }

  /**
   * 定義語ホバー辞書のイベントを登録する。
   * ツールチップの生成・配置・表示制御は js/tooltip.js の共通基盤が担当し、
   * ここでは「定義語からポップアップの中身を作る」部分だけを受け持つ。
   */
  function setupDefinitionTooltipEvents() {
    if (!ext.settings.global || !ext.settings.definition) return;
    if (ext.definitionTooltip) return;

    ext.definitionTooltip = ext.createTooltip({ variant: 'definition' });

    ext.bindHoverTooltip({
      selector: '.egov-definition-word',
      tooltip: ext.definitionTooltip,
      isEnabled: () => !!(ext.settings.global && ext.settings.definition && (!ext.checkIfLawPage || ext.checkIfLawPage())),
      resolveContent: (target) => buildDefinitionTooltipContent(defForAnchor(target))
    });

    // Highlight 方式の印（要素が無い）は、マウス位置と選択から開く
    bindDefinitionPointerEvents();
  }

  /**
   * 定義語のポップアップの中身を作る
   * @param {Object|null} def
   * @returns {DocumentFragment|null}
   */
  function buildDefinitionTooltipContent(def) {
        if (def && def.parent) return buildParentDefinitionContent(def);
        if (!def || !def.element) return null;

        const frag = document.createDocumentFragment();

        let sourceText = def.source || '定義語';
        if (ext.settings.horizontal && ext.convertLawTextToHorizontal) {
          sourceText = ext.convertLawTextToHorizontal(sourceText);
        }

        const header = document.createElement('div');
        header.className = 'egov-ext-tip-header';
        const titleWrap = document.createElement('div');
        titleWrap.className = 'egov-ext-tip-header-title';
        titleWrap.textContent = sourceText;
        header.appendChild(titleWrap);

        // 定義している箇所へ移動するボタン（本文の中にあるときだけ）。
        // ツールチップは中身を複製して表示するので、クリックは utils.js の委譲ハンドラが data-def-index で受ける
        if (def.index >= 0 && placeOfDefinition(def) && ext.createTipActionButton && ext.fastSmoothScroll) {
          const jumpBtn = ext.createTipActionButton({
            icon: 'jump',
            label: '定義へ',
            title: '定義している箇所へ移動',
            onClick: () => ext.jumpToDefinition(def.index)
          });
          jumpBtn.dataset.defIndex = String(def.index);
          header.appendChild(jumpBtn);
        }
        frag.appendChild(header);

        // 範囲を限った定義は、どこで効く定義かを見出しの下に出す（法令全体に効くものは出さない）
        const scopeLabel = def.scope && def.scope.kind !== 'global' ? def.scope.label : '';
        if (scopeLabel) {
          const scopeEl = document.createElement('div');
          scopeEl.className = 'egov-ext-tip-scope';
          let text = `${scopeLabel}の中だけの定義`;
          if (ext.settings.horizontal && ext.convertLawTextToHorizontal) {
            text = ext.convertLawTextToHorizontal(text);
          }
          scopeEl.textContent = text;
          frag.appendChild(scopeEl);
        }

        const body = document.createElement('div');
        body.className = 'egov-ext-tip-body';

        const clone = def.element.cloneNode(true);
        // 本文の定義語の印（Highlight）は複製に写らないので、要素を取り除く前に span として写す
        ext.copyDefinitionMarksToClone(def.element, clone);
        // クローンから引用ボタンなどの自作UI要素および元本文とのID/name重複を除去
        clone.querySelectorAll('.egov-ext-citation-btn, [class*="citation-btn"], .egov-ext-backref-btn, .egov-ext-note-flag').forEach(btn => btn.remove());
        if (clone.removeAttribute) {
          clone.removeAttribute('id');
          clone.removeAttribute('name');
        }
        clone.querySelectorAll('[id], [name]').forEach(el => {
          el.removeAttribute('id');
          el.removeAttribute('name');
        });
        // 項の前置きで宣言された語は、その項の文だけを出す（新しい表示では号が項の中に入れ子で、
        // 残すと第二条の 35 号がまるごと出る）
        if (def.leadOnly) {
          clone.querySelectorAll('.item, .subitem, .Item, ._div_ItemSentence, [class*="_div_Subitem"]').forEach(el => el.remove());
        }
        // 共通成形関数で定義ポップアップDOMをインライン化・クリーンアップ
        ext.formatInlinePreview(clone);
        // 本文の括弧・接続詞の色（Highlight）は複製に写らないので、複製に付け直す
        if (ext.decorateClonedLawText) ext.decorateClonedLawText(clone);
        body.appendChild(clone);

        frag.appendChild(body);

        // 横書き設定が有効ならポップアップDOM全体（body）にも横書き変換を適用
        if (ext.settings.horizontal && ext.applyHorizontalConversion) {
          ext.applyHorizontalConversion(body);
        }

        return frag;
  }

  /**
   * いまマウスが乗っている定義語・選択している定義語（Highlight 方式）
   */
  let pointerOcc = null;
  let selectionOcc = null;
  let cursorElement = null;
  let pointerRaf = 0;
  let lastPointer = null;
  let selectionTimer = null;
  let pointerEventsBound = false;

  const definitionPopupEnabled = () => !!(ext.settings && ext.settings.global && ext.settings.definition &&
    ext.definitionTooltip && (!ext.checkIfLawPage || ext.checkIfLawPage()));

  /**
   * 定義語の上ではマウスカーソルを「？」にする（印が要素でないので、文字を含む要素に一時的にクラスを付ける）
   * @param {Object|null} occ
   */
  function setDefinitionCursor(occ) {
    const el = occ && occ.pieces.length ? occ.pieces[0].node.parentElement : null;
    if (el === cursorElement) return;
    if (cursorElement) cursorElement.classList.remove('egov-ext-def-cursor');
    cursorElement = el;
    if (el) el.classList.add('egov-ext-def-cursor');
  }

  function resetDefinitionPointerState() {
    pointerOcc = null;
    selectionOcc = null;
    setDefinitionCursor(null);
  }

  /**
   * 定義語のポップアップを、Highlight 方式の印に対して開く
   * @param {Object} occ
   * @param {boolean} immediate
   */
  function openDefinitionFor(occ, immediate) {
    const tooltip = ext.definitionTooltip;
    const anchor = anchorForOccurrence(occ);
    tooltip.cancelHide();
    if (tooltip.anchor === anchor || (!immediate && tooltip.pendingAnchor === anchor)) return;
    ext.attachTooltip(tooltip);
    const resolve = () => buildDefinitionTooltipContent(defForWord(occ.word, occ.defIndex));
    if (immediate) {
      const content = resolve();
      if (content) tooltip.show(anchor, content, true);
    } else {
      tooltip.show(anchor, resolve, false);
    }
  }

  function probeDefinitionAtPointer() {
    pointerRaf = 0;
    if (!lastPointer || !definitionPopupEnabled()) return;
    const { x, y, target } = lastPointer;
    // ポップアップの中へ動いたときは何もしない（ポップアップ自体が閉じる・閉じないを受け持つ）
    if (target && target.closest && target.closest('.egov-ext-tip')) return;
    const occ = definitionAtPoint(x, y);
    if (occ) {
      setDefinitionCursor(occ);
      openDefinitionFor(occ, false);
    } else {
      setDefinitionCursor(null);
      if (pointerOcc && ext.definitionTooltip.anchor === anchorForOccurrence(pointerOcc)) {
        ext.definitionTooltip.hide();
      } else if (pointerOcc && ext.definitionTooltip.pendingAnchor === anchorForOccurrence(pointerOcc)) {
        ext.definitionTooltip.hide(true);
      }
    }
    pointerOcc = occ;
  }

  function checkDefinitionSelection() {
    selectionTimer = null;
    if (!definitionPopupEnabled()) return;
    const sel = window.getSelection ? window.getSelection() : null;
    let occ = null;
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      const range = sel.getRangeAt(0);
      const host = range.commonAncestorContainer;
      const el = host && (host.nodeType === 1 ? host : host.parentElement);
      if (el && !(el.closest && el.closest('.egov-ext-tip'))) occ = definitionOfSelection(range);
    }
    if (occ) {
      selectionOcc = occ;
      openDefinitionFor(occ, true);
    } else if (selectionOcc) {
      if (ext.definitionTooltip.anchor === anchorForOccurrence(selectionOcc)) ext.definitionTooltip.hide(true);
      selectionOcc = null;
    }
  }

  /**
   * Highlight 方式の印に対して、マウス位置と選択からポップアップを開くイベントを登録する（1度だけ）
   */
  function bindDefinitionPointerEvents() {
    if (pointerEventsBound || typeof document === 'undefined') return;
    pointerEventsBound = true;
    document.addEventListener('mousemove', (e) => {
      if (!defLayer._active()) {
        if (pointerOcc) probeDefinitionAtPointer();
        return;
      }
      lastPointer = { x: e.clientX, y: e.clientY, target: e.target };
      if (!pointerRaf) {
        pointerRaf = (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 16))(probeDefinitionAtPointer);
      }
    }, { passive: true });
    document.addEventListener('mouseout', (e) => {
      // ウィンドウの外へ出た
      if (e.relatedTarget || !pointerOcc) return;
      setDefinitionCursor(null);
      if (ext.definitionTooltip && ext.definitionTooltip.anchor === anchorForOccurrence(pointerOcc)) ext.definitionTooltip.hide();
      pointerOcc = null;
    });
    // キーボードの代わり: 定義語を選択すると、その定義を出す（Shift+矢印でも、マウスでも）
    document.addEventListener('selectionchange', () => {
      if (!defLayer._active() && !selectionOcc) return;
      if (selectionTimer !== null) clearTimeout(selectionTimer);
      selectionTimer = setTimeout(checkDefinitionSelection, 200);
    });
  }

  // テスト用に内部関数をエクスポート
  if (typeof process !== 'undefined' && process.env && process.env.NODE_ENV === 'test') {
    ext._testDefinition = {
      getSourceClauseNumber,
      setupDefinitionTooltipEvents,
      declSpans,
      isDefinitionTerm,
      isDefUseAllowed,
      readDefScope,
      declScopePhrase,
      parseUnitId,
      locateUnit,
      resolveDefAt,
      numeralToNumber,
      numberToKanji,
      extractParentDefinitions,
      findParentLaws,
      buildParentDefinitionContent,
      isOrdinanceLawId,
      definitionAtPoint,
      definitionOfSelection,
      defNodeMarksOf: (node) => defNodeMarks.get(node) || null
    };
  }

})(window.egovExt);
