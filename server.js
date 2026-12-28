const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
// 用 bun build --compile 打成单文件后，__dirname 是构建时的源码目录而不是可执行文件所在目录。
// 因此编译版本改用 process.execPath 的目录作为 BASE，这样 index.html、app.js、.env、data/
// 等外部文件都能放在二进制文件旁边。普通 node/bun 运行仍使用源码目录。
const BASE = process.env.LEDGER_BASE_DIR
  ? path.resolve(process.env.LEDGER_BASE_DIR)
  : (typeof Bun !== 'undefined' && Bun.isStandaloneExecutable ? path.dirname(process.execPath) : __dirname);
// 读取 .env（已存在的环境变量优先，不会被覆盖）。
try { process.loadEnvFile(path.join(BASE, '.env')); } catch {}
// Ory Kratos 统一账号登录（可选）。未开启时不影响任何既有行为。
// 需要同时提供 KRATOS_PUBLIC_URL（服务端访问）与 PUBLIC_URL（对外地址，用于拼接登录回调）。
const KRATOS_ENABLE = String(process.env.KRATOS_ENABLE ?? '0') !== '0';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const KRATOS_PUBLIC_URL = (process.env.KRATOS_PUBLIC_URL || '').replace(/\/+$/, '');
// 默认同源反向代理模式：浏览器在账务域名下访问被代理的 Kratos 路径。
const KRATOS_BROWSER_URL = (process.env.KRATOS_BROWSER_URL || PUBLIC_URL).replace(/\/+$/, '');
const KRATOS_SESSION_COOKIE = process.env.KRATOS_SESSION_COOKIE || 'ory_kratos_session';
// Kratos v0.5.x 的浏览器登出端点是 /self-service/browser/flows/logout，
// v0.6+ 改为 /self-service/logout/browser；登录与 /sessions/whoami 路径各版本一致。
const KRATOS_LOGOUT_PATH = process.env.KRATOS_LOGOUT_PATH || '/self-service/logout/browser';
const KRATOS_ENABLED = KRATOS_ENABLE && !!KRATOS_PUBLIC_URL && !!PUBLIC_URL;
const KRATOS_TIMEOUT_MS = 5000;
const KRATOS_NEGATIVE_TTL_MS = 60 * 1000;
const KRATOS_DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
const KRATOS_MAX_INFLIGHT = 32;
if (KRATOS_ENABLE && !KRATOS_ENABLED) console.warn('[kratos] 缺少 KRATOS_PUBLIC_URL 或 PUBLIC_URL，统一账号登录已禁用');
// 限速与极验人机验证（GeeTest v4）配置。
const TRUST_PROXY = String(process.env.TRUST_PROXY ?? '0') !== '0';
const LOGIN_RATE_LIMIT = Math.max(1, Number(process.env.LOGIN_RATE_LIMIT) || 20);
const LOGIN_RATE_WINDOW_MS = Math.max(60000, Number(process.env.LOGIN_RATE_WINDOW_MS) || 10 * 60 * 1000);
const AI_RATE_LIMIT = Math.max(1, Number(process.env.AI_RATE_LIMIT) || 60);
const AI_AUTH_RATE_LIMIT = Math.max(1, Number(process.env.AI_AUTH_RATE_LIMIT) || 30);
const GEETEST_CAPTCHA_ID = process.env.GEETEST_CAPTCHA_ID || '';
const GEETEST_CAPTCHA_KEY = process.env.GEETEST_CAPTCHA_KEY || '';
const GEETEST_ENABLED = !!(GEETEST_CAPTCHA_ID && GEETEST_CAPTCHA_KEY);
const LOGIN_CAPTCHA_TTL_MS = Math.max(60000, Number(process.env.LOGIN_CAPTCHA_TTL_MS) || 30 * 60 * 1000);
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const startBot = require('./bot');
const { attachmentPath, achievementAttachmentPath, buildLedgerXlsx, streamZip, zipBuffer, readZip } = require('./export');

// PDF 预览依赖：优先使用二进制旁边的 vendor/，其次 node_modules/pdfjs-dist。
const VENDOR_ROOTS = [path.join(BASE, 'vendor'), path.join(BASE, 'node_modules', 'pdfjs-dist')];
function vendorFile(rel) { for (const root of VENDOR_ROOTS) { const f = path.join(root, rel); if (fs.existsSync(f)) return f; } return null; }
const DATA = process.env.LEDGER_DATA_DIR ? path.resolve(process.env.LEDGER_DATA_DIR) : path.join(BASE, 'data');
const FILES = path.join(DATA, 'receipts');
fs.mkdirSync(FILES, { recursive: true });
// 异地副本配置：REPLICA_TOKEN 同时用于本节点接收快照和向副本推送时的鉴权。
const REPLICA_TOKEN = process.env.REPLICA_TOKEN || '';
const REPLICA_URLS = (process.env.REPLICA_URLS || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
const REPLICA_INTERVAL_MS = Math.max(30000, Number(process.env.REPLICA_INTERVAL_MS) || 10 * 60 * 1000);
const REPLICA_PUSH_TIMEOUT_MS = Math.max(5000, Number(process.env.REPLICA_PUSH_TIMEOUT_MS) || 300000);
const AUTO_RESTORE = String(process.env.AUTO_RESTORE ?? '0') !== '0';
let db = new DatabaseSync(path.join(DATA, 'ledger.sqlite'));
function ensureColumn(table, col, ddl) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}
db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL,pass TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('admin','viewer')));
CREATE TABLE IF NOT EXISTS entries(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('income','expense')),amount_cents INTEGER NOT NULL CHECK(amount_cents>0),reason TEXT NOT NULL,date TEXT NOT NULL,note TEXT NOT NULL DEFAULT '',operator TEXT NOT NULL DEFAULT '',deleted INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,created_by TEXT NOT NULL,updated_at TEXT,updated_by TEXT,deleted_at TEXT,deleted_by TEXT,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS attachments(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL REFERENCES entries(id),name TEXT NOT NULL,file TEXT NOT NULL,mime TEXT NOT NULL,sha256 TEXT NOT NULL DEFAULT '',size INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT,entry_id TEXT NOT NULL,action TEXT NOT NULL,by_user TEXT NOT NULL,at TEXT NOT NULL,before_state TEXT,after_state TEXT,prev_hash TEXT,hash TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS api_tokens(id TEXT PRIMARY KEY,user_key TEXT NOT NULL,owner_name TEXT NOT NULL,label TEXT NOT NULL DEFAULT '',token_hash TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,expires_at TEXT,revoked_at TEXT,last_used_at TEXT);
CREATE TABLE IF NOT EXISTS replica_reports(source TEXT PRIMARY KEY,digest TEXT NOT NULL,audit_count INTEGER NOT NULL,audit_head TEXT NOT NULL DEFAULT '',reported_at TEXT NOT NULL,received_at TEXT NOT NULL,remote_addr TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS entry_links(id TEXT PRIMARY KEY,entry_id TEXT NOT NULL REFERENCES entries(id),linked_entry_id TEXT NOT NULL REFERENCES entries(id),created_at TEXT NOT NULL,created_by TEXT NOT NULL,UNIQUE(entry_id,linked_entry_id));
CREATE TABLE IF NOT EXISTS entry_tags(entry_id TEXT NOT NULL REFERENCES entries(id),tag TEXT NOT NULL,created_at TEXT NOT NULL,created_by TEXT NOT NULL,PRIMARY KEY(entry_id,tag));
CREATE TABLE IF NOT EXISTS achievements(id TEXT PRIMARY KEY,title TEXT NOT NULL,category TEXT NOT NULL DEFAULT '',date TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',link TEXT NOT NULL DEFAULT '',deleted INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,created_by TEXT NOT NULL,updated_at TEXT,updated_by TEXT,deleted_at TEXT,deleted_by TEXT,version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS entry_achievements(achievement_id TEXT NOT NULL REFERENCES achievements(id),entry_id TEXT NOT NULL REFERENCES entries(id),created_at TEXT NOT NULL,created_by TEXT NOT NULL,PRIMARY KEY(achievement_id,entry_id));
CREATE TABLE IF NOT EXISTS achievement_attachments(id TEXT PRIMARY KEY,achievement_id TEXT NOT NULL REFERENCES achievements(id),name TEXT NOT NULL,file TEXT NOT NULL,mime TEXT NOT NULL,sha256 TEXT NOT NULL DEFAULT '',size INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS entries_date_idx ON entries(date);
CREATE INDEX IF NOT EXISTS api_tokens_user_idx ON api_tokens(user_key);
CREATE INDEX IF NOT EXISTS entry_links_entry_idx ON entry_links(entry_id);
CREATE INDEX IF NOT EXISTS entry_links_linked_idx ON entry_links(linked_entry_id);
CREATE INDEX IF NOT EXISTS entry_tags_tag_idx ON entry_tags(tag);
CREATE INDEX IF NOT EXISTS entry_achievements_entry_idx ON entry_achievements(entry_id);
CREATE INDEX IF NOT EXISTS achievements_date_idx ON achievements(date);
CREATE INDEX IF NOT EXISTS achievement_attachments_ach_idx ON achievement_attachments(achievement_id);`);
ensureColumn('attachments', 'sha256', "TEXT NOT NULL DEFAULT ''");
ensureColumn('attachments', 'size', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('audit', 'prev_hash', 'TEXT');
ensureColumn('audit', 'hash', 'TEXT');
db.exec('CREATE INDEX IF NOT EXISTS attachments_sha256_idx ON attachments(sha256);');
function transaction(fn) { db.exec('BEGIN IMMEDIATE'); try { const v=fn(); db.exec('COMMIT'); return v; } catch(e) { db.exec('ROLLBACK'); throw e; } }
const jsonPath = path.join(DATA, 'ledger.json');
if (fs.existsSync(jsonPath) && db.prepare('SELECT count(*) n FROM users').get().n === 0) {
  try {
    const old=JSON.parse(fs.readFileSync(jsonPath,'utf8'));
    transaction(()=>{
      for(const u of old.users||[]) db.prepare('INSERT OR IGNORE INTO users VALUES(?,?,?,?)').run(u.id,u.name,u.pass,u.role);
      for(const e of old.entries||[]) {
        db.prepare('INSERT OR IGNORE INTO entries(id,kind,amount_cents,reason,date,note,deleted,created_at,created_by,updated_at,updated_by,deleted_at,deleted_by,version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(e.id,e.kind,e.amountCents,e.reason,e.date,e.note||'',e.deleted?1:0,e.createdAt,e.createdBy,e.updatedAt||null,e.updatedBy||null,e.deletedAt||null,e.deletedBy||null,e.version||1);
        for(const a of e.attachments||[]) db.prepare('INSERT INTO attachments(id,entry_id,name,file,mime,sha256,size) VALUES(?,?,?,?,?,?,?)').run(crypto.randomUUID(),e.id,a.name,a.file,'application/octet-stream','',0);
      }
      for(const a of old.audit||[]) appendAudit(a.entryId,a.action,a.by,a.at,a.before?JSON.stringify(a.before):null,a.after?JSON.stringify(a.after):null);
    });
    console.log('Imported old ledger data into SQLite.');
  } catch(e) { console.error('Could not import old ledger:',e.message); }
}
ensureAuditChain();
backfillAttachmentHashes();
function hash(p,s=crypto.randomBytes(16).toString('hex')) { return s+':'+crypto.scryptSync(p,s,64).toString('hex'); }
function valid(p,h) { const [s,v]=h.split(':'); const a=Buffer.from(v||'','hex'),b=crypto.scryptSync(p,s,64); return a.length===b.length&&crypto.timingSafeEqual(a,b); }
function readCookie(req,name) { for(const part of (req.headers.cookie||'').split(';')){ const s=part.trim(); if(s.startsWith(name+'=')) return s.slice(name.length+1); } return null; }
function cookie(req) { return readCookie(req,'sid'); }
// 本地会话：{userId} 或 Kratos 会话：{kratos:{id,name,expiresAt}}。
const sessions=new Map();
const kratosInvalid=new Map();
let kratosInflight=0;
function sessionUser(sess) {
  if(!sess) return null;
  if(sess.userId){ const u=db.prepare('SELECT * FROM users WHERE id=?').get(sess.userId); return u?{id:u.id,name:u.name,role:u.role,via:'local',key:'u:'+u.id}:null; }
  if(sess.kratos){ if(sess.kratos.expiresAt&&Date.now()>sess.kratos.expiresAt)return null; const role=kratosIsAdmin(sess.kratos)?'admin':'viewer'; return {id:null,name:sess.kratos.name,role,via:'kratos',key:'k:'+(sess.kratos.id||sess.kratos.name),kratosIdentity:{id:sess.kratos.id,identifiers:sess.kratos.identifiers||[]}}; }
  return null;
}
function issueSession(res,payload) {
  const token=crypto.randomBytes(32).toString('hex');
  sessions.set(token,payload);
  res.setHeader('set-cookie',`sid=${token}; HttpOnly; SameSite=Strict; Path=/`);
  return token;
}
function kratosName(identity) {
  const t=(identity&&typeof identity.traits==='object'&&identity.traits)||{};
  const clean=s=>String(s).replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,120);
  for(const v of [t.display_name,t.username,t.preferred_username,t.email]) if(typeof v==='string'&&v.trim())return clean(v);
  if(typeof t.name==='string'&&t.name.trim())return clean(t.name);
  if(t.name&&typeof t.name==='object'){ const n=[t.name.first,t.name.last].filter(x=>typeof x==='string'&&x.trim()).join(' ').trim(); if(n)return clean(n); }
  return '成员 '+String(identity&&identity.id||'').slice(0,8);
}
// Kratos 管理员的匹配字段：身份 ID、邮箱、用户名（不含可随意修改的显示名）。
function stripCtrl(s) {
  let out='';
  for(const ch of String(s)){ const c=ch.charCodeAt(0); if(c>=32&&c!==127)out+=ch; }
  return out;
}
function kratosIdentityKeys(identity) {
  const keys=new Set(),add=v=>{ if(typeof v==='string'){ const s=stripCtrl(v).trim().toLowerCase(); if(s)keys.add(s); } };
  add(identity&&identity.id);
  const t=(identity&&typeof identity.traits==='object'&&identity.traits)||{};
  for(const v of [t.email,t.username,t.preferred_username]) add(v);
  return [...keys];
}
function normalizeKratosAdminList(input) {
  const out=[],seen=new Set();
  for(const raw of Array.isArray(input)?input:[]){
    const value=stripCtrl(raw??'').trim();
    if(!value||value.length>200)continue;
    const key=value.toLowerCase();
    if(seen.has(key))continue;
    seen.add(key);out.push(value);
    if(out.length>=100)break;
  }
  return out;
}
function kratosAdminIdentities() {
  try { return normalizeKratosAdminList(JSON.parse(getSetting('kratos.adminIdentities','[]'))); } catch { return []; }
}
function kratosIsAdmin(who) {
  const admins=kratosAdminIdentities();
  if(!admins.length)return false;
  const allowed=new Set(admins.map(x=>x.toLowerCase()));
  if(who&&who.id&&allowed.has(String(who.id).toLowerCase()))return true;
  return (who&&who.identifiers||[]).some(x=>allowed.has(String(x).toLowerCase()));
}
// 返回 {state:'valid',who} / {state:'invalid'} / {state:'error'}。
// 只有明确无效（401/403 或 active===false）才做短暂负缓存；网络错误不缓存，避免 Kratos 抖动导致静默失效。
async function kratosWhoami(token) {
  const miss=kratosInvalid.get(token);
  if(miss&&miss>Date.now())return {state:'invalid'};
  if(kratosInvalid.size>1000)kratosInvalid.clear();
  if(kratosInflight>=KRATOS_MAX_INFLIGHT)return {state:'error'};
  kratosInflight++;
  try {
    const r=await fetch(KRATOS_PUBLIC_URL+'/sessions/whoami',{
      headers:{accept:'application/json',cookie:KRATOS_SESSION_COOKIE+'='+token},
      redirect:'manual',signal:AbortSignal.timeout(KRATOS_TIMEOUT_MS)
    });
    if(r.status===401||r.status===403){ kratosInvalid.set(token,Date.now()+KRATOS_NEGATIVE_TTL_MS); return {state:'invalid'}; }
    if(!r.ok)return {state:'error'};
    const s=await r.json().catch(()=>null),identity=s&&s.identity;
    const invalid=()=>{ kratosInvalid.set(token,Date.now()+KRATOS_NEGATIVE_TTL_MS); return {state:'invalid'}; };
    if(!s||s.active===false||!identity||!identity.id)return invalid();
    if(identity.state&&identity.state!=='active')return invalid();
    const exp=s.expires_at?Date.parse(s.expires_at):NaN;
    if(Number.isFinite(exp)&&exp<=Date.now())return invalid();
    return {state:'valid',who:{id:String(identity.id),name:kratosName(identity),identifiers:kratosIdentityKeys(identity),expiresAt:Number.isFinite(exp)?exp:Date.now()+KRATOS_DEFAULT_TTL_MS}};
  } catch { return {state:'error'}; }
  finally { kratosInflight--; }
}
// 尚未初始化（没有本地账号）时不允许走 Kratos，避免绕过初始化页。
function kratosReady() { return db.prepare('SELECT count(*) n FROM users').get().n>0; }
async function kratosAutoLogin(req,res) {
  if(!KRATOS_ENABLED||!kratosReady())return null;
  const token=readCookie(req,KRATOS_SESSION_COOKIE);
  if(!token)return null;
  const r=await kratosWhoami(token);
  if(r.state!=='valid')return null;
  issueSession(res,{kratos:r.who});
  return {id:null,name:r.who.name,role:kratosIsAdmin(r.who)?'admin':'viewer',via:'kratos',key:'k:'+r.who.id,kratosIdentity:{id:r.who.id,identifiers:r.who.identifiers||[]}};
}
// 返回给前端当前登录用户的信息（不含凭据）。
function publicUser(user) {
  const out={role:user.role,name:user.name,via:user.via||'local'};
  if(user.via==='kratos'&&user.kratosIdentity)out.kratosIdentity=user.kratosIdentity;
  return out;
}
// v0.5.x 的登出不读 return_to，落点由 kratos.yml 的 logout.after.default_browser_return_url 决定。
function kratosLogoutUrl() { return KRATOS_BROWSER_URL+KRATOS_LOGOUT_PATH+'?return_to='+encodeURIComponent(PUBLIC_URL+'/'); }
function acceptsGzip(req) { return /\bgzip\b/i.test(String((req && req.headers && req.headers['accept-encoding']) || '')); }
function send(res,status,data) {
  const buf=Buffer.from(JSON.stringify(data)),headers={'content-type':'application/json; charset=utf-8','x-content-type-options':'nosniff','vary':'Accept-Encoding'};
  if(buf.length>=1024&&acceptsGzip(res._ledgerReq)){const gz=zlib.gzipSync(buf);headers['content-encoding']='gzip';headers['content-length']=gz.length;res.writeHead(status,headers);return res.end(gz);}
  headers['content-length']=buf.length;
  res.writeHead(status,headers);res.end(buf);
}
// 静态文本资源：带 ETag/304 与内存缓存的 gzip 压缩；图片/PDF 凭据不走 gzip。
const staticCache=new Map(),fileTag=st=>`"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
function sendCached(req,res,entry,base){
  let body=entry.buf;const headers={...base,'content-length':body.length};
  if(acceptsGzip(req)){if(!entry.gz)entry.gz=zlib.gzipSync(entry.buf);body=entry.gz;headers['content-encoding']='gzip';headers['content-length']=body.length;}
  res.writeHead(200,headers);res.end(body);
}
function serveStatic(req,res,file,type,cacheControl){
  let st;try{st=fs.statSync(file)}catch{return send(res,404,{error:'Not found'});}
  const etag=fileTag(st),base={'content-type':type,'cache-control':cacheControl,'etag':etag,'vary':'Accept-Encoding','x-content-type-options':'nosniff'};
  if(req.headers['if-none-match']===etag){res.writeHead(304,base);return res.end();}
  let entry=staticCache.get(file);
  if(!entry||entry.etag!==etag){entry={etag,buf:fs.readFileSync(file),gz:null};staticCache.set(file,entry);}
  sendCached(req,res,entry,base);
}
// 首页：把 app.js 的文件标识作为版本号写进 <script src>，让 app.js 可以按版本长期强缓存（immutable）。
// 首页自身仍是 no-cache，ETag 同时包含 app.js 的版本，所以更新 app.js 后浏览器拿到新首页就会请求新的地址。
function serveIndex(req,res){
  const file=path.join(BASE,'index.html');let st,js;
  try{st=fs.statSync(file);js=fs.statSync(path.join(BASE,'app.js'));}catch{return send(res,404,{error:'Not found'});}
  const ver=fileTag(js).slice(1,-1),etag=fileTag(st).slice(1,-1)+'-'+ver;
  const base={'content-type':'text/html; charset=utf-8','cache-control':'no-cache','etag':'"'+etag+'"','vary':'Accept-Encoding','x-content-type-options':'nosniff'};
  if(req.headers['if-none-match']===base.etag){res.writeHead(304,base);return res.end();}
  let entry=staticCache.get(file);
  if(!entry||entry.etag!==etag){entry={etag,buf:Buffer.from(fs.readFileSync(file,'utf8').replace('/app.js"','/app.js?v='+ver+'"')),gz:null};staticCache.set(file,entry);}
  sendCached(req,res,entry,base);
}
// 凭据文件流式返回：内容不可变（文件名为随机 UUID），按内容 ETag 走浏览器强缓存。
function streamReceipt(req,res,file,att,opts={}){
  let st;try{st=fs.statSync(file)}catch{return send(res,404,{error:'Receipt file missing'});}
  const etag=opts.etag||`"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers={'content-type':attMime(att),'cache-control':opts.cacheControl||'private, max-age=31536000, immutable','etag':etag,'x-content-type-options':'nosniff'};
  if(req.headers['if-none-match']===etag){res.writeHead(304,headers);return res.end();}
  headers['content-length']=st.size;
  res.writeHead(200,headers);
  fs.createReadStream(file).pipe(res);
}
function readBody(req) { return new Promise((resolve,reject)=>{let s='';req.on('data',c=>{s+=c;if(s.length>100e6)reject(Error('Request too large'));});req.on('end',()=>{try{resolve(JSON.parse(s||'{}'));}catch{reject(Error('Invalid JSON'));}});}); }
function cents(v) { const s=String(v); if(!/^\d{1,10}(\.\d{1,2})?$/.test(s)||Number(s)<=0)throw Error('Invalid amount'); const [a,b='']=s.split('.'); return Number(a)*100+Number((b+'00').slice(0,2)); }
function entryLinks(id) {
  return db.prepare(`SELECT l.id linkId,l.created_at createdAt,l.created_by createdBy,e.id,e.kind,e.amount_cents,e.reason,e.date,e.deleted FROM entry_links l JOIN entries e ON e.id=(CASE WHEN l.entry_id=? THEN l.linked_entry_id ELSE l.entry_id END) WHERE l.entry_id=? OR l.linked_entry_id=? ORDER BY l.created_at,l.id`).all(id,id,id).map(r=>({id:r.linkId,entryId:r.id,kind:r.kind,amountCents:r.amount_cents,reason:r.reason,date:r.date,deleted:!!r.deleted,createdAt:r.createdAt,createdBy:r.createdBy}));
}
function normalizeTags(input) {
  const raw=Array.isArray(input)?input:String(input??'').split(/[,，、\n]+/);
  const out=[],seen=new Set();
  for(const r of raw){
    const t=stripCtrl(r??'').trim().slice(0,30);
    if(!t)continue;
    const k=t.toLowerCase();
    if(seen.has(k))continue;
    seen.add(k);out.push(t);
    if(out.length>=10)break;
  }
  return out;
}
function entryTags(id) { return db.prepare('SELECT tag FROM entry_tags WHERE entry_id=? ORDER BY tag').all(id).map(r=>r.tag); }
// 成果（如比赛成绩、项目成果、论文等），可关联多笔收支；关联在账单快照中以便操作记录展示变更。
function entryAchievements(id) { return db.prepare('SELECT a.id,a.title,a.category,a.date,a.deleted FROM entry_achievements ea JOIN achievements a ON a.id=ea.achievement_id WHERE ea.entry_id=? ORDER BY a.date DESC,a.created_at DESC,a.id').all(id).map(r=>({id:r.id,title:r.title,category:r.category,date:r.date,deleted:!!r.deleted})); }
function achRow(a) { return {id:a.id,title:a.title,category:a.category,date:a.date,description:a.description,link:a.link,deleted:!!a.deleted,createdAt:a.created_at,createdBy:a.created_by,updatedAt:a.updated_at,updatedBy:a.updated_by,deletedAt:a.deleted_at,deletedBy:a.deleted_by,version:a.version}; }
function achievementAttachments(id) { return db.prepare('SELECT id,name,file,mime FROM achievement_attachments WHERE achievement_id=? ORDER BY rowid').all(id); }
function achievementEntries(id) { return db.prepare('SELECT e.id entryId,e.kind,e.amount_cents,e.reason,e.date,e.deleted,e.created_at createdAt,e.created_by createdBy,ea.created_at linkedAt,ea.created_by linkedBy FROM entry_achievements ea JOIN entries e ON e.id=ea.entry_id WHERE ea.achievement_id=? ORDER BY e.date DESC,e.created_at DESC').all(id).map(r=>({entryId:r.entryId,kind:r.kind,amountCents:r.amount_cents,reason:r.reason,date:r.date,deleted:!!r.deleted,createdAt:r.createdAt,createdBy:r.createdBy,linkedAt:r.linkedAt,linkedBy:r.linkedBy})); }
function achievement(id) { const a=db.prepare('SELECT * FROM achievements WHERE id=?').get(id); if(!a)return null; return {...achRow(a),attachments:achievementAttachments(id),entries:achievementEntries(id)}; }
function achievementList() {
  const rows=db.prepare('SELECT * FROM achievements WHERE deleted=0 ORDER BY date DESC,created_at DESC,id').all().map(a=>({...achRow(a),attachments:[],entries:[]}));
  if(!rows.length)return rows;
  const map=new Map(rows.map(a=>[a.id,a]));
  for(const r of db.prepare('SELECT ea.achievement_id,e.id entryId,e.kind,e.amount_cents,e.reason,e.date,e.deleted FROM entry_achievements ea JOIN entries e ON e.id=ea.entry_id ORDER BY e.date DESC,e.created_at DESC').all()){
    const a=map.get(r.achievement_id);if(!a)continue;
    a.entries.push({entryId:r.entryId,kind:r.kind,amountCents:r.amount_cents,reason:r.reason,date:r.date,deleted:!!r.deleted});
  }
  for(const r of db.prepare('SELECT achievement_id,id,name,file,mime FROM achievement_attachments ORDER BY rowid').all()){
    const a=map.get(r.achievement_id);if(a)a.attachments.push({id:r.id,name:r.name,file:r.file,mime:r.mime});
  }
  return rows;
}
function normalizeAchievement(b) {
  const single=v=>stripCtrl(v??'').trim();
  const title=single(b.title).slice(0,120);
  if(!title)throw Error('请填写成果名称');
  const date=String(b.date??'').trim();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date))throw Error('请填写有效的成果日期');
  const category=single(b.category).slice(0,30);
  const description=String(b.description??'').replace(/\r\n?/g,'\n').split('\n').map(s=>stripCtrl(s).trimEnd()).join('\n').trim().slice(0,2000);
  let link=String(b.link??'').trim().slice(0,500);
  if(link){ if(!/^https?:\/\//i.test(link))link='https://'+link; if(/\s/.test(link))throw Error('成果链接格式不正确'); }
  return {title,category,date,description,link};
}
function normalizeAchievementEntryIds(input) {
  const raw=Array.isArray(input)?input:[];
  const ids=[...new Set(raw.map(x=>String(x||'')).filter(Boolean))].slice(0,200);
  return ids.filter(id=>{const e=db.prepare('SELECT deleted FROM entries WHERE id=?').get(id);return !!(e&&!e.deleted);});
}
function touchEntriesAfterAchievementChange(ids, beforeMap, user, at) {
  for(const id of ids){ if(!beforeMap.has(id))continue; db.prepare('UPDATE entries SET updated_at=?,updated_by=?,version=version+1 WHERE id=?').run(at,user.name,id); const before=beforeMap.get(id),after=snap(entry(id)); if(after!==before)appendAudit(id,'update',user.name,at,before,after); }
}
function entry(id) { const e=db.prepare('SELECT * FROM entries WHERE id=?').get(id); if(!e)return null; return {id:e.id,kind:e.kind,amountCents:e.amount_cents,reason:e.reason,date:e.date,note:e.note,operator:e.operator,deleted:!!e.deleted,createdAt:e.created_at,createdBy:e.created_by,updatedAt:e.updated_at,updatedBy:e.updated_by,deletedAt:e.deleted_at,deletedBy:e.deleted_by,version:e.version,attachments:db.prepare('SELECT id,name,file,mime FROM attachments WHERE entry_id=?').all(id),links:entryLinks(id),tags:entryTags(id),achievements:entryAchievements(id)}; }
// 批量读取账单（列表、导出用）：每 400 条一批、每批 4 条查询，代替逐条各查 4 次；字段与 entry() 一致，顺序与 ids 相同。
function entryList(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400), ph = part.map(() => '?').join(','), found = new Map();
    for (const e of db.prepare(`SELECT * FROM entries WHERE id IN (${ph})`).all(...part)) found.set(e.id, {id:e.id,kind:e.kind,amountCents:e.amount_cents,reason:e.reason,date:e.date,note:e.note,operator:e.operator,deleted:!!e.deleted,createdAt:e.created_at,createdBy:e.created_by,updatedAt:e.updated_at,updatedBy:e.updated_by,deletedAt:e.deleted_at,deletedBy:e.deleted_by,version:e.version,attachments:[],links:[],tags:[],achievements:[]});
    for (const a of db.prepare(`SELECT entry_id,id,name,file,mime FROM attachments WHERE entry_id IN (${ph}) ORDER BY rowid`).all(...part)) { const e = found.get(a.entry_id); if (e) e.attachments.push({id:a.id,name:a.name,file:a.file,mime:a.mime}); }
    for (const r of db.prepare(`SELECT ea.entry_id,a.id,a.title,a.category,a.date,a.deleted FROM entry_achievements ea JOIN achievements a ON a.id=ea.achievement_id WHERE ea.entry_id IN (${ph}) ORDER BY a.date DESC,a.created_at DESC,a.id`).all(...part)) { const e = found.get(r.entry_id); if (e) e.achievements.push({id:r.id,title:r.title,category:r.category,date:r.date,deleted:!!r.deleted}); }
    // 关联记录：链接两端任一端在本批中就各取一行（owner 为本批中的账单，e 为对端）。
    for (const r of db.prepare(`SELECT l.id linkId,l.created_at createdAt,l.created_by createdBy,l.entry_id owner,e.id,e.kind,e.amount_cents,e.reason,e.date,e.deleted FROM entry_links l JOIN entries e ON e.id=l.linked_entry_id WHERE l.entry_id IN (${ph}) UNION ALL SELECT l.id,l.created_at,l.created_by,l.linked_entry_id,e.id,e.kind,e.amount_cents,e.reason,e.date,e.deleted FROM entry_links l JOIN entries e ON e.id=l.entry_id WHERE l.linked_entry_id IN (${ph}) ORDER BY createdAt,linkId`).all(...part, ...part)) {
      const e = found.get(r.owner); if (e) e.links.push({id:r.linkId,entryId:r.id,kind:r.kind,amountCents:r.amountCents,reason:r.reason,date:r.date,deleted:!!r.deleted,createdAt:r.createdAt,createdBy:r.createdBy});
    }
    for (const t of db.prepare(`SELECT entry_id,tag FROM entry_tags WHERE entry_id IN (${ph}) ORDER BY entry_id,tag`).all(...part)) { const e = found.get(t.entry_id); if (e) e.tags.push(t.tag); }
    for (const id of part) { const e = found.get(id); if (e) out.push(e); }
  }
  return out;
}
function attMime(a) { if(a.mime&&a.mime!=='application/octet-stream')return a.mime; const ext=(String(a.file).split('.').pop()||'').toLowerCase(); return {pdf:'application/pdf',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp'}[ext]||'application/octet-stream'; }
function snap(e) { return JSON.stringify(e); }
function getSetting(k,d) { const r=db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r?r.value:d; }
function setSetting(k,v) { db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,v); }
function getBotAdmins() { try { const v=JSON.parse(getSetting('bot.adminQqs','[]')); return Array.isArray(v)?v.map(String):[]; } catch { return []; } }
// AI 查账接口使用的只读 Bearer Token（数据库只保存 SHA-256 摘要）。
function tokenHash(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
function apiToken(t) {
  if(!/^lgr_[A-Za-z0-9_-]{43}$/.test(String(t||'')))return null;
  const row=db.prepare('SELECT * FROM api_tokens WHERE token_hash=?').get(tokenHash(t));
  if(!row||row.revoked_at)return null;
  if(row.expires_at&&Date.parse(row.expires_at)<=Date.now())return null;
  db.prepare('UPDATE api_tokens SET last_used_at=? WHERE id=?').run(new Date().toISOString(),row.id);
  return row;
}
function aiEntry(e) {
  return {id:e.id,kind:e.kind,amountCents:e.amountCents,amountYuan:e.amountCents/100,reason:e.reason,date:e.date,note:e.note,operator:e.operator,tags:e.tags||[],achievements:(e.achievements||[]).map(a=>({id:a.id,title:a.title,category:a.category,date:a.date,deleted:a.deleted})),createdAt:e.createdAt,createdBy:e.createdBy,updatedAt:e.updatedAt,updatedBy:e.updatedBy,version:e.version,attachments:e.attachments.map(a=>({id:a.id,name:a.name,mime:attMime(a),downloadPath:`/api/ai/entries/${e.id}/receipt/${a.id}`})),links:(e.links||[]).map(l=>({id:l.id,entryId:l.entryId,kind:l.kind,amountCents:l.amountCents,amountYuan:l.amountCents/100,reason:l.reason,date:l.date,deleted:l.deleted}))};
}
function aiHistory(entryId) {
  return db.prepare('SELECT action,by_user by,at,before_state,after_state FROM audit WHERE entry_id=? ORDER BY id').all(entryId).map(a=>({action:a.action,by:a.by,at:a.at,before:a.before_state?JSON.parse(a.before_state):null,after:a.after_state?JSON.parse(a.after_state):null}));
}
function aiAuditRows(entryId,limit,offset=0) {
  return db.prepare('SELECT a.id,a.entry_id entryId,a.action,a.by_user by,a.at,a.before_state before_state,a.after_state after_state,e.reason,e.kind,e.amount_cents,e.date FROM audit a LEFT JOIN entries e ON e.id=a.entry_id'+(entryId?' WHERE a.entry_id=?':'')+' ORDER BY a.id DESC LIMIT ? OFFSET ?').all(...(entryId?[entryId,limit,offset]:[limit,offset])).map(a=>({id:a.id,entryId:a.entryId,action:a.action,by:a.by,at:a.at,before:a.before_state?JSON.parse(a.before_state):null,after:a.after_state?JSON.parse(a.after_state):null,reason:a.reason,kind:a.kind,amountCents:a.amount_cents,date:a.date}));
}
function aiDocs(base) {
  const notes=[
    '只读接口，使用请求头 Authorization: Bearer <token> 鉴权；令牌由协会成员登录网页后生成。',
    '仅返回未标记删除的账单。balanceCents 为全部账单的当前总结余；incomeCents / expenseCents 为筛选期间合计。',
    '金额同时提供 amountCents（分，整数，100=1 元）与 amountYuan（元，数字）。日期为 YYYY-MM-DD，时间为 ISO 8601（UTC）。',
    'attachments 中每项包含凭据元数据（id、name、mime）及 downloadPath；通过下载接口可获取原始文件（图片/PDF），便于 AI 下载到本地做 OCR 校验。',
    `接口限速：每个令牌每分钟最多 ${AI_RATE_LIMIT} 次请求，超限返回 HTTP 429 及 Retry-After 响应头。`
  ];
  const endpoints=[
    {method:'GET',path:'/api/ai/help',query:{format:'json（默认）或 markdown'},description:'接口说明（本内容）'},
    {method:'GET',path:'/api/ai/ledger',query:{from:'可选，开始日期 YYYY-MM-DD',to:'可选，结束日期 YYYY-MM-DD',tag:'可选，按标签精确筛选，如 团建'},description:'按日期、标签筛选的全部账单（按日期升序）及期间收支合计、当前结余'},
    {method:'GET',path:'/api/ai/entries/{id}',description:'单条账单详情，含凭据元数据与操作历史 history'},
    {method:'GET',path:'/api/ai/entries/{entryId}/receipt/{attachmentId}',description:'下载凭据原始文件（按原 MIME 返回图片或 PDF 二进制，响应头 Content-Disposition 含文件名）'},
    {method:'GET',path:'/api/ai/achievements',query:{entryId:'可选，只看关联到某条账单的成果'},description:'成果列表（比赛成绩、项目成果等），含关联的账单与附件（attachments[].downloadPath）'},
    {method:'GET',path:'/api/ai/achievements/{achievementId}/attachment/{attachmentId}',description:'下载成果附件原始文件（按原 MIME 返回图片或 PDF 二进制）'},
    {method:'GET',path:'/api/ai/audit',query:{entryId:'可选，只看某条账单',limit:'可选，默认 100，最大 500',offset:'可选，偏移量，默认 0'},description:'操作记录（新增/修改/删除，含前后快照）'}
  ];
  const entryFields={id:'账单编号',kind:'income=收入，expense=支出',amountCents:'金额（分）',amountYuan:'金额（元）',date:'日期 YYYY-MM-DD',reason:'事由',operator:'经办人（支出必填）',note:'备注',tags:'标签列表（字符串数组），如 ["外出参赛","团建"]',achievements:'关联成果列表 [{id,title,category,date,deleted}]，例如比赛成绩',createdAt:'创建时间',createdBy:'登记人',updatedAt:'最近修改时间',updatedBy:'最近修改人',version:'版本号',attachments:'凭据列表 [{id,name,mime,downloadPath}]',links:'关联记录列表 [{id,entryId,kind,amountCents,amountYuan,reason,date,deleted}]，例如支出与对应退款收入的关联'};
  const examples={curl:[
    `curl -H "Authorization: Bearer <token>" "${base}/api/ai/ledger?from=2026-01-01&to=2026-12-31"`,
    `curl -H "Authorization: Bearer <token>" "${base}/api/ai/entries/<id>"`,
    `curl -H "Authorization: Bearer <token>" "${base}/api/ai/entries/<entryId>/receipt/<attachmentId>" -o receipt.jpg`,
    `curl -H "Authorization: Bearer <token>" "${base}/api/ai/help?format=markdown"`
  ]};
  return {name:'协会会费账务 AI 查账接口',baseUrl:base,auth:'Authorization: Bearer <token>',readOnly:true,currency:'CNY',notes,endpoints,entryFields,examples};
}
function aiDocsMarkdown(base) {
  const d=aiDocs(base);
  return `# ${d.name}

只读接口，鉴权请求头：\`${d.auth}\`

${d.notes.map(n=>'- '+n).join('\n')}

## 接口

${d.endpoints.map(e=>`- \`${e.method} ${e.path}\`${e.query?' 参数：'+Object.entries(e.query).map(([k,v])=>`${k}（${v}）`).join('；'):''}\n  ${e.description}`).join('\n')}

## 账单字段

${Object.entries(d.entryFields).map(([k,v])=>`- \`${k}\`：${v}`).join('\n')}

## 示例

\`\`\`bash
${d.examples.curl.join('\n')}
\`\`\`
`;
}
// 简易固定窗口限速（内存计数），用于登录与 AI 接口。
const rateBuckets=new Map();
function rateLimit(key,limit,windowMs){
 const now=Date.now();
 let b=rateBuckets.get(key);
 if(!b||b.reset<=now){b={count:0,reset:now+windowMs};rateBuckets.set(key,b);}
 b.count++;
 if(rateBuckets.size>5000)for(const [k,v] of rateBuckets)if(v.reset<=now)rateBuckets.delete(k);
 return {ok:b.count<=limit,remaining:Math.max(0,limit-b.count),retryAfter:Math.max(1,Math.ceil((b.reset-now)/1000))};
}
function clearRateLimit(key){rateBuckets.delete(key);}
// 记录需要人机验证的客户端 IP：输错一次用户名或密码后启用，登录成功或过期后清除。
const loginCaptchaUntil=new Map();
function clientIp(req){
 if(TRUST_PROXY){const x=String(req.headers['x-forwarded-for']||'').split(',')[0].trim();if(x)return x;}
 return req.socket.remoteAddress||'unknown';
}
// 极验 GeeTest v4 二次校验：sign_token = HMAC-SHA256(lot_number, captcha_key)。
async function verifyGeetest(b){
 if(!GEETEST_ENABLED)return true;
 const lot_number=String(b.lot_number||''),captcha_output=String(b.captcha_output||''),pass_token=String(b.pass_token||''),gen_time=String(b.gen_time||'');
 if(!lot_number||!captcha_output||!pass_token||!gen_time)return false;
 const sign_token=crypto.createHmac('sha256',GEETEST_CAPTCHA_KEY).update(lot_number).digest('hex');
 try{
  const r=await fetch('https://gcaptcha4.geetest.com/validate?captcha_id='+encodeURIComponent(GEETEST_CAPTCHA_ID),{
   method:'POST',
   headers:{'content-type':'application/x-www-form-urlencoded'},
   body:new URLSearchParams({lot_number,captcha_output,pass_token,gen_time,sign_token}),
   signal:AbortSignal.timeout(5000)
  });
  if(!r.ok)return false;
  const d=await r.json().catch(()=>null);
  return !!(d&&d.result==='success');
 }catch(e){console.warn('[geetest] validate error:',e.message);return false;}
}
function parseAttachment(a) { const m=String(a.data||'').match(/^data:(image\/(?:png|jpeg|webp)|application\/pdf);base64,([\s\S]+)$/); if(!m)return null; const buf=Buffer.from(m[2],'base64'); if(buf.length>4e6)throw Error('Attachment exceeds 4MB'); return {name:String(a.name||'').slice(0,120),buf,mime:m[1]}; }
function hashBuf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
// ---- 审计哈希链 ----
function auditHash(prev, entryId, action, by, at, before, after) {
  return crypto.createHash('sha256').update(JSON.stringify([prev || '', entryId, action, by, at, before ?? null, after ?? null])).digest('hex');
}
function appendAudit(entryId, action, byUser, at, beforeState, afterState) {
  const last = db.prepare('SELECT hash FROM audit ORDER BY id DESC LIMIT 1').get();
  const prev = last && last.hash ? last.hash : '';
  const hash = auditHash(prev, entryId, action, byUser, at, beforeState, afterState);
  db.prepare('INSERT INTO audit(entry_id,action,by_user,at,before_state,after_state,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?)').run(entryId, action, byUser, at, beforeState, afterState, prev, hash);
}
function ensureAuditChain() {
  const rows = db.prepare('SELECT id,entry_id,action,by_user,at,before_state,after_state,hash FROM audit ORDER BY id').all();
  if (!rows.some(r => !r.hash)) return;
  let prev = '';
  const upd = db.prepare('UPDATE audit SET prev_hash=?,hash=? WHERE id=?');
  transaction(() => {
    for (const r of rows) {
      const h = auditHash(prev, r.entry_id, r.action, r.by_user, r.at, r.before_state, r.after_state);
      upd.run(prev, h, r.id);
      prev = h;
    }
  });
}
function backfillAttachmentHashes() {
  const rows = db.prepare("SELECT id,file FROM attachments WHERE sha256 IS NULL OR sha256=''").all();
  for (const r of rows) {
    const f = path.join(FILES, r.file);
    if (!fs.existsSync(f)) continue;
    try {
      const buf = fs.readFileSync(f);
      db.prepare('UPDATE attachments SET sha256=?,size=? WHERE id=?').run(hashBuf(buf), buf.length, r.id);
    } catch (e) { console.warn('[integrity] hash backfill failed:', r.id, e.message); }
  }
}
// ---- 凭据查重 ----
function prepareUploads(uploads) {
  return (uploads || []).map(u => {
    const ext = u.mime.split('/')[1].replace('jpeg', 'jpg'), f = crypto.randomUUID() + '.' + ext;
    return { name: String(u.name || f).slice(0, 120), file: f, mime: u.mime, buf: u.buf, sha256: hashBuf(u.buf), size: u.buf.length };
  });
}
function duplicateConflicts(files, ignoreAttachmentIds) {
  const conflicts = [], seen = new Map(), ignore = ignoreAttachmentIds instanceof Set ? ignoreAttachmentIds : null;
  for (const f of files) {
    if (seen.has(f.sha256)) conflicts.push({ source: 'batch', name: f.name, duplicateOf: seen.get(f.sha256) });
    else seen.set(f.sha256, f.name);
  }
  const hashes = [...new Set(files.map(f => f.sha256))];
  if (hashes.length) {
    const rows = db.prepare(`SELECT a.id attId,a.name attName,a.sha256,e.id entryId,e.reason,e.date,e.kind,e.amount_cents,e.deleted FROM attachments a JOIN entries e ON e.id=a.entry_id WHERE a.sha256 IN (${hashes.map(() => '?').join(',')}) ORDER BY e.date DESC,e.created_at DESC`).all(...hashes);
    for (const f of files) for (const r of rows) if (r.sha256 === f.sha256 && !(ignore && ignore.has(r.attId))) conflicts.push({ source: 'entry', entryId: r.entryId, reason: r.reason, date: r.date, kind: r.kind, amountCents: r.amount_cents, deleted: !!r.deleted, attName: r.attName, uploadName: f.name });
  }
  return conflicts;
}
function duplicateError(conflicts) {
  const parts = conflicts.map(c => c.source === 'batch'
    ? `本次上传的「${c.name}」与「${c.duplicateOf}」内容相同`
    : `${c.date} ${c.kind === 'income' ? '收入' : '支出'} ¥${(c.amountCents / 100).toFixed(2)} ${c.reason}${c.deleted ? '（已删除记录）' : ''}（凭据：${c.attName || c.uploadName}）`);
  const e = Error('检测到重复凭据：' + [...new Set(parts)].join('；'));
  e.code = 'DUPLICATE_RECEIPT'; e.status = 409; e.conflicts = conflicts;
  return e;
}
function createEntryRecord(d, uploads, opts = {}) {
  const files = prepareUploads(uploads);
  if (!opts.allowDuplicate) {
    const conflicts = duplicateConflicts(files);
    if (conflicts.length) throw duplicateError(conflicts);
  }
  const tags = normalizeTags(d.tags);
  const id = crypto.randomUUID(), at = new Date().toISOString();
  for (const f of files) fs.writeFileSync(path.join(FILES, f.file), f.buf);
  transaction(() => {
    db.prepare('INSERT INTO entries(id,kind,amount_cents,reason,date,note,operator,created_at,created_by) VALUES(?,?,?,?,?,?,?,?,?)').run(id, d.kind, d.amountCents, String(d.reason).slice(0, 160), d.date, String(d.note || '').slice(0, 1000), String(d.operator || '').slice(0, 120), at, d.createdBy);
    for (const f of files) db.prepare('INSERT INTO attachments(id,entry_id,name,file,mime,sha256,size) VALUES(?,?,?,?,?,?,?)').run(crypto.randomUUID(), id, f.name, f.file, f.mime, f.sha256, f.size);
    for (const t of tags) db.prepare('INSERT OR IGNORE INTO entry_tags(entry_id,tag,created_at,created_by) VALUES(?,?,?,?)').run(id, t, at, d.createdBy);
    appendAudit(id, 'create', d.createdBy, at, null, snap(entry(id)));
  });
  scheduleSnapshotPush();
  return id;
}
// ---- 完整性与异地副本 ----
function verifyAuditChain(conn = db) {
  let prev = '', count = 0;
  const issues = [];
  for (const r of conn.prepare('SELECT * FROM audit ORDER BY id').all()) {
    const expect = auditHash(prev, r.entry_id, r.action, r.by_user, r.at, r.before_state, r.after_state);
    if ((r.prev_hash || '') !== prev) issues.push(`审计记录 #${r.id} 哈希链断裂`);
    else if (r.hash !== expect) issues.push(`审计记录 #${r.id} 内容被修改`);
    prev = r.hash || expect;
    count++;
  }
  return { ok: issues.length === 0, count, head: prev, issues };
}
function verifyAttachmentRows(conn, getBuf) {
  const issues = [];
  let checked = 0;
  const rows = [];
  try { rows.push(...conn.prepare('SELECT name,file,sha256 FROM attachments').all()); } catch {}
  try { rows.push(...conn.prepare('SELECT name,file,sha256 FROM achievement_attachments').all()); } catch {}
  for (const r of rows) {
    const buf = getBuf(r.file);
    if (!buf) { issues.push(`凭据/附件文件缺失：${r.name || r.file}`); continue; }
    checked++;
    if (!r.sha256) issues.push(`凭据/附件缺少内容哈希：${r.name || r.file}`);
    else if (hashBuf(buf) !== r.sha256) issues.push(`凭据/附件文件内容被修改：${r.name || r.file}`);
  }
  return { ok: issues.length === 0, checked, issues };
}
function verifyAttachments(conn = db, dir = FILES) {
  return verifyAttachmentRows(conn, f => { const fp = path.join(dir, f); try { return fs.existsSync(fp) ? fs.readFileSync(fp) : null; } catch { return null; } });
}
function computeDigest(conn = db) {
  const entries = conn.prepare('SELECT id,kind,amount_cents,reason,date,note,operator,deleted,created_at,created_by,updated_at,updated_by,deleted_at,deleted_by,version FROM entries ORDER BY id').all();
  const attachments = conn.prepare('SELECT id,entry_id,name,file,mime,sha256,size FROM attachments ORDER BY id').all();
  const audit = conn.prepare('SELECT id,entry_id,action,by_user,at,before_state,after_state,prev_hash,hash FROM audit ORDER BY id').all();
  // 兼容旧快照：旧数据库没有关联/标签/成果表且无对应数据时，保持原有摘要计算方式。
  let links = [], tags = [], achievements = [], entryAchievements = [], achievementAttachments = [];
  try { links = conn.prepare('SELECT id,entry_id,linked_entry_id,created_at,created_by FROM entry_links ORDER BY id').all(); } catch {}
  try { tags = conn.prepare('SELECT entry_id,tag,created_at,created_by FROM entry_tags ORDER BY entry_id,tag').all(); } catch {}
  try { achievements = conn.prepare('SELECT id,title,category,date,description,link,deleted,created_at,created_by,updated_at,updated_by,deleted_at,deleted_by,version FROM achievements ORDER BY id').all(); } catch {}
  try { entryAchievements = conn.prepare('SELECT achievement_id,entry_id,created_at,created_by FROM entry_achievements ORDER BY achievement_id,entry_id').all(); } catch {}
  try { achievementAttachments = conn.prepare('SELECT id,achievement_id,name,file,mime,sha256,size FROM achievement_attachments ORDER BY id').all(); } catch {}
  const data = { entries, attachments, audit };
  if (links.length) data.links = links;
  if (tags.length) data.tags = tags;
  if (achievements.length) data.achievements = achievements;
  if (entryAchievements.length) data.entryAchievements = entryAchievements;
  if (achievementAttachments.length) data.achievementAttachments = achievementAttachments;
  return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
}
function localManifest(conn = db) {
  const chain = verifyAuditChain(conn);
  return {
    version: 1, generatedAt: new Date().toISOString(),
    entries: conn.prepare('SELECT count(*) n FROM entries').get().n,
    attachments: conn.prepare('SELECT count(*) n FROM attachments').get().n,
    auditCount: chain.count, auditHead: chain.head,
    auditHashes: conn.prepare('SELECT hash FROM audit ORDER BY id').all().map(r => r.hash || ''),
    digest: computeDigest(conn)
  };
}
async function buildSnapshot(manifest = localManifest()) {
  const tmp = path.join(DATA, '.backup-' + crypto.randomUUID() + '.sqlite');
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const dbBuf = fs.readFileSync(tmp);
    const receiptFiles = [];
    const receipts = [];
    for (const n of fs.readdirSync(FILES)) {
      const fp = path.join(FILES, n);
      let st; try { st = fs.statSync(fp); } catch { continue; }
      if (!st.isFile()) continue;
      const data = fs.readFileSync(fp);
      receiptFiles.push({ name: 'receipts/' + n, data });
      receipts.push({ file: n, sha256: hashBuf(data), size: data.length });
    }
    const fullManifest = { ...manifest, receipts };
    return await zipBuffer([{ name: 'manifest.json', data: Buffer.from(JSON.stringify(fullManifest)) }, { name: 'ledger.sqlite', data: dbBuf }, ...receiptFiles]);
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}
function replicaReports() {
  return db.prepare('SELECT source,digest,audit_count,audit_head,reported_at,received_at,remote_addr FROM replica_reports ORDER BY source').all().map(r => ({
    source: r.source, digest: r.digest, auditCount: r.audit_count, auditHead: r.audit_head,
    reportedAt: r.reported_at, receivedAt: r.received_at, remoteAddr: r.remote_addr
  }));
}
// 主动拉取型副本上报的最新快照摘要与本地对比：match / behind（副本落后）/ mismatch（同链或更前的数据不一致，疑似篡改）。
function reportStatus(report, local) {
  if (report.digest === local.digest) return 'match';
  if (report.auditCount < local.auditCount) return 'behind';
  return 'mismatch';
}
function logIntegrityIssues() {
  const chain = verifyAuditChain(), att = verifyAttachments();
  if (!chain.ok || !att.ok) console.warn('[integrity] 定时校验发现异常：' + [...chain.issues, ...att.issues].slice(0, 5).join('；'));
  const local = { digest: computeDigest(), auditCount: chain.count, auditHead: chain.head };
  for (const r of replicaReports()) {
    if (reportStatus(r, local) === 'mismatch') console.warn(`[integrity] 副本 ${r.source} 上报的摘要与本地不一致（可能本地数据被篡改）`);
  }
}
function replicaAuthOk(req) {
  if (!REPLICA_TOKEN) return false;
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
  if (!m) return false;
  const a = Buffer.from(m[1]), b = Buffer.from(REPLICA_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function inspectSnapshot(buf) {
  const files = readZip(buf);
  if (!files['ledger.sqlite'] || !files['manifest.json']) throw Error('快照缺少必要文件');
  let manifest;
  try { manifest = JSON.parse(files['manifest.json'].toString('utf8')); } catch { throw Error('快照 manifest 格式错误'); }
  const tmp = path.join(DATA, '.verify-' + crypto.randomUUID() + '.sqlite');
  fs.writeFileSync(tmp, files['ledger.sqlite']);
  let conn = null;
  try {
    conn = new DatabaseSync(tmp);
    const chain = verifyAuditChain(conn);
    if (!chain.ok) throw Error('快照审计链校验失败：' + chain.issues[0]);
    const att = verifyAttachmentRows(conn, f => files['receipts/' + f]);
    if (!att.ok) throw Error('快照凭据校验失败：' + att.issues[0]);
    const digest = computeDigest(conn);
    if (digest !== manifest.digest) throw Error('快照摘要不匹配');
    if (chain.count !== manifest.auditCount || chain.head !== manifest.auditHead) throw Error('快照审计信息不匹配');
    if (Array.isArray(manifest.auditHashes)) {
      const dbHashes = conn.prepare('SELECT hash FROM audit ORDER BY id').all().map(r => r.hash || '');
      if (JSON.stringify(manifest.auditHashes) !== JSON.stringify(dbHashes)) throw Error('快照审计哈希列表不匹配');
    }
    if (Array.isArray(manifest.receipts)) {
      for (const r of manifest.receipts) {
        const f = files['receipts/' + r.file];
        if (!f) throw Error('快照凭据清单与文件不一致');
        if (hashBuf(f) !== r.sha256 || (r.size != null && f.length !== r.size)) throw Error('快照凭据哈希不匹配：' + r.file);
      }
    }
    return { manifest, files, chain };
  } finally {
    try { conn && conn.close(); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
  }
}
const replicaStatus = new Map();
let snapshotPushTimer = null;
function scheduleSnapshotPush() {
  if (!REPLICA_URLS.length || !REPLICA_TOKEN) return;
  if (snapshotPushTimer) clearTimeout(snapshotPushTimer);
  snapshotPushTimer = setTimeout(() => { snapshotPushTimer = null; pushSnapshot().catch(e => console.warn('[replica] push failed:', e.message)); }, 2000);
  if (snapshotPushTimer.unref) snapshotPushTimer.unref();
}
async function pushSnapshot() {
  if (!REPLICA_URLS.length || !REPLICA_TOKEN) return [];
  const manifest = localManifest(), buf = await buildSnapshot(manifest);
  const results = [];
  for (const url of REPLICA_URLS) {
    const at = new Date().toISOString();
    try {
      const r = await fetch(url + '/api/replica/snapshots', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + REPLICA_TOKEN, 'content-type': 'application/zip', 'x-ledger-digest': manifest.digest },
        body: buf, signal: AbortSignal.timeout(REPLICA_PUSH_TIMEOUT_MS)
      });
      if (!r.ok) { const t = await r.text().catch(() => ''); throw Error('HTTP ' + r.status + (t ? ' ' + t.slice(0, 200) : '')); }
      const data = await r.json().catch(() => ({}));
      replicaStatus.set(url, { ok: true, at, digest: manifest.digest });
      results.push({ url, ok: true, at, digest: manifest.digest, unchanged: !!data.unchanged });
    } catch (e) {
      replicaStatus.set(url, { ok: false, at, digest: manifest.digest, error: e.message });
      console.warn('[replica] push failed:', url, e.message);
      results.push({ url, ok: false, at, error: e.message });
    }
  }
  return results;
}
async function fetchReplicaLatest(url) {
  const lr = await fetch(url + '/api/replica/snapshots', { headers: { authorization: 'Bearer ' + REPLICA_TOKEN }, signal: AbortSignal.timeout(10000) });
  if (!lr.ok) throw Error('HTTP ' + lr.status);
  const d = await lr.json().catch(() => ({}));
  const items = Array.isArray(d) ? d : (d.snapshots || []);
  const latest = items[items.length - 1];
  if (!latest) throw Error('副本暂无快照');
  return {
    latest,
    download: async () => {
      const r = await fetch(url + '/api/replica/snapshots/' + encodeURIComponent(latest.id), { headers: { authorization: 'Bearer ' + REPLICA_TOKEN }, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw Error('HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    }
  };
}
function restoreFromBuffer(buf) {
  const info = inspectSnapshot(buf);
  const dbFile = path.join(DATA, 'ledger.sqlite');
  const tmpDb = path.join(DATA, '.restore-' + crypto.randomUUID() + '.sqlite');
  const tmpFiles = path.join(DATA, '.receipts-restore-' + crypto.randomUUID());
  fs.writeFileSync(tmpDb, info.files['ledger.sqlite']);
  fs.mkdirSync(tmpFiles, { recursive: true });
  for (const [name, data] of Object.entries(info.files)) {
    if (!name.startsWith('receipts/')) continue;
    const base = name.slice('receipts/'.length);
    if (!base || path.basename(base) !== base || !/^[\w.-]+$/.test(base)) continue;
    fs.writeFileSync(path.join(tmpFiles, base), data);
  }
  db.close();
  try {
    for (const suffix of ['-wal', '-shm', '-journal']) { try { fs.unlinkSync(dbFile + suffix); } catch {} }
    fs.renameSync(tmpDb, dbFile);
    const oldFiles = path.join(DATA, '.receipts-old-' + crypto.randomUUID());
    if (fs.existsSync(FILES)) fs.renameSync(FILES, oldFiles);
    fs.renameSync(tmpFiles, FILES);
    try { fs.rmSync(oldFiles, { recursive: true, force: true }); } catch {}
  } catch (e) {
    try { fs.unlinkSync(tmpDb); } catch {}
    throw e;
  } finally {
    db = new DatabaseSync(dbFile);
    db.exec('PRAGMA foreign_keys=ON');
  }
  return info.manifest;
}
async function restoreLatestFromReplica() {
  const errors = [];
  for (const url of REPLICA_URLS) {
    try {
      const { download } = await fetchReplicaLatest(url);
      const buf = await download();
      const manifest = restoreFromBuffer(buf);
      return { from: url, manifest };
    } catch (e) { errors.push(url + '：' + e.message); console.warn('[replica] restore attempt failed:', url, e.message); }
  }
  throw Error('所有副本恢复失败：' + errors.join('；'));
}
function startReplicaBackground() {
  if (REPLICA_URLS.length && REPLICA_TOKEN) {
    const t = setInterval(() => { pushSnapshot().catch(e => console.warn('[replica] periodic push failed:', e.message)); }, REPLICA_INTERVAL_MS);
    if (t.unref) t.unref();
  }
  // 定时本地校验 + 比对副本上报摘要，发现异常写入日志（默认每 5 分钟）。
  const checkIntervalMs = Math.max(30000, Number(process.env.INTEGRITY_CHECK_INTERVAL_MS) || 5 * 60 * 1000);
  const ci = setInterval(logIntegrityIssues, checkIntervalMs);
  if (ci.unref) ci.unref();
  const chain = verifyAuditChain(), att = verifyAttachments();
  if (!chain.ok || !att.ok) {
    const issues = [...chain.issues, ...att.issues];
    console.warn('[integrity] 启动校验异常：' + issues.slice(0, 5).join('；'));
    if (AUTO_RESTORE && REPLICA_URLS.length && REPLICA_TOKEN) {
      restoreLatestFromReplica().then(r => console.log('[replica] 已从副本自动恢复：', r.from, r.manifest.digest.slice(0, 16))).catch(e => console.error('[replica] 自动恢复失败：', e.message));
    }
  } else if (REPLICA_URLS.length && REPLICA_TOKEN) {
    const t = setTimeout(() => { pushSnapshot().catch(e => console.warn('[replica] initial push failed：', e.message)); }, 1000);
    if (t.unref) t.unref();
  }
}

// ---- 账单查询（列表 / 统计）----
// 账单筛选条件，/api/ledger、/api/stats、/api/export 共用。alias 为 entries 的表别名；withTag=false 时不按标签筛选。
function ledgerWhere(q,alias='',withTag=true){
 const from=q.get('from')||'0000',to=q.get('to')||'9999',operator=(q.get('operator')||'').trim(),tag=(q.get('tag')||'').trim(),c=alias?alias+'.':'';
 let where=`${c}deleted=0 AND ${c}date>=? AND ${c}date<=?`,args=[from,to];
 if(operator){where+=` AND ${c}operator=?`;args.push(operator);}
 if(tag&&withTag){where+=` AND EXISTS (SELECT 1 FROM entry_tags et WHERE et.entry_id=${alias?alias+'.id':'entries.id'} AND et.tag=?)`;args.push(tag);}
 return {where,args,from,to,operator,tag};
}
const sumsSql=c=>`COALESCE(SUM(CASE WHEN ${c}kind='income' THEN ${c}amount_cents ELSE 0 END),0) income,COALESCE(SUM(CASE WHEN ${c}kind='expense' THEN ${c}amount_cents ELSE 0 END),0) expense`;
// 一页账单与汇总（/api/ledger、/api/bootstrap 共用）：page 从 1 开始，pageSize 默认 20、限制在 1~200；合计始终按整个筛选区间计算。
function ledgerPage(q){
 const {where,args}=ledgerWhere(q);
 const pageSize=Math.min(200,Math.max(1,Number.parseInt(q.get('pageSize'),10)||20));
 const total=db.prepare('SELECT count(*) n FROM entries WHERE '+where).get(...args).n;
 const pages=Math.max(1,Math.ceil(total/pageSize));
 const page=Math.min(pages,Math.max(1,Number.parseInt(q.get('page'),10)||1));
 const rows=entryList(db.prepare('SELECT id FROM entries WHERE '+where+' ORDER BY date DESC,created_at DESC LIMIT ? OFFSET ?').all(...args,pageSize,(page-1)*pageSize).map(x=>x.id));
 const p=db.prepare(`SELECT ${sumsSql('')} FROM entries WHERE `+where).get(...args);
 const balance=db.prepare("SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END),0) n FROM entries WHERE deleted=0").get().n;
 const operators=db.prepare("SELECT DISTINCT operator FROM entries WHERE deleted=0 AND operator<>'' ORDER BY operator").all().map(r=>r.operator);
 const tags=db.prepare('SELECT DISTINCT et.tag FROM entry_tags et JOIN entries e ON e.id=et.entry_id WHERE e.deleted=0 ORDER BY et.tag').all().map(r=>r.tag);
 return {rows,balanceCents:balance,incomeCents:p.income,expenseCents:p.expense,total,page,pageSize,pages,operators,tags};
}
// 逐月列出 [a,b]（YYYY-MM，含两端，补齐空月份），最多 240 个月。
function monthRange(a,b){
 const out=[];let [y,m]=a.split('-').map(Number);const [y2,m2]=b.split('-').map(Number);
 for(let i=0;i<240&&(y<y2||y===y2&&m<=m2);i++){out.push(y+'-'+String(m).padStart(2,'0'));if(++m>12){m=1;y++;}}
 return out;
}
// 收支统计（图表用）：不跟随日期与标签筛选，只跟随经办人筛选——图表因此始终是一张稳定的
// 全期间分布，月份/标签可点击作为下方账单列表的快捷筛选；untagged 为未打标签账单的收支。
function ledgerStats(q){
 const pick=r=>({incomeCents:r.income,expenseCents:r.expense,count:r.n});
 const op=(q.get('operator')||'').trim(),w=op?'AND operator=?':'',we=op?'AND e.operator=?':'',args=op?[op]:[];
 const byMonth=db.prepare(`SELECT substr(date,1,7) m,${sumsSql('')},count(*) n FROM entries WHERE deleted=0 ${w} GROUP BY m ORDER BY m`).all(...args),data=new Map(byMonth.map(r=>[r.m,r]));
 const months=(byMonth[0]?monthRange(byMonth[0].m,byMonth[byMonth.length-1].m):[]).map(month=>({month,...pick(data.get(month)||{income:0,expense:0,n:0})}));
 const tags=db.prepare(`SELECT et.tag,${sumsSql('e.')},count(*) n FROM entry_tags et JOIN entries e ON e.id=et.entry_id WHERE e.deleted=0 ${we} GROUP BY et.tag`).all(...args).map(r=>({tag:r.tag,...pick(r)})).sort((a,b)=>b.incomeCents+b.expenseCents-a.incomeCents-a.expenseCents||a.tag.localeCompare(b.tag,'zh'));
 const un=db.prepare(`SELECT ${sumsSql('')},count(*) n FROM entries WHERE deleted=0 ${w} AND NOT EXISTS (SELECT 1 FROM entry_tags et WHERE et.entry_id=entries.id)`).get(...args);
 const sum=k=>months.reduce((s,m)=>s+m[k],0);
 return {months,tags,untagged:un.n?pick(un):null,totals:{incomeCents:sum('incomeCents'),expenseCents:sum('expenseCents'),count:sum('count')}};
}

const server=http.createServer(async(req,res)=>{
 res._ledgerReq=req;
 try {
  const url=new URL(req.url,'http://localhost'),sid=cookie(req);
  // AI 查账接口：只读，使用 Bearer Token 鉴权（不走网页会话），支持跨域调用。
  if(url.pathname==='/api/ai'||url.pathname.startsWith('/api/ai/')){
   res.setHeader('access-control-allow-origin','*');
   res.setHeader('access-control-allow-headers','authorization, content-type');
   if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
   if(req.method!=='GET')return send(res,405,{error:'Method not allowed'});
   const auth=String(req.headers.authorization||'').match(/^Bearer\s+(\S+)$/i);
   const tok=auth?apiToken(auth[1]):null;
   const rl=tok?rateLimit('ai:'+tok.id,AI_RATE_LIMIT,60000):rateLimit('ai-ip:'+clientIp(req),AI_AUTH_RATE_LIMIT,60000);
   res.setHeader('x-ratelimit-limit',String(tok?AI_RATE_LIMIT:AI_AUTH_RATE_LIMIT));
   res.setHeader('x-ratelimit-remaining',String(rl.remaining));
   if(!rl.ok){res.setHeader('retry-after',String(rl.retryAfter));return send(res,429,{error:'Rate limit exceeded',retryAfter:rl.retryAfter});}
   if(!tok){res.setHeader('www-authenticate','Bearer');return send(res,401,{error:'Valid Bearer token required'});}
   const base=(PUBLIC_URL||((req.headers['x-forwarded-proto']||'http')+'://'+(req.headers.host||'localhost'))).replace(/\/+$/,'');
   if(url.pathname==='/api/ai/help'){
    if(url.searchParams.get('format')==='markdown'||/text\/markdown/i.test(req.headers.accept||'')){res.writeHead(200,{'content-type':'text/markdown; charset=utf-8','x-content-type-options':'nosniff'});return res.end(aiDocsMarkdown(base));}
    return send(res,200,aiDocs(base));
   }
   if(url.pathname==='/api/ai/ledger'){
    const from=url.searchParams.get('from')||'',to=url.searchParams.get('to')||'',tag=(url.searchParams.get('tag')||'').trim();
    for(const v of [from,to])if(v&&!/^\d{4}-\d{2}-\d{2}$/.test(v))throw Error('Dates must use YYYY-MM-DD');
    const f=ledgerWhere(url.searchParams);
    const entries=entryList(db.prepare('SELECT id FROM entries WHERE '+f.where+' ORDER BY date ASC,created_at ASC').all(...f.args).map(x=>x.id)).map(aiEntry);
    const p=db.prepare(`SELECT ${sumsSql('')} FROM entries WHERE `+f.where).get(...f.args);
    const balance=db.prepare("SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END),0) n FROM entries WHERE deleted=0").get().n;
    return send(res,200,{generatedAt:new Date().toISOString(),currency:'CNY',filters:{from:from||null,to:to||null,tag:tag||null},count:entries.length,balanceCents:balance,incomeCents:p.income,expenseCents:p.expense,entries});
   }
   const aiEntryMatch=url.pathname.match(/^\/api\/ai\/entries\/([\w-]+)(?:\/receipt\/([\w-]+))?$/);
   if(aiEntryMatch){
    const e=entry(aiEntryMatch[1]);if(!e||e.deleted)return send(res,404,{error:'Entry not found'});
    if(aiEntryMatch[2]){
     const a=e.attachments.find(x=>x.id===aiEntryMatch[2]);if(!a)return send(res,404,{error:'Receipt not found'});
     const file=path.join(FILES,a.file);if(!fs.existsSync(file))return send(res,404,{error:'Receipt file missing'});
     const name=a.name||a.file,ascii=name.replace(/[^\x20-\x7e]/g,'_').replace(/["\\]/g,'_');
     res.writeHead(200,{'content-type':attMime(a),'content-length':fs.statSync(file).size,'content-disposition':`attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,'cache-control':'private, no-store','x-content-type-options':'nosniff'});
     return fs.createReadStream(file).pipe(res);
    }
    return send(res,200,{...aiEntry(e),history:aiHistory(e.id)});
   }
   if(url.pathname==='/api/ai/achievements'){
    const entryId=(url.searchParams.get('entryId')||'').trim();
    const rows=achievementList().filter(a=>!entryId||a.entries.some(x=>x.entryId===entryId)).map(a=>({id:a.id,title:a.title,category:a.category,date:a.date,description:a.description,link:a.link,createdAt:a.createdAt,createdBy:a.createdBy,updatedAt:a.updatedAt,updatedBy:a.updatedBy,attachments:(a.attachments||[]).map(t=>({id:t.id,name:t.name,mime:attMime(t),downloadPath:`/api/ai/achievements/${a.id}/attachment/${t.id}`})),entries:a.entries.filter(x=>!x.deleted).map(x=>({entryId:x.entryId,kind:x.kind,amountCents:x.amountCents,amountYuan:x.amountCents/100,reason:x.reason,date:x.date}))}));
    return send(res,200,{count:rows.length,achievements:rows});
   }
   const aiAchAtt=url.pathname.match(/^\/api\/ai\/achievements\/([\w-]+)\/attachment\/([\w-]+)$/);
   if(aiAchAtt){
    const a=achievement(aiAchAtt[1]);if(!a||a.deleted)return send(res,404,{error:'Achievement not found'});
    const t=a.attachments.find(x=>x.id===aiAchAtt[2]);if(!t)return send(res,404,{error:'Attachment not found'});
    const file=path.join(FILES,t.file);if(!fs.existsSync(file))return send(res,404,{error:'Attachment file missing'});
    const name=t.name||t.file,ascii=name.replace(/[^\x20-\x7e]/g,'_').replace(/["\\]/g,'_');
    res.writeHead(200,{'content-type':attMime(t),'content-length':fs.statSync(file).size,'content-disposition':`attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,'cache-control':'private, no-store','x-content-type-options':'nosniff'});
    return fs.createReadStream(file).pipe(res);
   }
   if(url.pathname==='/api/ai/audit'){
    const limit=Math.min(500,Math.max(1,Number.parseInt(url.searchParams.get('limit'),10)||100));
    const offset=Math.max(0,Number.parseInt(url.searchParams.get('offset'),10)||0);
    return send(res,200,aiAuditRows(url.searchParams.get('entryId'),limit,offset));
   }
   return send(res,404,{error:'Not found'});
  }
  // 主节点提供给 Go 副本的接口（使用共享 REPLICA_TOKEN 鉴权）：
  // 拉取源（manifest/latest）与主动拉取副本的反向摘要上报（checkin）。副本本身只由 Go 实现。
  if(url.pathname==='/api/replica/manifest'||url.pathname==='/api/replica/latest'||url.pathname==='/api/replica/checkin'){
   if(!REPLICA_TOKEN)return send(res,404,{error:'Not found'});
   if(!replicaAuthOk(req)){res.setHeader('www-authenticate','Bearer');return send(res,401,{error:'Valid replica token required'});}
   if(req.method==='POST'&&url.pathname==='/api/replica/checkin'){
    const b=await readBody(req);
    const source=String(b.source||req.headers['x-replica-name']||'replica').trim().slice(0,120)||'replica';
    const digest=String(b.digest||'');
    if(!/^[0-9a-f]{64}$/.test(digest))throw Error('Invalid digest');
    const auditCount=Number(b.auditCount);
    if(!Number.isInteger(auditCount)||auditCount<0)throw Error('Invalid auditCount');
    const auditHead=String(b.auditHead||'');
    if(auditHead&&!/^[0-9a-f]{64}$/.test(auditHead))throw Error('Invalid auditHead');
    const now=new Date().toISOString(),at=String(b.at||now).slice(0,64);
    db.prepare('INSERT INTO replica_reports(source,digest,audit_count,audit_head,reported_at,received_at,remote_addr) VALUES(?,?,?,?,?,?,?) ON CONFLICT(source) DO UPDATE SET digest=excluded.digest,audit_count=excluded.audit_count,audit_head=excluded.audit_head,reported_at=excluded.reported_at,received_at=excluded.received_at,remote_addr=excluded.remote_addr').run(source,digest,auditCount,auditHead,at,now,clientIp(req));
    const local=localManifest();
    const status=reportStatus({digest,auditCount,auditHead},local);
    if(status==='mismatch')console.warn(`[integrity] 副本 ${source} 上报的摘要与本地不一致（可能本地数据被篡改）`);
    return send(res,200,{ok:true,status,match:status==='match',local:{digest:local.digest,auditCount:local.auditCount,auditHead:local.auditHead}});
   }
   if(req.method==='GET'&&url.pathname==='/api/replica/manifest')return send(res,200,localManifest());
   if(req.method==='GET'&&url.pathname==='/api/replica/latest'){
    const manifest=localManifest(),buf=await buildSnapshot(manifest);
    res.writeHead(200,{'content-type':'application/zip','content-length':buf.length,'cache-control':'no-store','x-content-type-options':'nosniff','x-ledger-digest':manifest.digest});
    return res.end(buf);
   }
   return send(res,404,{error:'Not found'});
  }
  let user=sessionUser(sessions.get(sid));
  if(!user&&sid)sessions.delete(sid);
  // 已登录 Kratos 的成员访问首页、/api/me 或 /api/bootstrap 时自动建立本地会话（其余请求不触发 whoami）。
  if(!user&&req.method==='GET'&&KRATOS_ENABLED&&(url.pathname==='/'||url.pathname==='/api/me'||url.pathname==='/api/bootstrap'))user=await kratosAutoLogin(req,res);
  if(req.method==='GET'&&url.pathname==='/')return serveIndex(req,res);
  // 带版本号的 app.js（版本号由首页注入）可长期强缓存；不带版本号时仍每次验证。
  if(req.method==='GET'&&url.pathname==='/app.js')return serveStatic(req,res,path.join(BASE,'app.js'),'text/javascript; charset=utf-8',url.searchParams.has('v')?'public, max-age=31536000, immutable':'no-cache');
  if(req.method==='GET'&&['/vendor/pdf.mjs','/vendor/pdf.worker.mjs'].includes(url.pathname)){
   const file=vendorFile(path.join('build',url.pathname.endsWith('worker.mjs')?'pdf.worker.mjs':'pdf.mjs'));
   if(!file)return send(res,503,{error:'PDF viewer dependency missing; place vendor/ or node_modules/pdfjs-dist next to the binary'});
   return serveStatic(req,res,file,'text/javascript; charset=utf-8','public, max-age=3600');
  }
  if(req.method==='GET'&&/^\/vendor\/(standard_fonts|cmaps)\/[\w.-]+$/.test(url.pathname)){
   const [,dir,name]=url.pathname.match(/^\/vendor\/(standard_fonts|cmaps)\/([\w.-]+)$/);
   const file=vendorFile(path.join(dir,name));
   if(!file)return send(res,404,{error:'Not found'});
   res.writeHead(200,{'content-type':'application/octet-stream','cache-control':'public, max-age=86400'});return fs.createReadStream(file).pipe(res);
  }
  if(req.method==='GET'&&url.pathname==='/api/setup-status')return send(res,200,{setup:db.prepare('SELECT count(*) n FROM users').get().n===0});
  if(req.method==='GET'&&url.pathname==='/api/config'){res.setHeader('cache-control','no-store');return send(res,200,{kratos:{enabled:KRATOS_ENABLED},geetest:{enabled:GEETEST_ENABLED,captchaId:GEETEST_ENABLED?GEETEST_CAPTCHA_ID:''}});}
  // 启动请求：一次返回当前用户、已登录时附带首页第一页账单，未登录时附带初始化状态与站点配置，
  // 省掉 /api/me → /api/ledger（→ /api/setup-status、/api/config）的串行往返；首页在下载 app.js 的同时就发起这个请求。
  if(req.method==='GET'&&url.pathname==='/api/bootstrap'){res.setHeader('cache-control','no-store');return send(res,200,user?{user:publicUser(user),ledger:ledgerPage(url.searchParams)}:{user:null,setup:db.prepare('SELECT count(*) n FROM users').get().n===0,config:{kratos:{enabled:KRATOS_ENABLED},geetest:{enabled:GEETEST_ENABLED,captchaId:GEETEST_ENABLED?GEETEST_CAPTCHA_ID:''}}});}
  if(req.method==='GET'&&url.pathname==='/api/kratos/login'){
   if(!KRATOS_ENABLED)return send(res,404,{error:'Kratos SSO not enabled'});
   if(!kratosReady()){res.writeHead(302,{location:'/'});return res.end();}
   const to=encodeURIComponent(PUBLIC_URL+'/api/kratos/callback');
   res.writeHead(302,{location:`${KRATOS_BROWSER_URL}/self-service/login/browser?return_to=${to}`,'cache-control':'no-store'});return res.end();
  }
  if(req.method==='GET'&&url.pathname==='/api/kratos/callback'){
   if(!KRATOS_ENABLED)return send(res,404,{error:'Kratos SSO not enabled'});
   if(!kratosReady()){res.writeHead(302,{location:'/'});return res.end();}
   const token=readCookie(req,KRATOS_SESSION_COOKIE),r=token?await kratosWhoami(token):{state:'invalid'};
   if(r.state!=='valid'){res.writeHead(302,{location:'/?kratos_error=1','cache-control':'no-store'});return res.end();}
   sessions.delete(sid);
   issueSession(res,{kratos:r.who});
   res.writeHead(302,{location:'/','cache-control':'no-store'});return res.end();
  }
  if(req.method==='POST'&&url.pathname==='/api/setup'){
   if(db.prepare('SELECT count(*) n FROM users').get().n)return send(res,403,{error:'Setup complete'});
   const b=await readBody(req);if(!b.admin||!b.viewer||b.admin===b.viewer||String(b.adminPassword).length<10||String(b.viewerPassword).length<10)throw Error('Use distinct usernames and passwords of at least 10 characters');
   transaction(()=>{db.prepare('INSERT INTO users VALUES(?,?,?,?)').run(crypto.randomUUID(),b.admin,hash(b.adminPassword),'admin');db.prepare('INSERT INTO users VALUES(?,?,?,?)').run(crypto.randomUUID(),b.viewer,hash(b.viewerPassword),'viewer');});return send(res,200,{});
  }
  if(req.method==='POST'&&url.pathname==='/api/login'){
   const ip=clientIp(req),rl=rateLimit('login:'+ip,LOGIN_RATE_LIMIT,LOGIN_RATE_WINDOW_MS);
   if(!rl.ok){res.setHeader('retry-after',String(rl.retryAfter));return send(res,429,{error:`登录尝试过于频繁，请 ${rl.retryAfter} 秒后再试`,retryAfter:rl.retryAfter,captcha:GEETEST_ENABLED});}
   const b=await readBody(req);
   const needCaptcha=GEETEST_ENABLED&&(loginCaptchaUntil.get(ip)||0)>Date.now();
   if(needCaptcha&&!await verifyGeetest(b))return send(res,400,{error:'人机验证失败，请重新验证',captcha:true});
   const u=db.prepare('SELECT * FROM users WHERE name=?').get(b.username);
   if(!u||!valid(String(b.password||''),u.pass)){
    if(GEETEST_ENABLED){
     const now=Date.now();
     loginCaptchaUntil.set(ip,now+LOGIN_CAPTCHA_TTL_MS);
     if(loginCaptchaUntil.size>5000)for(const [k,v] of loginCaptchaUntil)if(v<=now)loginCaptchaUntil.delete(k);
    }
    return send(res,401,{error:'Invalid username or password',captcha:GEETEST_ENABLED});
   }
   clearRateLimit('login:'+ip);loginCaptchaUntil.delete(ip);
   issueSession(res,{userId:u.id});return send(res,200,{});
  }
  if(req.method==='POST'&&url.pathname==='/api/logout'){
   sessions.delete(sid);res.setHeader('set-cookie','sid=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/');
   // 浏览器仍持有 Kratos 会话时，前端需一并跳转 Kratos 登出，否则自动识别会立刻重新登录。
   const kc=KRATOS_ENABLED?readCookie(req,KRATOS_SESSION_COOKIE):null;
   return send(res,200,kc?{kratosLogoutUrl:kratosLogoutUrl()}:{});
  }
  if(!user)return send(res,401,{error:'Please log in'});
  // 管理员：本地完整性校验、副本状态、手动备份与从副本恢复。
  if(req.method==='GET'&&url.pathname==='/api/integrity'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   const chain=verifyAuditChain(),att=verifyAttachments(),digest=computeDigest();
   const local={digest,auditCount:chain.count,auditHead:chain.head};
   const replicas=[];
   for(const rurl of REPLICA_URLS){
    const item={url:rurl,last:replicaStatus.get(rurl)||null};
    try{const {latest}=await fetchReplicaLatest(rurl);item.remote=latest;item.match=latest.digest===digest;}catch(e){item.error=e.message;}
    replicas.push(item);
   }
   const reports=replicaReports().map(r=>{const status=reportStatus(r,local);return {...r,status,match:status==='match'};});
   return send(res,200,{ok:chain.ok&&att.ok,digest,audit:{ok:chain.ok,count:chain.count,head:chain.head,issues:chain.issues},attachments:{ok:att.ok,checked:att.checked,issues:att.issues},replicaConfigured:!!(REPLICA_URLS.length&&REPLICA_TOKEN),replicaTokenEnabled:!!REPLICA_TOKEN,autoRestore:AUTO_RESTORE,replicas,reports,reportMismatch:reports.some(r=>r.status==='mismatch')});
  }
  if(req.method==='POST'&&url.pathname==='/api/replicas/push'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   if(!REPLICA_URLS.length||!REPLICA_TOKEN)throw Error('未配置副本（需要 REPLICA_URLS 与 REPLICA_TOKEN）');
   return send(res,200,{results:await pushSnapshot()});
  }
  if(req.method==='POST'&&url.pathname==='/api/replicas/restore'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   if(!REPLICA_URLS.length||!REPLICA_TOKEN)throw Error('未配置副本（需要 REPLICA_URLS 与 REPLICA_TOKEN）');
   const r=await restoreLatestFromReplica();
   return send(res,200,{restored:true,...r});
  }
  // AI 查账 Bearer Token 管理：登录用户（含协会成员/查看账号）只能管理自己的令牌。
  if(req.method==='GET'&&url.pathname==='/api/tokens'){
   const rows=db.prepare('SELECT id,label,created_at,expires_at,revoked_at,last_used_at FROM api_tokens WHERE user_key=? ORDER BY created_at DESC').all(user.key);
   return send(res,200,{tokens:rows.map(t=>({id:t.id,label:t.label,createdAt:t.created_at,expiresAt:t.expires_at,revokedAt:t.revoked_at,lastUsedAt:t.last_used_at}))});
  }
  if(req.method==='POST'&&url.pathname==='/api/tokens'){
   const b=await readBody(req),label=String(b.label||'').trim().slice(0,60);
   if(db.prepare('SELECT count(*) n FROM api_tokens WHERE user_key=? AND revoked_at IS NULL').get(user.key).n>=10)throw Error('Too many active tokens; revoke unused tokens first');
   let expiresAt=null;
   if(!(b.expiresInDays===null||b.expiresInDays===0||b.expiresInDays==='0')){
    const days=Number(b.expiresInDays??90);
    if(!Number.isInteger(days)||days<1||days>3650)throw Error('expiresInDays must be 1-3650, or 0 for no expiry');
    expiresAt=new Date(Date.now()+days*86400000).toISOString();
   }
   const token='lgr_'+crypto.randomBytes(32).toString('base64url'),id=crypto.randomUUID(),at=new Date().toISOString();
   db.prepare('INSERT INTO api_tokens(id,user_key,owner_name,label,token_hash,created_at,expires_at) VALUES(?,?,?,?,?,?,?)').run(id,user.key,user.name,label,tokenHash(token),at,expiresAt);
   return send(res,200,{id,token,label,createdAt:at,expiresAt});
  }
  const tokenMatch=url.pathname.match(/^\/api\/tokens\/([\w-]+)$/);
  if(tokenMatch&&req.method==='DELETE'){
   const row=db.prepare('SELECT id FROM api_tokens WHERE id=? AND user_key=?').get(tokenMatch[1],user.key);
   if(!row)return send(res,404,{error:'Token not found'});
   db.prepare('UPDATE api_tokens SET revoked_at=? WHERE id=?').run(new Date().toISOString(),row.id);
   return send(res,200,{});
  }
  if(req.method==='GET'&&url.pathname==='/api/me'){res.setHeader('cache-control','no-store');return send(res,200,publicUser(user));}
  if(req.method==='GET'&&url.pathname==='/api/kratos/settings'){if(user.role!=='admin')return send(res,403,{error:'Admin required'});return send(res,200,{enabled:KRATOS_ENABLED,adminIdentities:kratosAdminIdentities()});}
  if(req.method==='PUT'&&url.pathname==='/api/kratos/settings'){if(user.role!=='admin')return send(res,403,{error:'Admin required'});const b=await readBody(req),list=normalizeKratosAdminList(b.adminIdentities);setSetting('kratos.adminIdentities',JSON.stringify(list));return send(res,200,{adminIdentities:list});}
  if(req.method==='GET'&&url.pathname==='/api/bot/settings'){if(user.role!=='admin')return send(res,403,{error:'Admin required'});return send(res,200,{adminQqs:getBotAdmins(),connected:bot.isConnected()});}
  if(req.method==='PUT'&&url.pathname==='/api/bot/settings'){if(user.role!=='admin')return send(res,403,{error:'Admin required'});const b=await readBody(req);const list=[...new Set((Array.isArray(b.adminQqs)?b.adminQqs:[]).map(x=>String(x).trim()).filter(x=>/^\d{5,12}$/.test(x)))].slice(0,100);setSetting('bot.adminQqs',JSON.stringify(list));return send(res,200,{adminQqs:list});}
  // 账单列表（分页，筛选参数 from/to/operator/tag）；/api/stats 为收支统计，只跟随经办人筛选。
  if(req.method==='GET'&&url.pathname==='/api/ledger')return send(res,200,ledgerPage(url.searchParams));
  if(req.method==='GET'&&url.pathname==='/api/stats')return send(res,200,ledgerStats(url.searchParams));
  // 一键导出：ZIP 内含「账单.xlsx」（账单表 + 汇总表）与「附件」目录下的全部凭据。
  if(req.method==='GET'&&url.pathname==='/api/export'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   const f=ledgerWhere(url.searchParams);
   const rows=entryList(db.prepare('SELECT id FROM entries WHERE '+f.where+' ORDER BY date ASC,created_at ASC').all(...f.args).map(x=>x.id));
   const p=db.prepare(`SELECT ${sumsSql('')} FROM entries WHERE `+f.where).get(...f.args);
   const balance=db.prepare("SELECT COALESCE(SUM(CASE WHEN kind='income' THEN amount_cents ELSE -amount_cents END),0) n FROM entries WHERE deleted=0").get().n;
   const used=new Set(),files=[];
   for(const e of rows){
    // 跳过文件已丢失的凭据，保证 xlsx 里列出的路径与 ZIP 内容一致。
    e.attachments=e.attachments.filter(a=>fs.existsSync(path.join(FILES,a.file))).map(a=>{
     const base=attachmentPath(e,a);
     let name=base,n=2;
     while(used.has(name.toLowerCase())){const dot=base.lastIndexOf('.');name=dot>base.lastIndexOf('/')?`${base.slice(0,dot)}(${n})${base.slice(dot)}`:`${base}(${n})`;n++;}
     used.add(name.toLowerCase());return {...a,zipName:name};
    });
    for(const a of e.attachments)files.push({name:a.zipName,path:path.join(FILES,a.file)});
   }
   const range={from:/^\d{4}-\d{2}-\d{2}$/.test(f.from)?f.from:'',to:/^\d{4}-\d{2}-\d{2}$/.test(f.to)?f.to:''};
   const achievements=achievementList();
   for(const a of achievements){
    // 与账单凭据一致：跳过文件已丢失的附件，保证 xlsx 路径与 ZIP 内容一致。
    a.attachments=(a.attachments||[]).filter(t=>fs.existsSync(path.join(FILES,t.file))).map(t=>{
     const base=achievementAttachmentPath(a,t);
     let name=base,n=2;
     while(used.has(name.toLowerCase())){const dot=base.lastIndexOf('.');name=dot>base.lastIndexOf('/')?`${base.slice(0,dot)}(${n})${base.slice(dot)}`:`${base}(${n})`;n++;}
     used.add(name.toLowerCase());return {...t,zipName:name};
    });
    for(const t of a.attachments)files.push({name:t.zipName,path:path.join(FILES,t.file)});
   }
   const xlsx=await buildLedgerXlsx(rows,{...range,count:rows.length,incomeCents:p.income,expenseCents:p.expense,balanceCents:balance},achievements);
   const ascii=`ledger${range.from?'-'+range.from:''}${range.to?'-'+range.to:''}.zip`;
   const cn=`账单${range.from?'_'+range.from:''}${range.to?'_'+range.to:''}.zip`;
   res.writeHead(200,{'content-type':'application/zip','content-disposition':`attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cn)}`,'cache-control':'no-store','x-content-type-options':'nosniff'});
   await streamZip(res,[{name:'账单.xlsx',data:xlsx},...files]);
   return res.end();
  }
  if(req.method==='POST'&&url.pathname==='/api/entries'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});const b=await readBody(req);
   if(!['income','expense'].includes(b.kind)||!b.reason||!/^\d{4}-\d{2}-\d{2}$/.test(b.date))throw Error('Complete entry fields');if(b.kind==='expense'&&!String(b.operator||'').trim())throw Error('Expense operator required');
   const uploads=(Array.isArray(b.attachments)?b.attachments:[]).map(parseAttachment).filter(Boolean);
   const id=createEntryRecord({kind:b.kind,amountCents:cents(b.amount),reason:b.reason,date:b.date,note:b.note,operator:b.operator,tags:b.tags,createdBy:user.name},uploads,{allowDuplicate:b.allowDuplicate===true});
   return send(res,200,entry(id));
  }
  // 关联记录搜索：供管理员在关联弹窗中查找可关联的其他账单。
  if(req.method==='GET'&&url.pathname==='/api/entries/search'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   const q=(url.searchParams.get('q')||'').trim(),exclude=url.searchParams.get('excludeId')||'';
   const params=[];let where='deleted=0';
   if(exclude){where+=' AND id<>? AND id NOT IN (SELECT linked_entry_id FROM entry_links WHERE entry_id=? UNION SELECT entry_id FROM entry_links WHERE linked_entry_id=?)';params.push(exclude,exclude,exclude);}
   if(q){const like='%'+q.replace(/[\\%_]/g,m=>'\\'+m)+'%';where+=" AND (reason LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\' OR operator LIKE ? ESCAPE '\\' OR date LIKE ? ESCAPE '\\')";params.push(like,like,like,like);}
   const rows=db.prepare(`SELECT id,kind,amount_cents,reason,date,operator,note FROM entries WHERE ${where} ORDER BY date DESC,created_at DESC LIMIT 20`).all(...params).map(r=>({id:r.id,kind:r.kind,amountCents:r.amount_cents,reason:r.reason,date:r.date,operator:r.operator,note:r.note}));
   return send(res,200,{rows});
  }
  // 收支记录关联（双向，如支出与对应退款收入）：关联变动会写入双方的操作记录。
  const linkMatch=url.pathname.match(/^\/api\/entries\/([\w-]+)\/links(?:\/([\w-]+))?$/);
  if(linkMatch&&req.method==='POST'&&!linkMatch[2]){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   const a=entry(linkMatch[1]);if(!a||a.deleted)return send(res,404,{error:'Entry not found'});
   const b=await readBody(req),otherId=String(b.entryId||b.linkedEntryId||'');
   if(!otherId)throw Error('Entry required');
   if(otherId===a.id)throw Error('不能关联记录本身');
   const o=entry(otherId);if(!o||o.deleted)return send(res,404,{error:'Linked entry not found'});
   const [x,y]=a.id<o.id?[a.id,o.id]:[o.id,a.id];
   if(db.prepare('SELECT id FROM entry_links WHERE entry_id=? AND linked_entry_id=?').get(x,y)){const e=Error('这两条记录已经关联');e.status=409;throw e;}
   const id=crypto.randomUUID(),at=new Date().toISOString();
   transaction(()=>{
    const beforeA=snap(entry(a.id)),beforeB=snap(entry(o.id));
    db.prepare('INSERT INTO entry_links(id,entry_id,linked_entry_id,created_at,created_by) VALUES(?,?,?,?,?)').run(id,x,y,at,user.name);
    db.prepare('UPDATE entries SET updated_at=?,updated_by=?,version=version+1 WHERE id IN (?,?)').run(at,user.name,a.id,o.id);
    appendAudit(a.id,'update',user.name,at,beforeA,snap(entry(a.id)));
    appendAudit(o.id,'update',user.name,at,beforeB,snap(entry(o.id)));
   });
   scheduleSnapshotPush();
   return send(res,200,entry(a.id));
  }
  if(linkMatch&&req.method==='DELETE'&&linkMatch[2]){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   const a=entry(linkMatch[1]);if(!a)return send(res,404,{error:'Entry not found'});
   const link=db.prepare('SELECT * FROM entry_links WHERE id=? AND (entry_id=? OR linked_entry_id=?)').get(linkMatch[2],a.id,a.id);
   if(!link)return send(res,404,{error:'Link not found'});
   const otherId=link.entry_id===a.id?link.linked_entry_id:link.entry_id,o=entry(otherId);
   const at=new Date().toISOString();
   transaction(()=>{
    const beforeA=snap(entry(a.id)),beforeB=o?snap(entry(o.id)):null;
    db.prepare('DELETE FROM entry_links WHERE id=?').run(link.id);
    db.prepare('UPDATE entries SET updated_at=?,updated_by=?,version=version+1 WHERE id IN (?,?)').run(at,user.name,a.id,otherId);
    appendAudit(a.id,'update',user.name,at,beforeA,snap(entry(a.id)));
    if(o)appendAudit(o.id,'update',user.name,at,beforeB,snap(entry(o.id)));
   });
   scheduleSnapshotPush();
   return send(res,200,{});
  }
  // 成果（比赛成绩、项目成果等）：所有登录用户可查看，管理员可添加、编辑、删除，并可关联多笔收支。
  if(req.method==='GET'&&url.pathname==='/api/achievements')return send(res,200,{achievements:achievementList()});
  if(req.method==='POST'&&url.pathname==='/api/achievements'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   const b=await readBody(req),d=normalizeAchievement(b),entryIds=normalizeAchievementEntryIds(b.entryIds);
   const uploads=(Array.isArray(b.attachments)?b.attachments:[]).map(parseAttachment).filter(Boolean),files=prepareUploads(uploads);
   const id=crypto.randomUUID(),at=new Date().toISOString();
   for(const f of files)fs.writeFileSync(path.join(FILES,f.file),f.buf);
   try{
    transaction(()=>{
     const beforeMap=new Map(entryIds.map(eid=>[eid,snap(entry(eid))]));
     db.prepare('INSERT INTO achievements(id,title,category,date,description,link,created_at,created_by) VALUES(?,?,?,?,?,?,?,?)').run(id,d.title,d.category,d.date,d.description,d.link,at,user.name);
     for(const f of files)db.prepare('INSERT INTO achievement_attachments(id,achievement_id,name,file,mime,sha256,size) VALUES(?,?,?,?,?,?,?)').run(crypto.randomUUID(),id,f.name,f.file,f.mime,f.sha256,f.size);
     for(const eid of entryIds)db.prepare('INSERT OR IGNORE INTO entry_achievements(achievement_id,entry_id,created_at,created_by) VALUES(?,?,?,?)').run(id,eid,at,user.name);
     touchEntriesAfterAchievementChange(entryIds,beforeMap,user,at);
    });
   }catch(e){for(const f of files){try{fs.unlinkSync(path.join(FILES,f.file))}catch{}}throw e;}
   scheduleSnapshotPush();
   return send(res,200,achievement(id));
  }
  const achMatch=url.pathname.match(/^\/api\/achievements\/([\w-]+)$/);
  if(achMatch&&req.method==='GET'){
   const a=achievement(achMatch[1]);if(!a||a.deleted)return send(res,404,{error:'Achievement not found'});
   return send(res,200,a);
  }
  const achAttMatch=url.pathname.match(/^\/api\/achievements\/([\w-]+)\/attachment\/([\w-]+)(\/file)?$/);
  if(achAttMatch&&req.method==='GET'){
   const a=achievement(achAttMatch[1]);if(!a||a.deleted)return send(res,404,{error:'Achievement not found'});
   const t=a.attachments.find(x=>x.id===achAttMatch[2]);if(!t)return send(res,404,{error:'Attachment not found'});
   const file=path.join(FILES,t.file);if(!fs.existsSync(file))return send(res,404,{error:'Attachment file missing'});
   if(achAttMatch[3]){
    const row=db.prepare('SELECT sha256 FROM achievement_attachments WHERE id=? AND achievement_id=?').get(t.id,a.id),etag=row&&row.sha256?`"${row.sha256}"`:'';
    return streamReceipt(req,res,file,t,{etag:etag||undefined});
   }
   if(url.searchParams.get('meta')==='1'){res.setHeader('cache-control','private, no-cache');return send(res,200,{name:t.name,mime:attMime(t),file:`/api/achievements/${a.id}/attachment/${t.id}/file`});}
   res.setHeader('cache-control','private, no-store');
   return send(res,200,{name:t.name,mime:attMime(t),data:fs.readFileSync(file).toString('base64')});
  }
  if(achMatch&&req.method==='PATCH'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   const old=achievement(achMatch[1]);if(!old||old.deleted)return send(res,404,{error:'Achievement not found'});
   const b=await readBody(req);
   const d=normalizeAchievement({title:b.title===undefined?old.title:b.title,category:b.category===undefined?old.category:b.category,date:b.date===undefined?old.date:b.date,description:b.description===undefined?old.description:b.description,link:b.link===undefined?old.link:b.link});
   const curIds=old.entries.map(x=>x.entryId),curSet=new Set(curIds);
   const nextIds=Array.isArray(b.entryIds)?normalizeAchievementEntryIds(b.entryIds):curIds,nextSet=new Set(nextIds);
   const add=nextIds.filter(id=>!curSet.has(id)),remove=curIds.filter(id=>!nextSet.has(id)),affected=[...new Set([...add,...remove])];
   const oldAttIds=new Set(old.attachments.map(t=>t.id));
   const removeAttIds=[...new Set((Array.isArray(b.removeAttachmentIds)?b.removeAttachmentIds:[]).map(String))].filter(id=>oldAttIds.has(id));
   const uploads=(Array.isArray(b.attachments)?b.attachments:[]).map(parseAttachment).filter(Boolean),files=prepareUploads(uploads);
   const at=new Date().toISOString();
   for(const f of files)fs.writeFileSync(path.join(FILES,f.file),f.buf);
   try{
    transaction(()=>{
     const beforeMap=new Map(affected.map(eid=>[eid,snap(entry(eid))]));
     db.prepare('UPDATE achievements SET title=?,category=?,date=?,description=?,link=?,updated_at=?,updated_by=?,version=version+1 WHERE id=?').run(d.title,d.category,d.date,d.description,d.link,at,user.name,old.id);
     for(const eid of remove)db.prepare('DELETE FROM entry_achievements WHERE achievement_id=? AND entry_id=?').run(old.id,eid);
     for(const eid of add)db.prepare('INSERT OR IGNORE INTO entry_achievements(achievement_id,entry_id,created_at,created_by) VALUES(?,?,?,?)').run(old.id,eid,at,user.name);
     for(const id of removeAttIds)db.prepare('DELETE FROM achievement_attachments WHERE id=? AND achievement_id=?').run(id,old.id);
     for(const f of files)db.prepare('INSERT INTO achievement_attachments(id,achievement_id,name,file,mime,sha256,size) VALUES(?,?,?,?,?,?,?)').run(crypto.randomUUID(),old.id,f.name,f.file,f.mime,f.sha256,f.size);
     touchEntriesAfterAchievementChange(affected,beforeMap,user,at);
    });
   }catch(e){for(const f of files){try{fs.unlinkSync(path.join(FILES,f.file))}catch{}}throw e;}
   scheduleSnapshotPush();
   return send(res,200,achievement(old.id));
  }
  if(achMatch&&req.method==='DELETE'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   const old=achievement(achMatch[1]);if(!old)return send(res,404,{error:'Achievement not found'});
   if(old.deleted)return send(res,200,{});
   const affected=[...new Set(old.entries.map(x=>x.entryId))],at=new Date().toISOString();
   transaction(()=>{
    const beforeMap=new Map(affected.map(eid=>[eid,snap(entry(eid))]));
    db.prepare('UPDATE achievements SET deleted=1,deleted_at=?,deleted_by=? WHERE id=?').run(at,user.name,old.id);
    touchEntriesAfterAchievementChange(affected,beforeMap,user,at);
   });
   scheduleSnapshotPush();
   return send(res,200,{});
  }
  const receiptFileMatch=url.pathname.match(/^\/api\/entries\/([\w-]+)\/receipt\/([\w-]+)\/file$/);
  if(receiptFileMatch&&req.method==='GET'){
   const e=entry(receiptFileMatch[1]);if(!e||e.deleted)return send(res,404,{error:'Entry not found'});
   const a=e.attachments.find(x=>x.id===receiptFileMatch[2]);if(!a)return send(res,404,{error:'Receipt not found'});
   const row=db.prepare('SELECT sha256 FROM attachments WHERE id=? AND entry_id=?').get(a.id,e.id),etag=row&&row.sha256?`"${row.sha256}"`:'';
   return streamReceipt(req,res,path.join(FILES,a.file),a,{etag:etag||undefined});
  }
  const m=url.pathname.match(/^\/api\/entries\/([\w-]+)(?:\/receipt\/([\w-]+))?$/);
  if(m&&req.method==='GET'){
   const e=entry(m[1]);if(!e||e.deleted)return send(res,404,{error:'Entry not found'});
   if(m[2]){const a=e.attachments.find(x=>x.id===m[2]);if(!a)return send(res,404,{error:'Receipt not found'});const file=path.join(FILES,a.file);if(!fs.existsSync(file))return send(res,404,{error:'Receipt file missing'});if(url.searchParams.get('meta')==='1'){res.setHeader('cache-control','private, no-cache');return send(res,200,{name:a.name,mime:attMime(a),file:`/api/entries/${e.id}/receipt/${a.id}/file`});}res.setHeader('cache-control','private, no-store');return send(res,200,{name:a.name,mime:attMime(a),data:fs.readFileSync(file).toString('base64')});}
   const history=db.prepare('SELECT id,action,by_user by,at,before_state,after_state FROM audit WHERE entry_id=? ORDER BY id').all(e.id).map(a=>({id:a.id,action:a.action,by:a.by,at:a.at,before:a.before_state?JSON.parse(a.before_state):null,after:a.after_state?JSON.parse(a.after_state):null}));return send(res,200,{...e,history});
  }
  if(m&&req.method==='PATCH'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   // 重命名凭据附件：只允许修改不含扩展名的文件名，扩展名保持原样。
   if(m[2]){
    const oldEntry=entry(m[1]);if(!oldEntry||oldEntry.deleted)return send(res,404,{error:'Entry not found'});
    const att=oldEntry.attachments.find(x=>x.id===m[2]);if(!att)return send(res,404,{error:'Receipt not found'});
    const b=await readBody(req),dot=att.name.lastIndexOf('.'),ext=dot>0?att.name.slice(dot):'';
    let base=String(b.name??'').trim();
    if(!base)throw Error('Filename required');
    if(/[\\/\u0000-\u001f\u007f]/.test(base))throw Error('Filename contains invalid characters');
    if(ext&&base.toLowerCase().endsWith(ext.toLowerCase()))base=base.slice(0,-ext.length).trim();
    if(!base)throw Error('Filename required');
    const newName=base.slice(0,Math.max(1,120-ext.length))+ext;
    if(newName===att.name)return send(res,200,{id:att.id,name:newName});
    const at=new Date().toISOString();
    transaction(()=>{
     db.prepare('UPDATE attachments SET name=? WHERE id=? AND entry_id=?').run(newName,att.id,oldEntry.id);
     db.prepare('UPDATE entries SET updated_at=?,updated_by=?,version=version+1 WHERE id=?').run(at,user.name,oldEntry.id);
     appendAudit(oldEntry.id,'update',user.name,at,snap(oldEntry),snap(entry(oldEntry.id)));
    });
    scheduleSnapshotPush();
    return send(res,200,{id:att.id,name:newName});
   }
   const old=entry(m[1]);if(!old||old.deleted)return send(res,404,{error:'Entry not found'});const b=await readBody(req),n={...old,...b};
   if(!['income','expense'].includes(n.kind)||!n.reason||!/^\d{4}-\d{2}-\d{2}$/.test(n.date)||n.kind==='expense'&&!String(n.operator||'').trim())throw Error('Check type, date, reason and operator');
   const oldIds=new Set(old.attachments.map(a=>a.id));
   const removeIds=[...new Set((Array.isArray(b.removeAttachmentIds)?b.removeAttachmentIds:[]).map(String))].filter(id=>oldIds.has(id));
   const uploads=(Array.isArray(b.attachments)?b.attachments:[]).map(parseAttachment).filter(Boolean);
   const files=prepareUploads(uploads);
   if(!b.allowDuplicate){const conflicts=duplicateConflicts(files,new Set(removeIds));if(conflicts.length)throw duplicateError(conflicts);}
   const tags=b.tags===undefined?old.tags:normalizeTags(b.tags);
   // 删除凭据时只删除数据库记录，原始文件保留在磁盘上供审计记录查看。
   for(const f of files) fs.writeFileSync(path.join(FILES,f.file),f.buf);
   const at=new Date().toISOString();
   try{
    transaction(()=>{
     db.prepare('UPDATE entries SET kind=?,amount_cents=?,reason=?,date=?,note=?,operator=?,updated_at=?,updated_by=?,version=version+1 WHERE id=?').run(n.kind,b.amount===undefined?old.amountCents:cents(b.amount),String(n.reason).slice(0,160),n.date,String(n.note||'').slice(0,1000),String(n.operator||'').slice(0,120),at,user.name,old.id);
     for(const id of removeIds) db.prepare('DELETE FROM attachments WHERE id=? AND entry_id=?').run(id,old.id);
     for(const f of files) db.prepare('INSERT INTO attachments(id,entry_id,name,file,mime,sha256,size) VALUES(?,?,?,?,?,?,?)').run(crypto.randomUUID(),old.id,f.name,f.file,f.mime,f.sha256,f.size);
     db.prepare('DELETE FROM entry_tags WHERE entry_id=?').run(old.id);
     for(const t of tags) db.prepare('INSERT OR IGNORE INTO entry_tags(entry_id,tag,created_at,created_by) VALUES(?,?,?,?)').run(old.id,t,at,user.name);
     appendAudit(old.id,'update',user.name,at,snap(old),snap(entry(old.id)));
    });
   }catch(e){for(const f of files){try{fs.unlinkSync(path.join(FILES,f.file))}catch{}}throw e;}
   scheduleSnapshotPush();return send(res,200,entry(old.id));
  }
  if(m&&m[2]&&req.method==='DELETE'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});
   const old=entry(m[1]);if(!old||old.deleted)return send(res,404,{error:'Entry not found'});
   const att=old.attachments.find(x=>x.id===m[2]);if(!att)return send(res,404,{error:'Receipt not found'});
   // 仅删除凭据记录，原始文件保留在磁盘上供审计记录查看。
   const at=new Date().toISOString();
   transaction(()=>{
    db.prepare('DELETE FROM attachments WHERE id=? AND entry_id=?').run(att.id,old.id);
    db.prepare('UPDATE entries SET updated_at=?,updated_by=?,version=version+1 WHERE id=?').run(at,user.name,old.id);
    appendAudit(old.id,'update',user.name,at,snap(old),snap(entry(old.id)));
   });
   scheduleSnapshotPush();
   return send(res,200,{});
  }
  if(m&&req.method==='DELETE'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});const old=entry(m[1]);if(!old)return send(res,404,{error:'Entry not found'});const at=new Date().toISOString();
   transaction(()=>{db.prepare('UPDATE entries SET deleted=1,deleted_at=?,deleted_by=? WHERE id=?').run(at,user.name,old.id);appendAudit(old.id,'delete',user.name,at,snap(old),snap(entry(old.id)));});scheduleSnapshotPush();return send(res,200,{});
  }
  if(req.method==='POST'&&url.pathname==='/api/password'){
   if(user.role!=='admin')return send(res,403,{error:'Admin required'});const b=await readBody(req),target=db.prepare('SELECT * FROM users WHERE role=?').get(b.role);if(!target||String(b.password||'').length<10)throw Error('Password must be at least 10 characters');db.prepare('UPDATE users SET pass=? WHERE id=?').run(hash(b.password),target.id);for(const [t,s] of sessions)if(s&&s.userId===target.id)sessions.delete(t);db.prepare('UPDATE api_tokens SET revoked_at=? WHERE user_key=? AND revoked_at IS NULL').run(new Date().toISOString(),'u:'+target.id);return send(res,200,{});
  }
  // 查看审计记录中保存的历史凭据原始文件（含已从账单中删除的凭据）。
  {
   const auditAttMatch=url.pathname.match(/^\/api\/audit\/(\d+)\/attachment\/([\w-]+)(\/file)?$/);
   if(auditAttMatch&&req.method==='GET'){
    const row=db.prepare('SELECT id,before_state,after_state FROM audit WHERE id=?').get(Number(auditAttMatch[1]));
    if(!row)return send(res,404,{error:'Audit record not found'});
    const state=url.searchParams.get('state')==='before'?'before':url.searchParams.get('state')==='after'?'after':'';
    const states=state==='before'?[row.before_state]:state==='after'?[row.after_state]:[row.after_state,row.before_state];
    let found=null;
    for(const s of states){
     if(!s)continue;
     try{const e=JSON.parse(s);found=(e.attachments||[]).find(a=>a.id===auditAttMatch[2])||null;}catch{}
     if(found)break;
    }
    if(!found||!found.file||path.basename(String(found.file))!==String(found.file))return send(res,404,{error:'Receipt not found'});
    const fp=path.join(FILES,String(found.file));
    if(!fs.existsSync(fp))return send(res,404,{error:'Receipt file missing'});
    if(auditAttMatch[3])return streamReceipt(req,res,fp,found);
    if(url.searchParams.get('meta')==='1'){res.setHeader('cache-control','private, no-cache');return send(res,200,{name:found.name||found.file,mime:attMime(found),file:`/api/audit/${row.id}/attachment/${found.id||auditAttMatch[2]}/file${state?'?state='+state:''}`});}
    res.setHeader('cache-control','private, no-store');
    return send(res,200,{name:found.name||found.file,mime:attMime(found),data:fs.readFileSync(fp).toString('base64')});
   }
  }
  if(req.method==='GET'&&url.pathname==='/api/audit'){
   const entryId=url.searchParams.get('entryId')||'';
   const pageSize=Math.min(200,Math.max(1,Number.parseInt(url.searchParams.get('pageSize'),10)||20));
   const total=db.prepare('SELECT count(*) n FROM audit'+(entryId?' WHERE entry_id=?':'')).get(...(entryId?[entryId]:[])).n;
   const pages=Math.max(1,Math.ceil(total/pageSize));
   const page=Math.min(pages,Math.max(1,Number.parseInt(url.searchParams.get('page'),10)||1));
   const rows=aiAuditRows(entryId,pageSize,(page-1)*pageSize);
   return send(res,200,{rows,total,page,pageSize,pages});
  }
  return send(res,404,{error:'Not found'});
 }catch(e){if(!res.headersSent){const body={error:e.message||'Request failed'};if(e.code)body.code=e.code;if(e.conflicts)body.conflicts=e.conflicts;send(res,e.status||400,body);}else try{res.destroy()}catch{}}
});
const bot=startBot({getAdmins:getBotAdmins,createEntryRecord,cents});
const PORT=Number(process.env.PORT||3000);
// 可选：HOST=127.0.0.1（只监听本机，配合反向代理）或 HOST=0.0.0.0（仅 IPv4）等。
const HOST=process.env.HOST;
const onListen=()=>{console.log(`Ledger running at http://${HOST||'localhost'}:${PORT}`);startReplicaBackground();};
if(HOST)server.listen(PORT,HOST,onListen);else server.listen(PORT,onListen);
