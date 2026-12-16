<script setup>
import { ref, watch } from 'vue';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';
import { api } from '../api/http';
import Icon from './Icon.vue';

const user = useUserStore();
const ui = useUiStore();
const phone = ref('');
const code = ref('');
const sending = ref(false);
const submitting = ref(false);
const countdown = ref(0);
let timer = null;

watch(() => user.loginOpen, (v) => {
  if (v) { phone.value = ''; code.value = ''; submitting.value = false; }
});

async function sendCode() {
  if (!/^1\d{10}$/.test(phone.value.trim())) return ui.toast('请输入正确的 11 位手机号', 'err');
  sending.value = true;
  try {
    const r = await api.post('/users/captcha', { phone: phone.value.trim() });
    ui.toast(r.message || '验证码已发送', 'ok');
    if (r.demo_code) code.value = r.demo_code;
    countdown.value = 60;
    clearInterval(timer);
    timer = setInterval(() => { countdown.value -= 1; if (countdown.value <= 0) clearInterval(timer); }, 1000);
  } catch (e) { ui.toast(e.message, 'err'); } finally { sending.value = false; }
}

async function submit() {
  if (!/^1\d{10}$/.test(phone.value.trim())) return ui.toast('请输入正确的 11 位手机号', 'err');
  if (!code.value.trim()) return ui.toast('请输入验证码', 'err');
  submitting.value = true;
  try {
    await user.login(phone.value.trim(), code.value.trim());
    ui.toast('登录成功', 'ok');
  } catch (e) { ui.toast(e.message, 'err'); } finally { submitting.value = false; }
}
</script>

<template>
  <div v-if="user.loginOpen" class="modal-mask" @click.self="user.closeLogin()">
    <div class="login-box">
      <button class="close" @click="user.closeLogin()"><Icon name="close" :size="18" /></button>
      <h3>登录智数</h3>
      <div class="login-hero">
        <div class="av"><img src="/brand/mascot.png" alt="智数" /></div>
        <h2>欢迎使用智数</h2>
        <p>一站式交付真实法律任务</p>
      </div>
      <div class="input-line">
        <span class="ico"><Icon name="phone" :size="16" /></span>
        <input v-model="phone" maxlength="11" placeholder="请输入手机号" @keyup.enter="submit" />
      </div>
      <div class="code-row">
        <div class="input-line">
          <span class="ico"><Icon name="shield" :size="16" /></span>
          <input v-model="code" maxlength="6" placeholder="请输入验证码" @keyup.enter="submit" />
        </div>
        <button class="code-btn" :disabled="countdown > 0 || sending" @click="sendCode">
          {{ countdown > 0 ? countdown + 's 后重发' : (sending ? '发送中…' : '发送验证码') }}
        </button>
      </div>
      <button class="login-btn" :disabled="submitting" @click="submit">{{ submitting ? '登录中…' : '登录' }}</button>
      <div class="login-foot">登录即表示您同意我们的 <a href="#/settings">服务条款</a> 和 <a href="#/settings">隐私政策</a></div>
    </div>
  </div>
</template>
