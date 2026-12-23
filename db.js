// db.js —— 数据库层：负责建库、建表、结构迁移，对外暴露 db 对象
// 教学要点：这一层在云端 BaaS 里是平台替你做的，现在你自己写
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const DB_PATH = path.join(__dirname, 'data', 'students.db');
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');

const { CURRENT_COHORT } = require('./config');

const db = new DatabaseSync(DB_PATH);

// SQLite 默认不开启外键，必须显式打开，ON DELETE CASCADE 才会生效
db.exec('PRAGMA foreign_keys = ON');

// ---------- 结构迁移：旧版单表 -> 新版三表 ----------
// 检测旧表特征：旧 students 表有 chinese 列，新表没有
const columns = db.prepare('PRAGMA table_info(students)').all();
const hasOldScoreColumns = columns.some(c => c.name === 'chinese');

if (hasOldScoreColumns) {
  console.log('[迁移] 检测到旧版单表结构，开始迁移到三表...');
  // 1. 建临时新表（只含固定信息）
  db.exec(`
    CREATE TABLE students_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_no TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      gender TEXT,
      grade TEXT,
      class_name TEXT,
      address TEXT,
      parent_name TEXT,
      relation TEXT,
      parent_phone TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // 2. 只拷贝固定信息列，成绩列丢弃（用户选择"只保留学生信息"）
  db.exec(`
    INSERT INTO students_new
      (id, student_no, name, gender, grade, class_name, address,
       parent_name, relation, parent_phone, notes, created_at, updated_at)
    SELECT id, student_no, name, gender, grade, class_name, address,
           parent_name, relation, parent_phone, notes, created_at, updated_at
    FROM students
  `);
  // 3. 旧表改名备份，新表扶正，再删备份
  db.exec('ALTER TABLE students RENAME TO students_old');
  db.exec('ALTER TABLE students_new RENAME TO students');
  db.exec('DROP TABLE students_old');
  console.log('[迁移] 完成：学生固定信息已保留，旧成绩已清空');
}

// ---------- 结构迁移：已有库补 cohort（届别）列 ----------
// 必须先加列，再执行 schema.sql（其中索引引用了 cohort 列）
// CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，所以显式检测
const currentColumns = db.prepare('PRAGMA table_info(students)').all();
if (!currentColumns.some(c => c.name === 'cohort')) {
  console.log('[迁移] 给 students 表增加 cohort（届别）列...');
  db.exec('ALTER TABLE students ADD COLUMN cohort TEXT');
  console.log('[迁移] 完成：新增 cohort 列');
}
// 同样必须先加 seat_no 列，再执行 schema.sql（其中的 idx_students_seat 索引引用了它）
const needsSeatColumn = !db.prepare('PRAGMA table_info(students)').all().some(c => c.name === 'seat_no');
if (needsSeatColumn) {
  console.log('[迁移] 给 students 表增加 seat_no（座位号）列...');
  db.exec('ALTER TABLE students ADD COLUMN seat_no TEXT');
}

// ---------- 结构迁移：元数据驱动（自定义字段 + 任意科目） ----------
// 检测旧版 scores 表（写死 chinese/math/english 三列），迁移前先备份数据库
const hasLegacyScores = (() => {
  try {
    return db.prepare('PRAGMA table_info(scores)').all().some(c => c.name === 'chinese');
  } catch { return false; }
})();
const needsExtraColumn = !db.prepare('PRAGMA table_info(students)').all().some(c => c.name === 'extra');

if (hasLegacyScores || needsExtraColumn) {
  const backupPath = path.join(__dirname, 'data', 'students.db.bak-metadata');
  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(DB_PATH, backupPath);
    console.log('[迁移] 已备份数据库到 students.db.bak-metadata');
  }
}
if (needsExtraColumn) {
  console.log('[迁移] 给 students 表增加 extra（自定义字段 JSON）列...');
  db.exec("ALTER TABLE students ADD COLUMN extra TEXT NOT NULL DEFAULT '{}'");
}

// 执行 schema.sql：建 exams、field_defs、subject_defs、score_values 等表和索引
db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));

// 首次初始化：默认科目 + 旧成绩迁移 + 默认年级选项
// 用 app_settings 标记，避免用户主动删光科目后重启又被恢复
const initialized = db.prepare("SELECT 1 FROM app_settings WHERE key = 'subjects_initialized'").get();
if (!initialized) {
  const insertSubject = db.prepare('INSERT OR IGNORE INTO subject_defs (name, sort_order) VALUES (?, ?)');
  ['语文', '数学', '英语'].forEach((name, i) => insertSubject.run(name, i + 1));

  if (hasLegacyScores) {
    console.log('[迁移] 将旧 scores 表的语数英成绩迁移到 score_values...');
    const findSubject = db.prepare('SELECT id FROM subject_defs WHERE name = ?');
    // col 来自下方硬编码白名单，不是用户输入，可安全拼进 SQL
    const moved = [
      ['语文', 'chinese'], ['数学', 'math'], ['英语', 'english']
    ].reduce((sum, [name, col]) => {
      const sid = findSubject.get(name).id;
      const insertValue = db.prepare(`
        INSERT OR IGNORE INTO score_values (student_id, exam_id, subject_id, value)
        SELECT sc.student_id, sc.exam_id, ?, sc.${col} FROM scores sc WHERE sc.${col} IS NOT NULL
      `);
      return sum + insertValue.run(sid).changes;
    }, 0);
    console.log(`[迁移] 完成：已迁移 ${moved} 条成绩明细`);
    db.exec('ALTER TABLE scores RENAME TO scores_legacy');
  }
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('subjects_initialized', '1')").run();
}
const gradeOpt = db.prepare("SELECT 1 FROM app_settings WHERE key = 'grade_options'").get();
if (!gradeOpt) {
  const defaults = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '初一', '初二', '初三', '高一', '高二', '高三'];
  db.prepare("INSERT INTO app_settings (key, value) VALUES ('grade_options', ?)").run(JSON.stringify(defaults));
}

// ---------- 届别初始化：当前届 + 历史届别同步 ----------
// 若用户已在界面上设置过当前届，沿用；否则默认当前年份届（如 2026届）
const currentRow = db.prepare('SELECT name FROM cohorts WHERE is_current = 1 LIMIT 1').get();
const activeCohort = currentRow ? currentRow.name : CURRENT_COHORT;

// 历史数据回填：届别为空的学生默认归入当前届
const backfill = db.prepare(
  `UPDATE students SET cohort = ?, updated_at = datetime('now')
   WHERE cohort IS NULL OR TRIM(cohort) = ''`
).run(activeCohort);
if (backfill.changes > 0) {
  console.log(`[迁移] 已为 ${backfill.changes} 名历史学生自动填入届别：${activeCohort}`);
}

// 把学生表里出现过的届别同步进 cohorts 表（含空届别以外的历史届）
const syncCohorts = db.prepare(`
  INSERT OR IGNORE INTO cohorts (name)
  SELECT DISTINCT TRIM(cohort) FROM students
  WHERE cohort IS NOT NULL AND TRIM(cohort) <> ''
`).run();
if (syncCohorts.changes > 0) {
  console.log(`[迁移] 已同步 ${syncCohorts.changes} 个历史届别到 cohorts 表`);
}

// 确保当前届在 cohorts 表中并标记 is_current
db.prepare('INSERT OR IGNORE INTO cohorts (name, is_current) VALUES (?, 1)').run(activeCohort);
db.prepare('UPDATE cohorts SET is_current = 1 WHERE name = ?').run(activeCohort);

// ---------- 数据迁移：座位号 + 学号由「届别+班级+座位号」自动生成 ----------
const noSeatRows = db.prepare("SELECT id FROM students WHERE seat_no IS NULL OR TRIM(seat_no) = ''").get();
if (needsSeatColumn || noSeatRows) {
  console.log('[迁移] 按「届别+班级+座位号」回填座位号并重算学号...');
  const rows = db.prepare('SELECT id, student_no, cohort, class_name, seat_no FROM students ORDER BY id').all();
  const groupSeq = new Map();
  const updateRow = db.prepare('UPDATE students SET seat_no = ?, student_no = ? WHERE id = ?');
  const updateSeatOnly = db.prepare('UPDATE students SET seat_no = ? WHERE id = ?');
  let changed = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const coh = String(r.cohort || '').replace(/\s+/g, '');
      const cls = String(r.class_name || '').replace(/\s+/g, '');
      const key = `${coh}|${cls}`;
      let seat = String(r.seat_no || '').trim();
      if (!seat) {
        // 老数据没有座位号：按届别+班级内顺序分配两位序号
        const next = (groupSeq.get(key) || 0) + 1;
        seat = String(next).padStart(2, '0');
      }
      const num = Number.parseInt(seat, 10);
      if (Number.isFinite(num)) groupSeq.set(key, Math.max(groupSeq.get(key) || 0, num));
      const newNo = `${coh}${cls}${seat}`;
      try {
        updateRow.run(seat, newNo, r.id);
        if (newNo !== r.student_no) changed++;
      } catch (e) {
        // 极端情况下旧学号已被占用，只回填座位号，避免启动失败
        updateSeatOnly.run(seat, r.id);
        console.log(`[迁移] 学号冲突，仅回填座位号：id=${r.id} ${newNo}`);
      }
    }
    db.exec('COMMIT');
    console.log(`[迁移] 完成：${rows.length} 人已回填座位号，重算学号 ${changed} 条`);
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = db;
