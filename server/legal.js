'use strict';
const rules = require('./rules');

const LPR = 0.031; // 示例年化利率，实际应按最新一年期 LPR 配置
const CN_DIGITS = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
const CN_UNITS = ['', '拾', '佰', '仟'];
const CN_BIG = ['', '万', '亿'];

function toChineseAmount(num) {
  let n = Math.round(Number(num) * 100);
  if (!isFinite(n) || n < 0) return String(num);
  const jiao = Math.floor(n / 10) % 10;
  const fen = n % 10;
  let yuan = Math.floor(n / 100);
  let s = '';
  if (yuan === 0) s = '零';
  else {
    let section = 0;
    while (yuan > 0) {
      const part = yuan % 10000;
      let partStr = '';
      let p = part, unit = 0, zero = false;
      while (p > 0) {
        const d = p % 10;
        if (d === 0) { if (partStr && !zero) { partStr = '零' + partStr; zero = true; } }
        else { partStr = CN_DIGITS[d] + CN_UNITS[unit] + partStr; zero = false; }
        p = Math.floor(p / 10); unit++;
      }
      if (partStr) s = partStr + CN_BIG[section] + s;
      yuan = Math.floor(yuan / 10000); section++;
    }
    s = s.replace(/零+/g, '零').replace(/零$/, '');
  }
  let res = s + '元';
  if (jiao === 0 && fen === 0) res += '整';
  else {
    if (jiao > 0) res += CN_DIGITS[jiao] + '角';
    else if (fen > 0) res += '零';
    if (fen > 0) res += CN_DIGITS[fen] + '分';
  }
  return res;
}
const fmtMoney = (n) => Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pad2 = (n) => String(n).padStart(2, '0');
const dateStr = (d = new Date()) => `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;

function parseAmountToken(num, unit) {
  const v = parseFloat(num);
  if (!isFinite(v)) return null;
  return unit === '万' ? Math.round(v * 10000 * 100) / 100 : v;
}
function completeAmounts({ total, paid, unpaid }) {
  if (total === '') total = null;
  if (paid === '') paid = null;
  if (unpaid === '') unpaid = null;
  if (paid == null && total != null && unpaid != null && total >= unpaid) paid = Math.round((total - unpaid) * 100) / 100;
  if (total == null && paid != null && unpaid != null) total = Math.round((paid + unpaid) * 100) / 100;
  if (unpaid == null && total != null && paid != null && total >= paid) unpaid = Math.round((total - paid) * 100) / 100;
  return { total: total ?? '', paid: paid ?? '', unpaid: unpaid ?? '' };
}

function parseAmounts(text, { labelled = false } = {}) {
  const t = String(text || '').normalize('NFKC').replace(/(?<=\d),(?=\d{3}(?!\d))/g, '').replace(/\d{4}[年./-]\d{1,2}[月./-]\d{1,2}日?/g, '');
  const UNIT = '(\\d+(?:\\.\\d+)?)\\s*(万|元|块)?';
  const find = (re) => {
    const m = t.match(re);
    return m ? parseAmountToken(m[1], m[2]) : null;
  };
  let total = find(new RegExp('(?:发票|合同|总金额|总额|标的额|货款总额|欠款总额|总价|价款)[^\\d]{0,8}' + UNIT));
  let paid = find(new RegExp('(?:已付|已支付|已还|已结|已付款|已偿还|付了|支付了)[^\\d]{0,6}' + UNIT));
  let unpaid = find(new RegExp('(?:尚欠|还欠|拖欠|欠款|未付|未还|剩余|尾款)[^\\d]{0,8}' + UNIT));
  if (labelled) {
    // 多个字段相邻时不跨过其他标签取值，也不把日期、合同编号或电话号码当作金额。
    const read = label => find(new RegExp('(?:' + label + ')(?:金额|款项|本金|货款|款)?\\s*[:为是共计约]*\\s*(?:人民币|¥)?\\s*' + UNIT));
    total = read('发票总额|合同总额|合同金额|总金额|总额|标的额|货款总额|总价|价款|应付总额|合同|发票');
    paid = read('已付|已支付|已还|已结|已付款|已偿还|付了|支付了');
    unpaid = read('尚欠|还欠|拖欠|欠款|未付|未还|剩余|尾款');
    return completeAmounts({ total, paid, unpaid });
  }
  if (total == null && paid == null && unpaid == null) {
    // fallback: first two amounts
    const all = [...t.matchAll(/(\d+(?:\.\d+)?)\s*(万|元)/g)].map((m) => parseAmountToken(m[1], m[2]));
    if (all.length >= 2) { total = all[0]; paid = all[1]; }
    else if (all.length === 1) total = all[0];
  }
  if (unpaid == null && total != null && paid != null) unpaid = Math.max(0, Math.round((total - paid) * 100) / 100);
  if (total == null && unpaid != null && paid != null) total = Math.round((unpaid + paid) * 100) / 100;
  if (total == null && unpaid != null) total = unpaid;
  if (paid == null) paid = 0;
  if (unpaid == null) unpaid = total != null ? total : 0;
  return { total: total || 0, paid: paid || 0, unpaid: unpaid || 0 };
}

function extractDebtor(text) {
  const t = String(text || '');
  let m = t.match(/(?:欠款方|债务人|对方公司|对方|被告|客户)(?:全称|名称)?[：:为是]?\s*([\u4e00-\u9fa5A-Za-z0-9（）()]{2,30}?(?:有限公司|有限责任公司|股份有限公司|公司|工作室|个体工商户|经营部))/);
  if (m) return m[1];
  m = t.match(/([\u4e00-\u9fa5A-Za-z0-9（）()]{2,30}?(?:有限公司|有限责任公司|股份有限公司))/);
  return m ? m[1] : '';
}
function validDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s;
}
function extractDueDate(text) {
  const dates = new Set();
  const source = String(text || '').normalize('NFKC');
  for (const m of source.matchAll(/(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})日?/g)) {
    const before = source.slice(Math.max(0, m.index - 24), m.index);
    if (/(?:签约|签署|签订|订立)(?:日期|时间|日)?[\s:为在于]*$/.test(before)) continue;
    const after = source.slice(m.index + m[0].length, m.index + m[0].length + 14);
    if (!/(?:付款|支付|还款|结清|应付|到期|清偿)(?:的)?(?:截止|时间|期限|日期|日|到期|款项)*[\s:为在于至前]*$/.test(before) &&
        !/^\s*(?:之前|前|当天|到期|应于|应当|应)?\s*(?:付款|支付|还款|结清|清偿)/.test(after)) continue;
    const date = [m[1], pad2(m[2]), pad2(m[3])].join('-');
    if (validDate(date)) dates.add(date);
  }
  return dates.size === 1 ? [...dates][0] : '';
}

function detectIntent(text, files = []) {
  const t = String(text || '');
  const hasFile = files && files.length > 0;
  if (/合同审查|审查.{0,8}合同|审合同|合同风险|修订版|合同审核|帮我审|审查这份|审查下/.test(t) || (hasFile && /合同|协议/.test(t + files.map(f => f.name).join(' ')) && !/催款|律师函|立案|起诉/.test(t))) return 'contract';
  if (/律师函|催款函|法务函/.test(t)) return 'lawyer_letter';
  if (/立案|起诉状|起诉|诉讼材料|打官司|网上立案/.test(t)) return 'filing';
  if (/谈判|电话沟通|通话分析|催收电话|沟通策略|谈判策略/.test(t)) return 'negotiation';
  if (/催款|欠款|拖欠|追缴|货款|老赖|讨债|要账|欠钱|借款不还|逾期未付|不付货款|不付款/.test(t)) return 'collection';
  if (/劳动|裁员|补偿金|欠薪|工伤|试用期|竞业|N\+1|2N|仲裁申请书|加班费|年休假/.test(t)) return 'labor';
  if (/离婚|婚姻|抚养|继承|彩礼|财产分割/.test(t)) return 'family';
  return 'consult';
}

/* ---------------- 智能催款 ---------------- */
function causeText(f) {
  if (!f.debtCause || f.debtCause === '待补充') return '';
  return '欠款成因：' + (f.debtCause === '其他' ? f.debtCauseOther : f.debtCause);
}
function salutation(f) {
  return f.debtorType === '个人' ? '您' : f.debtorType === '企业·公司' ? '贵司' : '贵方';
}
function collectionFacts(text, files = [], overrides = {}) {
  const a = parseAmounts(text);
  const today = new Date();
  const facts = {
    collectionHistory: overrides.collectionHistory, debtCause: overrides.debtCause, debtCauseOther: overrides.debtCauseOther,
    debtorType: overrides.debtorType, paymentAgreement: overrides.paymentAgreement,
    creditor: overrides.creditor || '',
    debtor: overrides.debtor || extractDebtor(text) || '欠款方（待确认）',
    total: overrides.total != null ? Number(overrides.total) : a.total,
    paid: overrides.paid != null ? Number(overrides.paid) : a.paid,
    unpaid: 0,
    dueDate: overrides.dueDate || extractDueDate(text) || '',
    account: overrides.account || '',
    email: overrides.email || '',
    contractNo: overrides.contractNo || '',
    files: files.map((f) => f.name),
  };
  if (overrides.unpaid != null) {
    facts.unpaid = Number(overrides.unpaid);
    if (overrides.total != null && overrides.paid != null &&
        Math.round(facts.total * 100) - Math.round(facts.paid * 100) !== Math.round(facts.unpaid * 100)) {
      throw Error('R-005 尚欠金额与总额、已付不一致');
    }
  }
  else if (overrides.total != null && overrides.paid != null) facts.unpaid = Math.max(0, Math.round((facts.total - facts.paid) * 100) / 100);
  else facts.unpaid = a.unpaid;
  if (!facts.total) facts.total = Math.round((facts.unpaid + facts.paid) * 100) / 100;
  facts.overdueDays = 0;
  facts.interest = 0;
  if (facts.dueDate && facts.paymentAgreement !== '没有书面约定') {
    const due = new Date(facts.dueDate + 'T00:00:00');
    if (!isNaN(due.getTime()) && due < today) {
      facts.overdueDays = Math.floor((today - due) / 86400000);
      facts.interest = Math.round(facts.unpaid * LPR / 365 * facts.overdueDays * 100) / 100;
    }
  }
  return facts;
}

function collectionSummary(facts) {
  const lines = [];
  lines.push(`已从您提供的材料中提取并核算欠款事实：`);
  lines.push('');
  lines.push(`- 债权人：${facts.creditor || '待确认'}`);
  lines.push(`- 债务人：${facts.debtor}`);
  lines.push(`- 合同/发票总额：${fmtMoney(facts.total)} 元`);
  lines.push(`- 已付金额：${fmtMoney(facts.paid)} 元`);
  lines.push(`- 尚欠金额：**${fmtMoney(facts.unpaid)} 元**（${toChineseAmount(facts.unpaid)}）`);
  if (facts.dueDate) {
    lines.push(`- 约定付款日期：${facts.dueDate}${facts.overdueDays > 0 ? `，已逾期 ${facts.overdueDays} 天` : '（尚未到期）'}`);
    if (facts.overdueDays > 0) {
      lines.push(`- 逾期利息（示例按年化 ${(LPR * 100).toFixed(1)}% 计算）：约 ${fmtMoney(facts.interest)} 元`);
      if (facts.penalty != null) lines.push(`- 违约金（按日万分之五示例，合同约定优先）：约 ${fmtMoney(facts.penalty)} 元`);
      if (facts.totalDue != null) lines.push(`- **合计应付款项：${fmtMoney(facts.totalDue)} 元**（本金 + 利息 + 违约金）`);
    }
  } else {
    lines.push(`- 约定付款日期：待确认`);
  }
  if (facts.files && facts.files.length) lines.push(`- 已关联材料：${facts.files.join('、')}`);
  lines.push('');
  lines.push(`请核对下方信息卡片，确认无误后先准备首轮提醒，再按阶段确认后续操作。`);
  return lines.join('\n');
}

function genCollectionLetter(f, opts = {}) {
  return [
    `## 催 款 函`,
    ``,
    `${f.debtor}：`,
    `收件地址：${f.address || "________"}`,
    ``,
    `　　关于${salutation(f)}拖欠我方款项事宜，现函告如下：`,
    ``,
    `　　一、${causeText(f) ? causeText(f) + '。' : ''}${f.contractNo ? '合同编号：' + f.contractNo + '。' : ''}${salutation(f)}应向我方支付款项共计人民币 ${fmtMoney(f.total)} 元（${toChineseAmount(f.total)}）。截至本函发出之日，${salutation(f)}已支付人民币 ${fmtMoney(f.paid)} 元，尚欠人民币 ${fmtMoney(f.unpaid)} 元（${toChineseAmount(f.unpaid)}）未付。`,
    ``,
    f.dueDate ? `　　二、根据现有付款信息，${salutation(f)}应于 ${f.dueDate || '约定期限内'} 前付清全部款项。${f.overdueDays > 0 ? `截至目前，${salutation(f)}已逾期 ${f.overdueDays} 天，已构成违约。` : '请按期履行付款义务。'}` : '　　二、付款日期待确认。',
    ``,
    !f.dueDate || !f.overdueDays ? '　　三、请核对本金并支付至以下账户：' : `　　三、请${salutation(f)}于收到本函之日起 7 日内，将上述欠款及逾期利息（暂计至本函发出之日为人民币 ${fmtMoney(f.interest)} 元${f.penalty ? `，违约金暂计人民币 ${fmtMoney(f.penalty)} 元` : ''}，此后按全国银行间同业拆借中心公布的一年期贷款市场报价利率（LPR）计算至实际清偿之日止）支付至以下账户：`,
    ``,
    `　　户名：${f.creditor}`,
    `　　收款账户：${f.account || '________'}`,
    `　　备注：请注明 ${f.contractNo || ''}“款项”`,
    ``,
    `　　四、如${salutation(f)}逾期仍不履行付款义务，我方将依法采取包括但不限于委托律师发送律师函、申请财产保全、向人民法院提起诉讼、申请强制执行等法律措施，由此产生的诉讼费、保全费、律师费、差旅费等实现债权的费用将由${salutation(f)}承担。`,
    ``,
    `　　望${salutation(f)}审慎对待，及时履行付款义务，以免讼累。`,
    ``,
    `　　特此函告。`,
    ``,
    `此致`,
    `${f.creditor}（盖章）`,
    `年    月    日`,
    ``,
    `---`,
    `附：请按实际情况核对债权凭证、付款流水及沟通记录。`,
    ``,
    `（本函由 AI 辅助生成，发送前请由公司法务或合作律师核对事实、金额与主体信息。）`,
  ].join('\n');
}

function genLawyerLetter(f, opts = {}) {
  const firm = opts.firm || '律所待审核';
  const lawyer = opts.lawyer || '承办律师待审核';
  const license = opts.license || '待核验';
  return [
    `## 律 师 函`,
    ``,
    `编号：律函字〔${new Date().getFullYear()}〕第 ${String(Math.floor(Math.random() * 900) + 100)} 号`,
    ``,
    `${f.debtor}：`,
    `收件地址：${f.address || "________"}`,
    ``,
    `　　${firm}接受${f.creditor}（以下简称“委托人”）的委托，指派${lawyer}（执业证号：${license}）就${salutation(f)}拖欠委托人款项一事，根据《中华人民共和国民法典》《中华人民共和国民事诉讼法》及相关法律规定，特向${salutation(f)}致函如下：`,
    ``,
    `　　一、基本事实`,
    `　　${causeText(f) ? causeText(f) + '。' : ''}${f.contractNo ? '合同编号：' + f.contractNo + '。' : ''}根据委托人提供的材料，${salutation(f)}尚欠委托人人民币 ${fmtMoney(f.unpaid)} 元（${toChineseAmount(f.unpaid)}）。`,
    ``,
    `　　二、法律分析`,
    `　　请核对债权凭证、付款约定及履行记录。如对上述事实存在异议，请及时提供依据。`,
    ``,
    `　　三、函告事项`,
    !f.dueDate || !f.overdueDays ? `　　1. 请核对本金人民币 ${fmtMoney(f.unpaid)} 元，付款日期：${f.dueDate || '待确认'}。` : `　　1. 请${salutation(f)}于收到本函之日起 7 日内，向委托人支付所欠款项人民币 ${fmtMoney(f.unpaid)} 元及逾期付款利息（暂计人民币 ${fmtMoney(f.interest)} 元，此后按一年期 LPR 计算至实际清偿之日止）；`,
    `　　2. 付款账户：户名 ${f.creditor}，收款账户 ${f.account || '________'}；`,
    `　　3. 如${salutation(f)}逾期仍不履行，本所将根据委托人授权，依法向人民法院提起诉讼并申请财产保全，届时${salutation(f)}除应支付上述款项外，还需承担诉讼费、保全费、律师费、差旅费等全部实现债权的费用，并可能因未履行生效判决被纳入失信被执行人名单、限制高消费，对${salutation(f)}经营及信用造成不利影响。`,
    ``,
    `　　四、声明`,
    `　　本函不构成对委托人任何权利的放弃或限制。如${salutation(f)}对本函所述事实有异议，请于收到本函后 3 日内与本所联系并提供书面材料。`,
    ``,
    `　　特此函告。`,
    ``,
    `此致`,
    `${firm}（盖章）`,
    `经办律师：${lawyer}`,
    `联系电话：${opts.phone || '待核验'}`,
    `年    月    日`,
    ``,
    `（本律师函由 AI 辅助起草，须经合作律师事务所及执业律师审核、署名并加盖律所印章后发出。）`,
  ].join('\n');
}

function genComplaint(data) {
  const amount = Number(data.amount || 0);
  return [
    `## 民事起诉状`,
    ``,
    `原告：${data.plaintiff || '待填写'}，住所地：${data.plaintiffAddr || '待填写'}，统一社会信用代码/身份证号：${data.plaintiffId || '待填写'}，联系电话：${data.plaintiffPhone || '待填写'}。`,
    `法定代表人：${data.legalRep || '待填写'}，职务：${data.legalRepTitle || '执行董事'}。`,
    ``,
    `被告：${data.defendant || '待填写'}，住所地：${data.defendantAddr || '待填写'}，统一社会信用代码/身份证号：${data.defendantId || '待填写'}，联系电话：${data.defendantPhone || '待填写'}。`,
    `法定代表人：${data.defendantRep || '待填写'}，职务：${data.defendantRepTitle || '执行董事'}。`,
    ``,
    `案由：${data.cause || '买卖合同纠纷'}`,
    ``,
    `诉讼请求：`,
    `1. 判令被告向原告支付${data.claimSubject || '欠款'}人民币 ${fmtMoney(amount)} 元（${toChineseAmount(amount)}）；`,
    data.principalOnly || data.paymentAgreement === '没有书面约定' ? '2. 利息起算需另行确认，暂不主张具体逾期费用。' : data.dueDate ? `2. 判令被告向原告支付逾期付款利息（以 ${fmtMoney(amount)} 元为基数，自 ${data.dueDate || '应付款之日'} 起，按全国银行间同业拆借中心公布的一年期贷款市场报价利率（LPR）计算至实际清偿之日止，暂计至起诉之日为人民币 ${fmtMoney(data.interest || 0)} 元）；` : '2. 应付款日期待确认，暂不主张具体逾期费用。',
    `3. 判令被告承担本案诉讼费、保全费及原告为实现债权支出的律师费；`,
    `4. 本案诉讼费用由被告承担。`,
    ``,
    `事实与理由：`,
    `　　${data.facts || '原告与被告签订合同并已按约履行供货/服务义务，被告经原告多次催告仍未支付到期款项。为维护原告合法权益，特依据《中华人民共和国民法典》第五百零九条、第五百七十七条、第五百七十九条、第六百二十六条及《中华人民共和国民事诉讼法》第一百二十二条之规定，向贵院提起诉讼，恳请依法支持原告全部诉讼请求。'}`,
    ``,
    `此致`,
    `${data.court || '有管辖权的人民法院'}`,
    ``,
    `具状人：${data.plaintiff || '原告'}（盖章）`,
    `年    月    日`,
    ``,
    `附：`,
    `1. 本起诉状副本 ${data.copies || 1} 份；`,
    `2. 证据目录及证据材料 ${data.evidenceCount || 1} 组；`,
    `3. 原告主体资格证明、授权委托书、送达地址确认书。`,
  ].join('\n');
}

function genEvidenceList(data) {
  const items = data.evidenceItems || [
    ['购销合同', '证明双方买卖合同关系及付款期限、违约责任约定', '原件/复印件', '与本案债权债务成立直接相关'],
    ['增值税发票', '证明原告已履行开票义务及应收货款金额', '复印件', '与欠款金额直接相关'],
    ['送货单/签收单', '证明原告已按约交付货物并经被告签收', '原件', '与履行交付义务直接相关'],
    ['银行转账流水', '证明被告已付金额及尚欠金额', '复印件', '与欠款余额直接相关'],
    ['对账单/催收记录', '证明双方对账确认欠款及原告持续催告', '原件/电子数据', '与诉讼时效中断及催告事实相关'],
    ['通话录音及转写纪要', '证明原告通过电话催收、被告承认欠款或作出还款承诺', '电子数据（原始载体）', '与欠款事实及还款意愿相关'],
  ];
  const lines = [`## 证据目录`, ``, `| 序号 | 证据名称 | 证据来源 | 证明目的 | 关联性 | 页码 | 备注 |`, `| --- | --- | --- | --- | --- | --- | --- |`];
  items.forEach((it, i) => lines.push(`| ${i + 1} | ${it[0]} | 原告留存 | ${it[1]} | ${it[3] || '与本案争议事实相关'} | 第 ${i + 1} 页 | ${it[2] || '复印件'} |`));
  lines.push('', `提交人：${data.plaintiff || '原告'}`, `提交日期：${dateStr()}`);
  return lines.join('\n');
}

/* ---------------- 合同审查 · 圈选条款问答 ---------------- */
function contractClauseQA(clause, question, stance = '甲方') {
  const c = String(clause || '').trim();
  const q = String(question || '').trim() || '这一条款有什么风险，应该如何修改？';
  if (!c) return null;
  const hits = [];
  for (const r of CONTRACT_RULES) {
    try { if (r.test(c)) hits.push(r); } catch (_) {}
  }
  const lines = [];
  lines.push(`## 条款解读与修改建议`);
  lines.push('');
  lines.push(`- 审查立场：${stance}`);
  lines.push(`- 选中条款（约 ${c.length} 字）：${c.slice(0, 160)}${c.length > 160 ? '……' : ''}`);
  lines.push(`- 您的提问：${q}`);
  lines.push('');
  lines.push(`### 一、条款解读`);
  if (/付款|支付|价款|货款/.test(c)) lines.push(`该条款属于价款支付条款，直接决定付款节点、金额与前提条件，是合同履行争议的高发区。按${stance}立场，应确保付款期限明确、可计算，且与验收/开票等前提条件的先后顺序清晰。`);
  else if (/违约|赔偿|责任/.test(c)) lines.push(`该条款属于违约责任条款，决定一方违约时的救济方式与赔偿范围。应关注违约金比例是否合理、赔偿范围是否包含间接损失与维权费用（律师费、诉讼费）。`);
  else if (/解除|终止/.test(c)) lines.push(`该条款属于合同解除/终止条款，涉及解除条件、通知程序与结算安排。应避免对方享有过于宽泛的单方解除权。`);
  else if (/保密|知识产权|著作权|专利/.test(c)) lines.push(`该条款涉及保密或知识产权安排，应明确保密信息范围、期限、例外情形，以及成果归属、许可范围与侵权责任。`);
  else if (/争议|管辖|仲裁|法院/.test(c)) lines.push(`该条款属于争议解决条款，决定管辖机构与适用法律。应确保诉讼/仲裁二选一且约定明确，尽量约定己方所在地法院。`);
  else lines.push(`该条款为一般性约定。结合提问“${q}”，建议从义务主体、履行标准、期限、违约后果四个要素核对是否明确、可执行，并确认与合同其他条款不存在冲突。`);
  lines.push('');
  lines.push(`### 二、风险识别`);
  if (!hits.length) {
    lines.push(`未命中内置的典型风险规则，但请人工复核以下要点：主体表述是否准确、金额/比例是否明确、期限是否可计算、是否存在“尽快/另行协商”等模糊表述、是否与违约责任及争议解决条款衔接。`);
  } else {
    hits.forEach((r, i) => {
      lines.push(`${i + 1}. 【${r.level}风险】${r.issue}`);
      lines.push(`   - 修改建议：${r.suggest}`);
      lines.push(`   - 参考依据：${r.law}`);
    });
  }
  lines.push('');
  lines.push(`### 三、针对提问的回答`);
  if (/改|怎么改|建议|优化|修订/.test(q)) {
    lines.push(`建议按以下思路改写：① 明确义务主体与触发条件；② 量化期限、金额或比例；③ 约定违约后的救济与费用承担；④ 保留书面通知与确认程序。可参考上方风险清单中的建议条款，并同步更新《修订版合同》。`);
  } else if (/有效|效力|合法/.test(q)) {
    lines.push(`条款效力需结合是否违反法律、行政法规的效力性强制性规定，是否存在欺诈、胁迫、重大误解、显失公平等情形综合判断；建议核对签署主体授权与签章真实性。`);
  } else if (/责任|后果|违约/.test(q)) {
    lines.push(`如一方违反该条款，另一方可依据《民法典》第五百七十七条要求继续履行、采取补救措施或赔偿损失；约定违约金的，依第五百八十五条处理（过分高于损失的可请求适当减少）。`);
  } else {
    lines.push(`就该条款与您的提问，核心结论是：先确认条款义务是否明确可执行、是否与${stance}立场匹配，再按上方风险项逐条修订；如涉及重大金额或复杂交易结构，建议由合作律师结合完整合同复核。`);
  }
  lines.push('');
  lines.push(`> 本回答由 AI 辅助生成，仅供参考，不构成正式法律意见。`);
  return lines.join('\n');
}

function genArbitration(data) {
  const claims = [];
  if (Number(data.unpaidSalary) > 0) claims.push(`请求裁决被申请人支付拖欠工资人民币 ${fmtMoney(data.unpaidSalary)} 元；`);
  if (Number(data.compensation) > 0) claims.push(`请求裁决被申请人支付${data.compType || '经济补偿金'}人民币 ${fmtMoney(data.compensation)} 元；`);
  if (Number(data.other) > 0) claims.push(`请求裁决被申请人支付未休年休假工资、加班费等共计人民币 ${fmtMoney(data.other)} 元；`);
  if (!claims.length) claims.push(`请求裁决被申请人支付${data.compType || '经济补偿金'}人民币 ${fmtMoney(data.compensation || 0)} 元；`);
  claims.push('本案仲裁费用由被申请人承担。');
  const applicantBits = [
    data.name || '待填写',
    data.gender ? `性别：${data.gender}` : '',
    data.idNo ? `身份证号：${data.idNo}` : '',
    data.address ? `住址：${data.address}` : '',
    data.phone ? `联系电话：${data.phone}` : '',
  ].filter(Boolean);
  return [
    `## 劳动仲裁申请书`,
    ``,
    `申请人：${applicantBits.join('，')}。`,
    `被申请人：${data.company || '待填写公司'}${data.companyAddr ? '，住所地：' + data.companyAddr : ''}${data.legalRep ? '，法定代表人：' + data.legalRep : ''}${data.companyPhone ? '，联系电话：' + data.companyPhone : ''}。`,
    ``,
    `仲裁请求：`,
    ...claims.map((c, i) => `${i + 1}. ${c}`),
    ``,
    `事实与理由：`,
    `　　申请人于 ${data.startDate || '待填写'} 入职被申请人处，担任 ${data.position || '待填写'} 岗位，月工资 ${fmtMoney(data.salary || 0)} 元。${data.reason || '被申请人无故拖欠工资/违法解除劳动合同，严重侵害申请人合法权益。'} 依据《中华人民共和国劳动合同法》第三十条、第四十七条、第八十七条及《中华人民共和国劳动争议调解仲裁法》第二条、第二十七条之规定，特向贵委申请仲裁，请依法裁决。`,
    ``,
    `此致`,
    `${data.arbitrationCommission || 'XX市劳动人事争议仲裁委员会'}`,
    ``,
    `申请人：${data.name || '申请人'}`,
    `年    月    日`,
    ``,
    `附：1. 仲裁申请书副本；2. 身份证复印件；3. 劳动合同、工资流水、考勤记录、解除通知等证据材料。`,
  ].join('\n');
}

/* ---------------- 合同审查 ---------------- */
const CONTRACT_RULES = [
  {
    key: 'payment', level: '中', issue: '付款期限约定不明确',
    test: (t) => /付款|支付/.test(t) && !/(\d+\s*个?工作?日内|\d+\s*日内|日前|每月\d+日|验收合格后\s*\d+)/.test(t),
    suggest: '建议明确付款节点与期限，例如“货物验收合格并收到合规发票后 10 个工作日内支付”。',
    law: '《民法典》第五百一十条、第五百一十一条',
  },
  {
    key: 'penalty_high', level: '高', issue: '违约金比例可能过高',
    test: (t) => { const m = t.match(/违约金[^。；\n]{0,20}?(\d+(?:\.\d+)?)\s*%/); return m && parseFloat(m[1]) > 30; },
    suggest: '建议将违约金调整至合同总额的 20% 以内或按实际损失约定，避免被认定过分高于损失而调减。',
    law: '《民法典》第五百八十五条',
  },
  {
    key: 'unilateral', level: '高', issue: '单方解除/变更条款权利义务不对等',
    test: (t) => /(甲方|乙方|本公司|卖方|买方)[^。；\n]{0,12}(有权)?(单方|随时|无条件)[^。；\n]{0,8}(解除|终止|变更)/.test(t),
    suggest: '建议将单方解除权改为双方对等约定，或限定为对方根本违约、逾期履行超过 15 日等具体情形，并设置书面通知与补救期。',
    law: '《民法典》第四百九十六条、第五百六十二条、第五百六十三条',
  },
  {
    key: 'auto_renew', level: '中', issue: '自动续约/自动展期条款',
    test: (t) => /自动续约|自动展期|自动顺延/.test(t),
    suggest: '建议明确续约需双方书面确认，或约定提前 30 日书面通知不续约的权利，避免被动续约。',
    law: '《民法典》第四百七十条',
  },
  {
    key: 'jurisdiction', level: '中', issue: '争议解决/管辖条款不明确或对己方不利',
    test: (t) => !/管辖|仲裁委员会|人民法院/.test(t) || /各自所在地|原告所在地|被告所在地/.test(t),
    suggest: '建议明确约定“因本合同发生的争议，提交甲方所在地有管辖权的人民法院诉讼解决”，并保持诉讼/仲裁二选一。',
    law: '《民事诉讼法》第三十五条',
  },
  {
    key: 'acceptance', level: '中', issue: '验收标准与期限缺失',
    test: (t) => /验收/.test(t) && !/验收标准|验收合格标准|验收期限|\d+\s*日内提出异议/.test(t),
    suggest: '建议增加验收标准、验收期限及逾期未提出异议视为验收合格的条款。',
    law: '《民法典》第六百二十一条、第六百二十三条',
  },
  {
    key: 'vague', level: '低', issue: '存在“尽快/另行协商”等模糊表述',
    test: (t) => /尽快|适时|另行协商|视情况/.test(t),
    suggest: '建议将模糊表述替换为明确期限或量化标准，减少履行争议。',
    law: '《民法典》第四百七十条',
  },
  {
    key: 'prepay', level: '高', issue: '预付款比例过高或全款预付',
    test: (t) => /(预付|一次性支付)[^。；\n]{0,12}(100%|全部|全额)/.test(t),
    suggest: '建议调整为分期付款（如预付 30%、验收合格后支付 60%、质保期满支付 10%），降低资金风险。',
    law: '《民法典》第五百零九条',
  },
  {
    key: 'ip', level: '低', issue: '知识产权归属未约定',
    test: (t) => /知识产权|著作权|专利|商标/.test(t) && !/归属|归.*所有/.test(t),
    suggest: '建议明确知识产权归属、许可使用范围及侵权责任承担。',
    law: '《民法典》第八百四十三条、第八百四十七条',
  },
  {
    key: 'confidential', level: '低', issue: '保密条款缺失或未约定保密期限',
    test: (t) => !/保密/.test(t) || (/保密/.test(t) && !/保密期限|\d+\s*年/.test(t)),
    suggest: '建议增加保密信息范围、保密期限（如合同终止后 3 年）及违约赔偿条款。',
    law: '《民法典》第五百零一条',
  },
];

function contractReview(text, stance = '甲方', focus = []) {
  const t = String(text || '');
  const risks = [];
  for (const r of CONTRACT_RULES) {
    if (r.test(t)) risks.push({ level: r.level, issue: r.issue, suggest: r.suggest, law: r.law });
  }
  // 针对审查重点补充提示
  const focusHints = {
    '付款风险': '核对付款节点、发票开具与付款前提条件，避免“先票后款”或付款期限过长。',
    '违约责任': '核对违约金、赔偿范围是否对等，是否包含间接损失与律师费承担。',
    '知识产权': '核对成果归属、许可范围、第三方侵权责任与维权主体。',
    '保密': '核对保密信息定义、期限、例外情形与违约救济。',
    '争议解决': '核对诉讼/仲裁机构、管辖地、适用法律是否明确且对己方有利。',
    '解除与终止': '核对解除条件、通知程序、结算与交接安排。',
  };
  for (const f of focus || []) {
    if (focusHints[f]) risks.push({ level: '提示', issue: `审查重点：${f}`, suggest: focusHints[f], law: '结合具体条款核对' });
  }
  if (!risks.length) risks.push({ level: '低', issue: '未发现明显高风险条款', suggest: '建议人工复核合同主体、金额、签章及附件一致性。', law: '—' });
  const score = Math.max(35, 100 - risks.reduce((s, r) => s + (r.level === '高' ? 18 : r.level === '中' ? 10 : r.level === '低' ? 5 : 2), 0));
  const lines = [];
  lines.push(`## 合同审查报告`);
  lines.push('');
  lines.push(`- 审查立场：${stance}`);
  lines.push(`- 审查重点：${(focus && focus.length ? focus.join('、') : '全面审查')}`);
  lines.push(`- 合同字数：约 ${t.length} 字`);
  lines.push(`- 风险评分：**${score} / 100**（分数越低风险越高）`);
  lines.push('');
  lines.push(`### 风险条款清单`);
  risks.forEach((r, i) => {
    lines.push(`${i + 1}. 【${r.level}风险】${r.issue}`);
    lines.push(`   - 修改建议：${r.suggest}`);
    lines.push(`   - 参考依据：${r.law}`);
  });
  lines.push('');
  lines.push(`### 修订版文本处理说明`);
  lines.push(`修订版 Word 已在原文基础上补充“修订说明”与“建议条款”，请下载后结合业务实际调整。`);
  return { risks, score, report: lines.join('\n'), revised: buildRevisedContract(t, risks) };
}
function buildRevisedContract(text, risks) {
  const lines = [text.trim(), '', '——— 以下为 AI 修订建议（供参考，正式签署前请人工复核）———', ''];
  risks.forEach((r, i) => {
    lines.push(`【修订 ${i + 1}｜${r.level}风险】${r.issue}`);
    lines.push(`建议条款：${r.suggest}`);
    lines.push('');
  });
  return lines.join('\n');
}

/* ---------------- 电话谈判 ---------------- */
function negotiationStrategy(d = {}) {
  const scenario = d.scenario || '货款催收';
  const amount = Number(d.amount || 0);
  const counterparty = d.counterparty || '对方负责人';
  return [
    `## 谈判策略与话术方案`,
    ``,
    `- 谈判场景：${scenario}`,
    `- 谈判对象：${counterparty}`,
    amount ? `- 涉及金额：${fmtMoney(amount)} 元` : `- 涉及金额：待确认`,
    `- 谈判目标：${d.goal || '在 7 日内取得明确还款承诺并形成书面确认'}`,
    ``,
    `### 一、谈判目标与底线`,
    `1. 理想目标：对方一次性支付全部欠款/达成双方可接受的方案；`,
    `2. 可接受目标：先支付不低于 30% 的款项，并就剩余款项签署书面还款计划；`,
    `3. 底线：不得口头无限期拖延；如对方拒绝任何书面承诺，转入律师函/诉讼程序。`,
    ``,
    `### 二、让步阶梯`,
    `- 第一层：要求 7 日内一次性付清；`,
    `- 第二层：可接受 3 日内先付 30%，余款 30 日内付清（可要求承担逾期利息）；`,
    `- 第三层：可接受分期 3 期，但须签署还款协议并提供担保/抵押或法定代表人连带责任保证。`,
    ``,
    `### 三、开场话术`,
    `“X 总您好，我是${d.self || '智数科技'}的负责人。今天联系您主要是关于双方合作的 ${amount ? fmtMoney(amount) + ' 元' : ''} 款项，我们这边对账和票据都已经核对清楚了，想和您确认一下具体的付款安排，避免影响后续合作和双方信用。”`,
    ``,
    `### 四、施压要点（依法依规，不得威胁、辱骂、骚扰）`,
    `- 陈述客观事实：合同编号、对账金额、逾期天数；`,
    `- 说明违约后果：逾期利息、诉讼费/保全费/律师费由违约方承担、可能影响企业信用及招投标；`,
    `- 给出明确期限与书面确认要求；`,
    `- 强调仍愿协商解决，避免情绪化对抗。`,
    ``,
    `### 五、常见异议应对`,
    `- “最近资金紧张”：理解困难，但需要明确可执行的还款时间表，今天先确认第一笔款项和日期；`,
    `- “货物有质量问题”：请对方提供书面证据与具体批次，质量问题可另行协商，但不能作为拒付全部货款的理由；`,
    `- “再等等/领导不在”：约定具体回电时间，并通过邮件/微信发送对账函与还款计划模板；`,
    `- “不认可金额”：逐项核对合同、发票、送货单与已付流水，必要时发送对账单要求书面确认。`,
    ``,
    `### 六、收尾与证据固定`,
    `- 通话开始告知“本次通话将录音，用于双方沟通记录”；`,
    `- 通话结束后 24 小时内发送书面纪要/还款计划，请对方回复确认；`,
    `- 保存录音、转写文本、邮件与聊天记录，纳入证据链。`,
    ``,
    `（本方案由 AI 辅助生成，仅供谈判参考；外呼与沟通须遵守通信管理、个人信息保护等法律法规，禁止骚扰、威胁、恐吓。）`,
  ].join('\n');
}

function analyzeTranscript(text) {
  const t = String(text || '');
  const replies = t.split(/\r?\n/).map(line =>
    line.match(/^\s*(?:【[^】]+】|\[[^\]]+\])?\s*(?:对方|债务人|被叫)(?:（[^）]*）|\([^)]*\))?\s*[:：]\s*(.+)$/)?.[1]
  ).filter(Boolean);
  const other = replies.join('\n');
  const negative = /没钱|不还|拒绝|不同意|不接受|不承诺|起诉吧|不认可|无法|不能|不保证|不愿/.test(other);
  const dispute = /质量|退货|金额不对|没收到货|有异议/.test(other.replace(/没有异议/g, ''));
  const commitments = replies.filter(line =>
    !/[？?]|如果|考虑|争取|尽量|可能|再说|再商量|汇报|看情况|不确定|收到|建议|要求|你们|贵司|贵方|未承诺|没有承诺|未同意|并非|不打算|不确认|不代表/.test(line) &&
    /(?:^|[，,。；;：:\s])(?:我方|我司|我们|我|本公司)?(?:明确)?(?:同意|承诺|保证|确认|答应|一定会|将于|会在|会|愿意)(?!协商|商量).{0,32}(?:还款|付清|偿还|支付|结清|先付|归还|还清|还给|付(?:款|钱)|还(?:钱|\d))(?!方案|计划|建议|请求|意向|事宜)/.test(line));
  const positive = !negative && !dispute && commitments.length > 0;
  const agreed = positive ? commitments.join('\n').normalize('NFKC') : '';
  const amountMatches = [...agreed.matchAll(/(¥\s*)?(\d+(?:,\d{3})*(?:\.\d+)?)\s*(万元?|亿元?|元)?/g)]
    .filter(m => m[1] || m[3])
    .map(m => ({ text: m[0], value: Number(rules.yuan(m[2], m[3] || '元')), index: m.index }));
  const dateMatches = [...agreed.matchAll(/(\d{4})[年./-](\d{1,2})[月./-](\d{1,2})日?/g)]
    .map(m => [m[1], pad2(m[2]), pad2(m[3])].join('-')).filter(validDate);
  const consensus = { explicit: positive, commitments: positive ? commitments : [],
    amounts: amountMatches.map(m => m.value), dates: dateMatches,
    firstPay: amountMatches.find(m => /(?:首期|首笔|先付|先支付)[^，。；]{0,10}$/.test(agreed.slice(0, m.index)))?.value,
    firstPercent: agreed.match(/(?:首期|首笔|先付|先支付)[^，。；\d]{0,10}(\d+(?:\.\d+)?)\s*%/)?.[1] };
  const promises = [];
  if (dateMatches.length) promises.push(`对方提及时间：${[...new Set(dateMatches)].join('、')}`);
  if (amountMatches.length) promises.push(`对方提及金额：${[...new Set(amountMatches.map(a => a.text))].join('、')}`);
  if (positive) promises.push('对方已明确承诺还款，请另行核对具体金额与日期。');
  if (negative) promises.push('对方存在明显拒绝或对抗表述，建议尽快升级律师函/诉讼并固定证据。');
  if (dispute) promises.push('对方提出质量/对账异议，建议核对合同与验收记录，必要时另行协商或鉴定。');
  if (!promises.length) promises.push('未识别到明确承诺或金额日期，建议人工复核录音并补充沟通。');
  const minutes = [
    `## 通话纪要`,
    ``,
    `- 通话时间：${dateStr()}`,
    `- 通话类型：催收/谈判沟通`,
    `- 转写字数：约 ${t.length} 字`,
    ``,
    `### 一、沟通摘要`,
    other ? `对方主要表述：${other.slice(0, 200)}` : '未提供有效转写内容。',
    ``,
    `### 二、关键要点`,
    ...promises.map((p, i) => `${i + 1}. ${p}`),
    ``,
    `### 三、情绪与风险标签`,
    `- 对方态度：${negative ? '对抗/拒绝' : positive ? '可协商' : '不明确'}`,
    `- 争议焦点：${dispute ? '质量/对账/金额异议' : '暂未提出明确异议'}`,
    `- 风险等级：${negative ? '高' : dispute ? '中' : '低'}`,
    ``,
    `### 四、下一步建议`,
    !positive && !negative ? '请补充核对事实，尚无明确还款承诺。' : negative ? '1. 立即整理证据并发送律师函；2. 评估财产保全与诉讼；3. 保留录音及转写原文。' : '1. 24 小时内发送书面纪要/还款计划；2. 到期前跟进并留存记录；3. 如逾期未付，升级律师函。',
    ``,
    `（本纪要由 AI 转写分析生成，请人工校对后使用。）`,
  ].join('\n');
  return { minutes, points: promises, positive, negative, dispute, consensus };
}

/* ---------------- 法律咨询兜底 ---------------- */
const LEGAL_TOPICS = [
  {
    re: /欠款|货款|借钱|借贷|不还|催款/,
    title: '欠款追缴与民间借贷',
    conclusion: '对方拖欠款项的，可以先书面催告并固定证据；协商不成的，可依法提起诉讼并视情况申请财产保全。',
    laws: ['《民法典》第五百零九条（全面履行）', '《民法典》第五百七十七条（违约责任）', '《民法典》第六百七十五条、第六百七十六条（借款返还与逾期利息）', '《民事诉讼法》第一百二十二条（起诉条件）'],
    steps: ['整理合同、发票、转账记录、聊天记录、催收记录等证据；', '核对欠款金额、付款期限与逾期利息计算方式；', '发送书面催款函并保留送达凭证；', '诉讼时效届满前（一般为三年）向有管辖权的法院起诉，必要时申请财产保全；', '判决生效后对方仍不履行的，申请强制执行并查询财产线索。'],
    risk: '注意三年诉讼时效，催告、对账、对方承诺还款等可导致时效中断；证据不足时先补证再起诉。',
  },
  {
    re: /劳动|裁员|欠薪|工资|补偿|试用期|工伤|竞业|辞退/,
    title: '劳动争议',
    conclusion: '劳动争议一般需先申请劳动仲裁；涉及违法解除的，可主张继续履行或 2N 赔偿金。',
    laws: ['《劳动合同法》第三十条（足额支付劳动报酬）', '《劳动合同法》第四十七条（经济补偿）', '《劳动合同法》第八十七条（违法解除赔偿金）', '《劳动争议调解仲裁法》第二十七条（仲裁时效一年）'],
    steps: ['收集劳动合同、工资流水、考勤记录、解除通知、工作沟通记录；', '核算经济补偿（N）、代通知金（N+1）或违法解除赔偿金（2N）；', '向用人单位所在地或劳动合同履行地劳动人事争议仲裁委员会申请仲裁；', '对仲裁裁决不服的，可在收到裁决书之日起 15 日内向法院起诉。'],
    risk: '仲裁时效一般为一年，自知道或应当知道权利被侵害之日起计算；注意保留书面解除通知与工资标准证据。',
  },
  {
    re: /合同|审查|违约|协议/,
    title: '合同审查与违约责任',
    conclusion: '合同审查应重点关注主体资格、付款与验收、违约责任、解除条件、知识产权、保密与争议解决条款。',
    laws: ['《民法典》第四百七十条（合同主要条款）', '《民法典》第五百七十七条（违约责任）', '《民法典》第五百八十五条（违约金）', '《民法典》第五百六十三条（法定解除）'],
    steps: ['核对签约主体与授权文件；', '明确标的、价款、付款节点、交付与验收标准；', '设置对等的违约责任与解除条件；', '约定明确的管辖法院或仲裁机构；', '留存签署页、附件与履行凭证。'],
    risk: '避免“尽快付款”“另行协商”等模糊表述，避免过高违约金与不对等单方解除权。',
  },
  {
    re: /离婚|婚姻|抚养|彩礼|继承|财产分割/,
    title: '婚姻家事',
    conclusion: '离婚可通过协议离婚或诉讼离婚解决；涉及财产分割、子女抚养的，应提前梳理共同财产与债务证据。',
    laws: ['《民法典》第一千零七十六条（协议离婚）', '《民法典》第一千零七十九条（诉讼离婚）', '《民法典》第一千零八十四条（子女抚养）', '《民法典》第一千零六十二条（夫妻共同财产）'],
    steps: ['梳理结婚证、房产、车辆、存款、股权等财产线索；', '协商子女抚养权、抚养费与探望安排；', '协议离婚的，签订书面离婚协议并共同申请离婚登记（30 日冷静期）；', '协商不成的，向被告住所地法院提起离婚诉讼。'],
    risk: '注意隐匿、转移财产的风险，必要时申请财产保全；涉及家庭暴力的，及时报警并申请人身安全保护令。',
  },
  {
    re: /租房|房东|押金|租赁/,
    title: '房屋租赁纠纷',
    conclusion: '房东无权擅自进入已出租房屋或扣留押金，承租人可要求继续履行、返还押金并赔偿损失。',
    laws: ['《民法典》第七百零三条（租赁合同）', '《民法典》第七百零八条（出租人交付义务）', '《民法典》第七百一十四条（承租人保管义务）', '《民法典》第七百三十三条（租赁期限届满返还）'],
    steps: ['固定租赁合同、付款记录、房屋现状照片与沟通记录；', '书面要求房东停止侵权、返还押金并说明扣款依据；', '协商不成的，向房屋所在地法院起诉或申请调解。'],
    risk: '退租时做好交接拍照与水电结清记录，避免押金争议。',
  },
  {
    re: /交通事故|车祸|赔偿/,
    title: '交通事故赔偿',
    conclusion: '先由交警部门认定责任，赔偿顺序一般为交强险、商业三者险、侵权人；赔偿项目包括医疗费、误工费、护理费、残疾赔偿金等。',
    laws: ['《民法典》第一千一百七十九条（人身损害赔偿）', '《民法典》第一千二百一十三条（机动车交通事故赔偿顺序）', '《道路交通安全法》第七十六条'],
    steps: ['报警并取得事故责任认定书；', '保留医疗票据、诊断证明、误工证明、护理与交通票据；', '与保险公司、侵权人协商，协商不成向法院起诉；', '构成伤残的，在治疗终结后申请伤残鉴定。'],
    risk: '注意诉讼时效与鉴定时机，切勿私下签署显失公平的一次性赔偿协议。',
  },
  {
    re: /消费|退款|退货|商家|维权/,
    title: '消费维权',
    conclusion: '经营者提供的商品或服务不符合约定的，消费者可要求退货、退款、换货或赔偿；欺诈经营可主张退一赔三。',
    laws: ['《消费者权益保护法》第二十四条（退货换货）', '《消费者权益保护法》第五十五条（欺诈赔偿）', '《民法典》第五百七十七条（违约责任）'],
    steps: ['保留订单、支付记录、商品宣传页面、聊天记录与商品照片；', '先与商家协商，必要时向平台投诉；', '拨打 12315 或通过全国 12315 平台投诉举报；', '仍不能解决的，向法院起诉。'],
    risk: '注意七日无理由退货的适用范围与商品完好要求；宣传页面及时截图保存。',
  },
];
function consultAnswer(text, files = []) {
  const t = String(text || '');
  const topic = LEGAL_TOPICS.find((x) => x.re.test(t)) || {
    title: '综合法律咨询',
    conclusion: '建议先明确事实、主体、时间线与诉求，再结合证据情况选择协商、投诉、调解、仲裁或诉讼路径。',
    laws: ['《民法典》第一条（立法目的）', '《民事诉讼法》第一百二十二条（起诉条件）'],
    steps: ['梳理事件经过、关键时间节点与涉及主体；', '收集合同、付款、沟通记录等证据；', '评估协商、投诉、仲裁、诉讼的可行性与成本；', '必要时咨询专业律师或申请法律援助。'],
    risk: '本回答由 AI 生成，仅供参考，不构成正式法律意见；涉及重大权益请咨询执业律师。',
  };
  // 内置释义仅对应下列条文。不能把未检索过的判例写成已核验的裁判。
  const civilCode = 'https://www.samr.gov.cn/zw/zfxxgk/fdzdgknr/bgt/art/2023/art_60fb3863b7364b759123a42d1df568ca.html';
  const provision = [
    [/民法典.{0,8}(?:第五百七十七条|577条)|什么是违约责任/, '第五百七十七条', '合同义务没有履行或履行与约定不符时，违约方可能需要继续履行、补救或赔偿损失。'],
    [/民法典.{0,8}(?:第五百八十五条|585条)|什么是违约金|违约金是什么/, '第五百八十五条', '违约金是当事人约定在违约时支付的款项。适用时还要核对具体条款、违约情况和损失。'],
    [/民法典.{0,8}(?:第五百零九条|509条)|什么是欠款催告|催告是什么/, '第五百零九条', '合同双方应按约履行义务。欠款催告是债权人向欠款人明确提出履行付款义务的要求。'],
  ].find(([re]) => re.test(t));
  if (provision) return ['**结论** ' + provision[2], '**依据** [《民法典》' + provision[1] + '](' + civilCode + ')',
    '**适用提示** 需结合约定、履行期限和证据判断。', '**下一步建议** 对照条文核查合同与履行记录。'].join('\\n\\n');
  const cases = /类案|判例|案例/.test(t);
  const lines = [
    '**结论** ' + (cases ? '当前未检索到经核实的具体裁判，以下为类案比对方向。' : '') + topic.conclusion,
    '**依据** ' + topic.laws.join('、'),
    '**适用提示** ' + (cases ? '应逐项比对法律关系、证据、裁判时间和争点。' : '') + topic.risk,
    '**下一步建议** ' + topic.steps.join(''),
  ];
  if (files.length) lines.push('关联材料 ' + files.map(f => f.name).join('、'));
  return lines.join('\n');
}

/* ---------------- 劳动计算 ---------------- */
function laborCalc(salary, years, mode = 'N') {
  const s = Number(salary) || 0;
  const y = Number(years) || 0;
  // 经济补偿：每满一年支付一个月；六个月以上不满一年按一年；不满六个月支付半个月
  const n = y >= 1 ? Math.floor(y) + (y - Math.floor(y) >= 0.5 ? 1 : 0) : (y > 0 ? 0.5 : 0);
  const cap = Math.min(s, 3 * 30000); // 示例封顶：当地社平工资 3 倍按 30000 估算
  const base = mode === '2N' ? s : cap;
  let mult = n;
  if (mode === 'N+1') mult = n + 1;
  if (mode === '2N') mult = n * 2;
  const amount = Math.round(base * mult * 100) / 100;
  return { n, mult, amount, base };
}

module.exports = {
  LPR, causeText, salutation, toChineseAmount, fmtMoney, dateStr, validDate, completeAmounts, parseAmounts, extractDebtor, extractDueDate,
  detectIntent, collectionFacts, collectionSummary, genCollectionLetter, genLawyerLetter,
  genComplaint, genEvidenceList, genArbitration, contractReview, contractClauseQA, negotiationStrategy,
  analyzeTranscript, consultAnswer, laborCalc, LEGAL_TOPICS,
};
