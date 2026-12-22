<script setup>
import { onMounted, reactive, ref } from 'vue';

defineEmits(['close']);
const dialog = ref(null);
const fields = reactive({ name: '', phone: '', code: '', license: '', years: '', firm: '', association: '', areas: [], bio: '', agreed: false });
const areas = ['合同纠纷', '债权债务', '劳动用工', '婚姻家事', '公司治理', '知识产权', '房产纠纷', '其他'];
const verifiedPhone = ref('');
const error = ref('');
const ticket = ref(null);
const demoCode = '246810';
onMounted(() => dialog.value.showModal());

function getCode() {
  if (!/^1[3-9]\d{9}$/.test(fields.phone)) {
    dialog.value.querySelector('input[type=tel]').reportValidity();
    return;
  }
  verifiedPhone.value = fields.phone;
  error.value = '';
}

function submit() {
  if (verifiedPhone.value !== fields.phone || fields.code !== demoCode) {
    error.value = '请为当前手机号获取模拟验证码并正确填写。';
    return;
  }
  if (!fields.areas.length || fields.areas.length > 5) {
    error.value = '请选择 1 至 5 个专长领域。';
    return;
  }
  // 仅保存演示回执，不持久化姓名、证号、手机号、简介及验证码。
  const record = {
    id: 'DEMO-' + Date.now(),
    status: '待审核',
    areas: fields.areas,
    createdAt: new Date().toISOString()
  };
  try {
    localStorage.setItem('recruit:' + record.id, JSON.stringify(record));
    ticket.value = record;
  } catch {
    error.value = '浏览器未允许本地存储，工单未生成。请允许后重试。';
  }
}
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" aria-labelledby="recruit-title" @close="$emit('close')">
      <header>
        <h2 id="recruit-title">律师招募</h2>
        <span>模拟提交</span>
        <button type="button" aria-label="关闭" @click="dialog.close()">×</button>
      </header>
      <div v-if="ticket" class="result" role="status">
        <h3>模拟提交成功 · {{ ticket.status }}</h3>
        本地工单号 {{ ticket.id }}
        <p>仅在此浏览器保存演示回执，未向平台提交资料，不会收到审核通知。</p>
      </div>
      <form v-else @submit.prevent="submit" @input="error = ''">
        <div class="benefits">
          <div><b>专长展示</b>让咨询者了解你的服务方向</div>
          <div><b>材料归整</b>集中核对委托人提供的资料</div>
          <div><b>进度跟踪</b>按事项梳理每一次沟通</div>
        </div>
        <h3>入驻流程</h3>
        <ol><li>填写申请资料</li><li>平台核验资质</li><li>通过后开通服务</li></ol>
        <h3>入驻申请</h3>
        <p>仅演示第一步，请使用虚构资料。除证照外均为必填，不发送短信。</p>
        <div class="fields">
          <label>姓名<input required v-model.trim="fields.name" pattern=".*\S.*" maxlength="32" autocomplete="off"></label>
          <label>手机号<input type="tel" required v-model.trim="fields.phone" pattern="1[3-9][0-9]{9}" maxlength="11" placeholder="11 位手机号"></label>
          <div><label for="recruit-code">验证码</label>
            <div class="code"><input id="recruit-code" required v-model="fields.code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="6 位数字">
              <button type="button" @click="getCode">获取模拟码</button>
            </div>
            <small v-if="verifiedPhone && fields.phone === verifiedPhone">本地模拟验证码 {{ demoCode }}</small>
          </div>
          <label>执业证号<input v-model.trim="fields.license" required pattern=".*\S.*" maxlength="40" placeholder="请使用虚构证号"></label>
          <label>执业年限<input type="number" v-model="fields.years" required min="0" step="1" placeholder="完整年数"></label>
          <label>律师事务所<input v-model.trim="fields.firm" required pattern=".*\S.*" maxlength="80"></label>
          <label>所属律协<input v-model.trim="fields.association" required pattern=".*\S.*" maxlength="80"></label>
          <label>执业证照<button type="button" disabled>＋ 上传占位 · 演示不收集证照</button></label>
        </div>
        <fieldset>
          <legend>专长领域（已选 {{ fields.areas.length }}/5）</legend>
          <label v-for="area in areas" :key="area">
            <input type="checkbox" :value="area" v-model="fields.areas" :disabled="fields.areas.length >= 5 && !fields.areas.includes(area)">{{ area }}
          </label>
        </fieldset>
        <label>个人简介<textarea v-model.trim="fields.bio" rows="2" maxlength="500" required placeholder="简述擅长的业务及工作经验" @input="$event.target.setCustomValidity($event.target.value.trim() ? '' : '请填写个人简介')"></textarea></label>
        <label class="agree"><input type="checkbox" v-model="fields.agreed" required>我同意演示入驻协议，仅在本机保存工单编号、状态、时间和专长，不开通真实服务。</label>
        <p v-if="error" role="alert">{{ error }}</p>
        <button class="submit">模拟提交</button>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
dialog { margin: auto; padding: 0; border: 0; border-radius: 18px; width: min(800px, 94vw); max-height: 92dvh; color: var(--text); font-size: 15px; line-height: 1.6; overscroll-behavior: contain; }
dialog::backdrop { background: var(--scrim); }
header, .code, .agree, fieldset label { display: flex; align-items: center; gap: 10px; }
header { position: sticky; top: 0; background: white; padding: 16px 24px; border-bottom: 1px solid var(--line); z-index: 1; }
header button { margin-left: auto; font-size: 26px; line-height: 1; width: 34px; }
header span { border-radius: 8px; padding: 3px 8px; background: var(--brand-soft); color: var(--brand-ink); }
h2, h3, b { color: var(--title); margin: 0; }
h3 { margin: 16px 0 6px; }
form, .result { padding: 18px 24px 24px; }
.benefits, ol, .fields { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
.benefits > div { border-radius: 12px; background: var(--brand-softer); padding: 12px; }
b { display: block; font-size: 17px; }
ol { margin: 0; padding: 0; list-style-position: inside; color: var(--brand-ink); }
p { margin: 0 0 12px; color: var(--muted); }
.fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
input:not([type=checkbox]), textarea, .fields button { display: block; width: 100%; min-width: 0; margin-top: 4px; padding: 8px 12px; border: 1px solid var(--line-2); border-radius: 10px; font: inherit; }
.fields button { background: var(--bg-soft); }
.code button { flex: none; width: auto; color: var(--brand-ink); }
small { color: var(--brand-ink); font-size: 14px; }
fieldset { border: 0; display: flex; flex-wrap: wrap; gap: 6px; margin: 14px 0; padding: 6px 0 0; }
fieldset label { position: relative; padding: 5px 10px; border: 1px solid var(--line-2); border-radius: 10px; cursor: pointer; }
fieldset input { position: absolute; opacity: 0; }
fieldset label:focus-within { outline: 2px solid var(--brand-deep); }
fieldset label:has(:disabled) { opacity: .55; cursor: default; }
fieldset label:has(:checked), .submit { color: white; background: var(--brand); border-color: var(--brand); font-weight: 600; }
.agree { margin: 14px 0; }
.agree input { flex: none; width: 18px; height: 18px; accent-color: var(--brand); }
.submit { padding: 12px; width: 100%; border-radius: 10px; font-size: 16px; }
.submit:hover { background: var(--brand-deep); }
[role=alert] { color: var(--danger); }
@media (max-width: 650px) {
  form, header { padding: 14px; }
  .fields, .benefits, ol { grid-template-columns: 1fr; gap: 8px; }
  b { display: inline; margin-right: 8px; }
}
</style>
