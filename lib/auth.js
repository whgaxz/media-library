'use strict';
/**
 * 认证：AUTH_MODE = off | builtin | nginx
 *   off     本地默认，不校验
 *   builtin 密码登录（scrypt 哈希）+ HMAC 签名 cookie + Bearer Token（供 AI 上传）+ 失败限速
 *   nginx   信任反向代理（要求只监听 127.0.0.1），Node 不校验登录，但 Token 仍校验
 */

const crypto = require('crypto');

const MODE = (process.env.AUTH_MODE || 'off').toLowerCase();
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const PASSWORD_HASH = process.env.AUTH_PASSWORD_HASH || '';
const API_TOKEN = process.env.API_TOKEN || '';
/**
 * 多 AI Token：API_TOKENS=名字1:token1,名字2:token2
 * 每个 AI 一个独立 token：可单独撤销、日志里看得出是谁在写。
 * 与单个 API_TOKEN 并存（cron 等固定脚本继续用 API_TOKEN）。
 */
const API_TOKENS = String(process.env.API_TOKENS || '').split(',').reduce(function (acc, pair) {
  const s = pair.trim();
  const i = s.indexOf(':');
  if (i > 0) {
    const name = s.slice(0, i).trim();
    const token = s.slice(i + 1).trim();
    if (name && token) acc.push({ name: name, token: token });
  }
  return acc;
}, []);
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const COOKIE_NAME = 'artdb_session';
const SESSION_HOURS = Math.max(1, Number(process.env.SESSION_HOURS || 12));
const MAX_LOGIN_PER_MIN = Math.max(1, Number(process.env.LOGIN_RATE_PER_MIN || 3));

const failures = new Map(); // ip -> {count, reset}

function secret() {
  if (SESSION_SECRET) return SESSION_SECRET;
  // 未配置时用进程内随机密钥：重启后旧 cookie 失效，但不影响安全
  if (!global.__artdb_secret) global.__artdb_secret = crypto.randomBytes(32).toString('hex');
  return global.__artdb_secret;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

/** 生成可直接写入 AUTH_PASSWORD_HASH 的字符串 */
function makePasswordHash(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + hashPassword(password, salt);
}

function verifyPassword(password) {
  if (!PASSWORD_HASH) return false;
  const parts = String(PASSWORD_HASH).split(':');
  if (parts.length !== 2) return false;
  const [salt, expected] = parts;
  const actual = hashPassword(password, salt);
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sign(payload) {
  return crypto.createHmac('sha256', secret()).update(payload).digest('hex');
}

function issueSession(res, user) {
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  const payload = user + '.' + exp;
  const value = payload + '.' + sign(payload);
  res.setHeader('Set-Cookie',
    COOKIE_NAME + '=' + encodeURIComponent(value) +
    '; Path=/; HttpOnly; SameSite=Lax' +
    (process.env.COOKIE_SECURE === 'true' ? '; Secure' : '') +
    '; Max-Age=' + (SESSION_HOURS * 3600));
}

function clearSession(res) {
  res.setHeader('Set-Cookie', COOKIE_NAME + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach(function (pair) {
    const i = pair.indexOf('=');
    if (i === -1) return;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (!k) return;
    try {
      out[k] = decodeURIComponent(v);
    } catch (e) {
      out[k] = v; // 非法编码不抛异常，原样保留
    }
  });
  return out;
}

function readSession(req) {
  const c = parseCookies(req)[COOKIE_NAME];
  if (!c) return null;
  const parts = c.split('.');
  if (parts.length !== 3) return null;
  const payload = parts[0] + '.' + parts[1];
  const expect = sign(payload);
  const a = Buffer.from(expect);
  const b = Buffer.from(parts[2]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const exp = Number(parts[1]);
  if (!isFinite(exp) || Date.now() > exp) return null;
  return parts[0];
}

/** 返回该 token 对应的身份名；不匹配返回 null */
function matchToken(t) {
  if (!t) return null;
  const given = Buffer.from(String(t));
  for (let i = 0; i < API_TOKENS.length; i++) {
    const b = Buffer.from(API_TOKENS[i].token);
    if (b.length === given.length && crypto.timingSafeEqual(b, given)) return 'token:' + API_TOKENS[i].name;
  }
  if (API_TOKEN) {
    const b = Buffer.from(API_TOKEN);
    if (b.length === given.length && crypto.timingSafeEqual(b, given)) return 'API Token';
  }
  return null;
}

function tokenFromReq(req) {
  const h = String(req.headers.authorization || '');
  if (!h.startsWith('Bearer ')) return null;
  return matchToken(h.slice(7).trim());
}

function bearerOk(req) {
  return !!tokenFromReq(req);
}

/** 仅看 TCP 对端地址：nginx 模式判定本机反代时不能用可伪造的 X-Forwarded-For */
function remoteAddress(req) {
  return String((req.socket && req.socket.remoteAddress) || '').trim();
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

function rateLimited(ip) {
  const now = Date.now();
  const rec = failures.get(ip);
  if (!rec || now > rec.reset) {
    failures.set(ip, { count: 0, reset: now + 60000 });
    return false;
  }
  return rec.count >= MAX_LOGIN_PER_MIN;
}

function recordFailure(ip) {
  const now = Date.now();
  const rec = failures.get(ip);
  if (!rec || now > rec.reset) failures.set(ip, { count: 1, reset: now + 60000 });
  else rec.count++;
}

/**
 * 判定请求是否放行。
 * @returns {{ok:boolean, who:string, reason?:string}}
 */
function check(req) {
  if (MODE === 'off') return { ok: true, who: '本地' };

  const tokenWho = tokenFromReq(req);
  if (tokenWho) return { ok: true, who: tokenWho };

  const user = readSession(req);
  if (user) return { ok: true, who: user };

  if (MODE === 'nginx') {
    const remote = remoteAddress(req);
    const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (local) return { ok: true, who: String(req.headers['x-forwarded-user'] || 'nginx 反代') };
    return { ok: false, who: '', reason: 'nginx 模式下仅允许本机反代访问' };
  }

  return { ok: false, who: '', reason: '请先登录' };
}

function info() {
  return {
    mode: MODE,
    user: ADMIN_USER,
    hasPassword: !!PASSWORD_HASH,
    hasToken: !!(API_TOKEN || API_TOKENS.length),
    tokens: API_TOKENS.map(function (x) { return x.name; }),
    hasSecret: !!SESSION_SECRET,
    sessionHours: SESSION_HOURS
  };
}

module.exports = {
  MODE: MODE,
  ADMIN_USER: ADMIN_USER,
  check: check,
  info: info,
  verifyPassword: verifyPassword,
  makePasswordHash: makePasswordHash,
  issueSession: issueSession,
  clearSession: clearSession,
  bearerOk: bearerOk,
  matchToken: matchToken,
  rateLimited: rateLimited,
  recordFailure: recordFailure,
  clientIp: clientIp,
  readSession: readSession
};