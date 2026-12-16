<script setup>
import { onMounted, ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import { api } from '../api/http';

const stats = ref(null);
onMounted(async () => {
  try { const r = await api.get('/admin/stats'); stats.value = r.stats; } catch (_) {}
});
</script>

<template>
  <PageLayout title="运营后台" subtitle="平台核心指标总览（演示）">
    <div v-if="stats" class="stats-grid">
      <div class="stat"><div class="n">{{ stats.users }}</div><div class="l">注册用户</div></div>
      <div class="stat"><div class="n">{{ stats.conversations }}</div><div class="l">会话数</div></div>
      <div class="stat"><div class="n">{{ stats.messages }}</div><div class="l">消息数</div></div>
      <div class="stat"><div class="n">{{ stats.documents }}</div><div class="l">生成文书</div></div>
      <div class="stat"><div class="n">{{ stats.filings }}</div><div class="l">立案申请</div></div>
      <div class="stat"><div class="n">{{ stats.evidence }}</div><div class="l">证据项</div></div>
      <div class="stat"><div class="n">¥{{ Number(stats.ordersPaid || 0).toLocaleString() }}</div><div class="l">已支付订单金额</div></div>
      <div class="stat"><div class="n">{{ stats.agentRuns || 0 }}</div><div class="l">Agent 协作运行次数</div></div>
      <div class="stat"><div class="n">{{ stats.llmCalls || 0 }}</div><div class="l">模型调用记录</div></div>
    </div>
    <div v-else class="panel"><div class="empty">加载中…</div></div>
  </PageLayout>
</template>
