<script setup>
import { ref } from 'vue';
import { useUiStore } from '../stores/ui';
import Icon from './Icon.vue';

const ui = useUiStore();
const channel = ref('wechat');
const paying = ref(false);
const channels = [['wechat', '微信支付'], ['alipay', '支付宝'], ['unionpay', '银联支付']];

async function confirm() {
  if (!ui.pay || paying.value) return;
  paying.value = true;
  try { await ui.pay.onPaid(channel.value); } catch (e) { ui.toast(e.message || '支付失败', 'err'); } finally { paying.value = false; }
}
function close() { ui.closePay(); }
</script>

<template>
  <div v-if="ui.pay" class="modal-mask" @click.self="close()">
    <div class="pay-box">
      <button class="icon-btn" style="position: absolute; right: 14px; top: 14px" @click="close()"><Icon name="close" :size="18" /></button>
      <h3>{{ ui.pay.title || '收银台' }}</h3>
      <div style="font-size: 12.5px; color: #7a8896">{{ ui.pay.subject }}</div>
      <div class="amt">¥{{ Number(ui.pay.amount || 0).toLocaleString() }}</div>
      <div class="qr-box"></div>
      <div class="pay-channels">
        <button v-for="c in channels" :key="c[0]" class="pay-channel" :class="{ on: channel === c[0] }" @click="channel = c[0]">{{ c[1] }}</button>
      </div>
      <div style="font-size: 11.5px; color: #9aa7b4; margin-bottom: 12px">支付即同意《销售合同》 · 演示环境模拟支付，不产生真实扣款</div>
      <button class="btn grad block lg" :disabled="paying" @click="confirm">{{ paying ? '支付确认中…' : '我已完成支付（模拟）' }}</button>
    </div>
  </div>
</template>
