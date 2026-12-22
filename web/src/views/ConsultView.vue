<script setup>
import { onMounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import TopNav from '../components/TopNav.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';
import { useUserStore } from '../stores/user';
import { useUiStore } from '../stores/ui';

const router = useRouter();
const user = useUserStore();
const ui = useUiStore();

const question = ref('');
const region = ref('全部地区');
const needType = ref('');
const cats = ['合同纠纷', '劳动争议', '婚姻家事', '债权债务', '交通事故', '公司法务'];
const moreCats = ['房产纠纷', '知识产权', '其他'];
const showMore = ref(false);
const regions = ['全部地区', '北京', '上海', '深圳', '杭州', '成都'];
const specs = ['全部领域', '合同纠纷', '债权债务', '劳动争议', '婚姻家事', '公司法务', '交通事故', '知识产权', '房产纠纷'];
const yearsOpts = ['不限', '5 年以下', '5–10 年', '10 年以上'];
const filter = reactive({ region: '全部地区', specialty: '全部领域', years: '不限' });
const lawyers = ref([]);
const loading = ref(false);

const booking = ref(null);
const bk = reactive({ minutes: 30, phone: '', question: '', region: '北京', needType: '合同纠纷' });
const submitting = ref(false);

async function loadLawyers() {
  loading.value = true;
  try {
    const r = await api.get('/lawyers', { region: filter.region, specialty: filter.specialty, years: filter.years });
    lawyers.value = r.lawyers || [];
  } catch (_) { lawyers.value = []; } finally { loading.value = false; }
}
watch(() => [filter.region, filter.specialty, filter.years], loadLawyers);
onMounted(loadLawyers);

function openBooking(l) {
  booking.value = l;
  bk.minutes = 30;
  bk.phone = user.user ? user.user.phone : '';
  bk.question = question.value.trim();
  bk.region = l.region || '北京';
  bk.needType = needType.value || (l.specialties && l.specialties[0]) || '合同纠纷';
}
async function submitBooking() {
  if (!user.user) { const ok = await user.requireLogin(); if (!ok) return; bk.phone = user.user.phone; }
  if (!/^1\d{10}$/.test(bk.phone.trim())) return ui.toast('请填写正确的 11 位联系电话', 'err');
  if (bk.question.trim().length < 10) return ui.toast('请至少填写 10 个字的咨询问题', 'err');
  submitting.value = true;
  try {
    const r = await api.post('/consultations', {
      lawyerId: booking.value.id, phone: bk.phone.trim(), question: bk.question.trim(), minutes: bk.minutes, region: bk.region, needType: bk.needType,
    });
    booking.value = null;
    ui.openPay({
      title: '支付咨询费用', subject: r.order.subject, amount: r.order.amount,
      onPaid: async () => {
        await api.post('/orders/' + r.order.id + '/pay');
        await api.post('/consultations/' + r.consultation.id + '/pay');
        ui.closePay();
        ui.toast('预约成功，律师将与你联系', 'ok');
        router.push('/consult-lawyer/history');
      },
    });
  } catch (e) { ui.toast(e.message, 'err'); } finally { submitting.value = false; }
}
</script>

<template>
  <div class="shell">
    <div class="main-wrap">
      <TopNav />
      <div class="consult-page">
        <div class="consult-hero">
          <div class="consult-left">
            <span class="eyebrow"><Icon name="scale" :size="13" /> 智数 · 专业法律服务</span>
            <h1>把你的困扰<br /><span class="teal">交给专业的人</span></h1>
            <p>先描述你的情况，我们按领域与地区匹配律师。一次电话，理清问题边界与下一步，不必先弄懂法律术语。</p>
            <div class="consult-steps">
              <div class="st"><span class="n">1</span> 描述问题</div><span class="dash"></span>
              <div class="st"><span class="n">2</span> 匹配律师</div><span class="dash"></span>
              <div class="st"><span class="n">3</span> 电话沟通</div>
            </div>
          </div>
          <div class="consult-form-card">
            <div class="top">
              <div>
                <h3>描述法律问题，<span class="teal">真人专家</span> 电话咨询</h3>
                <div class="sub">越具体越好，专家会带着方案回电。</div>
              </div>
              <select v-model="region" class="region-select">
                <option v-for="r in regions" :key="r" :value="r">{{ r }}</option>
              </select>
            </div>
            <div class="consult-textarea-wrap">
              <textarea v-model="question" maxlength="1000" placeholder="例如：公司拖欠三个月工资，我想申请劳动仲裁，需要准备哪些材料？"></textarea>
              <div class="count">{{ question.length }} / 1000</div>
            </div>
            <div class="consult-cats">
              <span v-for="c in (showMore ? [...cats, ...moreCats] : cats)" :key="c" class="cat" :class="{ on: needType === c }" @click="needType = needType === c ? '' : c">{{ c }}</span>
              <span class="cat" @click="showMore = !showMore">{{ showMore ? '收起' : '更多' }} <Icon :name="showMore ? 'down' : 'right'" :size="11" /></span>
            </div>
            <button class="consult-submit" @click="openBooking(lawyers[0] || { id: '', name: '专业律师', region, specialties: [] })">
              立即预约 <span class="free">限时免费</span>
            </button>
            <div class="secure"><Icon name="lock" :size="12" /> 全程加密 · 信息仅用于本次咨询</div>
          </div>
        </div>

        <div class="trust-bar">
          <div class="trust-item"><div class="ti"><Icon name="shield" :size="17" /></div><div><div class="tt">实名认证</div><div class="ts">执业证照核验，一人一号</div></div></div>
          <div class="trust-item"><div class="ti"><Icon name="lock" :size="17" /></div><div><div class="tt">隐私保护</div><div class="ts">全程加密，号码仅通话时可见</div></div></div>
          <div class="trust-item"><div class="ti"><Icon name="star" :size="17" /></div><div><div class="tt">服务保障</div><div class="ts">沟通不满意，可免费更换律师</div></div></div>
        </div>

        <div class="section-title">精选律师</div>
        <div class="lawyer-layout">
          <aside class="filter-panel">
            <div class="grp">
              <h5>地区</h5>
              <select v-model="filter.region"><option v-for="r in regions" :key="r">{{ r }}</option></select>
            </div>
            <div class="grp">
              <h5>专业特长</h5>
              <select v-model="filter.specialty"><option v-for="s in specs" :key="s">{{ s }}</option></select>
            </div>
            <div class="grp">
              <h5>执业年限</h5>
              <select v-model="filter.years"><option v-for="y in yearsOpts" :key="y">{{ y }}</option></select>
            </div>
            <button class="btn ghost sm block" @click="Object.assign(filter, { region: '全部地区', specialty: '全部领域', years: '不限' })">重置筛选</button>
          </aside>
          <div class="lawyer-list">
            <div v-if="loading" class="empty">加载中…</div>
            <div v-else-if="!lawyers.length" class="empty">暂无符合条件的律师，试试重置筛选。</div>
            <div v-for="l in lawyers" :key="l.id" class="lawyer-row">
              <div class="lawyer-avatar">{{ l.name.slice(0, 1) }}</div>
              <div class="lawyer-main">
                <div class="nm"><router-link :to="'/consult-lawyer/' + l.id">{{ l.name }}</router-link> <small>执业 {{ l.years }} 年</small><span v-if="l.verified" class="tag ok">执业证已核验</span></div>
                <div class="firm">{{ l.firm }} · {{ l.region }}</div>
                <div class="tags"><span v-for="s in l.specialties" :key="s" class="tag ok">{{ s }}</span></div>
                <div class="bio">{{ l.bio }}</div>
              </div>
              <div class="lawyer-price">
                <div class="p">¥{{ l.price }}<small> / 次</small></div>
                <div class="t">30 分钟电话咨询</div>
                <button class="btn outline sm" @click="openBooking(l)">预约咨询</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 预约弹窗 -->
    <div v-if="booking" class="modal-mask" @click.self="booking = null">
      <div class="login-box" style="width: 480px">
        <button class="close" @click="booking = null"><Icon name="close" :size="18" /></button>
        <h3>预约律师</h3>
        <div class="lawyer-row" style="margin: 14px 0 16px; box-shadow: none; background: #f6fbfa">
          <div class="lawyer-avatar">{{ (booking.name || '律').slice(0, 1) }}</div>
          <div class="lawyer-main">
            <div class="nm">{{ booking.name }} <small v-if="booking.years">执业 {{ booking.years }} 年</small></div>
            <div class="firm">{{ booking.firm || '智数合作律所' }}<span v-if="booking.region"> · {{ booking.region }}</span></div>
          </div>
        </div>
        <div class="form-row">
          <label>咨询时长</label>
          <select v-model.number="bk.minutes">
            <option :value="30">30 分钟电话咨询 · ¥{{ booking.price || 199 }}</option>
            <option :value="60">60 分钟电话咨询 · ¥{{ (booking.price || 199) * 2 }}</option>
          </select>
        </div>
        <div class="form-row">
          <label>联系电话</label>
          <input v-model="bk.phone" maxlength="11" placeholder="律师将通过该号码与您联系" />
        </div>
        <div class="form-row">
          <label>想咨询的问题（至少 10 个字）</label>
          <textarea v-model="bk.question" placeholder="例如：公司拖欠三个月工资，我想申请劳动仲裁，需要准备哪些材料？"></textarea>
        </div>
        <div class="grid2">
          <div class="form-row">
            <label>咨询地区</label>
            <select v-model="bk.region"><option v-for="r in regions.filter((x) => x !== '全部地区')" :key="r">{{ r }}</option></select>
          </div>
          <div class="form-row">
            <label>需求类型</label>
            <select v-model="bk.needType"><option v-for="c in [...cats, ...moreCats]" :key="c">{{ c }}</option></select>
          </div>
        </div>
        <button class="btn grad block lg" :disabled="submitting" @click="submitBooking">{{ submitting ? '提交中…' : '确认预约并支付' }}</button>
      </div>
    </div>
  </div>
</template>
