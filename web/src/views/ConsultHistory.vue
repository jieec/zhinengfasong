<script setup>
import { onMounted, ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUiStore } from '../stores/ui';
import { fmtTime } from '../utils/md';

const ui = useUiStore();
const list = ref([]);
const loading = ref(true);
const ST = { pending_pay: ['待支付', 'warn'], confirmed: ['已确认 · 等待律师来电', 'ok'], done: ['已完成', 'gray'], cancelled: ['已取消', 'gray'] };

async function load() {
  loading.value = true;
  try { const r = await api.get('/consultations'); list.value = r.consultations || []; } catch (e) { ui.toast(e.message, 'err'); } finally { loading.value = false; }
}
onMounted(load);

async function pay(c) {
  ui.openPay({
    title: '支付咨询费用', subject: `${c.lawyerName || '律师'} · ${c.minutes} 分钟电话咨询`, amount: c.orderAmount || 0,
    onPaid: async () => {
      if (c.orderId) await api.post('/orders/' + c.orderId + '/pay');
      await api.post('/consultations/' + c.id + '/pay');
      ui.closePay(); ui.toast('支付成功，律师将与你联系', 'ok'); load();
    },
  });
}
</script>

<template>
  <PageLayout title="我的咨询" subtitle="查看律师预约记录、支付状态与咨询安排">
    <template #actions><router-link to="/consult-lawyer" class="btn primary">预约新咨询</router-link></template>
    <div class="panel">
      <div v-if="loading" class="empty">加载中…</div>
      <div v-else-if="!list.length" class="empty">暂无咨询记录。<router-link to="/consult-lawyer" style="color: #0a9e95">去预约律师</router-link></div>
      <div v-for="c in list" :key="c.id" class="list-row">
        <div class="lawyer-avatar" style="width: 42px; height: 42px; font-size: 16px">{{ (c.lawyerName || '律').slice(0, 1) }}</div>
        <div class="grow">
          <div class="name">{{ c.lawyerName }} <span style="font-weight: 400; color: #7a8896">· {{ c.lawyerFirm }}</span></div>
          <div class="meta">{{ c.question }}</div>
          <div class="meta">预约 {{ c.minutes }} 分钟电话 · {{ c.needType || '法律咨询' }} · {{ fmtTime(c.createdAt) }}</div>
        </div>
        <span class="tag" :class="(ST[c.status] || ['', ''])[1]">{{ (ST[c.status] || [c.status])[0] }}</span>
        <button v-if="c.status === 'pending_pay'" class="btn primary sm" @click="pay(c)">继续支付 ¥{{ c.orderAmount || '' }}</button>
      </div>
    </div>
  </PageLayout>
</template>
