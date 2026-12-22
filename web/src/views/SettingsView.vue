<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import PageLayout from '../components/PageLayout.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';

const router = useRouter();
const user = useUserStore();
const ui = useUiStore();
const prefs = reactive({ style: 'professional', length: 'detailed', citeLaws: true, useCases: true, askClarify: true });
const saving = ref(false);
const redeemCode = ref('');
const feedback = ref('');
const shares = ref([]);

const PLAN = { free: '个人体验版', pro: '个人专业版', enterprise_basic: '企业基础版', enterprise_pro: '企业专业版', enterprise_max: '企业旗舰版' };
const planName = computed(() => PLAN[user.user && user.user.planCode] || '个人体验版');

onMounted(async () => {
  if (!user.user) { user.requireLogin().then((ok) => ok && load()); return; }
  await load();
});
async function load() {
  try { const p = await api.get('/users/reply_preferences'); Object.assign(prefs, p); } catch (_) {}
  try { const s = await api.get('/shares'); shares.value = s.shares || []; } catch (_) { shares.value = []; }
}
async function save() {
  saving.value = true;
  try { await user.savePrefs({ ...prefs }); ui.toast('偏好已保存', 'ok'); } catch (e) { ui.toast(e.message, 'err'); } finally { saving.value = false; }
}
async function logout() {
  await user.logout(); ui.toast('已退出登录', 'ok'); router.push('/chat');
}
async function exportAccount() {
  try {
    const dump = await api.get('/users/export');
    const blob = new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'zhishu-account.json'; a.click();
    ui.toast('账号数据已导出', 'ok');
  } catch (e) { ui.toast(e.message, 'err'); }
}
async function cancelAccount() {
  if (!window.confirm('注销后将删除本账号的对话、文件与文书，且不可恢复。确认继续？')) return;
  try {
    await api.post('/users/cancel', { confirmed: true });
    await user.logout();
    ui.toast('账号已注销', 'ok');
    router.push('/chat');
  } catch (e) { ui.toast(e.message, 'err'); }
}
async function sendFeedback() {
  if (!feedback.value.trim()) return ui.toast('请填写反馈内容', 'err');
  try { await api.post('/feedback', { content: feedback.value.trim() }); feedback.value = ''; ui.toast('反馈已提交', 'ok'); }
  catch (e) { ui.toast(e.message, 'err'); }
}
async function revokeShare(id) {
  try { await api.post('/shares/' + id + '/revoke'); ui.toast('分享已撤销', 'ok'); load(); }
  catch (e) { ui.toast(e.message, 'err'); }
}
async function redeem() {
  if (!redeemCode.value.trim()) return ui.toast('请输入兑换码', 'err');
  try { const r = await api.post('/redemption_codes/receive', { code: redeemCode.value.trim() }); ui.toast(r.message || '兑换成功', 'ok'); redeemCode.value = ''; await user.refresh(); } catch (e) { ui.toast(e.message, 'err'); }
}
</script>

<template>
  <PageLayout title="设置" subtitle="账号、回复偏好、协议与兑换">
    <div v-if="!user.user" class="panel"><div class="empty">登录后管理个人设置<br /><button class="btn primary" style="margin-top: 12px" @click="user.requireLogin().then((ok) => ok && load())">登录</button></div></div>
    <div v-else style="display: grid; grid-template-columns: 1.4fr 1fr; gap: 16px">
      <div>
        <div class="panel panel-pad" style="margin-bottom: 14px">
          <div style="font-weight: 700; margin-bottom: 4px">回复偏好</div>
          <div style="font-size: 12.5px; color: #8a97a5; margin-bottom: 10px">设置 AI 律师回答的风格、详细程度与引用习惯</div>
          <div class="switch-row">
            <div><div class="t">回答风格</div><div class="s">专业严谨 / 通俗易懂 / 简明直接</div></div>
            <div class="seg">
              <button v-for="s in [['professional', '专业'], ['plain', '通俗'], ['concise', '简明']]" :key="s[0]" :class="{ on: prefs.style === s[0] }" @click="prefs.style = s[0]">{{ s[1] }}</button>
            </div>
          </div>
          <div class="switch-row">
            <div><div class="t">回答详细程度</div><div class="s">详细分析会给出完整法律依据与操作步骤</div></div>
            <div class="seg">
              <button v-for="s in [['detailed', '详尽'], ['concise', '简约']]" :key="s[0]" :class="{ on: prefs.length === s[0] }" @click="prefs.length = s[0]">{{ s[1] }}</button>
            </div>
          </div>
          <div class="switch-row">
            <div><div class="t">引用法律依据</div><div class="s">回答中列出相关法条</div></div>
            <div class="seg"><button :class="{ on: prefs.citeLaws }" @click="prefs.citeLaws = true">开启</button><button :class="{ on: !prefs.citeLaws }" @click="prefs.citeLaws = false">关闭</button></div>
          </div>
          <div class="switch-row">
            <div><div class="t">参考类案与实务口径</div><div class="s">结合类案裁判倾向给出建议</div></div>
            <div class="seg"><button :class="{ on: prefs.useCases }" @click="prefs.useCases = true">开启</button><button :class="{ on: !prefs.useCases }" @click="prefs.useCases = false">关闭</button></div>
          </div>
          <div class="switch-row">
            <div><div class="t">信息不足时先追问</div><div class="s">关键事实缺失时先提问再给结论</div></div>
            <div class="seg"><button :class="{ on: prefs.askClarify }" @click="prefs.askClarify = true">开启</button><button :class="{ on: !prefs.askClarify }" @click="prefs.askClarify = false">关闭</button></div>
          </div>
          <div style="margin-top: 14px"><button class="btn primary" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存偏好' }}</button></div>
        </div>

        <div class="panel panel-pad">
          <div style="font-weight: 700; margin-bottom: 10px">兑换码</div>
          <div style="display: flex; gap: 8px">
            <input v-model="redeemCode" placeholder="输入兑换码，如 ZHISHU-PRO-2026" style="flex: 1; height: 38px; border: 1px solid #e2ecea; border-radius: 9px; padding: 0 12px; outline: none" />
            <button class="btn primary" @click="redeem">确认兑换</button>
          </div>
          <div style="font-size: 12px; color: #8a97a5; margin-top: 8px">演示可用兑换码：ZHISHU-PRO-2026（个人专业版）、ZHISHU-TEAM-2026（企业基础版）、ZHISHU-BEANS-500（500 律豆）</div>
        </div>
      </div>

      <div>
        <div class="panel panel-pad" style="margin-bottom: 14px">
          <div style="display: flex; align-items: center; gap: 12px">
            <div class="lawyer-avatar">{{ (user.user.name || user.user.phone).slice(-2) }}</div>
            <div><div style="font-weight: 700">{{ user.user.name }}</div><div style="font-size: 12.5px; color: #7a8896">{{ user.user.phone }} · {{ planName }}</div></div>
          </div>
          <div style="margin-top: 12px; font-size: 12.5px; color: #7a8896">律豆：{{ user.user.beans || 0 }} · 邀请码：{{ user.user.inviteCode || '—' }}</div>
        </div>
        <div class="panel">
          <div class="list-row" style="cursor: pointer" @click="router.push('/profile')"><Icon name="user" :size="16" /><div class="grow"><div class="name">个人中心</div></div><Icon name="right" :size="14" /></div>
          <div class="list-row" style="cursor: pointer" @click="router.push('/member')"><Icon name="crown" :size="16" /><div class="grow"><div class="name">会员与套餐</div></div><Icon name="right" :size="14" /></div>
          <div class="list-row" style="cursor: pointer" @click="router.push('/redeem')"><Icon name="gift" :size="16" /><div class="grow"><div class="name">兑换码</div></div><Icon name="right" :size="14" /></div>
          <div class="list-row" style="cursor: pointer" @click="router.push('/growth')"><Icon name="crown" :size="16" /><div class="grow"><div class="name">成长中心</div></div><Icon name="right" :size="14" /></div>
          <div class="list-row" style="cursor: pointer" @click="router.push('/lawyer')"><Icon name="scale" :size="16" /><div class="grow"><div class="name">律师端</div></div><Icon name="right" :size="14" /></div>
          <div class="list-row" style="cursor: pointer" @click="router.push('/admin')"><Icon name="settings" :size="16" /><div class="grow"><div class="name">运营后台</div></div><Icon name="right" :size="14" /></div>
          <div class="list-row" style="cursor: pointer" @click="router.push('/tools')"><Icon name="file" :size="16" /><div class="grow"><div class="name">法律工具</div></div><Icon name="right" :size="14" /></div>
          <div class="list-row" style="cursor: pointer" @click="router.push('/notices')"><Icon name="message" :size="16" /><div class="grow"><div class="name">站内通知</div></div><Icon name="right" :size="14" /></div>
        </div>
        <div class="panel panel-pad" style="margin-top: 14px">
          <div style="font-weight: 700; margin-bottom: 8px">意见反馈</div>
          <textarea v-model="feedback" placeholder="请描述问题或建议" style="width: 100%; min-height: 72px; border: 1px solid #e2ecea; border-radius: 9px; padding: 8px"></textarea>
          <button class="btn outline sm" style="margin-top: 8px" @click="sendFeedback">提交反馈</button>
        </div>
        <div class="panel panel-pad" style="margin-top: 14px">
          <div style="font-weight: 700; margin-bottom: 8px">我的分享</div>
          <div v-if="!shares.length" style="font-size: 12.5px; color: #8a97a5">暂无分享</div>
          <div v-for="s in shares" :key="s.id" style="font-size: 12.5px; margin-bottom: 8px">
            {{ s.title }} · {{ s.revoked ? '已撤销' : ('有效至 ' + (s.expiresAt || '').slice(0, 10)) }}
            <button v-if="!s.revoked" class="btn ghost sm" @click="revokeShare(s.id)">撤销</button>
          </div>
        </div>
        <div class="panel panel-pad" style="margin-top: 14px; font-size: 12.5px; color: #7a8896; line-height: 1.9">
          <div><router-link to="/legal/terms">用户协议</router-link> · <router-link to="/legal/privacy">隐私政策</router-link> · <router-link to="/legal/service">服务协议</router-link></div>
          <div>内容由 AI 生成，仅供参考，不构成正式法律意见。</div>
        </div>
        <button class="btn outline block" style="margin-top: 14px" @click="exportAccount">导出我的数据</button>
        <button class="btn danger block" style="margin-top: 8px" @click="logout"><Icon name="logout" :size="14" /> 退出登录</button>
        <button class="btn danger block" style="margin-top: 8px" @click="cancelAccount">注销账号</button>
      </div>
    </div>
  </PageLayout>
</template>
