'use strict';
const zlib = require('zlib');

/* ---------------- minimal ZIP writer (stored) ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, end]);
}

/* ---------------- minimal DOCX writer ---------------- */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function run(text, opts = {}) {
  const rPr = [];
  rPr.push('<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体"/>');
  if (opts.bold) rPr.push('<w:b/>');
  if (opts.color) rPr.push(`<w:color w:val="${opts.color}"/>`);
  rPr.push(`<w:sz w:val="${opts.sz || 24}"/><w:szCs w:val="${opts.sz || 24}"/>`);
  return `<w:r><w:rPr>${rPr.join('')}</w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}
function paragraph(text, opts = {}) {
  const pPr = [];
  pPr.push(`<w:spacing w:before="${opts.before || 0}" w:after="${opts.after == null ? 120 : opts.after}" w:line="360" w:lineRule="auto"/>`);
  if (opts.align) pPr.push(`<w:jc w:val="${opts.align}"/>`);
  if (opts.indent) pPr.push('<w:ind w:firstLineChars="200" w:firstLine="480"/>');
  return `<w:p><w:pPr>${pPr.join('')}</w:pPr>${run(text, opts)}</w:p>`;
}
function buildDocx(title, content) {
  const lines = String(content || '').replace(/\r/g, '').split('\n');
  let body = '';
  body += paragraph(title, { bold: true, sz: 36, align: 'center', after: 240, before: 120, color: '1F3864' });
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { body += paragraph('', { after: 60, sz: 20 }); continue; }
    if (line.startsWith('### ')) { body += paragraph(line.slice(4), { bold: true, sz: 24, before: 120, after: 80 }); continue; }
    if (line.startsWith('## ')) { body += paragraph(line.slice(3), { bold: true, sz: 28, before: 160, after: 100, color: '1F3864' }); continue; }
    if (line.startsWith('# ')) { body += paragraph(line.slice(2), { bold: true, sz: 32, before: 200, after: 120, color: '1F3864' }); continue; }
    if (/^(此致|具状人|起诉人|申请人|委托人|债权人|公司名称|日期|年\s*月\s*日)/.test(line)) {
      body += paragraph(line, { align: 'right', sz: 24 }); continue;
    }
    if (/^[一二三四五六七八九十]+、/.test(line) || /^（[一二三四五六七八九十]+）/.test(line)) {
      body += paragraph(line, { bold: true, sz: 24, before: 80 }); continue;
    }
    if (line.startsWith('- ') || line.startsWith('• ')) {
      body += paragraph('• ' + line.slice(2), { sz: 24, indent: true }); continue;
    }
    body += paragraph(line, { sz: 24, indent: true });
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  return zipStore([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'word/document.xml', data: documentXml },
  ]);
}

/* ---------------- DOCX text extraction ---------------- */
function unzipEntries(buf) {
  const out = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return out;
  const count = buf.readUInt16LE(eocd + 10);
  let cdOff = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(cdOff) !== 0x02014b50) break;
    const method = buf.readUInt16LE(cdOff + 10);
    const compSize = buf.readUInt32LE(cdOff + 20);
    const nameLen = buf.readUInt16LE(cdOff + 28);
    const extraLen = buf.readUInt16LE(cdOff + 30);
    const commentLen = buf.readUInt16LE(cdOff + 32);
    const localOff = buf.readUInt32LE(cdOff + 42);
    const name = buf.slice(cdOff + 46, cdOff + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.slice(dataStart, dataStart + compSize);
    try {
      out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    } catch (_) { /* ignore */ }
    cdOff += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
function extractDocxText(buf) {
  try {
    const entries = unzipEntries(buf);
    const xmlBuf = entries['word/document.xml'];
    if (!xmlBuf) return '';
    let xml = xmlBuf.toString('utf8');
    xml = xml.replace(/<w:tab[^>]*\/>/g, '\t').replace(/<\/w:p>/g, '\n');
    const texts = [];
    const re = /<w:t[^>]*>([\s\S]*?)<\/w:t>/g;
    let m;
    // rebuild by paragraphs to keep order
    const paras = xml.split('\n');
    for (const p of paras) {
      let line = '';
      re.lastIndex = 0;
      while ((m = re.exec(p))) line += m[1];
      line = line.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
      if (line.trim()) texts.push(line.trim());
    }
    return texts.join('\n');
  } catch (_) {
    return '';
  }
}

module.exports = { buildDocx, extractDocxText, unzipEntries, zipStore };
