import { defineStore } from 'pinia';
import { api } from '../api/http';

export const useUiStore = defineStore('ui', {
  state: () => ({
    toasts: [],
    doc: null,
    docLoading: false,
    pay: null,
    shareUrl: '',
  }),
  actions: {
    toast(msg, type = '') {
      const id = Date.now() + Math.random();
      this.toasts.push({ id, msg, type });
      setTimeout(() => { this.toasts = this.toasts.filter((t) => t.id !== id); }, 2600);
    },
    async openDoc(id) {
      this.docLoading = true;
      try {
        const { document } = await api.get('/documents/' + id);
        this.doc = document;
      } catch (e) { this.toast(e.message, 'err'); } finally { this.docLoading = false; }
    },
    closeDoc() { this.doc = null; },
    openPay(opts) { this.pay = opts; },
    closePay() { this.pay = null; },
    async downloadDoc(id, title) {
      try {
        const res = await api.blob('/documents/' + id + '/download', { format: 'docx' });
        const blob = res.data instanceof Blob ? res.data : new Blob([res.data]);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = (title || '法律文书') + '.docx';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 3000);
      } catch (e) { this.toast(e.message || '下载失败', 'err'); }
    },
  },
});
