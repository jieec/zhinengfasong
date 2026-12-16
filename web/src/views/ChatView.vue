<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useChatStore } from '../stores/chat';
import { useUserStore } from '../stores/user';
import { api } from '../api/http';
import TopNav from '../components/TopNav.vue';
import SideBar from '../components/SideBar.vue';
import Composer from '../components/Composer.vue';
import MessageItem from '../components/MessageItem.vue';
import Icon from '../components/Icon.vue';

const route = useRoute();
const router = useRouter();
const chat = useChatStore();
const user = useUserStore();

const banners = ref([]);
const bannerIdx = ref(0);
const capSetB = ref(false);
const activeScene = ref('推荐');
let bannerTimer = null;

const CAP_A = [
  { icon: 'file', title: '智能合同审查', prompt: '请帮站在甲方的立场下，审查下这份合同，提炼出核心风险点，并返回修订版word文件。', desc: '请帮站在甲方的立场下，审查下这份合同，提炼出核心风险点，并返回修订版word文件。' },
  { icon: 'gavel', title: 'AI全流程线上立案', prompt: '对方拖欠我司货款一直不付，请帮我在人民法院在线服务网上线上立案。', desc: '对方拖欠我司货款一直不付，请帮我在人民法院在线服务网上线上立案。' },
  { icon: 'stamp', title: '盖章版律师函', prompt: '对方公司侵犯我司商标权，请起草一份律师函。', desc: '对方公司的微信公众号名称，侵犯我司商标权，请起草一份律师函。' },
  { icon: 'phone', title: '电话沟通谈判', prompt: '公司裁员，员工不同意补偿方案，并威胁要仲裁，请定制谈判策略，并和对方电话沟通。', desc: '公司裁员，员工不同意补偿方案，并威胁要仲裁，请定制谈判策略，并和对方电话沟通。' },
];
const CAP_B = [
  { icon: 'stamp', title: '发送催款函件', prompt: '请以我司法务的身份，给对方公司邮箱发送一个催款函，并电话通知对方尽快付清货款。', desc: '请以我司法务的身份，给对方公司邮箱发送一个催款函，并电话通知对方尽快付清货款。' },
  { icon: 'stamp', title: '催款律师函', prompt: '帮我出一个律师函，借钱给了一个朋友，当时有借条，到期好几年了，他一直不还钱。', desc: '帮我出一个律师函，借钱给了一个朋友，当时有借条，到期好几年了，他一直不还钱。' },
  { icon: 'gavel', title: '起诉财产保全', prompt: '刘某某拖欠我工程款不付，现在已经找不到人了，你有什么建议没？我想起诉他。', desc: '刘某某拖欠我工程款不付，现在已经找不到人了，你有什么建议没？我想起诉他。' },
  { icon: 'shield', title: '失信被执行查询', prompt: '帮我查一下对方公司是不是失信被执行人，以及有没有涉诉信息。', desc: '帮我查一下对方公司是不是失信被执行人，以及有没有涉诉信息。' },
];
const SCENES = ['推荐', '欠款追缴', '劳动用工', '合同文书', '法律咨询', '婚姻家事'];
const SCENE_CARDS = {
  欠款追缴: [
    { icon: 'stamp', title: '发送催款函', prompt: '对方公司拖欠我司货款 25000 元，合同总额 70000 已付 45000，请帮我催款。', desc: '对方公司拖欠我司货款 25000 元，合同总额 70000 已付 45000，请帮我催款。' },
    { icon: 'stamp', title: '催款律师函', prompt: '帮我出一个律师函，朋友借钱到期多年一直不还，有借条。', desc: '帮我出一个律师函，朋友借钱到期多年一直不还，有借条。' },
    { icon: 'gavel', title: '起诉并申请保全', prompt: '对方拖欠我工程款一直不付，我想起诉并申请财产保全。', desc: '对方拖欠我工程款一直不付，我想起诉并申请财产保全。' },
    { icon: 'phone', title: '催收电话谈判', prompt: '客户拖欠货款一直拖延，请定制催收谈判策略和话术。', desc: '客户拖欠货款一直拖延，请定制催收谈判策略和话术。' },
  ],
  劳动用工: [
    { icon: 'file', title: '裁员补偿测算', prompt: '公司要裁员，我工作 3 年，月薪 15000，能拿多少补偿金？', desc: '公司要裁员，我工作 3 年，月薪 15000，能拿多少补偿金？' },
    { icon: 'file', title: '劳动仲裁申请书', prompt: '公司拖欠三个月工资，我想申请劳动仲裁，需要准备哪些材料？', desc: '公司拖欠三个月工资，我想申请劳动仲裁，需要准备哪些材料？' },
    { icon: 'phone', title: '裁员谈判策略', prompt: '公司裁员，员工不同意补偿方案并威胁仲裁，请定制谈判策略。', desc: '公司裁员，员工不同意补偿方案并威胁仲裁，请定制谈判策略。' },
    { icon: 'file', title: '试用期辞退', prompt: '试用期被公司辞退，有经济补偿吗？怎么维权？', desc: '试用期被公司辞退，有经济补偿吗？怎么维权？' },
  ],
  合同文书: [
    { icon: 'file', title: '智能合同审查', prompt: '请帮我审查合同', desc: '上传或粘贴合同，识别核心风险点并返回修订版 Word。' },
    { icon: 'file', title: '违约金条款审查', prompt: '合同里违约金约定过高怎么办？', desc: '合同里违约金约定过高怎么办？' },
    { icon: 'file', title: '合同起草', prompt: '帮我起草一份采购合同，重点关注付款与验收条款。', desc: '帮我起草一份采购合同，重点关注付款与验收条款。' },
    { icon: 'stamp', title: '律师函起草', prompt: '对方违反合同约定不履行，请帮我起草一份律师函。', desc: '对方违反合同约定不履行，请帮我起草一份律师函。' },
  ],
  法律咨询: [
    { icon: 'shield', title: '租房纠纷', prompt: '房东擅自进入出租屋怎么维权？', desc: '房东擅自进入出租屋怎么维权？' },
    { icon: 'shield', title: '交通事故', prompt: '交通事故对方全责但不赔偿怎么办？', desc: '交通事故对方全责但不赔偿怎么办？' },
    { icon: 'shield', title: '消费维权', prompt: '网购商品商家拒绝退款怎么处理？', desc: '网购商品商家拒绝退款怎么处理？' },
    { icon: 'shield', title: '民间借贷', prompt: '朋友借钱不还，只有转账记录，怎么要回来？', desc: '朋友借钱不还，只有转账记录，怎么要回来？' },
  ],
  婚姻家事: [
    { icon: 'shield', title: '离婚财产分割', prompt: '离婚时对方转移财产怎么办？', desc: '离婚时对方转移财产怎么办？' },
    { icon: 'shield', title: '子女抚养权', prompt: '离婚时孩子抚养权怎么判？', desc: '离婚时孩子抚养权怎么判？' },
    { icon: 'shield', title: '彩礼返还', prompt: '彩礼在什么情况下可以要求返还？', desc: '彩礼在什么情况下可以返还？' },
    { icon: 'shield', title: '继承纠纷', prompt: '父母去世没有遗嘱，遗产如何分配？', desc: '父母去世没有遗嘱，遗产如何分配？' },
  ],
};

const cards = computed(() => {
  if (activeScene.value === '推荐') return capSetB.value ? CAP_B : CAP_A;
  return SCENE_CARDS[activeScene.value] || CAP_A;
});
const isHome = computed(() => !route.params.id && !chat.messages.length);
const scrollEl = ref(null);

async function loadHome() {
  try { const r = await api.get('/carousel_banners/home'); banners.value = r.banners || []; } catch (_) { banners.value = []; }
  clearInterval(bannerTimer);
  bannerTimer = setInterval(() => { if (banners.value.length) bannerIdx.value = (bannerIdx.value + 1) % banners.value.length; }, 4500);
}
function onBanner(b) {
  if (b.prompt) return startPrompt(b.prompt);
  if (b.link) router.push(b.link);
}
async function startPrompt(p) {
  if (!user.user) { const ok = await user.requireLogin(); if (!ok) return; }
  if (isHome.value && !chat.current) {
    // 先切到会话视图，再发送
    await chat.sendMessage(p);
    if (chat.current) router.replace('/chat/' + chat.current.id);
  } else {
    await chat.sendMessage(p);
  }
}
async function scrollBottom() {
  await nextTick();
  const el = scrollEl.value;
  if (el) el.scrollTop = el.scrollHeight;
}
watch(() => [chat.messages.length, chat.messages.length ? chat.messages[chat.messages.length - 1].content.length : 0, chat.messages.length ? (chat.messages[chat.messages.length - 1].meta.cards || []).length : 0], () => scrollBottom());

watch(() => route.params.id, async (id) => {
  if (id) {
    if (chat.current && chat.current.id === id) return;
    try { await chat.openConversation(id); scrollBottom(); } catch (e) { router.replace('/chat'); }
  } else if (!chat.streaming) {
    chat.reset();
  }
}, { immediate: true });

// 首页直接发送后，自动把会话 id 同步到地址栏
watch(() => chat.current && chat.current.id, (id) => {
  if (id && route.params.id !== id) router.replace('/chat/' + id);
});

onMounted(async () => {
  loadHome();
  if (user.user) chat.loadConversations();
});
</script>

<template>
  <div class="shell">
    <SideBar />
    <div class="main-wrap">
      <TopNav />
      <!-- 首页 -->
      <div v-if="isHome" class="home-area">
        <div class="home-inner">
          <div class="hero-row">
            <div>
              <div class="hero-title">Hi，我是<span class="grad">智数</span></div>
              <div class="hero-sub">真实任务一站交付</div>
            </div>
            <div v-if="banners.length" class="banner-wrap">
              <div class="banner" @click="onBanner(banners[bannerIdx])">
                <div>
                  <div class="bt">{{ banners[bannerIdx].title }}</div>
                  <div class="bs">{{ banners[bannerIdx].subtitle }}</div>
                  <span class="go">{{ banners[bannerIdx].cta }}</span>
                </div>
                <div class="ring"><Icon name="right" :size="18" /></div>
              </div>
              <div class="dots"><i v-for="(b, i) in banners" :key="b.id" :class="{ on: i === bannerIdx }"></i></div>
            </div>
          </div>

          <div class="cap-grid">
            <div v-for="c in cards" :key="c.title" class="cap-card" @click="startPrompt(c.prompt)">
              <div class="cap-icon"><Icon :name="c.icon" :size="19" /></div>
              <div>
                <h4>{{ c.title }}</h4>
                <p>{{ c.desc }}</p>
              </div>
            </div>
          </div>

          <div class="scene-row">
            <span class="lab">推荐</span>
            <button v-for="s in SCENES" :key="s" class="chip" :class="{ on: activeScene === s }" @click="activeScene = s">{{ s }}</button>
          </div>
        </div>
        <img class="home-mascot" src="/brand/mascot.png" alt="" />
      </div>

      <!-- 对话 -->
      <div v-else ref="scrollEl" class="chat-area">
        <div class="chat-inner">
          <MessageItem v-for="m in chat.messages" :key="m.id" :message="m" />
        </div>
      </div>

      <div class="composer-zone" :class="{ floating: isHome }">
        <Composer />
        <div v-if="isHome" class="home-foot">
          内容由 AI 生成，请仔细甄别 · <a href="#/settings">用户协议</a> | <a href="#/settings">隐私政策</a> | 由智数科技提供技术支持
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
@media (max-width: 1400px) {
  .home-inner { padding-right: 290px; }
  .banner-wrap { width: 320px; }
  .home-mascot { width: 360px; }
}
</style>
