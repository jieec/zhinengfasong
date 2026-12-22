'use strict';
const assert = require('node:assert/strict');
const rules = require('./rules');
const playbook = require('./playbook');
const createAgents = require('./agents');

const tests = [];
const test = (name, run) => tests.push({ name, run });
const user = { id: 'test' };
const request = { user, conv: { id: 'conv' }, content: '催款 13812345678' };
const base = '本金 500,000.00 元，已付 200 元，约定付款日期：2026-12-07';
const disclosed = text => text + '\n' + rules.DISCLAIMER;
const hasTrace = (out, id) => out.trace.some(step => step.agent === 'review' && step.detail.includes(id));

// 无网络、无数据库。只有通过前置校验的动作才能调用执行器。
function runtime(overrides = {}) {
  return createAgents({
    db: { exec() {}, prepare: () => ({ all: () => [], run() {} }) },
    uid: () => 'id', now: () => 'time',
    legal: { detectIntent: () => 'collection' }, LLM: { enabled: () => false },
    buildCollectionResponse: () => ({ text: base, cards: [], manualReview: rules.needsReview(500000) }),
    actionContext: (kind, user, body) => body,
    actionMessage: (user, body, content, cards, meta) => ({ message: { content, meta } }),
    handleAction: () => { throw Error('不应执行动作'); },
    ...overrides,
  });
}

test('R-001~R-021 配置完整，专家按适用范围注入', () => {
  assert.equal(rules.RULES.length, 21);
  rules.RULES.forEach((r, i) => {
    assert.equal(r.id, 'R-' + String(i + 1).padStart(3, '0'));
    assert.ok(r.agents.length && r.constraint && r.decision && r.violation);
  });
  const agents = runtime();
  for (const agent of agents.list().filter(a => a.role === 'expert')) {
    assert.ok(agent.system.includes(rules.promptFor(agent.id)));
  }
  assert.match(agents.get('letter').system, /R-011/);
  assert.match(agents.get('negocollect').system, /R-010/);
  assert.doesNotMatch(agents.get('labor').system, /R-010/);
});

test('R-005 金额变更、字段互换、缺失、新增金额均拦截', () => {
  for (const draft of [
    base.replace('500,000.00', '1500000'), base.replace('500,000.00', '500000.01'),
    '本金 200 元，已付 50 万元，约定付款日期：2026-12-07',
    base.replace('已付 200 元，', ''), base + '，另付 1 元',
  ]) assert.ok(rules.reviewText(disclosed(draft), base).some(x => x.includes('R-005')), draft);
});
test('R-005 日期篡改、漏写、追加未核实日期均拦截', () => {
  for (const draft of [base.replace('12-07', '12-08'), base.split('约定')[0], base + '，2026年12月8日']) {
    assert.equal(rules.factsMatch(draft, base), false);
  }
});
test('R-005 等值万元、千分位、日期格式通过', () => {
  assert.ok(rules.factsMatch('本金50万元，已付200.00元，约定付款日期：2026年12月7日', base));
});
test('R-008 50 万边界与草稿标记', async () => {
  assert.equal(rules.needsReview(499999.99), false);
  assert.equal(rules.needsReview(500000), true);
  assert.equal(rules.needsReview('500,001'), true);
  const out = await runtime().runMessage(request);
  assert.ok(hasTrace(out, 'R-008') && out.manualReview && out.text.includes(rules.MANUAL_DRAFT));
});
test('R-008 大额专家生成升级推理档，保留人工复核', async () => {
  const tiers = [];
  const LLM = {
    enabled: () => true,
    complete: async () => null,
    completeFull: async (messages, options) => {
      if (tiers.length) {
        const { corrections } = JSON.parse(messages[1].content);
        assert.ok(corrections.some(d => d.rule === 'R-005' && d.field === '本金' && d.expected === '金额:500' && d.actual === '金额:999999'));
      }
      tiers.push(options.tier);
      return { content: disclosed(base) };
    },
  };
  const out = await runtime({ LLM }).runMessage({ ...request, options: { deepThink: false } });
  assert.deepEqual(tiers, ['reasoning']);
  assert.ok(out.manualReview && hasTrace(out, 'R-008'));
});

test('R-010 占位称呼及无效电话均拦截，支持带区号座机', () => {
  for (const counterpartyName of ['对方负责人', '待确认', '张某某', '联系人', '']) {
    assert.match(playbook.negotiationValidate({ counterpartyName, phone: '13812345678' }), /R-010/);
  }
  for (const phone of ['123', '12012345678', '11111111111', '']) {
    assert.match(playbook.negotiationValidate({ counterpartyName: '李强', phone }), /R-010/);
  }
  assert.equal(playbook.negotiationValidate({ counterpartyName: '李强', phone: '010-12345678' }), '');
});
test('R-010 档案生成、已确认外呼均先校验', async () => {
  for (const kind of ['negotiation_strategy', 'negotiation_call']) {
    const out = await runtime().runAction(kind, user, { confirmed: true, counterpartyName: '对方负责人', phone: '123' });
    assert.ok(hasTrace(out, 'R-010'));
    assert.match(out.message.content, /真实姓名.*手机号/);
  }
});
test('R-012 分别检测 AI 标识和免责声明，补齐后不重复', () => {
  assert.match(rules.disclosureIssues('内容由 AI 生成').join(), /免责声明/);
  assert.match(rules.disclosureIssues('仅供参考，不构成正式法律意见；重要事项请咨询专业律师').join(), /AI/);
  const clean = rules.safeText('仅供参考');
  assert.deepEqual(rules.disclosureIssues(clean), []);
  assert.equal(rules.safeText(clean), clean);
  const stripped = rules.safeText('[隐式元数据标识：任务类型=测算结果说明]\n\n补偿金 45,000.00 元');
  assert.doesNotMatch(stripped, /隐式元数据/);
  assert.match(stripped, /45,000\.00/);
  const marked = rules.safeText('【AI 生成内容标识】\n\n补偿金 45,000.00 元');
  assert.doesNotMatch(marked, /AI\s*生成内容标识/);
  assert.match(marked, /45,000\.00/);
});
test('R-013 手机、身份证、银行卡脱敏，已脱敏内容通过', () => {
  for (const value of ['13812345678', '+8613812345678', '１３８１２３４５６７８', '11010519491231002X', '6222021234567890', '6222 0200 0000 0000 123']) {
    assert.ok(rules.reviewText(disclosed(value), '').some(x => x.includes('R-013')));
    assert.ok(!rules.mask(value).includes(value));
    assert.equal(rules.maskPayload({ items: [value] }).items[0], rules.mask(value));
  }
  assert.deepEqual(rules.reviewText(disclosed('138****5678'), ''), []);
  assert.equal(rules.mask('金额 １００ 元'), '金额 １００ 元');
});
test('R-013 已确认发送仍拦截未脱敏旧文书', async () => {
  const out = await runtime({ actionContext: () => ({ unmaskedDocument: true }) })
    .runAction('collection_send', user, { confirmed: true });
  assert.ok(hasTrace(out, 'R-013'));
});

test('R-002 未确认、字符串伪确认不执行，明确确认可执行', async () => {
  for (const kind of ['collection_send', 'collection_dispatch', 'doc_seal', 'filing_submit', 'collection_call', 'pay']) {
    for (const confirmed of [undefined, false, 'true', 1]) {
      const out = await runtime().runAction(kind, user, { confirmed });
      assert.ok(hasTrace(out, 'R-002') && out.message.meta.draft);
    }
  }
  const ok = await runtime({ handleAction: () => ({ executed: true }) }).runAction('doc_seal', user, { confirmed: true });
  assert.equal(ok.executed, true);
});
test('R-008 已确认仍不能绕过大额人工复核', async () => {
  const out = await runtime({ actionContext: () => ({ amount: 500000 }) })
    .runAction('filing_submit', user, { confirmed: true, amount: 1 });
  assert.ok(hasTrace(out, 'R-008') && out.message.meta.manualReview);
});
test('无模型 key 仍执行 R-012、R-013 并记录 trace', async () => {
  const out = await runtime({ buildCollectionResponse: () => ({ text: '电话 13812345678' }) }).runMessage(request);
  assert.ok(hasTrace(out, 'R-012') && hasTrace(out, 'R-013'));
  assert.doesNotMatch(out.text, /13812345678/);
  assert.match(out.text, /内容由 AI 生成/);
});
test('R-005 同字段连续失败，跳过模型质检与推理升级', async () => {
  const tiers = [];
  let generations = 0;
  let reviews = 0;
  const LLM = {
    enabled: () => true,
    complete: async messages => {
      assert.doesNotMatch(JSON.stringify(messages), /13812345678/);
      if (messages[0].content.includes('质检')) reviews++;
      return '{"pass":true,"issues":[]}';
    },
    completeFull: async (messages, options) => {
      tiers.push(options.tier);
      generations++;
      assert.match(messages[0].content, /R-005/);
      assert.doesNotMatch(JSON.stringify(messages), /13812345678/);
      return { content: disclosed(base.replace('500,000.00', '999999')), reasoning: '未通过内容' };
    },
  };
  const out = await runtime({ LLM, buildCollectionResponse: () => ({ text: '本金 500 元', cards: [] }) }).runMessage(request);
  assert.equal(generations, 2);
  assert.deepEqual(tiers, ['main', 'main']);
  assert.ok(out.trace.some(s => s.action === '停止升级'));
  assert.ok(out.trace.some(s => s.action.includes('跳过模型质检') && s.detail.includes('R-005')));
  assert.equal(reviews, 0);
  assert.ok(hasTrace(out, 'R-005') && out.text.includes('本金 500 元'));
  assert.doesNotMatch(out.text + out.thinking, /999999|未通过内容/);
});
test('R-005 表格、币种、小数和待确认日期，禁止新增衍生费用或日期', () => {
  const engine = '合同总额：120,000.00 元，已付金额：20,000.00 元，尚欠本金：100,000.00 元，约定付款日期：待确认';
  const table = '| 合同/发票总额 | ¥120,000 |\n| 已付金额 | 2 万元 |\n| 尚欠金额 | ￥100000.0 |\n| 约定付款日期 | ❓待确认 |';
  assert.deepEqual(rules.factDiff(table, engine), []);
  for (const extra of ['利息：20000元', '违约金：0元', '减免金额：300元', '2026年12月19日', '付款日期：明天', '复核阈值50万元']) {
    assert.ok(!rules.factsMatch(table + '\n' + extra, engine), extra);
  }
});
test('R-018 不同字段失败后推理超时，保留两稿并以模板定稿', async () => {
  const calls = [];
  let saved;
  const db = { exec() {}, prepare: sql => ({ all: () => [], run(...args) {
    if (sql.includes('INSERT INTO review_drafts')) saved = JSON.parse(args[4]);
  } }) };
  const LLM = {
    enabled: () => true, complete: async () => null,
    completeFull: async (_, opts) => {
      calls.push(opts.timeout);
      if (calls.length === 3) throw new DOMException('timeout', 'TimeoutError');
      return { content: disclosed(calls.length === 1 ? '本金 901 元，已付 20 元' : '本金 100 元，已付 902 元') };
    },
  };
  const out = await runtime({ LLM, db, buildCollectionResponse: () => ({ text: '本金 100 元，已付 20 元' }) }).runMessage(request);
  assert.deepEqual(calls, [45000, 45000, 120000]);
  assert.equal(saved.length, 2);
  assert.match(saved[1], /902/);
  assert.ok(out.trace.some(s => s.action.includes('R-018')));
  assert.equal(out.trace.at(-1).action, '定稿');
  assert.match(out.text, /本金 100 元，已付 20 元/);
  assert.doesNotMatch(out.text, /901|902/);
});

test('模型质检仅收到合规草稿，修订改错金额仍拦截', async () => {
  let generations = 0;
  let reviews = 0;
  const LLM = {
    enabled: () => true,
    complete: async messages => {
      if (!messages[0].content.includes('质检')) return null;
      reviews++;
      assert.match(messages[1].content, /内容由 AI 生成/);
      assert.doesNotMatch(messages[1].content, /13812345678/);
      return '{"pass":false,"issues":["补充风险提示"]}';
    },
    completeFull: async () => ({ content: ++generations === 1 ? base + ' 电话 13812345678' : disclosed(base + '另付 1 元') }),
  };
  const out = await runtime({ LLM }).runMessage(request);
  assert.equal(reviews, 1);
  assert.equal(generations, 3);
  assert.ok(hasTrace(out, 'R-013') && hasTrace(out, 'R-005'));
  assert.doesNotMatch(out.text, /另付|13812345678/);
});

test('咨询以规则模板为基准，不用模型输出自证', async () => {
  const out = await runtime({
    legal: { detectIntent: () => 'consult' },
    buildConsultResponse: () => ({ text: disclosed('索赔 99 元'), baseText: '金额待确认', usedLlm: true }),
  }).runMessage(request);
  assert.ok(hasTrace(out, 'R-005'));
  assert.doesNotMatch(out.text, /99/);
});

(async () => {
  let failed = 0;
  for (const { name, run } of tests) {
    try {
      await run();
      console.log('PASS', name);
    } catch (err) {
      failed++;
      console.error('FAIL', name, err);
    }
  }
  console.log(tests.length - failed + '/' + tests.length + ' PASS');
  if (failed) process.exitCode = 1;
})();
