'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createGateway } = require('./llm');

function listen(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    handler(req, res, requests.at(-1));
  });
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => ({ server, requests, base: 'http://127.0.0.1:' + server.address().port }));
}

function reply(res, content) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
}

async function run() {
  const doubao = await listen((req, res) => reply(res, '{"intent":"contract","confidence":0.9}'));
  const qwen = await listen((req, res, request) => {
    const image = request.body.messages?.[0]?.content?.[0]?.type === 'image_url';
    reply(res, image ? '合同扫描件文字' : '劳动说明');
  });
  const kimi = await listen((req, res) => reply(res, '催款说明'));
  try {
    const LLM = createGateway({
      DOUBAO_API_BASE: doubao.base,
      DOUBAO_API_KEY: 'doubao-test-key',
      QWEN_API_BASE: qwen.base,
      DASHSCOPE_API_KEY: 'qwen-test-key',
      KIMI_API_BASE: kimi.base,
      KIMI_API_KEY: 'kimi-test-key',
    });
    assert.equal(LLM.enabled(), true);
    assert.equal(LLM.multi(), true);

    const routed = await LLM.complete(
      [{ role: 'user', content: '审合同' }],
      { tier: 'small', role: 'intent', maxTokens: 60 }
    );
    assert.match(routed, /contract/);
    assert.equal(doubao.requests.length, 1);
    assert.equal(doubao.requests[0].body.model, 'doubao-seed-2-1-pro-260915');
    assert.equal(doubao.requests[0].body.thinking.type, 'disabled');
    assert.equal(doubao.requests[0].auth, 'Bearer doubao-test-key');

    const reviewed = await LLM.complete(
      [{ role: 'user', content: '检查草稿' }],
      { tier: 'small', role: 'review', maxTokens: 80 }
    );
    assert.ok(reviewed);
    assert.equal(doubao.requests[1].body.model, 'doubao-seed-2-1-lite-260915');

    const letter = await LLM.complete([{ role: 'user', content: '写律师函' }], { tier: 'main', role: 'letter' });
    assert.equal(letter, '催款说明');
    assert.equal(kimi.requests[0].body.model, 'kimi-k3.1-pro');
    assert.equal(kimi.requests[0].body.thinking, undefined);

    const labor = await LLM.complete([{ role: 'user', content: '劳动说明' }], { tier: 'main', role: 'labor' });
    assert.equal(labor, '劳动说明');
    assert.equal(qwen.requests[0].body.model, 'qwen3.7-plus');
    assert.equal(qwen.requests[0].body.enable_thinking, true);

    const text = await LLM.readUpload('合同.png', Buffer.from('fake-image'), 'image/png');
    assert.equal(text, '合同扫描件文字');
    assert.equal(qwen.requests[1].body.model, 'qwen3.5-ocr');
    assert.equal(qwen.requests[1].body.messages[0].content[0].type, 'image_url');

    console.log('PASS 豆包、通义、Kimi 按环节分流，图片走 OCR');
  } finally {
    doubao.server.close();
    qwen.server.close();
    kimi.server.close();
  }

  const ark = await listen((req, res, request) => {
    reply(res, request.body.model === 'kimi-k3-1-pro-261024' ? '方舟Kimi' : '{"intent":"contract","confidence":0.9}');
  });
  try {
    const LLM = createGateway({
      DOUBAO_API_BASE: ark.base,
      DOUBAO_API_KEY: 'ark-test-key',
    });
    const letter = await LLM.complete([{ role: 'user', content: '写律师函' }], { tier: 'main', role: 'letter' });
    assert.equal(letter, '方舟Kimi');
    assert.equal(ark.requests[0].body.model, 'kimi-k3-1-pro-261024');
    assert.equal(ark.requests[0].body.thinking.type, 'enabled');
    assert.equal(ark.requests[0].auth, 'Bearer ark-test-key');
    console.log('PASS 只配方舟 Key 时，文书环节改走方舟 Kimi');
  } finally {
    ark.server.close();
  }
}

run().catch((err) => {
  console.error('FAIL', err.message);
  process.exitCode = 1;
});
