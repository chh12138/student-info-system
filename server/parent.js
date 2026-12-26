// parent.js —— 家长只读查询的凭证层（查询码 + 家长会话）
// 设计要点：
// 1. 查询码只存 SHA-256 哈希，明文仅在管理员生成/重置时返回一次，无法反查
// 2. 家长会话 token 只存哈希，绑定单个 student_id，绝不返回其他学生数据
// 3. 兼容 httpOnly Cookie（网页）与 Authorization: Bearer（安卓/小程序）
const crypto = require('node:crypto');
const db = require('./db');

const PARENT_COOKIE = 'ptoken';
const PARENT_SESSION_DAYS = 30;
const CODE_LEN = 8;
// 去掉容易看错的 0/O/1/I/L，方便老师抄写、家长输入
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MAX_FAIL = 10;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const failMap = new Map();

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function generateCode() {
  const bytes = crypto.randomBytes(CODE_LEN);
  let code = '';
  for (let i = 0; i < CODE_LEN; i++) code += ALPHABET[bytes[i] % ALPHABET.length];
  return code;
}

function expiresIso(days) {
  const n = Number(days);
  return Number.isFinite(n) && n > 0
    ? new Date(Date.now() + Math.min(n, 3650) * 86400 * 1000).toISOString()
    : null;
}

function isExpired(iso) {
  return iso && new Date(iso).getTime() <= Date.now();
}

function getTokenFromReq(req) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === PARENT_COOKIE) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return null; }
    }
  }
  const auth = String(req.headers.authorization || '');
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
}

function setParentCookie(res, token) {
  const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
  const sameSite = process.env.COOKIE_SAMESITE || 'Lax';
  res.setHeader('Set-Cookie',
    `${PARENT_COOKIE}=${token}; HttpOnly; Path=/; SameSite=${sameSite}; Max-Age=${PARENT_SESSION_DAYS * 86400}${secure}`);
}

function clearParentCookie(res) {
  res.setHeader('Set-Cookie',
    `${PARENT_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}

// 简单的失败限流：同一 IP 10 分钟内错 10 次，暂时拒绝登录
function allowAttempt(ip) {
  const now = Date.now();
  const rec = failMap.get(ip);
  if (!rec || now - rec.start > FAIL_WINDOW_MS) {
    failMap.set(ip, { start: now, count: 0 });
    return true;
  }
  return rec.count < MAX_FAIL;
}
function recordFailure(ip) {
  const rec = failMap.get(ip) || { start: Date.now(), count: 0 };
  rec.count++;
  failMap.set(ip, rec);
}
function clearFailures(ip) {
  failMap.delete(ip);
}
function clientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

// 为指定学生生成/重置查询码，返回明文（仅此一次）
async function issueCode(studentId, expiresDays = 0) {
  const code = generateCode();
  const expiresAt = expiresIso(expiresDays);
  await db.run(`
    INSERT INTO parent_codes (student_id, code_hash, active, expires_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT (student_id) DO UPDATE SET
      code_hash = excluded.code_hash,
      active = 1,
      expires_at = excluded.expires_at,
      last_used_at = NULL,
      created_at = datetime('now')
  `, [studentId, sha256(code), expiresAt]);
  // 旧码立即失效：销毁该学生已有家长会话
  await db.run('DELETE FROM parent_sessions WHERE student_id = ?', [studentId]);
  return { code, expires_at: expiresAt };
}

// 停用查询码并销毁会话
async function disableCode(studentId) {
  await db.run('UPDATE parent_codes SET active = 0 WHERE student_id = ?', [studentId]);
  await db.run('DELETE FROM parent_sessions WHERE student_id = ?', [studentId]);
}

// 用查询码登录：校验成功返回该学生和会话 token；失败返回 null
async function loginWithCode(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!code || code.length > 32) return null;
  const row = await db.get(`
    SELECT pc.id, pc.student_id, pc.active, pc.expires_at,
           s.name, s.cohort, s.grade, s.class_name, s.seat_no
    FROM parent_codes pc
    JOIN students s ON s.id = pc.student_id
    WHERE pc.code_hash = ?
  `, [sha256(code)]);
  if (!row || !row.active || isExpired(row.expires_at)) return null;

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + PARENT_SESSION_DAYS * 86400 * 1000).toISOString();
  await db.run('INSERT INTO parent_sessions (token_hash, student_id, expires_at) VALUES (?, ?, ?)',
    [sha256(token), row.student_id, expiresAt]);
  await db.run("UPDATE parent_codes SET last_used_at = datetime('now') WHERE id = ?", [row.id]);
  return {
    token,
    student: {
      id: row.student_id,
      name: row.name,
      cohort: row.cohort,
      grade: row.grade,
      class_name: row.class_name,
      seat_no: row.seat_no
    }
  };
}

async function logoutToken(token) {
  if (token) await db.run('DELETE FROM parent_sessions WHERE token_hash = ?', [sha256(token)]);
}

// 根据 token 取得绑定的学生（仅该学生），过期会话自动清理
async function getStudentByToken(token) {
  if (!token) return null;
  const hash = sha256(token);
  const row = await db.get(`
    SELECT s.id, s.name, s.cohort, s.grade, s.class_name, s.seat_no, ps.expires_at
    FROM parent_sessions ps
    JOIN students s ON s.id = ps.student_id
    WHERE ps.token_hash = ?
  `, [hash]);
  if (!row) return null;
  if (isExpired(row.expires_at)) {
    await db.run('DELETE FROM parent_sessions WHERE token_hash = ?', [hash]);
    return null;
  }
  // 查询码被停用或删除后，已有会话也立即失效
  const code = await db.get('SELECT active, expires_at FROM parent_codes WHERE student_id = ?', [row.id]);
  if (!code || !code.active || isExpired(code.expires_at)) {
    await db.run('DELETE FROM parent_sessions WHERE token_hash = ?', [hash]);
    return null;
  }
  return {
    id: row.id, name: row.name, cohort: row.cohort,
    grade: row.grade, class_name: row.class_name, seat_no: row.seat_no
  };
}

async function requireParent(req, res, next) {
  try {
    const student = await getStudentByToken(getTokenFromReq(req));
    if (!student) return res.status(401).json({ ok: false, error: '查询码无效或已过期，请重新输入' });
    req.parentStudent = student;
    next();
  } catch (e) {
    res.status(500).json({ ok: false, error: '家长身份校验失败：' + e.message });
  }
}

module.exports = {
  PARENT_COOKIE, PARENT_SESSION_DAYS, sha256, generateCode, expiresIso, isExpired,
  getTokenFromReq, setParentCookie, clearParentCookie,
  allowAttempt, recordFailure, clearFailures, clientIp,
  issueCode, disableCode, loginWithCode, logoutToken, getStudentByToken, requireParent
};
