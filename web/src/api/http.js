import axios from 'axios';

export const http = axios.create({
  baseURL: '/api/v1',
  withCredentials: true,
  timeout: 60000,
});

http.interceptors.request.use((cfg) => {
  const token = localStorage.getItem('zs_token');
  if (token) cfg.headers.Authorization = 'Bearer ' + token;
  return cfg;
});

let onUnauthorized = null;
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

http.interceptors.response.use(
  (res) => {
    if (res.config.responseType === 'blob' || res.config.responseType === 'arraybuffer') return res;
    const body = res.data;
    if (body && typeof body === 'object' && 'code' in body) {
      if (body.code === 0) return body.data;
      const err = new Error(body.message || '操作失败');
      err.code = body.code;
      if (body.code === 2002) {
        localStorage.removeItem('zs_token');
        if (onUnauthorized && !(res.config && res.config.skipAuthHandler)) onUnauthorized();
      }
      return Promise.reject(err);
    }
    return body;
  },
  (error) => {
    const body = error.response && error.response.data;
    const msg = (body && (body.message || body.detail)) || (error.code === 'ECONNABORTED' ? '请求超时，请重试' : '网络异常，请稍后重试');
    const err = new Error(typeof msg === 'string' ? msg : '操作失败');
    err.status = error.response && error.response.status;
    err.code = body && body.code;
    if (err.status === 401 || err.code === 2002) {
      localStorage.removeItem('zs_token');
      if (onUnauthorized && !(error.config && error.config.skipAuthHandler)) onUnauthorized();
    }
    return Promise.reject(err);
  }
);

export const api = {
  get: (url, params, config) => http.get(url, { params, ...(config || {}) }),
  post: (url, data, config) => http.post(url, data, config),
  put: (url, data) => http.put(url, data),
  patch: (url, data) => http.patch(url, data),
  delete: (url) => http.delete(url),
  blob: (url, params) => http.get(url, { params, responseType: 'blob' }),
};

export async function uploadAttachment(file, intake = false, baseline) {
  if (file.size > 20 * 1024 * 1024) throw Error(file.name + ' 超过 20MB 限制');
  const dataBase64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  const result = await api.post('/files', { name: file.name, mime: file.type || '', dataBase64, intake, baseline });
  return result.file;
}
