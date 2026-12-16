<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';

const user = useUserStore();
const ui = useUiStore();
const saving = ref(false);
const form = reactive({ name: '', profession: '', city: '', ageRange: '', needs: '' });
const PLAN = { free: '个人体验版', pro: '个人专业版', enterprise_basic: '企业基础版', enterprise_pro: '企业专业版', enterprise_max: '企业旗舰版' };
const planName = computed(() => PLAN[user.user && user.user.planCode] || '个人体验版');

function fill() {
  const u = user.user || {};
  Object.assign(form, { name: u.name || '', profession: u.profession || '', city: u.city || '', ageRange: u.ageRange || '', needs: u.needs || '' });
}
onMounted(async () => {
  if (!user.user) { const ok = await user.requireLogin(); if (ok) { await user.refresh(); fill(); } return; }
  fill();
});
async function save() {
  saving.value = true;
  try { const r = await api.put('/users/info', { ...form }); user.user = r.user; ui.toast('资料已保存', 'ok'); } catch (e) { ui.toast(e.message, 'err'); } finally { saving.value = false; }
}
</script>

<template>
  <PageLayout title="个人中心" subtitle="管理个人资料、会员权益与成长进度">
    <div v-if="!user.user" class="panel"><div class="empty">登录后查看个人中心<br /><button class="btn primary" style="margin-top: 12px" @click="user.requireLogin().then((ok) => ok && (user.refresh(), fill()))">登录</button></div></div>
    <div v-else style="display: grid; grid-template-columns: 1fr 340px; gap: 16px; align-items: flex-start">
      <div class="panel panel-pad">
        <div style="font-weight: 700; margin-bottom: 12px">个人资料</div>
        <div class="grid2">
          <div class="form-row"><label>姓名 / 称呼</label><input v-model="form.name" placeholder="如何称呼您" /></div>
          <div class="form-row"><label>职业</label><input v-model="form.profession" placeholder="如：企业法务 / 创业者 / 员工" /></div>
          <div class="form-row"><label>所在城市</label><input v-model="form.city" placeholder="如：北京" /></div>
          <div class="form-row"><label>年龄段</label>
            <select v-model="form.ageRange"><option value="">不填写</option><option v-for="a in ['18–25', '26–35', '36–45', '46–55', '55 以上']" :key="a">{{ a }}</option></select>
          </div>
          <div class="form-row" style="grid-column: 1 / -1"><label>需求意向</label><input v-model="form.needs" placeholder="如：合同审查、债权催收、劳动用工" /></div>
        </div>
        <button class="btn primary" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存资料' }}</button>
      </div>
      <div>
        <div class="panel panel-pad" style="margin-bottom: 14px; background: linear-gradient(135deg, #e9fbf8, #f1f9ff)">
          <div style="display: flex; align-items: center; gap: 12px">
            <div class="lawyer-avatar">{{ (user.user.name || user.user.phone).slice(-2) }}</div>
            <div>
              <div style="font-weight: 700; font-size: 15px">{{ user.user.name }}</div>
              <div style="font-size: 12.5px; color: #7a8896">{{ user.user.phone }}</div>
            </div>
          </div>
          <div style="margin-top: 14px; display: flex; gap: 10px">
            <div style="flex: 1; background: #fff; border-radius: 10px; padding: 10px 12px"><div style="font-size: 11.5px; color: #8a97a5">当前套餐</div><div style="font-weight: 700; color: #0a9e95">{{ planName }}</div></div>
            <div style="flex: 1; background: #fff; border-radius: 10px; padding: 10px 12px"><div style="font-size: 11.5px; color: #8a97a5">律豆</div><div style="font-weight: 700; color: #0a9e95">{{ user.user.beans || 0 }}</div></div>
          </div>
        </div>
        <div class="panel">
          <router-link to="/growth" class="list-row"><Icon name="crown" :size="16" /><div class="grow"><div class="name">成长中心</div><div class="meta">签到 · 任务 · 等级权益</div></div><Icon name="right" :size="14" /></router-link>
          <router-link to="/member" class="list-row"><Icon name="gift" :size="16" /><div class="grow"><div class="name">会员与套餐</div><div class="meta">个人会员 / 企业会员</div></div><Icon name="right" :size="14" /></router-link>
          <router-link to="/settings" class="list-row"><Icon name="settings" :size="16" /><div class="grow"><div class="name">设置与回复偏好</div><div class="meta">回答风格 · 协议 · 兑换码</div></div><Icon name="right" :size="14" /></router-link>
        </div>
      </div>
    </div>
  </PageLayout>
</template>
