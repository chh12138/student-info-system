// server.js —— 后端入口：元数据驱动（自定义档案字段 + 任意考试科目）
// 核心思路：字段定义存 field_defs、科目定义存 subject_defs、成绩明细存 score_values
// 学生自定义字段值存 students.extra（JSON），新增字段不需要改表结构
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const ai = require('./ai');
const auth = require('./auth');
const { CURRENT_COHORT } = require('./config');

const app = express();
const PORT = process.env.PORT || 3000;

// 前后端分离：前端在 ../web，可单独部署到任意静态服务器 / 对象存储
// 跨域访问时放行（本地开发默认允许所有来源，线上可用环境变量 CORS_ORIGIN 收紧）
// 带 Cookie 的跨域请求不能写 Allow-Origin: *，需回显具体 Origin 并允许凭据
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowOrigin = CORS_ORIGIN === '*' && origin ? origin : CORS_ORIGIN;
  if (allowOrigin) res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  if (allowOrigin && allowOrigin !== '*') res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json());
// 本地开发仍由后端顺手托管前端页面（start.bat 打开 http://localhost:3000 即可用）；
// 若前端已独立部署，可设环境变量 SERVE_WEB=0 关闭这里的静态托管
if (process.env.SERVE_WEB !== '0') {
  // 禁用静态资源缓存，避免改完 HTML/CSS/JS 后浏览器还显示旧界面
  app.use(express.static(path.join(__dirname, '..', 'web'), {
    setHeaders: res => res.setHeader('Cache-Control', 'no-store')
  }));
}

// ---------- 登录鉴权：公开接口（须在全局 requireAuth 之前） ----------
app.get('/api/auth/status', (req, res) => {
  const user = auth.getSessionUser(auth.getTokenFromReq(req));
  res.json({ ok: true, data: {
    needs_setup: auth.userCount() === 0,
    logged_in: !!user,
    user
  }});
});

app.post('/api/auth/setup', (req, res) => {
  if (auth.userCount() > 0) return res.status(403).json({ ok: false, error: '管理员已存在，请直接登录' });
  const username = String(req.body && req.body.username || '').trim();
  const password = String(req.body && req.body.password || '');
  const displayName = String(req.body && req.body.display_name || '').trim();
  if (username.length < 2 || username.length > 30) return res.status(400).json({ ok: false, error: '用户名需 2～30 个字符' });
  if (password.length < 6) return res.status(400).json({ ok: false, error: '密码至少 6 位' });
  const user = auth.createUser(username, password, displayName);
  auth.setSessionCookie(res, auth.createSession(user.id));
  res.json({ ok: true, data: { user } });
});

const DUMMY_PASSWORD_HASH = auth.hashPassword('dummy-password-for-timing');
app.post('/api/auth/login', (req, res) => {
  const username = String(req.body && req.body.username || '').trim();
  const password = String(req.body && req.body.password || '');
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  // 用户不存在时也做一次同等开销的哈希校验，避免响应时间泄露账号是否存在
  if (!row) {
    auth.verifyPassword(password, DUMMY_PASSWORD_HASH);
    return res.status(401).json({ ok: false, error: '用户名或密码错误' });
  }
  if (!auth.verifyPassword(password, row.password_hash)) {
    return res.status(401).json({ ok: false, error: '用户名或密码错误' });
  }
  auth.setSessionCookie(res, auth.createSession(row.id));
  res.json({ ok: true, data: { user: { id: row.id, username: row.username, display_name: row.display_name } } });
});

app.post('/api/auth/logout', (req, res) => {
  auth.deleteSession(auth.getTokenFromReq(req));
  auth.clearSessionCookie(res);
  res.json({ ok: true, data: { logged_out: true } });
});

app.post('/api/auth/password', auth.requireAuth, (req, res) => {
  const oldPassword = String(req.body && req.body.old_password || '');
  const newPassword = String(req.body && req.body.new_password || '');
  if (newPassword.length < 6) return res.status(400).json({ ok: false, error: '新密码至少 6 位' });
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!row || !auth.verifyPassword(oldPassword, row.password_hash)) {
    return res.status(400).json({ ok: false, error: '原密码不正确' });
  }
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(auth.hashPassword(newPassword), req.user.id);
  // 改密后让其它已登录会话失效，只保留当前会话
  const currentToken = auth.getTokenFromReq(req);
  const currentHash = require('node:crypto').createHash('sha256').update(String(currentToken)).digest('hex');
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(req.user.id, currentHash);
  res.json({ ok: true, data: { changed: true } });
});

// 除上面的登录接口外，所有 /api/* 均需登录
app.use('/api', auth.requireAuth);

// 内置学生字段（每个学校都有的基础列，不可删除）
// student_no 由系统按「届别 + 班级 + 座位号」自动生成，前端不展示
const STUDENT_FIELDS = [
  'student_no', 'name', 'cohort', 'seat_no', 'gender', 'grade', 'class_name',
  'address', 'parent_name', 'relation', 'parent_phone', 'notes'
];
// 中文表头 -> 内置字段（兼容直接传中文的批量导入，含常见别名）
const BUILTIN_HEADER_MAP = {
  '座位号': 'seat_no', '座位': 'seat_no', '座号': 'seat_no',
  '学号': 'student_no', '学生学号': 'student_no', '姓名': 'name', '学生姓名': 'name',
  '届别': 'cohort', '届': 'cohort', '毕业届': 'cohort', '毕业届别': 'cohort',
  '性别': 'gender', '学生性别': 'gender',
  '年级': 'grade', '所在年级': 'grade',
  '班级': 'class_name', '所在班级': 'class_name', '班': 'class_name',
  '住址': 'address', '家庭住址': 'address', '家庭地址': 'address', '地址': 'address',
  '家长姓名': 'parent_name', '监护人': 'parent_name', '监护人姓名': 'parent_name', '家长': 'parent_name',
  '关系': 'relation', '家长关系': 'relation', '与学生关系': 'relation', '与家长关系': 'relation',
  '家长电话': 'parent_phone', '联系电话': 'parent_phone', '电话号码': 'parent_phone',
  '家长手机号': 'parent_phone', '手机号': 'parent_phone', '电话': 'parent_phone',
  '备注': 'notes', '备注信息': 'notes',
  ...Object.fromEntries(STUDENT_FIELDS.map(f => [f, f]))
};
// 成绩表里绝不能当成「新科目」的列
const SCORE_RESERVED_HEADERS = new Set([
  '座位号', '座位', '座号', '学号', '学生学号', '姓名', '学生姓名', '年级', '班级', '届别', '届', '性别',
  '住址', '家庭住址', '家长姓名', '家长电话', '关系', '备注',
  '总分', '平均分', '总成绩', '平均成绩', '合计', '排名', '名次',
  '考试', '考试名称', '考试日期', '日期', '考号', '准考证号', '序号', '学校',
  ...STUDENT_FIELDS
]);
const FIELD_TYPES = ['text', 'number', 'date', 'select'];
// 去掉表头里的空格、换行等脏字符
function normalizeHeader(h) {
  return String(h == null ? '' : h).trim().replace(/\s+/g, '');
}
function isIgnoredHeader(h) {
  return !h || /^__EMPTY/.test(h) || /^Unnamed:/i.test(h);
}

// ---------- 配置读取 ----------
function getFields() {
  return db.prepare('SELECT * FROM field_defs ORDER BY sort_order, id').all().map(f => ({
    ...f,
    options: f.options ? JSON.parse(f.options) : [],
    required: !!f.required
  }));
}
function getSubjects() {
  return db.prepare('SELECT * FROM subject_defs ORDER BY sort_order, id').all();
}
function getGradeOptions() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = 'grade_options'").get();
  try { return row ? JSON.parse(row.value) : []; } catch { return []; }
}
function getCurrentCohort() {
  const row = db.prepare('SELECT name FROM cohorts WHERE is_current = 1 LIMIT 1').get();
  return row ? row.name : CURRENT_COHORT;
}
function safeJson(str) {
  try { return JSON.parse(str || '{}'); } catch { return {}; }
}
function cleanVal(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}
// 学号唯一生成规则：届别 + 班级 + 座位号（去掉空白，前端不显示不手填）
function cleanCode(v) {
  return String(v == null ? '' : v).trim().replace(/\s+/g, '');
}
function makeStudentNo(cohort, className, seatNo) {
  return `${cleanCode(cohort)}${cleanCode(className)}${cleanCode(seatNo)}`;
}
// 座位号留空时，按同届同班已有最大座位号 +1 自动分配（两位补零）
function nextSeatNo(cohort, className) {
  const rows = db.prepare(`
    SELECT seat_no FROM students
    WHERE TRIM(COALESCE(cohort, '')) = ? AND TRIM(COALESCE(class_name, '')) = ?
  `).all(cleanCode(cohort), cleanCode(className));
  let max = 0;
  for (const r of rows) {
    const n = Number.parseInt(String(r.seat_no || '').trim(), 10);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  return String(max + 1).padStart(2, '0');
}
// 检查同届同班座位号是否已被占用（编辑时排除自己）
function seatConflictId(cohort, className, seatNo, excludeId = null) {
  const no = makeStudentNo(cohort, className, seatNo);
  const row = excludeId
    ? db.prepare('SELECT id FROM students WHERE student_no = ? AND id <> ?').get(no, excludeId)
    : db.prepare('SELECT id FROM students WHERE student_no = ?').get(no);
  return row ? row.id : null;
}
// 把 students 行 + extra JSON 合并成前端对象
function mergeStudent(row) {
  const { extra, ...rest } = row;
  return { ...rest, ...safeJson(extra) };
}
// 拆分请求体：内置列直接写表，自定义字段写进 extra JSON
function splitStudentBody(body, fields) {
  const builtin = {};
  const custom = {};
  const customKeys = new Set(fields.map(f => f.key));
  for (const [k, v] of Object.entries(body || {})) {
    if (STUDENT_FIELDS.includes(k)) builtin[k] = cleanVal(v);
    else if (customKeys.has(k)) custom[k] = cleanVal(v);
  }
  return { builtin, custom };
}
function studentExtraJson(body, fields, existingExtra = {}) {
  const { custom } = splitStudentBody(body, fields);
  return JSON.stringify({ ...existingExtra, ...custom });
}

// 届别 / 班级筛选条件（__none__ 表示未填写）
function addScopeFilters(conditions, params, query, alias = 's') {
  const cohort = (query.cohort || '').trim();
  const className = (query.class_name || '').trim();
  if (cohort === '__none__') {
    conditions.push(`(${alias}.cohort IS NULL OR TRIM(${alias}.cohort) = '')`);
  } else if (cohort) {
    conditions.push(`${alias}.cohort = ?`);
    params.push(cohort);
  }
  if (className === '__none__') {
    conditions.push(`(${alias}.class_name IS NULL OR TRIM(${alias}.class_name) = '')`);
  } else if (className) {
    conditions.push(`${alias}.class_name = ?`);
    params.push(className);
  }
}
function latestExamId() {
  const row = db.prepare('SELECT id FROM exams ORDER BY exam_date DESC, id DESC LIMIT 1').get();
  return row ? row.id : 0;
}

// 按考试把 score_values 透视为 { student_id: { 科目名: 分数 } }，并算总分
function buildScorePivot(examId, subjects) {
  const nameById = new Map(subjects.map(s => [s.id, s.name]));
  const byStudent = new Map();
  const rows = db.prepare('SELECT student_id, subject_id, value FROM score_values WHERE exam_id = ?')
    .all(examId);
  for (const r of rows) {
    const name = nameById.get(r.subject_id);
    if (!name) continue;
    if (!byStudent.has(r.student_id)) byStudent.set(r.student_id, {});
    byStudent.get(r.student_id)[name] = r.value;
  }
  // 用独立对象保存总分，避免把 total 混进 subject_scores 被当成科目
  for (const [sid, scores] of byStudent) {
    const values = Object.values(scores).filter(v => v != null);
    const sum = values.reduce((a, b) => a + b, 0);
    byStudent.set(sid, {
      subject_scores: scores,
      total: Math.round(sum * 10) / 10
    });
  }
  return byStudent;
}

// 计算排名：同分并列，下一名跳过（1,2,2,4）；rankScope=class 时按届别+班级分别排
function applyRanking(rows, rankBy, rankScope, subjects) {
  const validBy = rankBy === 'total' || subjects.some(s => s.name === rankBy) ? rankBy : '';
  rows.forEach(r => { r.rank = null; });
  if (!validBy) return;
  const metric = row => {
    const v = validBy === 'total' ? row.total : row.subject_scores[validBy];
    return typeof v === 'number' ? v : null;
  };
  const groups = new Map();
  for (const r of rows) {
    const key = rankScope === 'class'
      ? `${r.cohort || ''}|${r.class_name || ''}`
      : '__all__';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const group of groups.values()) {
    const sorted = group
      .map(r => ({ row: r, value: metric(r) }))
      .filter(x => x.value != null)
      .sort((a, b) => b.value - a.value);
    let rank = 0;
    let prev = null;
    sorted.forEach((x, i) => {
      if (prev === null || x.value !== prev) { rank = i + 1; prev = x.value; }
      x.row.rank = rank;
    });
  }
}
function cmpValues(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), 'zh-CN', { numeric: true });
}

// ==================== 配置接口（自定义字段 / 科目 / 年级） ====================

app.get('/api/settings', (req, res) => {
  res.json({
    ok: true,
    data: {
      fields: getFields(),
      subjects: getSubjects(),
      gradeOptions: getGradeOptions(),
      builtinFields: STUDENT_FIELDS
    }
  });
});

app.put('/api/settings/grades', (req, res) => {
  const options = Array.isArray(req.body && req.body.options)
    ? req.body.options.map(x => String(x).trim()).filter(Boolean)
    : [];
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('grade_options', ?)")
    .run(JSON.stringify([...new Set(options)]));
  res.json({ ok: true, data: getGradeOptions() });
});

// ---------- 自定义学生档案字段 ----------
app.post('/api/fields', (req, res) => {
  const body = req.body || {};
  const label = String(body.label || '').trim();
  const type = FIELD_TYPES.includes(body.type) ? body.type : 'text';
  const options = type === 'select'
    ? (Array.isArray(body.options) ? body.options.map(x => String(x).trim()).filter(Boolean) : [])
    : [];
  const required = body.required ? 1 : 0;
  if (!label) return res.status(400).json({ ok: false, error: '请填写字段名称' });
  try {
    const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM field_defs').get();
    const key = 'cf_' + Date.now().toString(36);
    db.prepare('INSERT INTO field_defs (key, label, type, options, required, sort_order) VALUES (?, ?, ?, ?, ?, ?)')
      .run(key, label, type, JSON.stringify(options), required, maxRow.m + 1);
    res.status(201).json({ ok: true, data: getFields() });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ ok: false, error: '字段名称已存在' });
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.put('/api/fields/:id', (req, res) => {
  const body = req.body || {};
  const label = String(body.label || '').trim();
  if (!label) return res.status(400).json({ ok: false, error: '请填写字段名称' });
  const row = db.prepare('SELECT * FROM field_defs WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ ok: false, error: '字段不存在' });
  const type = FIELD_TYPES.includes(body.type) ? body.type : row.type;
  const options = type === 'select'
    ? (Array.isArray(body.options) ? body.options.map(x => String(x).trim()).filter(Boolean) : JSON.parse(row.options || '[]'))
    : [];
  try {
    db.prepare('UPDATE field_defs SET label = ?, type = ?, options = ?, required = ? WHERE id = ?')
      .run(label, type, JSON.stringify(options), body.required ? 1 : 0, req.params.id);
    res.json({ ok: true, data: getFields() });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ ok: false, error: '字段名称已存在' });
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/fields/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM field_defs WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ ok: false, error: '字段不存在' });
  try {
    db.exec('BEGIN');
    db.prepare('DELETE FROM field_defs WHERE id = ?').run(req.params.id);
    // 用 SQLite JSON 函数从每个学生 extra 中摘掉该字段，保留其他自定义字段
    // SQLite JSON 路径必须带 $ 前缀，如 $."cf_mxy4yj78"
    db.prepare('UPDATE students SET extra = json_remove(extra, ?)').run(`$."${row.key}"`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ ok: false, error: e.message });
  }
  res.json({ ok: true, data: getFields() });
});

// ---------- 考试科目 ----------
app.post('/api/subjects', (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: '请填写科目名称' });
  try {
    const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM subject_defs').get();
    db.prepare('INSERT INTO subject_defs (name, sort_order) VALUES (?, ?)').run(name, maxRow.m + 1);
    res.status(201).json({ ok: true, data: getSubjects() });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ ok: false, error: '该科目已存在' });
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.put('/api/subjects/:id', (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: '请填写科目名称' });
  try {
    db.prepare('UPDATE subject_defs SET name = ? WHERE id = ?').run(name, req.params.id);
    res.json({ ok: true, data: getSubjects() });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ ok: false, error: '该科目已存在' });
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/subjects/:id', (req, res) => {
  // score_values 通过外键 ON DELETE CASCADE 自动删除该科所有成绩
  const info = db.prepare('DELETE FROM subject_defs WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ ok: false, error: '科目不存在' });
  res.json({ ok: true, data: getSubjects() });
});

// 统一排序接口：ids 为按新顺序排列的 id 数组
function applyOrder(table, ids) {
  if (!Array.isArray(ids)) return;
  const stmt = db.prepare(`UPDATE ${table} SET sort_order = ? WHERE id = ?`);
  db.exec('BEGIN');
  ids.forEach((id, i) => stmt.run(i + 1, id));
  db.exec('COMMIT');
}
app.post('/api/fields/reorder', (req, res) => {
  applyOrder('field_defs', req.body && req.body.ids);
  res.json({ ok: true, data: getFields() });
});
app.post('/api/subjects/reorder', (req, res) => {
  applyOrder('subject_defs', req.body && req.body.ids);
  res.json({ ok: true, data: getSubjects() });
});

// ==================== 考试场次接口 ====================

app.get('/api/exams', (req, res) => {
  const rows = db.prepare('SELECT * FROM exams ORDER BY exam_date DESC, id DESC').all();
  res.json({ ok: true, data: rows });
});

app.post('/api/exams', (req, res) => {
  const { name, exam_date } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ ok: false, error: '考试名称必填' });
  try {
    const info = db.prepare('INSERT INTO exams (name, exam_date) VALUES (?, ?)')
      .run(name.trim(), exam_date || null);
    const row = db.prepare('SELECT * FROM exams WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json({ ok: true, data: row });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) {
      return res.status(409).json({ ok: false, error: '该考试已存在（名称和日期相同）' });
    }
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/exams/:id', (req, res) => {
  const info = db.prepare('DELETE FROM exams WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ ok: false, error: '考试不存在' });
  res.json({ ok: true, deleted: info.changes });
});

// ==================== 届别与班级接口 ====================

app.get('/api/classes', (req, res) => {
  const currentCohort = getCurrentCohort();
  const cohorts = db.prepare(`
    SELECT name FROM cohorts
    UNION
    SELECT DISTINCT TRIM(cohort) AS name FROM students
    WHERE cohort IS NOT NULL AND TRIM(cohort) <> ''
    ORDER BY name DESC
  `).all().map(r => r.name);
  const hasUnsetCohort = !!db.prepare(`
    SELECT 1 FROM students WHERE cohort IS NULL OR TRIM(cohort) = '' LIMIT 1
  `).get();
  const classes = db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(cohort), ''), '') AS cohort,
           COALESCE(NULLIF(TRIM(class_name), ''), '') AS class_name,
           COALESCE(NULLIF(TRIM(grade), ''), '') AS grade,
           COUNT(*) AS count
    FROM students
    GROUP BY cohort, class_name, grade
    ORDER BY cohort DESC, class_name ASC, grade ASC
  `).all();
  const cohortCounts = {};
  classes.forEach(c => { cohortCounts[c.cohort] = (cohortCounts[c.cohort] || 0) + c.count; });
  const latestCohort = cohorts.includes(currentCohort) ? currentCohort : (cohorts[0] || currentCohort);
  res.json({
    ok: true,
    data: { currentCohort, latestCohort, cohorts, hasUnsetCohort, cohortCounts, classes }
  });
});

// 轻量学生定位索引：供导入成绩前预览校验「届别+班级+座位号」是否匹配
app.get('/api/student-index', (req, res) => {
  const rows = db.prepare(`
    SELECT TRIM(COALESCE(cohort, '')) AS cohort,
           TRIM(COALESCE(class_name, '')) AS class_name,
           TRIM(COALESCE(seat_no, '')) AS seat_no,
           student_no, name
    FROM students
    ORDER BY cohort, class_name, seat_no
  `).all();
  const classes = db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(cohort), ''), '') AS cohort,
           COALESCE(NULLIF(TRIM(class_name), ''), '') AS class_name,
           COUNT(*) AS count
    FROM students
    GROUP BY cohort, class_name
    ORDER BY cohort DESC, class_name ASC
  `).all();
  res.json({ ok: true, data: rows, classes, currentCohort: getCurrentCohort() });
});

app.post('/api/cohorts', (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  const setCurrent = req.body && req.body.setCurrent !== false;
  if (!name) return res.status(400).json({ ok: false, error: '请填写届别名称，如 2027届' });
  try {
    db.exec('BEGIN');
    db.prepare('INSERT OR IGNORE INTO cohorts (name) VALUES (?)').run(name);
    if (setCurrent) {
      db.exec('UPDATE cohorts SET is_current = 0');
      db.prepare('UPDATE cohorts SET is_current = 1 WHERE name = ?').run(name);
    }
    db.exec('COMMIT');
    const row = db.prepare('SELECT * FROM cohorts WHERE name = ?').get(name);
    res.status(201).json({ ok: true, data: row, currentCohort: getCurrentCohort() });
  } catch (e) {
    db.exec('ROLLBACK');
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/cohorts/summary?cohort=XXX —— 清空前预览
app.get('/api/cohorts/summary', (req, res) => {
  const cohort = String((req.query.cohort || '')).trim();
  if (!cohort || cohort === '__all__' || cohort === '__none__') {
    return res.status(400).json({ ok: false, error: '请指定具体届别' });
  }
  const students = db.prepare('SELECT COUNT(*) c FROM students WHERE cohort = ?').get(cohort).c;
  const scores = db.prepare(`
    SELECT COUNT(sv.id) c FROM score_values sv
    JOIN students s ON s.id = sv.student_id
    WHERE s.cohort = ?
  `).get(cohort).c;
  res.json({ ok: true, data: { cohort, students, scores } });
});

// DELETE /api/cohorts/clear —— 清空某届全部学生（成绩靠外键级联删除）
app.delete('/api/cohorts/clear', (req, res) => {
  const cohort = String((req.body && req.body.cohort) || '').trim();
  if (!cohort || cohort === '__all__' || cohort === '__none__') {
    return res.status(400).json({ ok: false, error: '请指定具体届别' });
  }
  const students = db.prepare('SELECT COUNT(*) c FROM students WHERE cohort = ?').get(cohort).c;
  const scores = db.prepare(`
    SELECT COUNT(sv.id) c FROM score_values sv
    JOIN students s ON s.id = sv.student_id
    WHERE s.cohort = ?
  `).get(cohort).c;
  const backupName = `students.db.before-clear-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
  const dbPath = path.join(__dirname, 'data', 'students.db');
  fs.copyFileSync(dbPath, path.join(__dirname, 'data', backupName));
  try {
    db.exec('BEGIN');
    db.prepare('DELETE FROM students WHERE cohort = ?').run(cohort);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ ok: false, error: e.message });
  }
  res.json({ ok: true, cohort, deleted_students: students, deleted_scores: scores, backup: backupName });
});

// ==================== 学生接口 ====================

// GET /api/students?examId=X&cohort=&class_name=&search=&sort=&order=&rankBy=&rankScope=
// 返回学生固定信息 + 自定义字段 + 指定考试的科目成绩/总分/排名
app.get('/api/students', (req, res) => {
  const search = (req.query.search || '').trim();
  const sortKey = (req.query.sort || '').trim();
  const order = req.query.order === 'asc' ? 'asc' : 'desc';
  const rankBy = (req.query.rankBy || '').trim();
  const rankScope = req.query.rankScope === 'class' ? 'class' : 'list';
  const fields = getFields();
  const subjects = getSubjects();
  const targetExamId = req.query.examId || latestExamId();

  const conditions = [];
  const params = [];
  if (search) {
    conditions.push('(s.name LIKE ? OR s.seat_no LIKE ? OR s.class_name LIKE ? OR s.parent_phone LIKE ?)');
    const kw = `%${search}%`;
    params.push(kw, kw, kw, kw);
  }
  addScopeFilters(conditions, params, req.query);
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const rawRows = db.prepare(`SELECT s.* FROM students s${where} ORDER BY s.id`).all(...params);
  const pivot = buildScorePivot(targetExamId, subjects);

  const rows = rawRows.map(r => {
    const base = mergeStudent(r);
    const sc = pivot.get(r.id);
    return {
      ...base,
      subject_scores: sc ? sc.subject_scores : {},
      total: sc ? sc.total : null,
      rank: null
    };
  });
  applyRanking(rows, rankBy, rankScope, subjects);

  // 排序白名单：内置列 + 自定义字段 key + 科目名 + total/rank
  const allowed = new Set([...STUDENT_FIELDS, ...fields.map(f => f.key), ...subjects.map(s => s.name), 'total', 'rank']);
  if (sortKey && allowed.has(sortKey)) {
    const getVal = row => {
      if (sortKey === 'total' || sortKey === 'rank') return row[sortKey];
      if (subjects.some(s => s.name === sortKey)) return row.subject_scores[sortKey];
      return row[sortKey];
    };
    rows.sort((a, b) => {
      const av = getVal(a), bv = getVal(b);
      const ae = av == null || av === '', be = bv == null || bv === '';
      if (ae && be) return 0;
      if (ae) return 1;
      if (be) return -1;
      const c = cmpValues(av, bv);
      return order === 'asc' ? c : -c;
    });
  }
  res.json({ ok: true, data: rows, total: rows.length, examId: targetExamId });
});

app.get('/api/students/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM students WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ ok: false, error: '学生不存在' });
  res.json({ ok: true, data: mergeStudent(row) });
});

app.post('/api/students', (req, res) => {
  const fields = getFields();
  const body = req.body || {};
  if (!body.name) return res.status(400).json({ ok: false, error: '姓名必填' });
  const { builtin, custom } = splitStudentBody(body, fields);
  if (!builtin.class_name) return res.status(400).json({ ok: false, error: '班级必填（学号由届别+班级+座位号自动生成）' });
  if (!builtin.cohort) builtin.cohort = getCurrentCohort();
  const seat = cleanCode(builtin.seat_no) || nextSeatNo(builtin.cohort, builtin.class_name);
  if (seatConflictId(builtin.cohort, builtin.class_name, seat)) {
    return res.status(409).json({ ok: false, error: `该班座位号 ${seat} 已存在，请换一个` });
  }
  builtin.seat_no = seat;
  builtin.student_no = makeStudentNo(builtin.cohort, builtin.class_name, seat);
  // 校验必填自定义字段
  for (const f of fields) {
    if (f.required && !custom[f.key]) return res.status(400).json({ ok: false, error: `请填写「${f.label}」` });
  }
  const cols = [...STUDENT_FIELDS, 'extra'].filter(f => builtin[f] !== undefined || f === 'extra');
  const values = cols.map(f => f === 'extra' ? JSON.stringify(custom) : builtin[f] ?? null);
  try {
    const info = db.prepare(
      `INSERT INTO students (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    ).run(...values);
    const row = db.prepare('SELECT * FROM students WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json({ ok: true, data: mergeStudent(row) });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ ok: false, error: '该班座位号已存在' });
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.put('/api/students/:id', (req, res) => {
  const fields = getFields();
  const existing = db.prepare('SELECT * FROM students WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ ok: false, error: '学生不存在' });
  const { builtin, custom } = splitStudentBody(req.body, fields);
  // 学号不允许手改，始终由届别+班级+座位号重算
  delete builtin.student_no;
  const cohort = builtin.cohort !== undefined
    ? (builtin.cohort || getCurrentCohort())
    : (existing.cohort || getCurrentCohort());
  const className = builtin.class_name !== undefined ? builtin.class_name : existing.class_name;
  if (!className) return res.status(400).json({ ok: false, error: '班级必填' });
  const seat = cleanCode(builtin.seat_no !== undefined ? builtin.seat_no : existing.seat_no)
    || nextSeatNo(cohort, className);
  if (seatConflictId(cohort, className, seat, req.params.id)) {
    return res.status(409).json({ ok: false, error: `该班座位号 ${seat} 已存在，请换一个` });
  }
  builtin.cohort = cohort;
  builtin.class_name = className;
  builtin.seat_no = seat;
  builtin.student_no = makeStudentNo(cohort, className, seat);
  const mergedExtra = { ...safeJson(existing.extra), ...custom };
  for (const f of fields) {
    if (f.required && !mergedExtra[f.key]) return res.status(400).json({ ok: false, error: `请填写「${f.label}」` });
  }
  const cols = Object.keys(builtin);
  if (cols.length === 0 && Object.keys(custom).length === 0) {
    return res.status(400).json({ ok: false, error: '没有要更新的字段' });
  }
  const sets = cols.map(f => `${f} = ?`);
  sets.push('extra = ?', "updated_at = datetime('now')");
  const values = [...cols.map(f => builtin[f]), JSON.stringify(mergedExtra), req.params.id];
  try {
    db.prepare(`UPDATE students SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    const row = db.prepare('SELECT * FROM students WHERE id = ?').get(req.params.id);
    res.json({ ok: true, data: mergeStudent(row) });
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return res.status(409).json({ ok: false, error: '该班座位号已存在' });
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/students/:id', (req, res) => {
  const info = db.prepare('DELETE FROM students WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ ok: false, error: '学生不存在' });
  res.json({ ok: true, deleted: info.changes });
});

// ==================== 成绩接口（动态科目） ====================

// GET /api/scores/:studentId —— 某学生所有考试历史（按科目展示）
app.get('/api/scores/:studentId', (req, res) => {
  const subjects = getSubjects();
  const nameById = new Map(subjects.map(s => [s.id, s.name]));
  const exams = db.prepare('SELECT id, name, exam_date FROM exams ORDER BY exam_date DESC, id DESC').all();
  const values = db.prepare(`
    SELECT sv.exam_id, sv.subject_id, sv.value FROM score_values sv
    JOIN exams e ON e.id = sv.exam_id
    WHERE sv.student_id = ?
  `).all(req.params.studentId);
  const byExam = new Map();
  for (const v of values) {
    const name = nameById.get(v.subject_id);
    if (!name) continue;
    if (!byExam.has(v.exam_id)) byExam.set(v.exam_id, {});
    byExam.get(v.exam_id)[name] = v.value;
  }
  const data = exams.map(e => {
    const scores = byExam.get(e.id) || {};
    const vals = Object.values(scores).filter(v => v != null);
    const sum = vals.reduce((a, b) => a + b, 0);
    return {
      exam_id: e.id, exam_name: e.name, exam_date: e.exam_date,
      subject_scores: scores,
      total: vals.length ? Math.round(sum * 10) / 10 : null
    };
  }).filter(r => Object.keys(r.subject_scores).length > 0);
  res.json({ ok: true, data, subjects });
});

// 把 { "语文": 70, "数学": 80 } 或旧格式 { chinese: 70 } 解析为科目名 -> 分数
function parseSubjectScores(body) {
  const nameSet = new Set(getSubjects().map(s => s.name));
  const legacy = { chinese: '语文', math: '数学', english: '英语' };
  const out = {};
  const src = body.subject_scores || body.scores || body;
  for (const [k, v] of Object.entries(src || {})) {
    const head = normalizeHeader(k);
    const name = nameSet.has(head) ? head : legacy[head];
    if (!name || !nameSet.has(name)) continue;
    const n = Number(v);
    if (v === '' || v == null || !Number.isFinite(n)) continue;
    out[name] = n;
  }
  return out;
}
const upsertScore = db.prepare(`
  INSERT INTO score_values (student_id, exam_id, subject_id, value)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(student_id, exam_id, subject_id) DO UPDATE SET
    value = excluded.value, updated_at = datetime('now')
`);

// POST /api/scores —— 录入/更新某学生某场考试的若干科目成绩
app.post('/api/scores', (req, res) => {
  const body = req.body || {};
  if (!body.student_id || !body.exam_id) return res.status(400).json({ ok: false, error: '学生和考试必填' });
  const parsed = parseSubjectScores(body);
  if (Object.keys(parsed).length === 0) return res.status(400).json({ ok: false, error: '请至少填写一科成绩' });
  const subjectIds = Object.fromEntries(getSubjects().map(s => [s.name, s.id]));
  try {
    db.exec('BEGIN');
    for (const [name, value] of Object.entries(parsed)) {
      upsertScore.run(body.student_id, body.exam_id, subjectIds[name], value);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ ok: false, error: e.message });
  }
  res.json({ ok: true, subjects: parsed });
});

app.delete('/api/scores/:id', (req, res) => {
  const info = db.prepare('DELETE FROM score_values WHERE id = ?').run(req.params.id);
  if (info.changes === 0) return res.status(404).json({ ok: false, error: '成绩不存在' });
  res.json({ ok: true, deleted: info.changes });
});

// POST /api/scores/batch —— 批量录入某场考试成绩（rows 以科目名为键）
// body: { exam_id, rows, new_subjects?: string[], auto_create?: boolean }
app.post('/api/scores/batch', (req, res) => {
  const { exam_id, rows, new_subjects, auto_create } = req.body || {};
  if (!exam_id) return res.status(400).json({ ok: false, error: '请先选择考试' });
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ ok: false, error: '没有可导入的成绩' });
  }
  // 优先按「届别 + 班级 + 座位号」定位学生，兼容旧表的「学号」列
  const findBySeat = db.prepare(`
    SELECT id FROM students
    WHERE TRIM(COALESCE(cohort, '')) = ? AND TRIM(COALESCE(class_name, '')) = ? AND TRIM(COALESCE(seat_no, '')) = ?
  `);
  const findByNo = db.prepare('SELECT id FROM students WHERE student_no = ?');
  const insertSubject = db.prepare('INSERT INTO subject_defs (name, sort_order) VALUES (?, ?)');
  const results = [];
  const createdSubjects = [];
  const totalStudents = db.prepare('SELECT COUNT(*) c FROM students').get().c;
  const existingClasses = db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(cohort), ''), '') AS cohort,
           COALESCE(NULLIF(TRIM(class_name), ''), '') AS class_name,
           COUNT(*) AS cnt
    FROM students GROUP BY cohort, class_name ORDER BY cohort DESC, class_name ASC
  `).all();
  const triedKeys = new Set();
  try {
    db.exec('BEGIN');
    // 1) 先建科目（排除保留列、已有科目），与成绩写入同事务
    const maxSort = () => db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM subject_defs').get().m;
    let sort = maxSort();
    const names = new Set(getSubjects().map(s => s.name));
    const addSubject = name => {
      const clean = normalizeHeader(name);
      if (!clean || isIgnoredHeader(clean) || SCORE_RESERVED_HEADERS.has(clean) || names.has(clean)) return;
      insertSubject.run(clean, ++sort);
      names.add(clean);
      createdSubjects.push(clean);
    };
    if (Array.isArray(new_subjects)) new_subjects.forEach(addSubject);
    if (auto_create) {
      const unknown = new Set();
      for (const r of rows) {
        for (const k of Object.keys(r || {})) {
          const head = normalizeHeader(k);
          if (isIgnoredHeader(head) || SCORE_RESERVED_HEADERS.has(head)) continue;
          if (!names.has(head)) unknown.add(head);
        }
      }
      unknown.forEach(addSubject);
    }
    const subjectIds = Object.fromEntries(getSubjects().map(s => [s.name, s.id]));
    // 2) 写入成绩
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const line = i + 2;
      const cohort = String(r.cohort || r['届别'] || '').trim() || getCurrentCohort();
      const className = String(r.class_name || r['班级'] || '').trim();
      const seat = String(r.seat_no || r['座位号'] || r['座位'] || r['座号'] || '').trim();
      const studentNo = String(r.student_no || r['学号'] || '').trim();
      let student = (className && seat) ? findBySeat.get(cohort, className, seat) : null;
      if (!student && studentNo) student = findByNo.get(studentNo);
      if (!student) {
        triedKeys.add(`${cohort} / ${className || '未填班级'} / 座位号 ${seat || '空'}`);
        results.push({
          line, ok: false, code: 'STUDENT_NOT_FOUND',
          error: `未找到学生（${cohort} / ${className || '未填班级'} / 座位号 ${seat || '空'}）`,
          hint: '先导入该届该班学生档案，或核对届别、班级、座位号是否与档案完全一致'
        });
        continue;
      }
      const parsed = parseSubjectScores(r);
      if (Object.keys(parsed).length === 0) {
        results.push({
          line, ok: false, code: 'NO_VALID_SCORES',
          error: '没有有效科目成绩',
          hint: '至少填写一个已存在或已勾选新建的科目分数，且必须是数字（总分/排名列会被忽略）'
        });
        continue;
      }
      for (const [name, value] of Object.entries(parsed)) {
        upsertScore.run(student.id, exam_id, subjectIds[name], value);
      }
      results.push({ line, ok: true, name: studentNo || `${cohort}${className}${seat}` });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ ok: false, error: e.message });
  }
  const success = results.filter(r => r.ok).length;
  const failed = rows.length - success;
  let guidance = '';
  if (failed > 0) {
    const notFound = results.filter(r => !r.ok && r.code === 'STUDENT_NOT_FOUND');
    if (notFound.length) {
      const sample = [...triedKeys].slice(0, 3).join('；');
      const parts = [`${notFound.length} 行匹配不到学生档案，例如：${sample}。`];
      if (totalStudents === 0) {
        parts.push(`当前系统里还没有任何学生档案：请先到「学生档案」页点「导入学生」，导入包含「姓名、班级、座位号」的学生表（届别留空会自动填 ${getCurrentCohort()}），再回来录成绩。`);
      } else {
        const classList = existingClasses.map(c => `${c.cohort || '未填届别'}/${c.class_name || '未填班级'}`).join('、');
        parts.push(`库中现有学生 ${totalStudents} 人，已有届别/班级：${classList || '（未填班级）'}。`);
        parts.push(`请核对：①表格是否漏了「届别」列（不填默认按当前届 ${getCurrentCohort()} 匹配）；②班级写法必须与档案一字不差（如档案是「802」就不要写「802班」）；③座位号是否补零不一致（「35」与「035」算不同）；④该班学生若尚未录入，请先导入学生档案。`);
      }
      guidance = parts.join(' ');
    } else {
      const other = results.find(r => !r.ok);
      guidance = other ? (other.hint || '请根据下方错误明细修改表格后重新导入') : '';
    }
  }
  res.json({ ok: true, total: rows.length, success, failed, results, created_subjects: createdSubjects, guidance });
});

// ==================== 统计接口（动态科目） ====================

app.get('/api/stats', (req, res) => {
  const examId = req.query.examId || latestExamId();
  const subjects = getSubjects();
  const conds = ['sv.exam_id = ?'];
  const params = [examId];
  addScopeFilters(conds, params, req.query);
  const values = db.prepare(`
    SELECT sv.student_id, sv.subject_id, sv.value FROM score_values sv
    JOIN students s ON s.id = sv.student_id
    WHERE ${conds.join(' AND ')}
  `).all(...params);

  const byStudent = new Map();
  const bySubject = new Map();
  const nameById = new Map(subjects.map(s => [s.id, s.name]));
  for (const v of values) {
    const name = nameById.get(v.subject_id);
    if (!name) continue;
    if (!byStudent.has(v.student_id)) byStudent.set(v.student_id, []);
    byStudent.get(v.student_id).push(v.value);
    if (!bySubject.has(name)) bySubject.set(name, []);
    bySubject.get(name).push(v.value);
  }
  const avg = arr => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length * 10) / 10 : null;
  const totals = [...byStudent.values()].map(arr => arr.reduce((a, b) => a + b, 0));
  const subjectAvg = {};
  subjects.forEach(s => { subjectAvg[s.name] = avg(bySubject.get(s.name) || []); });

  const scopeConds = [];
  const scopeParams = [];
  addScopeFilters(scopeConds, scopeParams, req.query);
  const scopeWhere = scopeConds.length ? ' WHERE ' + scopeConds.join(' AND ') : '';
  const studentCount = db.prepare(`SELECT COUNT(*) c FROM students s${scopeWhere}`).get(...scopeParams).c;
  res.json({
    ok: true,
    data: {
      student_count: studentCount,
      scored_count: byStudent.size,
      subject_avg: subjectAvg,
      avg_total_avg: avg(totals),
      max_total: totals.length ? Math.max(...totals) : null,
      examId
    }
  });
});

// ==================== 学生批量导入（内置 + 自定义字段） ====================

function normalizeStudentRow(raw, fields) {
  const labelToKey = Object.fromEntries(fields.map(f => [f.label, f.key]));
  const keySet = new Set(fields.map(f => f.key));
  const row = {};
  for (const [k, v] of Object.entries(raw)) {
    const head = normalizeHeader(k);
    if (isIgnoredHeader(head)) continue;
    const key = BUILTIN_HEADER_MAP[head] || labelToKey[head] || (keySet.has(head) ? head : null);
    if (!key) continue;
    row[key] = cleanVal(v);
  }
  return row;
}

// 在同一个事务里创建自定义字段（供导入自动建列复用）
function createCustomField(label, type = 'text', options = [], required = false) {
  const cleanLabel = normalizeHeader(label);
  const existing = getFields();
  if (!cleanLabel || isIgnoredHeader(cleanLabel)) return null;
  if (BUILTIN_HEADER_MAP[cleanLabel] || existing.some(f => f.label === cleanLabel || f.key === cleanLabel)) {
    return null; // 内置字段或已有字段不重复创建
  }
  const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM field_defs').get();
  const key = 'cf_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  const safeType = FIELD_TYPES.includes(type) ? type : 'text';
  const opts = safeType === 'select'
    ? (Array.isArray(options) ? options.map(x => String(x).trim()).filter(Boolean) : [])
    : [];
  db.prepare('INSERT INTO field_defs (key, label, type, options, required, sort_order) VALUES (?, ?, ?, ?, ?, ?)')
    .run(key, cleanLabel, safeType, JSON.stringify(opts), required ? 1 : 0, maxRow.m + 1);
  return { label: cleanLabel, key, type: safeType };
}

// POST /api/students/batch
// body: { rows, new_fields?: [{label,type,options,required}], auto_create?: boolean }
// new_fields 为前端预览确认后选择要新建的字段；auto_create 为纯 API 调用的兜底开关（未匹配列一律建文本字段）
app.post('/api/students/batch', (req, res) => {
  const body = req.body || {};
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (rows.length === 0) return res.status(400).json({ ok: false, error: '没有可导入的数据' });
  const results = [];
  const createdFields = [];
  const insert = db.prepare(
    `INSERT INTO students (${[...STUDENT_FIELDS, 'extra'].join(', ')}) VALUES (${[...STUDENT_FIELDS, 'extra'].map(() => '?').join(', ')})`
  );
  try {
    db.exec('BEGIN');
    // 1) 先建字段，再按最新配置解析每一行
    if (Array.isArray(body.new_fields)) {
      for (const nf of body.new_fields) {
        const f = createCustomField(nf && (nf.label || nf.name), nf && nf.type, nf && nf.options, nf && nf.required);
        if (f) createdFields.push(f);
      }
    }
    if (body.auto_create) {
      const unknown = new Set();
      for (const r of rows) {
        for (const [k, v] of Object.entries(r || {})) {
          const head = normalizeHeader(k);
          if (isIgnoredHeader(head)) continue;
          const fields = getFields();
          const mapped = BUILTIN_HEADER_MAP[head] || fields.some(f => f.label === head || f.key === head);
          if (!mapped) unknown.add(head);
        }
      }
      for (const label of unknown) {
        const f = createCustomField(label);
        if (f) createdFields.push(f);
      }
    }
    const fields = getFields();
    // 2) 插入学生数据（与建字段同一事务）
    for (let i = 0; i < rows.length; i++) {
      const row = normalizeStudentRow(rows[i], fields);
      const line = i + 2;
      if (!row.name) {
        results.push({ line, ok: false, code: 'MISSING_NAME', error: '姓名必填', hint: '请在表格中补填「姓名」列，或检查表头是否被写错' }); continue;
      }
      if (!row.class_name) {
        results.push({ line, ok: false, code: 'MISSING_CLASS', error: '班级必填', hint: '请在表格中补填「班级」列（学号由届别+班级+座位号自动生成）' }); continue;
      }
      const cohort = row.cohort || getCurrentCohort();
      const seat = cleanCode(row.seat_no) || nextSeatNo(cohort, row.class_name);
      if (seatConflictId(cohort, row.class_name, seat)) {
        results.push({
          line, ok: false, code: 'SEAT_CONFLICT',
          error: `该班座位号 ${seat} 已存在（${cohort} / ${row.class_name}）`,
          hint: '同一届同一班座位号不能重复，请修改表中座位号或删除重复行；学号由「届别+班级+座位号」自动生成'
        }); continue;
      }
      const missing = fields.find(f => f.required && !row[f.key]);
      if (missing) {
        results.push({ line, ok: false, code: 'MISSING_REQUIRED', error: `缺少必填字段「${missing.label}」`, hint: `请在表格中补填「${missing.label}」列，或在「字段与科目设置」中取消该字段的必填` }); continue;
      }
      const custom = {};
      fields.forEach(f => { if (row[f.key] != null) custom[f.key] = row[f.key]; });
      const values = STUDENT_FIELDS.map(f => {
        if (f === 'cohort') return cohort;
        if (f === 'seat_no') return seat;
        if (f === 'student_no') return makeStudentNo(cohort, row.class_name, seat);
        return row[f] ?? null;
      });
      values.push(JSON.stringify(custom));
      insert.run(...values);
      results.push({ line, ok: true, name: row.name });
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ ok: false, error: e.message });
  }
  const success = results.filter(r => r.ok).length;
  const failed = rows.length - success;
  let guidance = '';
  if (failed > 0) {
    const byCode = {};
    results.filter(r => !r.ok).forEach(r => { byCode[r.code || 'OTHER'] = (byCode[r.code || 'OTHER'] || 0) + 1; });
    const hints = [];
    if (byCode.MISSING_NAME) hints.push('补填「姓名」列');
    if (byCode.MISSING_CLASS) hints.push('补填「班级」列');
    if (byCode.SEAT_CONFLICT) hints.push('同一届同一班的座位号不能重复，请改座位号或删重复行');
    if (byCode.MISSING_REQUIRED) hints.push('补填自定义必填字段，或到「字段与科目设置」取消必填');
    guidance = `共 ${failed} 行未导入。建议：${hints.join('；') || '按下方错误明细修改表格后重新导入'}。届别留空会自动填当前届 ${getCurrentCohort()}，座位号留空会按班内自动递增。`;
  }
  res.json({ ok: true, total: rows.length, success, failed, results, created_fields: createdFields, guidance });
});

// ---------- AI 助手（密钥只在后端 .env，前端不接触） ----------
app.get('/api/ai/status', (req, res) => {
  const cfg = ai.aiConfig();
  res.json({ ok: true, data: { configured: cfg.configured, model: cfg.configured ? cfg.model : '' } });
});
app.post('/api/ai', async (req, res) => {
  const cfg = ai.aiConfig();
  if (!cfg.configured) {
    return res.status(400).json({
      ok: false,
      code: 'AI_NOT_CONFIGURED',
      error: '尚未配置模型密钥：请把 .env.example 复制为 .env，填入 AI_API_KEY 后重启服务'
    });
  }
  const question = String((req.body && req.body.question) || '').trim();
  if (!question) return res.status(400).json({ ok: false, error: '请输入要问的问题' });
  if (question.length > 500) return res.status(400).json({ ok: false, error: '问题请控制在 500 字以内' });
  try {
    const ctx = ai.buildDataContext(req.body || {});
    const answer = await ai.askModel(question, ctx.text);
    res.json({ ok: true, answer, summary: ctx.summary });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

// ---------- 导入表头智能映射（AI 只给建议，用户确认后才落库） ----------
const STUDENT_BUILTIN_TARGETS = ['届别', '座位号', '姓名', '性别', '年级', '班级', '住址', '家长姓名', '关系', '家长电话', '备注'];
const SCORE_BUILTIN_TARGETS = ['届别', '班级', '座位号', '姓名'];

function mappingTargets(mode) {
  const builtin = mode === 'score' ? SCORE_BUILTIN_TARGETS : STUDENT_BUILTIN_TARGETS;
  const existing = mode === 'score' ? getSubjects().map(s => s.name) : getFields().map(f => f.label);
  return [...new Set([...builtin, ...existing])];
}
function getSavedHeaderMappings(mode) {
  const key = mode === 'score' ? 'header_mappings_score' : 'header_mappings_student';
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  return row ? safeJson(row.value) : {};
}

app.post('/api/ai/map-headers', async (req, res) => {
  const cfg = ai.aiConfig();
  if (!cfg.configured) {
    return res.json({ ok: true, data: { mappings: [], targets: [], used_model: false, reason: 'AI_NOT_CONFIGURED' } });
  }
  const mode = req.body && req.body.mode === 'score' ? 'score' : 'student';
  const headers = Array.isArray(req.body && req.body.headers)
    ? req.body.headers.map(h => String(h == null ? '' : h).trim()).filter(Boolean).slice(0, 60)
    : [];
  if (!headers.length) return res.status(400).json({ ok: false, error: '没有可映射的表头' });
  const targets = mappingTargets(mode);
  try {
    const out = await ai.suggestHeaderMapping({
      headers, mode, targets, savedMappings: getSavedHeaderMappings(mode)
    });
    // 白名单校验：模型不能映射到不存在的目标，也不能碰系统自动生成的学号
    const mappings = out.mappings.map(m => {
      let action = m.action;
      let to = String(m.to || '').trim();
      if (action === 'map' && (!targets.includes(to) || to === '学号' || to === 'student_no')) action = 'create';
      if (action === 'create' && (!to || targets.includes(to) || to === '学号' || to === 'student_no')) {
        action = 'ignore'; to = '';
      }
      if (action === 'ignore') to = '';
      return { from: m.from, to, action, confidence: m.confidence, reason: m.reason, from_memory: !!m.from_memory };
    });
    res.json({ ok: true, data: { mappings, targets, used_model: out.used_model } });
  } catch (e) {
    res.status(502).json({ ok: false, error: '表头智能映射失败：' + e.message });
  }
});

app.post('/api/ai/map-headers/save', (req, res) => {
  const mode = req.body && req.body.mode === 'score' ? 'score' : 'student';
  const mappings = Array.isArray(req.body && req.body.mappings) ? req.body.mappings : [];
  const targets = mappingTargets(mode);
  const saved = getSavedHeaderMappings(mode);
  let count = 0;
  for (const m of mappings) {
    const from = String(m && m.from || '').trim();
    if (!from) continue;
    const to = String(m && m.to || '').trim();
    if (m.action === 'ignore') { saved[from] = '__IGNORE__'; count++; }
    else if (m.action === 'map' && targets.includes(to) && to !== from && to !== '学号') {
      saved[from] = to; count++;
    }
  }
  const key = mode === 'score' ? 'header_mappings_score' : 'header_mappings_student';
  db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(saved));
  res.json({ ok: true, data: { saved: count } });
});

// ---------- 启动 ----------
app.listen(PORT, () => {
  console.log(`本地全栈服务已启动：http://localhost:${PORT}`);
  console.log(`前端页面目录：${path.join(__dirname, '..', 'web')}（SERVE_WEB=0 可关闭托管）`);
  console.log(`数据库文件：${path.join(__dirname, 'data', 'students.db')}`);
});
