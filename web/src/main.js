import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import router from './router';
import { setUnauthorizedHandler } from './api/http';
import { useUserStore } from './stores/user';
import { useChatStore } from './stores/chat';
import './styles/main.css';

const app = createApp(App);
const pinia = createPinia();
app.use(pinia);
app.use(router);

setUnauthorizedHandler(() => {
  const user = useUserStore(pinia);
  user.user = null;
  user.loginOpen = true;
});

const user = useUserStore(pinia);
const chat = useChatStore(pinia);

// 先恢复登录态再挂载，避免页面刷新后各视图在 onMounted 中误判为未登录
user.boot().then(() => {
  if (user.user) chat.loadConversations();
  app.mount('#app');
});
