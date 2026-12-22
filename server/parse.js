'use strict';
const zlib = require('zlib');
const path = require('path');
const { extractDocxText, unzipEntries } = require('./docgen');

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.html', '.htm', '.xml']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

function decodeXml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

function unescapePdf(s) {
  return String(s || '')
    .replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t')
    .replace(/\\\(/g, '(').replace(/\\\)/g, ')').replace(/\\\\/g, '\\')
    .replace(/\\(\d{1,3})/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
}

function extractPdfText(buf) {
  try {
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const latin = raw.toString('latin1');
    const texts = [];
    const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let m;
    while ((m = streamRe.exec(latin))) {
      let data = Buffer.from(m[1], 'latin1');
      const dictStart = latin.lastIndexOf('<<', m.index);
      const dict = dictStart >= 0 ? latin.slice(dictStart, m.index) : '';
      if (/\/FlateDecode/.test(dict)) {
        try { data = zlib.inflateSync(data); } catch (_) {
          try { data = zlib.inflateRawSync(data); } catch (__) { continue; }
        }
      }
      const content = data.toString('latin1');
      for (const t of content.matchAll(/\((?:\\.|[^\\)])*\)\s*Tj/g)) {
        texts.push(unescapePdf(t[0].replace(/\s*Tj$/, '').slice(1, -1)));
      }
      for (const arr of content.matchAll(/\[(.*?)\]\s*TJ/gs)) {
        const parts = [...arr[1].matchAll(/\((?:\\.|[^\\)])*\)/g)].map((x) => unescapePdf(x[0].slice(1, -1)));
        if (parts.length) texts.push(parts.join(''));
      }
    }
    return texts.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 200000);
  } catch (_) {
    return '';
  }
}

function extractXlsxText(buf) {
  try {
    const entries = unzipEntries(buf);
    const shared = [];
    const ss = entries['xl/sharedStrings.xml'];
    if (ss) {
      const xml = ss.toString('utf8');
      for (const si of xml.split(/<si[ >]/).slice(1)) {
        const texts = [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => decodeXml(x[1]));
        shared.push(texts.join(''));
      }
    }
    const sheets = Object.keys(entries).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort();
    const lines = [];
    for (const name of sheets) {
      const xml = entries[name].toString('utf8');
      lines.push('【' + name.replace('xl/worksheets/', '') + '】');
      for (const row of xml.split(/<row[ >]/).slice(1)) {
        const cells = [];
        for (const c of row.matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
          const attrs = c[1];
          const body = c[2];
          const v = (body.match(/<v[^>]*>([\s\S]*?)<\/v>/) || [])[1] || '';
          if (/t="s"/.test(attrs)) cells.push(shared[Number(v)] || '');
          else if (/t="inlineStr"/.test(attrs)) {
            cells.push(decodeXml((body.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1] || ''));
          } else cells.push(decodeXml(v));
        }
        if (cells.some((x) => String(x).trim())) lines.push(cells.join('\t'));
      }
    }
    return lines.join('\n').slice(0, 200000);
  } catch (_) {
    return '';
  }
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function extractUploadText(name, buf, mime, llm) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (ext === '.docx') return extractDocxText(buf);
  if (ext === '.xlsx') return extractXlsxText(buf);
  if (ext === '.pdf') return extractPdfText(buf);
  if (TEXT_EXT.has(ext)) {
    const raw = buf.toString('utf8').slice(0, 200000);
    return ext === '.html' || ext === '.htm' ? stripHtml(raw) : raw;
  }
  if (IMAGE_EXT.has(ext) || String(mime || '').startsWith('image/')) {
    if (llm && llm.readUpload) return llm.readUpload(name, buf, mime);
    return '';
  }
  return '';
}

module.exports = { extractPdfText, extractXlsxText, extractUploadText, IMAGE_EXT, TEXT_EXT };
