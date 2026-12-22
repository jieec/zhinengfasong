<script setup>
import { reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import PageLayout from '../components/PageLayout.vue';
import { useUiStore } from '../stores/ui';
import { useChatStore } from '../stores/chat';
import { useUserStore } from '../stores/user';
import { api } from '../api/http';

const ui = useUiStore();
const chat = useChatStore();
const user = useUserStore();
const router = useRouter();
const tabs = { interest: '逾期利息', court: '诉讼费', preservation: '保全费', labor: '劳动补偿', injury: '工伤补助' };
const kind = ref('interest');
const values = reactive({
  principal: 100000, days: 30, rate: '', penaltyRate: '', amount: '',
  salary: 15000, years: 3, mode: 'N', city: '全国', unusedLeaveDays: 0,
  overtimeHours: 0, overtimeType: '工作日', disabilityLevel: 10
});
const result = ref('');
let calculation = 0;
// 切换工具或修改输入后，旧请求即使稍后返回也不能回填。
watch([kind, values], () => {
  calculation++;
  result.value = '';
}, { flush: 'sync' });

const pendingDoc = ref(null);
const docAmount = ref('');
const contract = reactive({ type: '买卖合同', partyA: '', partyB: '', subject: '', amount: '', term: '' });
const contractFields = { type: '合同类型', partyA: '甲方', partyB: '乙方', subject: '标的', amount: '金额', term: '期限' };
const text = ref('');
const extracted = ref(false);
const docs = [
  ['财产保全申请书', 'extra_doc', 'preservation', true],
  ['强制执行申请书', 'extra_doc', 'enforcement', true],
  ['授权委托书', 'extra_doc', 'authorization'],
  ['送达地址确认书', 'extra_doc', 'address'],
  ['借条', 'extra_doc', 'iou', true],
  ['离婚协议书', 'family_docs'],
  ['劳动争议证据清单', 'labor_tools'],
  ['立案材料清单', 'filing_checklist', null, true],
  ['生成证据目录', 'evidence_catalog'],
  ['检索法规要点', 'research_query']
];

async function calculate() {
  if (!user.user && !await user.requireLogin()) return;
  const id = ++calculation;
  result.value = '';
  if (['court', 'preservation'].includes(kind.value) && !(values.amount > 0)) {
    ui.toast('请填写大于零的标的额', 'err');
    return;
  }
  try {
    const response = await api.post('/tools/calc', { calcKind: kind.value, ...values });
    if (id === calculation) result.value = response.text;
  } catch (e) {
    if (id === calculation) ui.toast(e.message, 'err');
  }
}
async function run(action, payload) {
  if (!user.user && !await user.requireLogin()) return;
  try {
    if (!chat.current) await chat.newConversation(action === 'contract_extract' ? '合同要素' : '法律工具');
    await chat.runAction(action, payload);
    if (action === 'contract_extract') extracted.value = true;
    router.push('/chat/' + chat.current.id);
  } catch (e) { ui.toast(e.message, 'err'); }
}
function draft(doc) {
  const [, action, docKind, withAmount] = doc;
  docAmount.value = '';
  pendingDoc.value = withAmount ? doc : null;
  if (withAmount) return;
  const payload = {};
  if (docKind) payload.docKind = docKind;
  if (action === 'research_query') payload.question = '民间借贷利息如何计算';
  run(action, payload);
}
function confirmAmount() {
  if (!pendingDoc.value || !Number.isFinite(docAmount.value) || docAmount.value <= 0) return;
  const [, action, docKind] = pendingDoc.value;
  const payload = { amount: docAmount.value };
  if (docKind) payload.docKind = docKind;
  pendingDoc.value = null;
  run(action, payload);
}
</script>

<template>
  <PageLayout class="tools-page" title="法律工具" subtitle="诉讼费、利息、劳动补偿、工伤补助按规则计算；文书草稿可下载 Word">
    <div class="panel panel-pad" style="margin-bottom:14px">
      <div class="tabs" style="margin-bottom:12px">
        <button v-for="(label, id) in tabs" :key="id" class="tab" :class="{ on: kind === id }" @click="kind = id">{{ label }}</button>
      </div>
      <div class="form-grid">
        <template v-if="kind === 'interest'">
          <div class="field"><label>本金（元）</label><input v-model="values.principal" type="number"></div>
          <div class="field"><label>逾期天数</label><input v-model="values.days" type="number"></div>
        </template>
        <div v-if="kind === 'court' || kind === 'preservation'" class="field"><label>标的额（元）</label><input v-model="values.amount" type="number"></div>
        <div v-if="kind === 'labor' || kind === 'injury'" class="field"><label>月工资（元）</label><input v-model="values.salary" type="number"></div>
        <template v-if="kind === 'labor'">
          <div class="field"><label>工作年限</label><input v-model="values.years" type="number"></div>
          <div class="field"><label>计算类型</label><select v-model="values.mode"><option>N</option><option>N+1</option><option>2N</option></select></div>
          <div class="field"><label>城市</label><select v-model="values.city"><option v-for="city in ['全国','北京','上海','深圳','杭州','成都','广州']" :key="city">{{ city }}</option></select></div>
          <div class="field"><label>未休年假天数</label><input v-model="values.unusedLeaveDays" type="number"></div>
          <div class="field"><label>加班小时</label><input v-model="values.overtimeHours" type="number"></div>
        </template>
        <div v-if="kind === 'injury'" class="field"><label>伤残等级</label><input v-model="values.disabilityLevel" type="number" min="1" max="10"></div>
      </div>
      <button class="btn primary" style="margin-top:12px" @click="calculate">开始计算</button>
      <div v-if="result" class="note" style="margin-top:12px">{{ result }}</div>
    </div>
    <div class="panel panel-pad" style="margin-bottom:14px">
      <div style="font-weight:700;margin-bottom:10px">合同起草与要素抽取</div>
      <div class="form-grid">
        <div v-for="(label, key) in contractFields" :key="key" class="field"><label>{{ label }}</label><input v-model="contract[key]" :type="key === 'amount' ? 'number' : 'text'"></div>
      </div>
      <button class="btn outline" style="margin-top:10px" @click="run('contract_draft', contract)">生成合同草稿</button>
      <textarea v-model="text" placeholder="粘贴合同正文以抽取要素" style="width:100%;min-height:90px;margin-top:12px;border:1px solid #e2ecea;border-radius:9px;padding:10px"></textarea>
      <button class="btn ghost" style="margin-top:8px" @click="run('contract_extract', { contractText: text })">抽取合同要素</button>
      <div v-if="extracted" class="note" style="margin-top:8px">已写入当前对话</div>
    </div>
    <div class="panel panel-pad">
      <div style="font-weight:700;margin-bottom:10px">常用文书草稿</div>
      <div style="display:flex;flex-wrap:wrap;gap:8px">
        <button v-for="doc in docs" :key="doc[0]" class="btn outline sm" @click="draft(doc)">{{ doc[0] }}</button>
      </div>
      <form v-if="pendingDoc" class="doc-amount field" @submit.prevent="confirmAmount">
        <label for="doc-amount">{{ pendingDoc[0] }} · 请确认本次金额（元）</label>
        <input id="doc-amount" v-model="docAmount" type="number" required min="0.01" step="0.01" placeholder="请单独填写本次金额">
        <div>
          <button class="btn primary" type="submit">确认金额并生成</button>
          <button class="btn ghost" type="button" @click="pendingDoc = null">取消</button>
        </div>
      </form>
    </div>
  </PageLayout>
</template>

<style scoped>
.doc-amount { margin-top: 16px; max-width: 420px; }
.doc-amount input { margin-block: 6px 10px; }
.tabs { flex-wrap: wrap; }
.tab { white-space: nowrap; }
.form-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.field, .field input, .field select { min-width: 0; max-width: 100%; }
@media (max-width: 760px) {
  .tools-page :deep(.topbar) { height: auto; padding: 10px 12px; flex-wrap: wrap; gap: 8px; }
  .tools-page :deep(.topbar .right) { flex-wrap: wrap; margin-left: auto; gap: 10px; }
  .tools-page :deep(.top-link) { white-space: nowrap; }
  .tools-page :deep(.user-chip .nm) { display: none; }
  .tools-page :deep(.page-inner) { padding-inline: 12px; }
  .tools-page :deep(.panel-pad) { padding: 14px; }
  .form-grid { grid-template-columns: minmax(0, 1fr); }
  .tab { padding-inline: 10px; }
  .tab, .field label, .field input, .field select, .btn, textarea { font-size: 15px; }
}
</style>
