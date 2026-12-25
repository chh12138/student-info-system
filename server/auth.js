// auth.js —— 老师登录鉴权（全异步，兼容 SQLite / PostgreSQL）
// 密码：Node 内置 crypto.scryptSync 加随机盐，数据库只存哈希
// 会话：随机 token 放 httpOnly Cookie，数据库只存 token 的 SHA-256 哈希
const crypto = require('node:crypto');
const db = require('./db');

const COOKIE_NAME = 'sid';
const SESSION_DAYS = 7;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const hash = crypto.scryptSync(String(password), parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}

async function userCount() {
  const row = await db.get('SELECT COUNT(*) n FROM users');
  return Number(row ? row.n : 0);
}

async function createUser(username, password, displayName) {
  const name = String(username || '').trim();
  const display = String(displayName || name).trim() || name;
  const info = await db.run(
    'INSERT INTO users (username, password_hash, display_name) VALUES (?, ?, ?)',
    [name, hashPassword(password), display]
  );
  return { id: Number(info.insertId), username: name, display_name: display };
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400 * 1000).toISOString();
  await db.run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)', [tokenHash(token), userId, expires]);
  return token;
}

async function deleteSession(token) {
  if (!token) return;
  await db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash(token)]);
}

function getTokenFromReq(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[COOKIE_NAME]) return cookies[COOKIE_NAME];
  const auth = String(req.headers.authorization || '');
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
}

async function getSessionUser(token) {
  if (!token) return null;
  const hash = tokenHash(token);
  const row = await db.get(
    `SELECT u.id, u.username, u.display_name, s.expires_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    [hash]
  );
  if (!row) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await db.run('DELETE FROM sessions WHERE token_hash = ?', [hash]);
    return null;
  }
  return { id: row.id, username: row.username, display_name: row.display_name };
}

function setSessionCookie(res, token) {
  const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
  const sameSite = process.env.COOKIE_SAMESITE || 'Lax';
  res.setHeader('Set-Cookie',
    `${COOKIE_NAME}=${token}; HttpOnly; Path=/; SameSite=${sameSite}; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie',
    `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}

async function requireAuth(req, res, next) {
  try {
    const user = await getSessionUser(getTokenFromReq(req));
    if (!user) return res.status(401).json({ ok: false, error: '请先登录' });
    req.user = user;
    next();
  } catch (e) {
    res.status(500).json({ ok: false, error: '登录状态校验失败：' + e.message });
  }
}

module.exports = {
  COOKIE_NAME, hashPassword, verifyPassword, userCount, createUser,
  createSession, deleteSession, getTokenFromReq, getSessionUser,
  setSessionCookie, clearSessionCookie, requireAuth
};
