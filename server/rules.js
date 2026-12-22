'use strict';

// docs/rules.md 的运行时配置。scope 保留业务范围，agents 用于选择提示词，* 表示通用。
const RULES = [
  {
    id: 'R-001', name: '材料前置校验', agents: ['filing', 'lawyer-letter', 'review'],
    scope: 'filing、lawyer-letter、review', trigger: '进入正式立案或正式发送前',
    constraint: '必须先通过材料完整性、文书校验、管辖和代理人校验，任一未通过不得进入正式提交',
    violation: '拦截提交，返回缺项清单，状态停留在待材料/待文书', decision: '确定性代码（清单校验）',
  },
  {
    id: 'R-002', name: '高风险动作人工确认', agents: ['collection', 'negotiation', 'lawyer-letter', 'filing'],
    scope: '全部对外动作（collection、negotiation、lawyer-letter、filing）', trigger: '发送催款函/律师函、盖章、线上立案提交、支付、账号注销',
    constraint: '必须由用户或授权人员确认后才执行，不得默认静默执行；首次上线阶段保留人工最终确认',
    violation: '动作停在待确认状态，只生成草稿/预览', decision: '确定性代码（确认状态机）',
  },
  {
    id: 'R-003', name: '结果不确定禁止重提', agents: ['filing', 'collection'],
    scope: 'filing、collection（发送类动作）', trigger: '超时、断网、平台异常导致提交结果不确定',
    constraint: '必须先查询目标侧状态（法院/邮件/支付）再决定是否重试；禁止盲目重复提交',
    violation: '暂停自动化，转人工接管，记录截图与日志', decision: '确定性代码（幂等键 + 状态查询）',
  },
  {
    id: 'R-004', name: '幂等键控制', agents: ['collection', 'lawyer-letter', 'filing'],
    scope: '支付、发送、立案提交、签章', trigger: '每次对外执行动作',
    constraint: '每个动作带业务幂等键，同一键重复请求只执行一次',
    violation: '拒绝重复执行，返回首次执行结果', decision: '确定性代码',
  },
  {
    id: 'R-005', name: '关键事实可追溯', agents: ['*'],
    scope: '全部生成类 Agent、review', trigger: '输出包含金额、日期、主体、案号、法条',
    constraint: '关键事实必须来自已确认业务数据或权威检索；无法核验时明确标注不确定性，不得编造；金额/日期等数字字段模型不得改动规则引擎的计算结果',
    violation: 'review 拦截，要求标注或转人工复核', decision: '确定性代码（字段比对）+ 模型补充校验',
  },
  {
    id: 'R-006', name: '人工确认优先', agents: ['*'],
    scope: '全部', trigger: 'AI 识别结果与人工已确认数据冲突',
    constraint: '人工已确认的案号、法院、金额、裁判/执行状态优先级高于低置信 AI 识别结果',
    violation: '以人工数据为准，AI 结果只作提示', decision: '确定性代码（数据优先级）',
  },
  {
    id: 'R-007', name: '低置信转人工', agents: ['collection', 'filing', 'contract', 'review'],
    scope: '要素抽取、反馈识别、风险判断（collection、filing、contract、review）', trigger: '置信度低于阈值（阈值按场景配置）',
    constraint: '低置信结果进入人工复核队列，不得直接驱动正式提交或对外发送',
    violation: '标记待复核，阻断后续自动动作', decision: '确定性代码（置信度阈值）',
  },
  {
    id: 'R-008', name: '大额标的人工复核（建议默认值，待甲方确认）', agents: ['collection', 'filing', 'negotiation'],
    scope: 'collection、filing、negotiation', trigger: '标的额 ≥ 50 万元',
    constraint: '生成结果必须带人工复核标记，推理档模型可升级使用',
    violation: '未复核前只出草稿', decision: '确定性代码',
  },
  {
    id: 'R-009', name: '辩论—校验机制', agents: ['lawyer-letter', 'filing', 'contract', 'consult'],
    scope: 'lawyer-letter、filing（起诉状）、contract、consult（诉讼策略）', trigger: '高价值或高风险输出',
    constraint: 'Generator 生成 → Critic 批判 → Verifier 依据规则与检索证据校验；关键事实字段与已确认数据不一致时不得定稿',
    violation: '修订一轮；仍不一致则标注不确定性并转人工', decision: '模型（批判/校验）+ 确定性代码（字段比对）',
  },
  {
    id: 'R-010', name: '谈判双重校验', agents: ['negotiation-info', 'negotiation'],
    scope: 'negotiation-info、negotiation', trigger: '谈判档案生成与外呼前',
    constraint: '谈判对象称呼不得为占位称呼；联系电话须通过格式与有效性校验；底线金额来自已确认数据',
    violation: '拦截外呼，返回待补信息清单', decision: '确定性代码（格式/占位词表）',
  },
  {
    id: 'R-011', name: '律师函合规', agents: ['lawyer-letter'],
    scope: 'lawyer-letter', trigger: '律师函生成与发送',
    constraint: '须由合作律所/执业律师审核署名并盖章，展示署名主体、执业证号与律所信息；禁止冒充律师或伪造公章；未审核前只作草稿并标注',
    violation: '禁止进入盖章/发送步骤', decision: '确定性代码（审核状态）+ 人工',
  },
  {
    id: 'R-012', name: 'AI 内容标识与免责声明', agents: ['*'],
    scope: '全部输出（对话、文书、报告、分享页、导出文件）', trigger: '每次 AI 生成输出',
    constraint: '添加显式标识与隐式元数据标识；附免责声明「内容由 AI 生成，仅供参考，不构成正式法律意见；重要事项请咨询专业律师」',
    violation: 'review 拦截，补齐后才可定稿', decision: '确定性代码（模板注入 + 缺失检测）',
  },
  {
    id: 'R-013', name: '个人信息最小化', agents: ['*'],
    scope: '全部对外发送/分享/导出；模型调用上下文', trigger: '对外发送、分享、导出、调用模型',
    constraint: '默认脱敏手机号、身份证号、银行账号；发送给模型的数据按最小必要原则裁剪与脱敏；律师/专家查看敏感信息需授权',
    violation: '拦截未脱敏输出', decision: '确定性代码（脱敏规则）',
  },
  {
    id: 'R-014', name: '外呼合规（二期）', agents: ['negotiation'],
    scope: 'negotiation（电话执行）', trigger: 'AI/人工外呼',
    constraint: '允许时段内呼叫、控制频次、明确告知录音、支持拒接与人工接管',
    violation: '拦截违规时段/超频呼叫', decision: '确定性代码',
  },
  {
    id: 'R-015', name: '审计与留痕', agents: ['*'],
    scope: '全部', trigger: '登录、支付、发送、盖章、提交、人工接管、权限变更、数据导出',
    constraint: '高风险操作全量审计，不可篡改；记录操作者、时间、对象、结果',
    violation: '审计写入失败时阻断该操作', decision: '确定性代码',
  },
  {
    id: 'R-016', name: '时效高优先级', agents: ['router'],
    scope: '任务调度（router/任务队列）', trigger: '临近时效、补正、缴费、开庭等关键期限',
    constraint: '关键期限任务优先级高于一般批量任务',
    violation: '调度层重排', decision: '确定性代码',
  },
  {
    id: 'R-017', name: '时效预警分级', agents: ['filing'],
    scope: '案件/任务期限管理（LS-029/LS-030 落地时）', trigger: '存在明确截止日期',
    constraint: '按 30/15/7/3/1 天多级预警；补正/缴费/开庭至少提前 3 天及 1 天提醒；无明确截止日期时模型不得自行推断法律截止日期，进入人工确认队列',
    violation: '预警只在完成任务、人工确认无需处理或案件终止后关闭，并保留原因', decision: '确定性代码（日期计算）',
  },
  {
    id: 'R-018', name: '模型服务降级', agents: ['*'],
    scope: '全部模型调用', trigger: '模型超时、报错、配额不足',
    constraint: '自动切换备用模型（小档→主档备用或同档备用供应商）；全部不可用时回退规则/模板引擎并提示稍后重试，保留用户输入与草稿',
    violation: '记录 llm_logs，trace 标明回退', decision: '确定性代码',
  },
  {
    id: 'R-019', name: '识别失败不阻断', agents: ['collection', 'filing', 'contract'],
    scope: 'OCR/ASR（证据与材料接入）', trigger: '识别失败',
    constraint: '保留原文件，允许重新识别或人工录入，不阻断后续流程',
    violation: '标记待人工录入，流程继续', decision: '确定性代码',
  },
  {
    id: 'R-020', name: '回款一致性与对账', agents: ['collection', 'filing'],
    scope: '回款/支付相关', trigger: '司法回款入账、支付回调延迟',
    constraint: '法诉模块不得直接篡改核心回款流水，必须与核心流水对账；支付以轮询订单状态 + 后台对账补偿，避免重复扣款或权益重复发放',
    violation: '对账差异进入人工处理', decision: '确定性代码',
  },
  {
    id: 'R-021', name: '任务持久化', agents: ['*'],
    scope: '全部长任务', trigger: '用户断网或关闭页面',
    constraint: '服务端继续完成任务并持久化结果，用户重新进入后可查看',
    violation: '任务状态可恢复，不得丢失已生成草稿', decision: '确定性代码',
  },
];

const aliases = { negocollect: 'negotiation-info', letter: 'lawyer-letter', lawyer_letter: 'lawyer-letter' };
function promptFor(agent) {
  const id = aliases[agent] || agent;
  const lines = RULES.filter(r => r.agents.includes('*') || r.agents.includes(id))
    .map(r => r.id + '（' + (r.id === 'R-008' ? '引擎标记大额时' : r.trigger) + '）：' + r.constraint);
  return ['适用规则（硬约束）', ...lines].join('\n');
}

const DISCLAIMER = RULES.find(r => r.id === 'R-012').constraint.match(/「(.+)」/)[1];
const MANUAL_DRAFT = '【草稿 · 待人工复核】';
const HIGH_RISK = new Set([
  'collection_send', 'collection_dispatch', 'collection_call', 'negotiation_call',
  'doc_seal', 'filing_submit', 'pay', 'account_cancel',
]);
function confirmationIssue(kind, confirmed) {
  if (HIGH_RISK.has(kind) && confirmed !== true) {
    return 'R-002 待人工确认，仅保留草稿或预览，未执行操作。';
  }
  return '';
}

function acceptsRoute(confidence) {
  return Number.isFinite(confidence) && confidence >= 0.6 && confidence <= 1;
}

function needsReview(amount) {
  return Number(String(amount ?? 0).replace(/[,，]/g, '')) >= 500000;
}

function checkAction(kind, confirmed, context) {
  const manualReview = !context.expertApproved && (context.manualReview === true || needsReview(context.amount));
  const stops = [];
  if (kind === 'negotiation_strategy' || kind === 'negotiation_call') {
    stops.push(...negotiationIssues(context));
  }
  const confirmation = confirmationIssue(kind, confirmed);
  if (confirmation) stops.push(confirmation);
  const notice = manualReview ? 'R-008 标的额 ≥ 50 万元，待人工复核，仅可生成草稿' : '';
  if (notice && HIGH_RISK.has(kind)) stops.push(notice);
  if (context.unmaskedDocument) stops.push('R-013 文书存在未脱敏的个人信息，请先脱敏再发送');
  return { stops, manualReview, notice };
}

const PLACEHOLDERS = /^(?:对方(?:负责人|联系人|当事人|代表|公司|经理|老板)?|相关负责人|负责人|联系人|债务人|当事人|客户|未知|不详|待定|待确认|待补充|未填写|待填写|未提供|暂无|无|测试|先生|女士|[x某*]+|匿名|null|undefined)$/i;
function negotiationIssues(data = {}) {
  return Object.values(negotiationFieldIssues(data));
}
function negotiationFieldIssues(data = {}, contact = 'counterpartyName') {
  const name = String(data.counterpartyName ?? data.counterparty ?? '').normalize('NFKC').replace(/\s/g, '');
  const phone = String(data.phone ?? '').trim();
  const issues = {};
  if (/经办人|待填写|待核实/.test(name) || !/\p{L}/u.test(name) || PLACEHOLDERS.test(name) || /^(对方负责人|对方联系人)|某某|某$|^某(?:先生|女士)|[xX*]{2,}/.test(name)) {
    issues[contact] = 'R-010 请补充联系人真实姓名，不能使用占位称呼';
  }
  if (!/^(?:1[3-9]\d{9}|0[1-9]\d{1,2}-?\d{7,8})$/.test(phone) || /^(\d)\1+$/.test(phone)) {
    issues.phone = 'R-010 请填写有效的 11 位手机号或带区号座机号';
  }
  return issues;
}

// 先匹配身份证和银行卡，避免手机号片段被优先替换。保留最后四位供核对。
const SENSITIVE = /(?<!\d)(?:[1-9](?:[ -]?\d){16}[ -]?[\dXx]|(?:\d[ -]?){15,18}\d|[1-9]\d{5}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}|(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4})(?!\d)/g;
function mask(text) {
  const original = String(text ?? '');
  const digits = original.replace(/[０-９]/g, digit => digit.normalize('NFKC'));
  let offset = 0;
  let result = '';
  for (const match of digits.matchAll(SENSITIVE)) {
    result += original.slice(offset, match.index) + '****' + match[0].replace(/[ -]/g, '').slice(-4);
    offset = match.index + match[0].length;
  }
  return result + original.slice(offset);
}
function maskPayload(value) {
  if (typeof value === 'number' && mask(value) !== String(value)) return mask(value);
  if (typeof value === 'string') return mask(value);
  if (Array.isArray(value)) return value.map(maskPayload);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, maskPayload(v)]));
  }
  return value;
}

function disclosureIssues(text) {
  const issues = [];
  if (!/由\s*AI\s*(?:辅助)?生成/i.test(text)) issues.push('R-012 缺少 AI 生成标识');
  if (!text.includes('仅供参考，不构成正式法律意见') || !/重要事项.{0,10}咨询专业律师/.test(text)) {
    issues.push('R-012 缺少完整免责声明');
  }
  return issues;
}
function stripHiddenMarks(text) {
  return String(text ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[\[【]\s*AI\s*生成内容标识\s*[\]】]/g, '')
    .replace(/[\[【]?隐式元数据[^\n\]]*\]?[】]?/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
function safeText(text) {
  const clean = mask(stripHiddenMarks(text));
  return disclosureIssues(clean).length ? clean.trimEnd() + '\n\n> ' + DISCLAIMER + '。' : clean;
}

// 统一为十进制字符串，避免浮点舍入、千分符或子串匹配掩盖差异。
function yuan(value, unit) {
  const sign = value.startsWith('-') ? '-' : '';
  const [whole, part = ''] = value.replace(/[,+-]/g, '').split('.');
  const shift = unit.startsWith('亿') ? 8 : unit.startsWith('万') ? 4 : 0;
  const digits = whole + part.padEnd(shift, '0');
  const point = whole.length + shift;
  const fraction = digits.slice(point).replace(/0+$/, '');
  return sign + digits.slice(0, point).replace(/^0+(?=\d)/, '') + (fraction ? '.' + fraction : '');
}

const FIELDS = [
  ['总额', /(?:总(?:金)?额|总价)$/],
  ['已付', /(?:已付(?:款|金额)?|已支付|已偿还)$/],
  ['本金', /(?:尚欠(?:金额|本金)?|本金|未付(?:金额)?|欠款(?:金额)?)$/],
  ['利息', /(?:利息|罚息)(?:金额)?$/], ['违约金', /(?:违约金|滞纳金)(?:金额)?$/], ['减免', /减免(?:金额)?$/], ['合计', /合计(?:应付(?:款项)?)?$/],
  ['到期', /(?:约定付款日期?|到期日期?|截止日期?)$/], ['签订', /(?:签订日期?|签约日期?)$/],
];
function facts(text) {
  const input = String(text ?? '').normalize('NFKC').replace(/[*_`]/g, '').replace(/[|｜]/g, ' ');
  const values = new Set();
  const fields = new Map();
  function record(match, value) {
    values.add(value);
    const prefix = input.slice(Math.max(0, match.index - 48), match.index)
      .replace(/(?:\([^()]*\))?[\s:为约是人民币￥¥]*$/, '').trimEnd().split(/[,;。\n、]/).pop();
    const field = FIELDS.find(([, re]) => re.test(prefix))?.[0];
    if (field) {
      if (!fields.has(field)) fields.set(field, new Set());
      fields.get(field).add(value);
    }
  }
  if (/付款日期?\s*[:：]?\s*❓?\s*(?:尚)?待确认/.test(input)) {
    fields.set('到期', new Set(['日期:待确认']));
  }
  for (const m of input.matchAll(/(?<!\d)(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})日?(?!\d)/g)) {
    record(m, '日期:' + [m[1], +m[2], +m[3]].join('-'));
  }
  for (const m of input.matchAll(/(?<![\d年])(\d{1,2})月(\d{1,2})[日号]/g)) {
    record(m, '日期:' + [+m[1], +m[2]].join('-'));
  }
  if (/(?:付款日|到期日)期?\s*[:：]?\s*(?:今天|明天|后天|下周|本周|下月)/.test(input)) {
    values.add('日期:推测日期');
  }
  // 只消费数值和单位，保留数值前的字段名用于检查“本金/已付”等对调。
  for (const m of input.matchAll(/(?<![\d.])([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(?:\s*(亿元?|万元?|元|块钱?))?/g)) {
    if (!m[2] && /^\s*%/.test(input.slice(m.index + m[0].length))) continue;
    const label = input.slice(Math.max(0, m.index - 16), m.index);
    if (!m[2] && !/(?:人民币|¥|金额|本金|利息|罚息|违约金|滞纳金|减免|总额|已付|尚欠|合计|标的额)[:\s为约]*$/.test(label)) continue;
    record(m, '金额:' + yuan(m[1], m[2] || ''));
  }
  return { values, fields };
}

// 复核只接收可比对的值和字段映射，不转交原始问题、附件或整段规则文案。
function reviewFacts(baseText, source = '') {
  const base = facts(baseText);
  return {
    required: [...base.values],
    fields: Object.fromEntries([...base.fields].map(([key, values]) => [key, [...values]])),
    allowed: [...facts(source).values],
  };
}

function factDiff(draft, baseText, source = '') {
  const base = typeof baseText === 'string' ? reviewFacts(baseText, source) : baseText;
  const actual = facts(draft);
  const allowed = new Set([...base.required, ...base.allowed]);
  const diffs = [];
  const compared = new Set();
  function compare(field, expected, found) {
    const values = [...found];
    if (values.length === expected.length && expected.every(v => found.has(v))) return;
    for (const v of [...expected, ...values]) compared.add(v);
    diffs.push({ rule: 'R-005', field, expected: expected.join('、') || '未提供，禁止新增', actual: values.join('、') || '缺失' });
  }
  for (const [field, expected] of Object.entries(base.fields)) {
    compare(field, expected, actual.fields.get(field) || new Set());
  }
  // 衍生费用必须有同名计算结果，不能借用本金等其他字段的合法值。
  for (const field of ['利息', '违约金', '减免']) {
    if (!base.fields[field] && actual.fields.has(field)) compare(field, [], actual.fields.get(field));
  }
  for (const v of base.required) {
    if (!actual.values.has(v) && !compared.has(v)) compare(v.split(':')[0], [v], new Set());
  }
  for (const v of actual.values) {
    if (!allowed.has(v) && !compared.has(v)) compare('新增' + v.split(':')[0], [], new Set([v]));
  }
  return diffs;
}

function factsMatch(draft, baseText, source = '') {
  return factDiff(draft, baseText, source).length === 0;
}

function reviewText(draft, baseText, source) {
  const issues = disclosureIssues(draft);
  if (mask(draft) !== draft) issues.push('R-013 存在未脱敏的个人信息');
  for (const diff of factDiff(draft, baseText, source)) {
    issues.push(diff.rule + ' ' + diff.field + '：引擎=' + diff.expected + '，模型=' + diff.actual);
  }
  return issues;
}

module.exports = {
  yuan, RULES, DISCLAIMER, MANUAL_DRAFT, promptFor, confirmationIssue, checkAction, acceptsRoute, needsReview, negotiationIssues, negotiationFieldIssues,
  mask, maskPayload, disclosureIssues, safeText, stripHiddenMarks, reviewFacts, factDiff, factsMatch, reviewText,
};
