<script setup>
import { onMounted, ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';

const user = useUserStore();
const ui = useUiStore();
const tab = ref('personal');
const plans = ref([]);
const quota = ref(null);
const loading = ref(true);

onMounted(async () => {
  try {
    const r = await api.get('/plans'); plans.value = r.plans || [];
    if (user.user) { try { const q = await api.get('/quota'); quota.value = q.quota || null; } catch (_) {} }
  } catch (e) { ui.toast(e.message, 'err'); } finally { loading.value = false; }
});
function visible(p) { return tab.value === 'personal' ? p.audience === 'personal' : p.audience === 'enterprise'; }

async function buy(plan) {
  if (!user.user) { const ok = await user.requireLogin(); if (!ok) return; }
  if (plan.price === 0) return ui.toast('当前为默认免费套餐');
  try {
    const r = await api.post('/orders', { planId: plan.id, channel: 'wechat' });
    ui.openPay({
      title: '开通会员', subject: r.order.subject, amount: r.order.amount,
      onPaid: async () => {
        const res = await api.post('/orders/' + r.order.id + '/pay');
        if (res.user) user.user = res.user;
        ui.closePay(); ui.toast('支付成功，会员权益已生效', 'ok');
      },
    });
  } catch (e) { ui.toast(e.message, 'err'); }
}
</script>

<template>
  <PageLayout title="会员与套餐" subtitle="个人会员 / 企业会员，在线开通，支付即同意《销售合同》">
    <div class="tabs">
      <button class="tab" :class="{ on: tab === 'personal' }" @click="tab = 'personal'">个人会员</button>
      <button class="tab" :class="{ on: tab === 'enterprise' }" @click="tab = 'enterprise'">企业会员</button>
    </div>
    <div v-if="quota" class="panel panel-pad" style="margin-bottom: 16px">
      <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 10px">
        <span style="font-weight: 700">我的套餐权益使用情况</span>
        <span class="tag ok">{{ quota.plan === 'free' ? '免费版' : quota.plan === 'pro' ? '个人专业版' : '企业版' }}</span>
        <span style="font-size: 12px; color: #8a97a5">付费套餐按自然年统计，免费版按月统计</span>
      </div>
      <div class="quota-grid">
        <div v-for="it in quota.items" :key="it.kind" class="quota-item">
          <div class="qi-head"><span>{{ it.label }}</span><span class="qi-num" :class="{ full: it.remaining <= 0 }">{{ it.used }} / {{ it.limit }}</span></div>
          <div class="qi-bar"><i :style="{ width: Math.min(100, Math.round(it.used / Math.max(1, it.limit) * 100)) + '%' }"></i></div>
          <div class="qi-sub">{{ it.remaining > 0 ? '剩余 ' + it.remaining + ' 次' : '已用完，升级套餐可继续使用' }}</div>
        </div>
      </div>
    </div>
    <div v-if="loading" class="panel"><div class="empty">加载中…</div></div>
    <div v-else class="plan-grid">
      <div v-for="p in plans.filter(visible)" :key="p.id" class="plan" :class="{ hot: p.code === 'pro' || p.badge }">
        <span v-if="p.badge" class="badge">{{ p.badge }}</span>
        <h3>{{ p.name }}</h3>
        <div class="price">¥{{ Number(p.price).toLocaleString() }}<small> / {{ p.period }}</small></div>
        <div style="font-size: 12px; color: #8a97a5">{{ p.audience === 'enterprise' ? '适合企业法务团队' : '适合个人与个体经营者' }}</div>
        <ul>
          <li v-for="f in p.features" :key="f">{{ f }}</li>
        </ul>
        <button class="btn grad block" @click="buy(p)">{{ p.price === 0 ? '免费使用' : (user.user && user.user.planCode === p.code ? '当前套餐 · 续费' : '立即开通') }}</button>
      </div>
    </div>
  </PageLayout>
</template>
