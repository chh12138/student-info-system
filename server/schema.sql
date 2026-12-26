-- 届别表：一届一条，is_current=1 表示当前届（新增学生默认填它）
CREATE TABLE IF NOT EXISTS cohorts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  is_current INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 学生信息表：只存固定信息，一个学生一行
-- student_no 由系统按「届别 + 班级 + 座位号」自动生成，前端不显示、不允许手填
-- seat_no 是班内座位号，同届同班唯一
-- extra 存自定义档案字段的 JSON，如 {"民族":"汉族","住校":"是"}
CREATE TABLE IF NOT EXISTS students (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  student_no   TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  cohort       TEXT,
  seat_no      TEXT,
  gender       TEXT,
  grade        TEXT,
  class_name   TEXT,
  address      TEXT,
  parent_name  TEXT,
  relation     TEXT,
  parent_phone TEXT,
  notes        TEXT,
  extra        TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 自定义档案字段定义：每个学校可增删自己的字段（民族、学籍号、住校等）
-- key 是内部键（如 cf_1），label 是界面显示名，type 支持 text/number/date/select
CREATE TABLE IF NOT EXISTS field_defs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  key        TEXT NOT NULL UNIQUE,
  label      TEXT NOT NULL UNIQUE,
  type       TEXT NOT NULL DEFAULT 'text',
  options    TEXT,
  required   INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 考试科目定义：不同学校/年级科目不同（语文、数学、英语、物理……）
CREATE TABLE IF NOT EXISTS subject_defs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 考试场次表：一次考试一条，全班共享（如"2026期中考试"）
-- 注意：必须建在 score_values 之前，PostgreSQL 不允许外键先引用尚未存在的表
CREATE TABLE IF NOT EXISTS exams (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  exam_date  TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (name, exam_date)
);

-- 成绩明细表：一个学生一次考试一个科目一条记录
-- 相比写死 chinese/math/english 三列，这样科目可以无限扩展
-- 外键 ON DELETE CASCADE：删学生、删考试、删科目时，相关成绩自动删除
CREATE TABLE IF NOT EXISTS score_values (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL,
  exam_id    INTEGER NOT NULL,
  subject_id INTEGER NOT NULL,
  value      REAL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (student_id, exam_id, subject_id),
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
  FOREIGN KEY (exam_id) REFERENCES exams(id) ON DELETE CASCADE,
  FOREIGN KEY (subject_id) REFERENCES subject_defs(id) ON DELETE CASCADE
);

-- 应用设置：年级选项等（一行一个选项，存 JSON 数组）
CREATE TABLE IF NOT EXISTS app_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 老师账号表：密码用 scrypt 加盐哈希，绝不存明文
CREATE TABLE IF NOT EXISTS users (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  username     TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 登录会话表：Cookie 里存随机 token，库里只存它的 SHA-256 哈希
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 索引：按考试/学生查成绩、按届班筛学生都会用到
CREATE INDEX IF NOT EXISTS idx_score_values_exam ON score_values(exam_id);
CREATE INDEX IF NOT EXISTS idx_score_values_student ON score_values(student_id);
CREATE INDEX IF NOT EXISTS idx_students_cohort_class ON students(cohort, class_name);
CREATE INDEX IF NOT EXISTS idx_students_seat ON students(cohort, class_name, seat_no);

-- 家长查询码：一个学生一条，只存 SHA-256 哈希，明文仅在生成时返回一次
CREATE TABLE IF NOT EXISTS parent_codes (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id   INTEGER NOT NULL UNIQUE,
  code_hash    TEXT NOT NULL,
  active       INTEGER NOT NULL DEFAULT 1,
  expires_at   TEXT,
  last_used_at TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
);

-- 家长会话：家长登录后的 token 哈希，只能访问关联的那一个学生
CREATE TABLE IF NOT EXISTS parent_sessions (
  token_hash TEXT PRIMARY KEY,
  student_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_parent_sessions_student ON parent_sessions(student_id);
