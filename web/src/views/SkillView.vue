<script setup>
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import TopNav from '../components/TopNav.vue';
import Icon from '../components/Icon.vue';
import { api } from '../api/http';

const router = useRouter();
const agents = ref([]);
onMounted(async () => {
  try { const r = await api.get('/agents'); agents.value = r.agents || []; } catch (_) { agents.value = []; }
});
const skills = [
  ['file', '合同审查', '自动审查合同条款，识别潜在风险点，提供专业修改建议，生成修订版文档。'],
  ['phone', '电话谈判', '智能分析谈判场景，制定谈判策略与话术，通话转写分析并纳入证据链。'],
  ['stamp', '盖章律师函', '根据您的需求自动生成专业律师函，支持合作律所审核盖章、一键送达。'],
  ['gavel', '起诉材料准备', '自动生成起诉状、证据清单等起诉材料，并提供线上立案支持。'],
];
</script>

<template>
  <div class="shell">
    <div class="main-wrap">
      <TopNav />
      <div class="page">
        <div class="skill-hero">
          <div style="display: inline-flex; gap: 18px; font-size: 13px; color: #5b6b7a; margin-bottom: 22px">
            <span style="color: #0a9e95; font-weight: 600">智数 Skill</span><a href="#feature">功能介绍</a><a href="#install">安装指南</a><a href="#about">关于我们</a>
          </div>
          <h1>智数法律 AI 技能</h1>
          <div style="font-size: 19px; font-weight: 700; color: #0a9e95; margin-bottom: 12px">快速搭建你的专属数字法务/律师</div>
          <p>智数技能包现已上架，为您智能交付真实法律服务。从合同审查到盖章律师函，从电话谈判到起诉材料准备，一站式解决您的法律需求。</p>
          <div style="display: flex; gap: 10px; justify-content: center">
            <button class="btn grad lg" @click="router.push('/chat')">开始使用</button>
            <a class="btn outline lg" href="#feature">了解更多</a>
          </div>
        </div>

        <div class="page-inner" style="padding-top: 6px">
          <div id="feature" class="section-title" style="padding: 0; margin-bottom: 6px">真实任务，一站式交付</div>
          <div style="color: #7a8896; font-size: 13px; margin-bottom: 16px">智数 AI 法律专家，为您提供全方位的智能法律服务。法律不求人，智数能胜任！</div>
          <div class="skill-grid">
            <div v-for="s in skills" :key="s[1]" class="skill-card">
              <div class="cap-icon"><Icon :name="s[0]" :size="19" /></div>
              <h4>{{ s[1] }}</h4>
              <p>{{ s[2] }}</p>
            </div>
          </div>

          <div v-if="agents.length" class="section-title" style="padding: 0; margin: 24px 0 6px">多 Agent 协作团队</div>
          <div v-if="agents.length" style="color: #7a8896; font-size: 13px; margin-bottom: 14px">路由 Agent 识别意图 → Supervisor 任务规划 → 专家 Agent 生成 → ReviewAgent 辩论校验 → 按意见修订定稿；规则与流程承担大部分计算，仅在关键节点调用模型，模型不可用时自动回退规则引擎。开启「深度思考」后，咨询/催款/合同/谈判会切换推理模型并启用 thinking 参数。</div>
          <div v-if="agents.length" class="agent-grid">
            <div v-for="a in agents" :key="a.id" class="agent-card">
              <div class="ac-head">
                <span class="ac-name">{{ a.name }}</span>
                <span class="tag" :class="a.role === 'supervisor' ? 'warn' : 'ok'">{{ a.role === 'supervisor' ? '调度 · Supervisor' : '专家 Agent' }}</span>
                <span class="ac-tier">{{ a.modelTier === 'small' ? '小模型档' : '主模型档' }}</span>
              </div>
              <div v-if="a.code" class="ac-code">{{ a.code }}</div>
              <div class="ac-desc">{{ a.desc }}</div>
              <div class="ac-tools"><span v-for="t in a.tools || []" :key="t">{{ t }}</span></div>
              <div v-if="a.modelHint" class="ac-model"><b>推荐模型</b>{{ a.modelHint }}<code v-if="a.modelEnv">{{ a.modelEnv }}</code></div>
              <div v-if="a.system" class="ac-sys" :title="a.system">{{ a.system }}</div>
            </div>
          </div>

          <div id="install" style="display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-top: 22px">
            <div class="panel panel-pad">
              <div style="font-weight: 700; margin-bottom: 8px">安装指南</div>
              <div style="font-size: 13px; color: #5b6b7a; line-height: 1.9">
                1. 在「设置」中生成 API Key；<br />
                2. 使用 API Key 调用技能接口：<br />
                <code style="background: #f2f6f5; padding: 2px 6px; border-radius: 5px; font-size: 12px">POST /api/v1/actions/contract_review</code><br />
                <code style="background: #f2f6f5; padding: 2px 6px; border-radius: 5px; font-size: 12px">Authorization: Bearer &lt;API Key&gt;</code><br />
                3. 支持合同审查、电话谈判、盖章律师函、起诉材料准备四类技能。
              </div>
            </div>
            <div id="about" class="panel panel-pad">
              <div style="font-weight: 700; margin-bottom: 8px">关于智数</div>
              <div style="font-size: 13px; color: #5b6b7a; line-height: 1.9">
                智数 AI 律师聚焦欠款追缴、劳动用工、合同文书、法律咨询、婚姻家事等高频法律场景，提供从问题分析、方案制定到任务执行的全流程服务。<br />
                法律不求人，智数能胜任。
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
