<script setup>
import { ref } from 'vue';
import PageLayout from '../components/PageLayout.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';

const user = useUserStore();
const ui = useUiStore();
const code = ref('');
const submitting = ref(false);

async function submit() {
  if (!user.user) { const ok = await user.requireLogin(); if (!ok) return; }
  if (!code.value.trim()) return ui.toast('请输入兑换码', 'err');
  submitting.value = true;
  try {
    const r = await api.post('/redemption_codes/receive', { code: code.value.trim() });
    ui.toast(r.message || '兑换成功', 'ok');
    code.value = '';
    await user.refresh();
  } catch (e) { ui.toast(e.message, 'err'); } finally { submitting.value = false; }
}
</script>

<template>
  <PageLayout title="兑换码" subtitle="输入兑换码，兑换对应会员权益">
    <div style="max-width: 620px">
      <div class="panel panel-pad">
        <div class="form-row">
          <label>兑换码</label>
          <div style="display: flex; gap: 8px">
            <input v-model="code" placeholder="请输入兑换码（区分大小写）" style="flex: 1" @keyup.enter="submit" />
            <button class="btn grad" :disabled="submitting" @click="submit">{{ submitting ? '兑换中…' : '确认兑换' }}</button>
          </div>
        </div>
        <div style="font-size: 12px; color: #8a97a5">兑换码区分大小写，请输入完整兑换码。演示可用：ZHISHU-PRO-2026 / ZHISHU-TEAM-2026 / ZHISHU-BEANS-500</div>
      </div>
      <div class="panel panel-pad" style="margin-top: 14px">
        <div style="font-weight: 700; margin-bottom: 8px">兑换规则</div>
        <div style="font-size: 13px; color: #5b6b7a; line-height: 2">
          1. 每个兑换码仅可使用一次，兑换后立即生效<br />
          2. 兑换的会员权益立即到账，有效期按套餐周期计算<br />
          3. 如有疑问，请联系客服
        </div>
      </div>
    </div>
  </PageLayout>
</template>
