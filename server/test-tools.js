'use strict';
const assert = require('node:assert/strict');
const tools = require('./toolkit');

const input = '甲方：青禾纸品有限公司。乙方：蓝川书店有限公司。合同总额120000元。合同期限：一年。付款方式：验收后十日内付清。违约金：每日五十元。争议解决：双方协商。生效：签字盖章之日。';
assert.deepEqual(tools.contractExtract(input), {
  partyA: '青禾纸品有限公司', partyB: '蓝川书店有限公司', amount: 120000, term: '一年',
  payment: '验收后十日内付清', penalty: '每日五十元', jurisdiction: '双方协商', effective: '签字盖章之日'
});
const alternate = tools.contractExtract('支付条件:分两期；违约金标准：每日0.05%；管辖法院：双方约定的法院');
assert.equal(alternate.payment, '分两期');
assert.equal(alternate.penalty, '每日0.05%');
assert.equal(alternate.jurisdiction, '双方约定的法院');
const blank = tools.contractExtract('付款方式：\n违约金：；争议解决：。');
for (const key of ['payment', 'penalty', 'jurisdiction']) assert.equal(blank[key], '');
console.log('PASS 合同八项、别名、分号、空条款');

for (const generate of [tools.contractDraft, tools.genPreservation, tools.genEnforcement, tools.genLoanIou]) {
  for (const amount of [undefined, null, '', ' ', -1, '无效']) {
    const text = generate({ amount });
    assert.match(text, /待填写/);
    assert.doesNotMatch(text, /人民币 [\d,]+\.\d{2} 元/);
  }
  assert.match(generate({ amount: 0 }), /人民币 0\.00 元/);
  assert.match(generate({ amount: 12345.67 }), /人民币 12,345\.67 元/);
}
console.log('PASS 四类文书区分空金额、零元及明确填写的金额');
