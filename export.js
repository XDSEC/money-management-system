'use strict';

// 导出辅助：XLSX（SpreadsheetML）与 ZIP（仅存储、不压缩）都由本文件生成，
// 不引入第三方依赖，保证 bun build --compile 单文件部署时无需额外模块。

const fs = require('node:fs');

/* ---------------- ZIP ---------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32Update(crc, buf) {
  let c = crc;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

function dosDateTime() {
  const d = new Date();
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// bit 3 = 数据描述符（CRC/大小放在文件数据之后），bit 11 = UTF-8 文件名。
const ZIP_FLAGS = 0x0808;

function localHeader(name) {
  const n = Buffer.from(name, 'utf8');
  const h = Buffer.alloc(30);
  const t = dosDateTime();
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(ZIP_FLAGS, 6);
  h.writeUInt16LE(0, 8);
  h.writeUInt16LE(t.time, 10);
  h.writeUInt16LE(t.date, 12);
  h.writeUInt32LE(0, 14);
  h.writeUInt32LE(0, 18);
  h.writeUInt32LE(0, 22);
  h.writeUInt16LE(n.length, 26);
  h.writeUInt16LE(0, 28);
  return Buffer.concat([h, n]);
}

function dataDescriptor(crc, size) {
  const b = Buffer.alloc(16);
  b.writeUInt32LE(0x08074b50, 0);
  b.writeUInt32LE(crc, 4);
  b.writeUInt32LE(size, 8);
  b.writeUInt32LE(size, 12);
  return b;
}

function centralRecord(name, crc, size, offset) {
  const n = Buffer.from(name, 'utf8');
  const t = dosDateTime();
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0);
  c.writeUInt16LE(20, 4);
  c.writeUInt16LE(20, 6);
  c.writeUInt16LE(ZIP_FLAGS, 8);
  c.writeUInt16LE(0, 10);
  c.writeUInt16LE(t.time, 12);
  c.writeUInt16LE(t.date, 14);
  c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(size, 20);
  c.writeUInt32LE(size, 24);
  c.writeUInt16LE(n.length, 28);
  c.writeUInt16LE(0, 30);
  c.writeUInt16LE(0, 32);
  c.writeUInt16LE(0, 34);
  c.writeUInt16LE(0, 36);
  c.writeUInt32LE(0, 38);
  c.writeUInt32LE(offset, 42);
  return Buffer.concat([c, n]);
}

// files: [{name, data: Buffer} | {name, path: 本地文件路径}]
// sink:  {write(buf): Promise}
async function zipToSink(files, sink) {
  const central = [];
  let offset = 0;
  const put = async buf => { await sink.write(buf); offset += buf.length; };
  for (const f of files) {
    if (offset > 0xffffffff) throw Error('导出内容超过 4GB，暂不支持');
    const start = offset;
    await put(localHeader(f.name));
    let crc = 0xffffffff, size = 0;
    if (f.data) {
      crc = crc32Update(crc, f.data);
      size = f.data.length;
      await put(f.data);
    } else {
      for await (const chunk of fs.createReadStream(f.path, { highWaterMark: 1 << 20 })) {
        crc = crc32Update(crc, chunk);
        size += chunk.length;
        await put(chunk);
      }
    }
    if (size > 0xffffffff) throw Error('导出内容超过 4GB，暂不支持');
    const finalCrc = (crc ^ 0xffffffff) >>> 0;
    await put(dataDescriptor(finalCrc, size));
    central.push(centralRecord(f.name, finalCrc, size, start));
  }
  const cdOffset = offset;
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(cdOffset, 16);
  end.writeUInt16LE(0, 20);
  await put(cd);
  await put(end);
}

async function zipBuffer(files) {
  const chunks = [];
  await zipToSink(files, { write: buf => { chunks.push(buf); return Promise.resolve(); } });
  return Buffer.concat(chunks);
}

function writeTo(res, buf) {
  if (res.write(buf)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => { res.off('drain', done); res.off('error', fail); res.off('close', closed); resolve(); };
    const fail = e => { res.off('drain', done); res.off('close', closed); reject(e); };
    const closed = () => { res.off('drain', done); res.off('error', fail); reject(Error('客户端已断开')); };
    res.once('drain', done);
    res.once('error', fail);
    res.once('close', closed);
  });
}

function streamZip(res, files) {
  return zipToSink(files, { write: buf => writeTo(res, buf) });
}

/* ---------------- XLSX ---------------- */

function safeName(v) {
  return String(v ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80);
}

function entryFolder(e) {
  return `附件/${e.date}_${safeName(e.reason).slice(0, 24) || '账单'}_${String(e.id).slice(0, 8)}`;
}

function attachmentPath(e, a) {
  return a.zipName || `${entryFolder(e)}/${safeName(a.name) || safeName(a.file) || 'file'}`;
}

function achievementAttachmentPath(a, att) {
  const folder = `成果附件/${a.date}_${safeName(a.title).slice(0, 24) || '成果'}_${String(a.id).slice(0, 8)}`;
  return att.zipName || `${folder}/${safeName(att.name) || safeName(att.file) || 'file'}`;
}

function colName(i) {
  let s = '';
  for (i += 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s;
  return s;
}

// XML 不允许的控制字符直接去掉，避免生成的 xlsx 损坏。
function xmlEscape(v) {
  return String(v ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

const cellText = (ref, v, s = 0) => `<c r="${ref}"${s ? ` s="${s}"` : ''} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(v)}</t></is></c>`;
const cellNumber = (ref, v, s = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? `<c r="${ref}"${s ? ` s="${s}"` : ''}><v>${n}</v></c>` : cellText(ref, v, s);
};

// 样式索引：0 默认；1 表头（白字绿底）；2 金额 0.00；3 自动换行；4 粗体标签。
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="3"><font><sz val="11"/><name val="等线"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="等线"/><family val="2"/></font><font><b/><sz val="14"/><name val="等线"/><family val="2"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF176B50"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

const WORKBOOK = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="账单" sheetId="1" r:id="rId1"/><sheet name="汇总" sheetId="2" r:id="rId2"/><sheet name="成果" sheetId="3" r:id="rId3"/></sheets></workbook>`;

const WORKBOOK_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;

function ledgerSheetXml(entries) {
  const head = ['日期', '类型', '金额（元）', '事由', '经办人', '备注', '登记人', '凭据（ZIP 内附件路径）', '记录编号', '标签', '关联记录', '关联成果'];
  const widths = [12, 8, 12, 30, 14, 32, 16, 52, 38, 22, 44, 36];
  const rows = [`<row r="1">${head.map((h, i) => cellText(colName(i) + '1', h, 1)).join('')}</row>`];
  entries.forEach((e, idx) => {
    const r = idx + 2;
    const links = (e.links || []).map(l => `${l.kind === 'income' ? '收入' : '支出'} ${(l.amountCents / 100).toFixed(2)} ${l.date} ${l.reason} [${String(l.entryId).slice(0, 8)}]${l.deleted ? '（已删除）' : ''}`).join('\n');
    const achievements = (e.achievements || []).map(a => `${a.title}${a.date ? '（' + a.date + '）' : ''}${a.deleted ? '（已删除）' : ''}`).join('\n');
    rows.push(`<row r="${r}">${[
      cellText(`A${r}`, e.date),
      cellText(`B${r}`, e.kind === 'income' ? '收入' : '支出'),
      cellNumber(`C${r}`, e.amountCents / 100, 2),
      cellText(`D${r}`, e.reason, 3),
      cellText(`E${r}`, e.operator),
      cellText(`F${r}`, e.note, 3),
      cellText(`G${r}`, e.createdBy),
      cellText(`H${r}`, e.attachments.map(a => attachmentPath(e, a)).join('\n'), 3),
      cellText(`I${r}`, e.id),
      cellText(`J${r}`, (e.tags || []).join('\n'), 3),
      cellText(`K${r}`, links, 3),
      cellText(`L${r}`, achievements, 3),
    ].join('')}</row>`);
  });
  const last = Math.max(1, entries.length + 1);
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:L${last}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${rows.join('')}</sheetData><autoFilter ref="A1:L${last}"/><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
}

function achievementSheetXml(achievements) {
  const head = ['名称', '类别', '日期', '说明', '链接', '关联账单', '附件（ZIP 内路径）'];
  const widths = [28, 14, 12, 48, 40, 56, 52];
  const rows = [`<row r="1">${head.map((h, i) => cellText(colName(i) + '1', h, 1)).join('')}</row>`];
  (achievements || []).forEach((a, idx) => {
    const r = idx + 2;
    const entries = (a.entries || []).map(e => `${e.kind === 'income' ? '收入' : '支出'} ${(e.amountCents / 100).toFixed(2)} ${e.date} ${e.reason} [${String(e.entryId).slice(0, 8)}]${e.deleted ? '（已删除）' : ''}`).join('\n');
    rows.push(`<row r="${r}">${[
      cellText(`A${r}`, a.title, 3),
      cellText(`B${r}`, a.category),
      cellText(`C${r}`, a.date),
      cellText(`D${r}`, a.description, 3),
      cellText(`E${r}`, a.link),
      cellText(`F${r}`, entries, 3),
      cellText(`G${r}`, (a.attachments || []).map(t => achievementAttachmentPath(a, t)).join('\n'), 3),
    ].join('')}</row>`);
  });
  const last = Math.max(1, (achievements || []).length + 1);
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:G${last}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${rows.join('')}</sheetData><autoFilter ref="A1:G${last}"/><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
}

function summarySheetXml(s) {
  const rows = [`<row r="1">${cellText('A1', '协会会费账务汇总', 4)}</row>`];
  const items = [
    ['筛选开始日期', s.from || '不限', 'text'],
    ['筛选结束日期', s.to || '不限', 'text'],
    ['记录笔数', s.count, 'int'],
    ['收入合计（元）', s.incomeCents / 100, 'money'],
    ['支出合计（元）', s.expenseCents / 100, 'money'],
    ['当前结余（元）', s.balanceCents / 100, 'money'],
    ['导出时间', s.exportedAt, 'text'],
  ];
  items.forEach(([label, value, type], i) => {
    const r = i + 3;
    const cell = type === 'money' ? cellNumber(`B${r}`, value, 2)
      : type === 'int' ? cellNumber(`B${r}`, value)
        : cellText(`B${r}`, value);
    rows.push(`<row r="${r}">${cellText(`A${r}`, label, 4)}${cell}</row>`);
  });
  const noteRow = items.length + 4;
  rows.push(`<row r="${noteRow}">${cellText(`A${noteRow}`, '说明', 4)}${cellText(`B${noteRow}`, '附件保存在 ZIP 内的「附件」目录，按账单分文件夹；「凭据」列即对应路径；「成果」表列出各成果及其关联账单。', 3)}</row>`);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="18" customWidth="1"/><col min="2" max="2" width="64" customWidth="1"/></cols><sheetData>${rows.join('')}</sheetData><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>`;
}

// entries 的顺序即导出行顺序；summary 提供筛选范围与合计；achievements 写入「成果」表。
async function buildLedgerXlsx(entries, summary, achievements = []) {
  const exportedAt = new Date().toLocaleString('zh-CN', { hour12: false });
  return zipBuffer([
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
    { name: '_rels/.rels', data: Buffer.from(ROOT_RELS) },
    { name: 'xl/workbook.xml', data: Buffer.from(WORKBOOK) },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(WORKBOOK_RELS) },
    { name: 'xl/styles.xml', data: Buffer.from(STYLES) },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(ledgerSheetXml(entries)) },
    { name: 'xl/worksheets/sheet2.xml', data: Buffer.from(summarySheetXml({ ...summary, exportedAt })) },
    { name: 'xl/worksheets/sheet3.xml', data: Buffer.from(achievementSheetXml(achievements)) },
  ]);
}

// 解析本文件生成的 stored（未压缩）ZIP，返回 { 文件名: Buffer }。
function readZip(buf) {
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw Error('Invalid ZIP');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const files = {};
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw Error('Invalid ZIP central directory');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    if (method !== 0) throw Error('Unsupported ZIP compression');
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) throw Error('Invalid ZIP local header');
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) throw Error('Invalid ZIP entry');
    files[name] = buf.slice(dataStart, dataStart + compSize);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

module.exports = { safeName, entryFolder, attachmentPath, achievementAttachmentPath, buildLedgerXlsx, zipBuffer, readZip, streamZip };
