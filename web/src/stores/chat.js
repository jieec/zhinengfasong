import { defineStore } from 'pinia';
import { api } from '../api/http';

function parseSseBlock(block) {
  let event = 'message';
  let data = '';
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (!data) return null;
  try { return { event, data: JSON.parse(data) }; } catch (_) { return { event, data }; }
}

export const useChatStore = defineStore('chat', {
  state: () => ({
    conversations: [],
    current: null,
    messages: [],
    loadingConv: false,
    streaming: false,
    abortCtrl: null,
    sidebarOpen: false,
    search: '',
    draft: '',
    pendingFiles: [],
    pendingKb: [],
    deepThink: false,
  }),
  actions: {
    async loadConversations() {
      try {
        const { conversations } = await api.get('/conversations', { keyword: this.search || undefined });
        this.conversations = conversations || [];
      } catch (_) { this.conversations = []; }
    },
    async openConversation(id) {
      this.loadingConv = true;
      try {
        const r = await api.get('/conversations/' + id);
        this.current = r.conversation;
        this.messages = (r.messages || []).map((m) => ({ ...m, streaming: false }));
      } catch (e) {
        this.current = null; this.messages = [];
        throw e;
      } finally { this.loadingConv = false; }
    },
    reset() { this.current = null; this.messages = []; this.pendingFiles = []; this.pendingKb = []; },
    async newConversation(title) {
      const { conversation } = await api.post('/conversations', { title: title || '新对话' });
      this.current = conversation;
      this.messages = [];
      await this.loadConversations();
      return conversation;
    },
    async renameConversation(id, title) {
      await api.patch('/conversations/' + id, { title });
      await this.loadConversations();
      if (this.current && this.current.id === id) this.current.title = title;
    },
    async deleteConversation(id) {
      await api.delete('/conversations/' + id);
      if (this.current && this.current.id === id) this.reset();
      await this.loadConversations();
    },
    stopStream() {
      if (this.abortCtrl) { try { this.abortCtrl.abort(); } catch (_) {} }
      this.streaming = false;
    },
    async consumeStream(convId, msgId, assistantMsg) {
      this.streaming = true;
      const ctrl = new AbortController();
      this.abortCtrl = ctrl;
      try {
        const token = localStorage.getItem('zs_token') || '';
        const resp = await fetch(`/api/v1/conversations/${convId}/${msgId}/stream`, {
          headers: token ? { Authorization: 'Bearer ' + token } : {},
          signal: ctrl.signal,
        });
        if (!resp.ok || !resp.body) throw new Error('流式连接失败');
        const reader = resp.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buf = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
            const ev = parseSseBlock(block);
            if (!ev) continue;
            if (ev.event === 'delta') assistantMsg.content += ev.data.text || '';
            else if (ev.event === 'thinking') { assistantMsg.meta.thinking = ev.data.text || ''; }
            else if (ev.event === 'trace') { assistantMsg.meta.trace = ev.data.trace || []; }
            else if (ev.event === 'card') {
              const card = ev.data.card;
              if (card && !assistantMsg.meta.cards.some((c) => c.id && c.id === card.id)) assistantMsg.meta.cards.push(card);
            }
            else if (ev.event === 'done') {
              if (ev.data.title) { this.current && (this.current.title = ev.data.title); }
            }
          }
        }
      } catch (e) {
        if (e.name !== 'AbortError') assistantMsg.error = e.message || '生成中断';
      } finally {
        assistantMsg.streaming = false;
        this.streaming = false;
        this.abortCtrl = null;
        this.loadConversations();
      }
    },
    async sendMessage(content, options = {}) {
      const text = String(content || '').trim();
      const fileIds = this.pendingFiles.map((f) => f.id);
      const kbIds = this.pendingKb.map((k) => k.id);
      if (!text && !fileIds.length && !kbIds.length) return;
      if (!this.current) await this.newConversation();
      const convId = this.current.id;
      const localUser = { id: 'u_' + Date.now(), role: 'user', content: text || '已上传材料', meta: { fileNames: [...this.pendingFiles.map((f) => f.name), ...this.pendingKb.map((k) => k.name)] }, createdAt: new Date().toISOString() };
      this.messages.push(localUser);
      const localUserRef = this.messages[this.messages.length - 1];
      this.pendingFiles = []; this.pendingKb = [];
      this.draft = '';
      this.messages.push({ id: 'stream_' + Date.now(), role: 'assistant', content: '', meta: { cards: [] }, streaming: true, createdAt: new Date().toISOString() });
      const assistant = this.messages[this.messages.length - 1];
      try {
        const r = await api.post(`/conversations/${convId}/messages`, { content: text, fileIds, kbIds, options: { ...options, deepThink: this.deepThink } });
        localUserRef.id = r.user_message.id;
        assistant.id = r.assistant_message.id;
        if (r.conversation && r.conversation.title) this.current.title = r.conversation.title;
        await this.consumeStream(convId, assistant.id, assistant);
        if (!assistant.content && r.assistant_message && r.assistant_message.content) assistant.content = r.assistant_message.content;
        if (!assistant.meta.cards.length && r.assistant_message && r.assistant_message.meta && r.assistant_message.meta.cards) assistant.meta.cards = r.assistant_message.meta.cards;
        if ((!assistant.meta.trace || !assistant.meta.trace.length) && r.assistant_message && r.assistant_message.meta && r.assistant_message.meta.trace) assistant.meta.trace = r.assistant_message.meta.trace;
        if (!assistant.meta.thinking && r.assistant_message && r.assistant_message.meta && r.assistant_message.meta.thinking) assistant.meta.thinking = r.assistant_message.meta.thinking;
      } catch (e) {
        assistant.streaming = false;
        assistant.content = assistant.content || ('抱歉，处理失败：' + e.message);
        this.streaming = false;
      }
    },
    async runAction(kind, payload = {}) {
      if (['collection_send', 'collection_dispatch', 'collection_call'].includes(kind)) {
        const { document } = await api.get('/documents/' + payload.docId);
        const phoneOnly = kind === 'collection_call' || payload.phoneOnly;
        const recipient = [!phoneOnly && payload.to, payload.callee].filter(Boolean).join('、');
        if (!recipient || !document?.content) throw Error('缺少收件人或文书，无法确认发送');
        const verb = phoneOnly ? '电话提醒' : kind === 'collection_dispatch' ? '邮件及电话提醒' : '发送';
        if (!window.confirm('确认模拟' + verb + '？\n接收方：' + recipient + '\n' + document.title + '\n\n' + document.content)) return;
        payload = { ...payload, confirmed: true };
      }
      const r = await api.post('/actions/' + kind, { convId: this.current ? this.current.id : '', ...payload });
      if (r && r.message) {
        const m = r.message;
        // 正文与卡片都由流式事件回放写入，这里先清空，避免与接口返回内容重复
        this.messages.push({ ...m, content: '', streaming: true, meta: { ...(m.meta || {}), cards: [] } });
        const ref = this.messages[this.messages.length - 1];
        if (m.id) await this.consumeStream(this.current ? this.current.id : '', m.id, ref);
        if (!ref.content && m.content) ref.content = m.content;
        if (!ref.meta.cards.length && m.meta && m.meta.cards) ref.meta.cards = m.meta.cards;
        if ((!ref.meta.trace || !ref.meta.trace.length) && m.meta && m.meta.trace) ref.meta.trace = m.meta.trace;
      }
      return r;
    },
  },
});
