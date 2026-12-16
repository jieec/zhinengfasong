import { defineStore } from 'pinia';
import { api } from '../api/http';

export const useUserStore = defineStore('user', {
  state: () => ({
    user: null,
    token: localStorage.getItem('zs_token') || '',
    loaded: false,
    loginOpen: false,
    loginResolve: null,
    prefs: { style: 'professional', length: 'detailed', citeLaws: true, useCases: true, askClarify: true },
  }),
  getters: {
    isLoggedIn: (s) => !!s.user,
  },
  actions: {
    async boot() {
      if (this.loaded) return;
      this.loaded = true;
      if (!localStorage.getItem('zs_token')) { this.user = null; return; }
      try {
        const { user } = await api.get('/users/info', undefined, { skipAuthHandler: true });
        this.user = user;
        if (user && user.token) localStorage.setItem('zs_token', user.token);
      } catch (_) { this.user = null; }
    },
    async refresh() {
      try { const { user } = await api.get('/users/info', undefined, { skipAuthHandler: true }); this.user = user; } catch (_) { this.user = null; }
    },
    async login(phone, code) {
      const r = await api.post('/users/login', { phone, code });
      this.token = r.token;
      this.user = r.user;
      localStorage.setItem('zs_token', r.token);
      this.loginOpen = false;
      if (this.loginResolve) { const cb = this.loginResolve; this.loginResolve = null; cb(true); }
      return r.user;
    },
    async logout() {
      try { await api.post('/users/logout'); } catch (_) {}
      this.user = null; this.token = ''; localStorage.removeItem('zs_token');
    },
    requireLogin() {
      if (this.user) return Promise.resolve(true);
      this.loginOpen = true;
      return new Promise((resolve) => { this.loginResolve = resolve; });
    },
    closeLogin() {
      this.loginOpen = false;
      if (this.loginResolve) { const cb = this.loginResolve; this.loginResolve = null; cb(false); }
    },
    async loadPrefs() {
      try { this.prefs = await api.get('/users/reply_preferences'); } catch (_) {}
    },
    async savePrefs(patch) {
      this.prefs = await api.put('/users/reply_preferences', { ...this.prefs, ...patch });
    },
  },
});
