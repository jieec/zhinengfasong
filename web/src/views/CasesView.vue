<script setup>
import { onMounted, reactive, ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUiStore } from '../stores/ui';
import { fmtTime } from '../utils/md';

const ui = useUiStore();
const tab = ref('tasks');
const loading = ref(true);
const data = reactive({ tasks: [], docs: [], filings: [], evidence: [], timeline: [] });
const catalog = ref('');
const TYPE = { collection: '智能催款', contract: '合同审查', negotiation: '电话谈判', filing: '线上立案', labor: '劳动用工', lawyer_letter: '律师函' };
const ST = { open: '待处理', collection_new: '待确认欠款信息', letter_ready: '催款函已生成', letter_sent: '催款函已发送', lawyer_letter_ready: '律师函已生成', negotiation_ready: '谈判策略已生成', negotiation_done: '通话分析已完成', filing_materials_ready: '立案材料已生成', filed: '已提交立案', labor_done: '测算已完成' };

async function load() {
  loading.value = true;
  try {
    const [t, d, f, e, tl] = await Promise.all([api.get('/tasks'), api.get('/documents'), api.get('/filings'), api.get('/evidence'), api.get('/timeline')]);
    data.tasks = t.tasks || []; data.docs = d.documents || []; data.filings = f.filings || []; data.evidence = e.evidence || []; data.timeline = tl.items || [];
  } catch (e) { ui.toast(e.message, 'err'); } finally { loading.value = false; }
}
onMounted(load);
const tabs = [['tasks', '任务'], ['docs', '文书'], ['filings', '立案'], ['evidence', '证据链'], ['timeline', '时间线']];
async function makeCatalog() {
  try { const r = await api.post('/evidence/catalog'); catalog.value = r.markdown || ''; ui.toast('证据目录已生成', 'ok'); }
  catch (e) { ui.toast(e.message, 'err'); }
}
async function exportPack() {
  try {
    const blob = await api.blob('/evidence/export');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob.data);
    a.download = 'evidence-pack.zip';
    a.click();
  } catch (e) { ui.toast(e.message || '导出失败', 'err'); }
}
</script>

<template>
  <PageLayout title="案件与文书" subtitle="统一管理智能催款、合同审查、线上立案、证据链与生成的法律文书">
    <div class="tabs">
      <button v-for="t in tabs" :key="t[0]" class="tab" :class="{ on: tab === t[0] }" @click="tab = t[0]">{{ t[1] }} ({{ data[t[0]].length }})</button>
    </div>
    <div class="panel" style="overflow: hidden">
      <div v-if="loading" class="empty">加载中…</div>
      <template v-else>
        <div v-if="tab === 'tasks'" class="table-wrap">
          <div v-if="!data.tasks.length" class="empty">暂无任务。在对话中发起催款、合同审查或立案后会出现在这里。</div>
          <table v-else class="data">
            <thead><tr><th>类型</th><th>标题</th><th>状态</th><th>创建时间</th></tr></thead>
            <tbody><tr v-for="t in data.tasks" :key="t.id"><td><span class="tag ok">{{ TYPE[t.type] || t.type }}</span></td><td>{{ t.title }}</td><td>{{ ST[t.status] || t.status }}</td><td>{{ fmtTime(t.createdAt) }}</td></tr></tbody>
          </table>
        </div>
        <div v-else-if="tab === 'docs'" class="table-wrap">
          <div v-if="!data.docs.length" class="empty">暂无文书。</div>
          <table v-else class="data">
            <thead><tr><th>类型</th><th>标题</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="d in data.docs" :key="d.id">
                <td><span class="tag">{{ d.docType }}</span></td><td>{{ d.title }}</td>
                <td><span v-if="d.sealed" class="tag ok">已盖章</span> <span v-if="d.sentTo" class="tag warn">已发送</span></td>
                <td>{{ fmtTime(d.createdAt) }}</td>
                <td><button class="btn outline sm" @click="ui.openDoc(d.id)">预览</button> <button class="btn ghost sm" style="margin-left: 6px" @click="ui.downloadDoc(d.id, d.title)">下载</button></td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else-if="tab === 'filings'" class="table-wrap">
          <div v-if="!data.filings.length" class="empty">暂无立案申请。</div>
          <table v-else class="data">
            <thead><tr><th>案由</th><th>原告 / 被告</th><th>管辖法院</th><th>标的额</th><th>状态</th><th>回执编号</th></tr></thead>
            <tbody><tr v-for="f in data.filings" :key="f.id"><td>{{ f.cause }}</td><td>{{ f.plaintiff }} / {{ f.defendant }}</td><td>{{ f.court }}</td><td>¥{{ Number(f.amount || 0).toLocaleString() }}</td><td><span class="tag" :class="f.status === '已提交' ? 'ok' : 'warn'">{{ f.status }}</span></td><td style="font-family: monospace">{{ f.receiptNo || '—' }}</td></tr></tbody>
          </table>
        </div>
        <div v-else-if="tab === 'evidence'" class="table-wrap">
          <div style="padding: 12px 14px; display: flex; gap: 8px">
            <button class="btn outline sm" @click="makeCatalog">生成证据目录</button>
            <button class="btn primary sm" @click="exportPack">导出证据包</button>
          </div>
          <div v-if="catalog" class="panel-pad" style="white-space: pre-wrap; font-size: 13px">{{ catalog }}</div>
          <div v-if="!data.evidence.length" class="empty">暂无证据。发送催款函、盖章律师函、通话纪要、立案回执后会自动入链。</div>
          <table v-else class="data">
            <thead><tr><th>名称</th><th>类型</th><th>来源</th><th>哈希（SHA-256 前 16 位）</th><th>时间</th></tr></thead>
            <tbody><tr v-for="e in data.evidence" :key="e.id"><td>{{ e.name }}</td><td><span class="tag">{{ e.kind }}</span></td><td>{{ e.source || '—' }}</td><td style="font-family: monospace">{{ (e.hash || '').slice(0, 16) }}…</td><td>{{ fmtTime(e.createdAt) }}</td></tr></tbody>
          </table>
        </div>
        <div v-else class="table-wrap">
          <div v-if="!data.timeline.length" class="empty">暂无时间线。</div>
          <table v-else class="data">
            <thead><tr><th>时间</th><th>类型</th><th>事项</th><th>状态</th></tr></thead>
            <tbody><tr v-for="(it, i) in data.timeline" :key="i"><td>{{ fmtTime(it.at) }}</td><td>{{ it.kind }}</td><td>{{ it.title }}</td><td>{{ it.status }}</td></tr></tbody>
          </table>
        </div>
      </template>
    </div>
  </PageLayout>
</template>
