import { createRouter, createWebHistory } from 'vue-router';

const routes = [
  { path: '/replay/:id', name: 'replay', component: () => import('../views/ReplayView.vue'), meta: { title: '演示回放 | 智数' } },
  { path: '/', redirect: '/chat' },
  { path: '/chat/:id?', name: 'chat', component: () => import('../views/ChatView.vue'), meta: { title: '智数-AI律师 | 真实任务一站交付' } },
  { path: '/consult-lawyer', name: 'consult', component: () => import('../views/ConsultView.vue'), meta: { title: '咨询真人律师 | 智数' } },
  { path: '/consult-lawyer/history', name: 'consult-history', component: () => import('../views/ConsultHistory.vue'), meta: { title: '我的咨询 | 智数' } },
  { path: '/consult-lawyer/:id', name: 'lawyer-detail', component: () => import('../views/LawyerDetailView.vue'), meta: { title: '律师详情 | 智数' } },
  { path: '/tools', name: 'tools', component: () => import('../views/ToolsView.vue'), meta: { title: '法律工具 | 智数' } },
  { path: '/legal/:kind', name: 'legal', component: () => import('../views/LegalView.vue'), meta: { title: '协议 | 智数' } },
  { path: '/notices', name: 'notices', component: () => import('../views/NoticesView.vue'), meta: { title: '站内通知 | 智数' } },
  { path: '/knowledge', name: 'knowledge', component: () => import('../views/KnowledgeView.vue'), meta: { title: '知识库 | 智数' } },
  { path: '/cases', name: 'cases', component: () => import('../views/CasesView.vue'), meta: { title: '案件与文书 | 智数' } },
  { path: '/growth', name: 'growth', component: () => import('../views/GrowthView.vue'), meta: { title: '成长中心 | 智数' } },
  { path: '/settings', name: 'settings', component: () => import('../views/SettingsView.vue'), meta: { title: '设置 | 智数' } },
  { path: '/profile', name: 'profile', component: () => import('../views/ProfileView.vue'), meta: { title: '个人中心 | 智数' } },
  { path: '/skill', name: 'skill', component: () => import('../views/SkillView.vue'), meta: { title: '智数 Skill | 智数' } },
  { path: '/redeem', name: 'redeem', component: () => import('../views/RedeemView.vue'), meta: { title: '兑换码 | 智数' } },
  { path: '/member', name: 'member', component: () => import('../views/MemberView.vue'), meta: { title: '会员与套餐 | 智数' } },
  { path: '/lawyer', name: 'lawyer', component: () => import('../views/LawyerLayout.vue'), meta: { title: '律师端 | 智数' } },
  { path: '/admin', name: 'admin', component: () => import('../views/AdminView.vue'), meta: { title: '运营后台 | 智数' } },
  { path: '/share/:id', name: 'share', component: () => import('../views/ShareView.vue'), meta: { title: '对话分享 | 智数' } },
  { path: '/:pathMatch(.*)*', redirect: '/chat' },
];

const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior() { return { top: 0 }; },
});

router.afterEach((to) => {
  if (to.meta && to.meta.title) document.title = to.meta.title;
});

export default router;
