'use strict';
/* 验证：接入模型后多 Agent 协作（规划→专家生成→辩论校验→修订→定稿）+ 深度思考 */
const BASE = 'http://127.0.0.1:8788/api/v1';
const MOCK = 'http://127.0.0.1:8899';
let token = '';
let pass = 0; const fails = [];
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fails.push(name + (extra ? ' :: ' + String(extra).slice(0, 260) : '')); console.log('  ✗ ' + name + (extra ? ' :: ' + String(extra).slice(0, 260) : '')); }
}
async function call(method, path, body, raw) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch (_) {}
  if (raw) return { status: r.status, text, json: j };
  return { status: r.status, code: j ? j.code : -1, data: j ? j.data : null, message: j ? j.message : text };
}
const mockCalls = async () => (await (await fetch(MOCK + '/calls')).json());
const traceOf = (m) => (m && m.meta && m.meta.trace) || [];

(async () => {
  console.log('== 0. 登录 ==');
  const phone = '138' + String(Date.now()).slice(-8);
  let r = await call('POST', '/users/login', { phone, code: '123456' });
  token = r.data.token;
  ok(!!token, '登录成功');
  r = await call('POST', '/conversations', { title: '协作引擎测试' });
  const convId = r.data.conversation.id;

  console.log('== 1. 深度思考法律咨询：推理模型 + thinking 参数 + 小模型复核 ==');
  const before1 = (await mockCalls()).length;
  r = await call('POST', `/conversations/${convId}/messages`, { content: '公司拖欠货款不还怎么办？', options: { deepThink: true } });
  const m1 = r.data.assistant_message;
  const tr1 = traceOf(m1);
  const acts1 = tr1.map((s) => s.action);
  ok(r.code === 0 && r.data.intent === 'consult', '意图识别为 consult', r.data && r.data.intent);
  ok(tr1.some((s) => s.code === 'RouterAgent' && /意图识别/.test(s.action) && s.via === 'llm'), 'RouterAgent 小模型分类生效', JSON.stringify(tr1[0]));
  ok(acts1.some((a) => /任务规划（Supervisor）/.test(a)), 'Supervisor 任务规划 trace', JSON.stringify(acts1));
  const g1 = tr1.find((s) => s.code === 'ConsultAgent' && /生成回复/.test(s.action));
  ok(!!g1 && g1.via === 'llm' && /推理模型（深度思考）/.test(g1.detail), 'ConsultAgent 由推理模型生成（深度思考）', JSON.stringify(g1));
  ok(tr1.some((s) => s.code === 'ReviewAgent' && /合规校验（辩论—校验）/.test(s.action) && /小模型质检通过/.test(s.detail)), 'ReviewAgent 辩论校验 + 小模型质检通过', JSON.stringify(tr1.filter((s) => s.code === 'ReviewAgent')));
  ok(!!m1.meta.thinking && /梳理事实|核算口径/.test(m1.meta.thinking), 'thinking 内容随消息返回', m1.meta.thinking);
  ok(/专业分析/.test(m1.content), '最终回复来自模型', m1.content.slice(0, 60));
  let calls = (await mockCalls()).slice(before1);
  const cRoute = calls.find((c) => c.kind === 'route');
  const cExp = calls.find((c) => c.kind === 'expert' && c.model === 'deepseek-v4-pro');
  const cRev = calls.find((c) => c.kind === 'review');
  ok(!!cRoute && cRoute.model === 'deepseek-v4-flash' && !cRoute.thinking, '路由调用小模型 deepseek-v4-flash（非思考）', JSON.stringify(cRoute));
  ok(!!cExp && cExp.thinking === true && cExp.thinkingBody && cExp.thinkingBody.type === 'enabled', '深度思考调用推理模型并带 thinking:{type:enabled}', JSON.stringify(cExp));
  ok(!!cRev && cRev.model === 'deepseek-v4-flash' && !cRev.thinking, '复核调用小模型 deepseek-v4-flash', JSON.stringify(cRev));

  console.log('== 2. 非深度思考咨询：主模型 + 无 thinking 参数 ==');
  const before2 = (await mockCalls()).length;
  r = await call('POST', `/conversations/${convId}/messages`, { content: '租房押金不退怎么维权？', options: { deepThink: false } });
  const m2 = r.data.assistant_message;
  calls = (await mockCalls()).slice(before2);
  const cExp2 = calls.find((c) => c.kind === 'expert');
  ok(!!cExp2 && cExp2.model === 'deepseek-v4-pro' && !cExp2.thinking, '主模型 deepseek-v4-pro 且不启用 thinking', JSON.stringify(cExp2));
  ok(!m2.meta.thinking, '未开启深度思考时无 thinking 面板内容');

  console.log('== 3. 催款：专家初稿 → ReviewAgent 提异议 → 专家修订 → 复核通过 ==');
  const before3 = (await mockCalls()).length;
  r = await call('POST', `/conversations/${convId}/messages`, { content: '对方公司拖欠我司货款 25400 元，合同总额 70000 已付 44600，约定 2026-10-01 付款，请帮我催款。' });
  const m3 = r.data.assistant_message;
  const tr3 = traceOf(m3);
  const acts3 = tr3.map((s) => s.action);
  ok(r.data.intent === 'collection', '意图识别为 collection', r.data && r.data.intent);
  ok(acts3.some((a) => /任务规划（Supervisor）/.test(a)), 'Supervisor 规划含多专家分工', JSON.stringify(acts3));
  const g3 = tr3.find((s) => s.code === 'CollectionAgent' && /生成回复/.test(s.action));
  ok(!!g3 && g3.via === 'llm' && /主模型/.test(g3.detail), 'CollectionAgent 由主模型生成', JSON.stringify(g3));
  ok(acts3.some((a) => /提出异议（辩论—校验）/.test(a)), 'ReviewAgent 提出异议', JSON.stringify(acts3));
  ok(acts3.some((a) => /按复核意见修订/.test(a)), '专家按复核意见修订');
  ok(acts3.some((a) => /复核通过/.test(a)), '复核通过定稿');
  ok(/25400 元/.test(m3.content) && /70000(\.00)? 元/.test(m3.content), '修订稿保留核算金额', m3.content.slice(0, 120));
  calls = (await mockCalls()).slice(before3);
  ok(calls.some((c) => c.kind === 'expert' && c.model === 'deepseek-v4-pro'), '初稿调用主模型');
  ok(calls.some((c) => c.kind === 'revise' && c.model === 'deepseek-v4-pro'), '修订调用主模型');
  ok(calls.some((c) => c.kind === 'review' && c.model === 'deepseek-v4-flash'), '复核调用小模型');

  console.log('== 4. 催款 + 深度思考：推理模型参与生成与修订 ==');
  const before4 = (await mockCalls()).length;
  r = await call('POST', `/conversations/${convId}/messages`, { content: '北京某某公司欠款 120000 元，帮我催款', options: { deepThink: true } });
  const m4 = r.data.assistant_message;
  calls = (await mockCalls()).slice(before4);
  ok(calls.some((c) => (c.kind === 'expert' || c.kind === 'revise') && c.thinking === true && c.model === 'deepseek-v4-pro'), '催款深度思考使用推理模型 + thinking', JSON.stringify(calls.map((c) => c.kind + ':' + c.model + ':' + c.thinking)));
  ok(!!m4.meta.thinking, '催款深度思考返回 thinking 内容', m4.meta.thinking);

  console.log('== 5. SSE 重放包含 thinking 事件 ==');
  const sse = await call('GET', `/conversations/${convId}/${m4.id}/stream`, null, true);
  ok(/event: thinking/.test(sse.text), 'SSE 含 thinking 事件');
  const order = ['trace', 'thinking', 'delta', 'done'].map((e) => sse.text.indexOf('event: ' + e));
  ok(order.every((x) => x >= 0) && order[0] <= order[1] && order[1] <= order[2] && order[2] <= order[3], '事件顺序 trace → thinking → delta → done', JSON.stringify(order));

  console.log('== 6. 动作类仍由专家路由执行（未配 Key 的 8787 实例回归不受影响）==');
  r = await call('POST', '/actions/labor_calc', { convId, name: '张三', company: '某某公司', salary: 10000, years: 3, mode: 'N（经济补偿）', reason: '协商解除' });
  ok(r.code === 0, 'labor_calc 正常', r.message);

  console.log(`\n结果：通过 ${pass} 项，失败 ${fails.length} 项`);
  if (fails.length) { console.log('失败项：'); fails.forEach((f) => console.log(' - ' + f)); process.exit(1); }
})().catch((e) => { console.error(e); process.exit(1); });
