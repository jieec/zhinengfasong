'use strict';
/* 本地模拟 OpenAI 兼容模型网关，用于验证“接入模型后即可协作 + 深度思考 + 辩论修订” */
const http = require('http');
const PORT = 8899;
const calls = [];

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function pickTokens(text) {
  const set = new Set();
  for (const m of String(text || '').matchAll(/(\d[\d,]*(?:\.\d+)?)\s*元/g)) {
    set.add(m[1].replace(/,/g, '') + ' 元');
    if (set.size >= 8) break;
  }
  return [...set];
}

http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/calls') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(calls));
  }
  if (req.method === 'POST' && /\/chat\/completions$/.test(req.url)) {
    const body = JSON.parse(await readBody(req) || '{}');
    const msgs = body.messages || [];
    const sys = (msgs.find((m) => m.role === 'system') || {}).content || '';
    const user = (msgs.find((m) => m.role === 'user') || {}).content || '';
    const rec = {
      model: body.model,
      thinking: !!body.thinking || !!body.enable_thinking,
      thinkingBody: body.thinking || null,
      temperature: body.temperature,
      kind: '',
    };
    let content = '';
    let reasoning = '';
    if (/法律任务路由器/.test(sys)) {
      rec.kind = 'route';
      content = JSON.stringify({ intent: /催|欠款/.test(user) ? 'collection' : 'consult', confidence: 0.92 });
    } else if (/质检专家/.test(sys)) {
      rec.kind = 'review';
      content = JSON.stringify({ pass: true, issues: [] });
    } else if (/复核意见/.test(user)) {
      rec.kind = 'revise';
      content = '## 修订稿\n\n已按复核意见补全核算金额：' + pickTokens(user).join('、') + '。\n\n建议按「提醒—催款函—律师函—立案」推进。\n\n> 内容由 AI 生成，仅供参考，不构成正式法律意见。';
      if (rec.thinking) reasoning = '复核意见指出金额缺失，需保留规则引擎核算结果。';
    } else {
      rec.kind = 'expert';
      // 故意在初稿中不写金额，触发 ReviewAgent 提出异议 → 退回专家修订
      content = '## 专业分析\n\n建议立即启动阶梯式催收，先友好提醒，再发催款函，逾期升级律师函。\n\n> 内容由 AI 生成，仅供参考，不构成正式法律意见。';
      if (rec.thinking) reasoning = '先梳理事实与核算口径，再确定催收阶梯与话术要点。';
    }
    calls.push(rec);
    const message = { role: 'assistant', content };
    if (reasoning) message.reasoning_content = reasoning;
    const out = {
      id: 'mock-' + calls.length,
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 },
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out));
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end('{"error":"not found"}');
}).listen(PORT, () => console.log('mock llm on ' + PORT));
