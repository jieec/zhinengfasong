'use strict';
const assert = require('node:assert/strict');
const createAgents = require('./agents');
const rules = require('./rules');

async function run() {
  const logs = [];
  const calls = [];
  const reviews = [['补充提示', '条款解释'], ['仍有两项', '未改进'], []];
  const sequence = [];
  const db = {
    exec() {},
    prepare: sql => ({
      all(...args) {
        sequence.push('search');
        assert.deepEqual(args, ['u', 'selected']);
        return [{ name: '示例', text: '合同审查参考' }];
      },
      run(...args) {
        if (sql.includes('llm_logs')) logs.push(args);
      },
    }),
  };
  const LLM = {
    enabled: () => true, smallModel: 'S', mainModel: 'M', reasoningModel: 'R',
    async complete(messages, opts) {
      const input = JSON.parse(messages[1].content);
      assert.equal(opts.tier, 'small');
      assert.ok(opts.timeout <= 7000 && opts.maxTokens <= 180);
      if (input.message) {
        sequence.push('route');
        assert.deepEqual(Object.keys(input), ['message', 'fileNames']);
        assert.doesNotMatch(JSON.stringify(input), /附件秘密|历史秘密/);
        await Promise.resolve();
        sequence.push('classified');
        return JSON.stringify({ intent: 'collection', confidence: 0 });
      }
      assert.deepEqual(Object.keys(input), ['draft', 'facts']);
      assert.doesNotMatch(JSON.stringify(input), /历史秘密|附件秘密|合同审查参考|输入秘密/);
      const issues = reviews.shift();
      return JSON.stringify({ pass: !issues.length, issues });
    },
    async completeFull(messages, opts) {
      const input = JSON.parse(messages[1].content);
      calls.push({ input, opts });
      assert.doesNotMatch(JSON.stringify(input), /历史秘密|附件秘密|输入秘密/);
      assert.deepEqual(input.knowledge, ['合同审查参考']);
      return { content: rules.safeText('合同审查稿' + calls.length) };
    },
  };
  const deps = {
    db, LLM, uid: () => 'id', now: () => 'now',
    legal: { detectIntent: () => 'contract' },
    buildContractResponse(user, conv, content, files, slots) {
      assert.deepEqual(Object.keys(slots), ['stance', 'focus']);
      assert.equal(files[0].text, '附件秘密');
      assert.ok(!conv.history && !user.phone);
      return { taskId: 't', text: '合同风险报告' };
    },
  };
  const agents = createAgents(deps);
  for (const steps of Object.values(agents.PLANS)) {
    assert.equal(steps.at(-2).agent, 'review');
    assert.equal(steps.at(-1).action, '定稿');
  }
  const out = await agents.runMessage({
    user: { id: 'u', phone: '13812345678' }, conv: { id: 'c', history: ['历史秘密'] },
    content: '合同审查 输入秘密', files: [{ name: '合同', text: '附件秘密' }],
    options: { stance: '乙方', history: '历史秘密' }, kbIds: ['selected'],
  });
  assert.deepEqual(sequence, ['route', 'search', 'classified']);
  assert.equal(out.intent, 'contract');
  assert.equal(out.trace[0].confidence, 0);
  assert.equal(reviews.length, 0);
  assert.deepEqual(calls.map(c => c.opts.tier), ['main', 'main', 'reasoning']);
  assert.deepEqual(calls[2].input.issues, ['补充提示', '条款解释']);
  assert.match(out.text, /合同审查稿3/);
  assert.ok(out.trace.some(step => step.action.includes('问题未减少')));
  assert.deepEqual(logs.map(row => row[4]), ['S', 'M', 'S', 'M', 'S', 'R', 'S']);
  assert.ok(logs.every(row => row[5] >= 0));
  assert.equal(logs[0][7], 1);
  const unknown = createAgents({ ...deps, legal: { detectIntent: () => 'unknown' }, LLM: { enabled: () => false } });
  assert.equal((await unknown.route({}, '未知')).intent, 'consult');
  console.log('PASS 隔离、并行检索、低置信与未知回退、规划、修订采纳、分档日志');
}
run().catch(err => { console.error('FAIL', err); process.exitCode = 1; });
