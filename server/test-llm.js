'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createGateway } = require('./llm');
const createAgents = require('./agents');
const legal = require('./legal');

async function fallbackTest() {
  console.log('模式：无 Key 或占位 Key，仅测试本地 401 回退');
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, auth: req.headers.authorization, body });
    res.writeHead(401).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const LLM = createGateway({
      LLM_API_BASE: 'http://127.0.0.1:' + server.address().port,
      LLM_API_KEY: 'deliberately-wrong',
    });
    const agents = createAgents({
      LLM, legal, db: { exec() {}, prepare: () => ({ run() {} }) },
      uid: () => 'test', now: () => '',
    });
    const result = await agents.route({ id: 'test' }, '帮我催款', []);
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.url, '/chat/completions');
    assert.equal(request.auth, 'Bearer deliberately-wrong');
    const body = JSON.parse(request.body);
    assert.equal(body.model, LLM.smallModel);
    assert.equal(body.thinking.type, 'disabled');
    assert.equal(body.temperature, 0);
    assert.equal(body.response_format.type, 'json_object');
    assert.ok(body.max_tokens > 0 && body.max_tokens <= 1024);
    assert.equal(result.step.via, 'rule');
    assert.equal(result.intent, 'collection');
    console.log('PASS small 请求 1 次，HTTP 401，自动回退规则引擎，intent=collection');
  } finally {
    server.close();
  }
}

async function ping(LLM) {
  console.log('模式：已配置 Key，测试 small / main / reasoning');
  for (const tier of ['small', 'main', 'reasoning']) {
    const start = Date.now();
    const small = tier === 'small';
    const result = await LLM.completeFull([
      { role: 'user', content: small ? '仅返回 JSON {"ok":true}' : '只回复 OK' },
    ], { tier, maxTokens: small ? 32 : 512 });
    const usage = result?.usage;
    let ok = !!result;
    if (small && result) {
      try { ok = JSON.parse(result.content)?.ok === true; } catch { ok = false; }
    }
    console.log(ok ? 'PASS' : 'FAIL', tier, LLM[tier + 'Model'], Date.now() - start + 'ms',
      'usage input=' + (usage?.prompt_tokens ?? 'N/A'), 'output=' + (usage?.completion_tokens ?? 'N/A'),
      'fallback=' + !ok);
    if (!ok) process.exitCode = 1;
  }
}

const gateway = createGateway();
(gateway.enabled() ? ping(gateway) : fallbackTest()).catch(err => {
  console.error('FAIL', err.message);
  process.exitCode = 1;
});
