// db.js —— 统一异步数据库层
// 本地默认 SQLite（node:sqlite，数据文件 data/students.db）；
// 云端只要设置 DATABASE_URL，自动切换为 PostgreSQL（pg 连接池）。
// 上层代码只调用 db.all / db.get / db.run / db.exec / db.tx，不关心底层是哪一种库。
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { CURRENT_COHORT } = require('./config');

const DB_PATH = path.join(__dirname, 'data', 'students.db');
const SCHEMA_PATH = path.join(__dirname, 'schema.sql');
const DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const driver = DATABASE_URL ? 'postgres' : 'sqlite';

// 事务上下文：事务内的所有查询自动路由到同一个数据库连接
const txStore = new AsyncLocalStorage();

// ---------- SQL 方言转换（SQLite -> PostgreSQL） ----------
// 把 ? 占位符依次换成 $1、$2……，跳过字符串字面量与双引号标识符
function toPlaceholders(sql) {
  let out = '';
  let quote = null;
  let n = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (quote === "'" && sql[i + 1] === "'") { out += "'"; i++; }
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
    if (ch === '?') { out += '$' + (++n); continue; }
    out += ch;
  }
  return out;
}
function toPgSql(sql) {
  return toPlaceholders(String(sql).replace(/datetime\('now'\)/gi, 'NOW()::text'));
}
function toPgSchema(sql) {
  return String(sql)
    .replace(/INTEGER PRIMARY KEY AUTOINCREMENT/gi, 'SERIAL PRIMARY KEY')
    .replace(/datetime\('now'\)/gi, 'NOW()::text')
    .replace(/\bREAL\b/g, 'DOUBLE PRECISION');
}

// ---------- 两种驱动的执行器 ----------
let sqlite = null;
let pool = null;

function makePgRunner(client) {
  const execQuery = async (sql, params = []) => {
    const finalSql = toPgSql(sql);
    // INSERT 时自动补 RETURNING id，让上层统一用 info.insertId 拿自增主键
    // 注意：app_settings（主键 key）、sessions / parent_sessions（主键 token_hash）没有 id 列，不能补 RETURNING id
    const noIdTable = /^\s*INSERT\s+INTO\s+([`"']?)(\w+)\1/i.exec(finalSql);
    const needId = /^\s*INSERT\b/i.test(finalSql)
      && !/\bRETURNING\b/i.test(finalSql)
      && !(noIdTable && /^(app_settings|sessions|parent_sessions)$/i.test(noIdTable[2]));
    const res = await client.query(needId ? finalSql + ' RETURNING id' : finalSql, params);
    return {
      rows: res.rows || [],
      changes: res.rowCount || 0,
      insertId: needId && res.rows && res.rows[0] ? res.rows[0].id : null
    };
  };
  return {
    async all(sql, params = []) { return (await execQuery(sql, params)).rows; },
    async get(sql, params = []) { const r = await execQuery(sql, params); return r.rows[0]; },
    async run(sql, params = []) { const r = await execQuery(sql, params); return { changes: r.changes, insertId: r.insertId }; },
    async exec(sql) { await client.query(toPgSchema(sql)); }
  };
}

function makeSqliteRunner() {
  const stmt = sql => sqlite.prepare(sql);
  return {
    async all(sql, params = []) { return stmt(sql).all(...params); },
    async get(sql, params = []) { return stmt(sql).get(...params); },
    async run(sql, params = []) {
      const info = stmt(sql).run(...params);
      return { changes: Number(info.changes), insertId: info.lastInsertRowid == null ? null : Number(info.lastInsertRowid) };
    },
    async exec(sql) { sqlite.exec(sql); }
  };
}

let runner;
if (driver === 'postgres') {
  const { Pool } = require('pg');
  // 云托管多为容器，池子不宜过大；SSL 由 DATABASE_URL 的 sslmode 或 PGSSLMODE 控制
  pool = new Pool({
    connectionString: DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX || 5),
    ssl: process.env.PGSSLMODE === 'require' || /sslmode=require/.test(DATABASE_URL) ? { rejectUnauthorized: false } : undefined
  });
  runner = makePgRunner(pool);
} else {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  sqlite = new DatabaseSync(DB_PATH);
  sqlite.exec('PRAGMA foreign_keys = ON');
  runner = makeSqliteRunner();
}

// SQLite 事务需要串行，避免并发请求交错 BEGIN/COMMIT
let sqliteTxChain = Promise.resolve();

const api = {
  driver,
  all: (sql, params = []) => (txStore.getStore() || runner).all(sql, params),
  get: (sql, params = []) => (txStore.getStore() || runner).get(sql, params),
  run: (sql, params = []) => (txStore.getStore() || runner).run(sql, params),
  exec: sql => (txStore.getStore() || runner).exec(sql),

  // tx(async t => { ... }) —— 回调内所有 db.* 调用共享同一连接，异常自动回滚
  tx(fn) {
    const current = txStore.getStore();
    if (current) return fn(current);
    if (driver === 'sqlite') {
      const task = sqliteTxChain.then(async () => {
        sqlite.exec('BEGIN');
        try {
          const out = await txStore.run(runner, () => fn(runner));
          sqlite.exec('COMMIT');
          return out;
        } catch (e) {
          sqlite.exec('ROLLBACK');
          throw e;
        }
      });
      sqliteTxChain = task.catch(() => {});
      return task;
    }
    return (async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const t = makePgRunner(client);
        const out = await txStore.run(t, () => fn(t));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    })();
  },

  async close() {
    if (pool) await pool.end();
    if (sqlite) sqlite.close();
  }
};

// ---------- SQLite 专属历史结构迁移（云端新库不需要） ----------
async function migrateLegacySqlite() {
  if (driver !== 'sqlite') return;
  // 全新空库：先建表并写入默认科目，再走初始化流程（避免迁移逻辑访问尚不存在的 students 表）
  const hasStudents = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='students'").get();
  if (!hasStudents) {
    sqlite.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));
    for (const [i, name] of ['语文', '数学', '英语'].entries()) {
      await api.run('INSERT INTO subject_defs (name, sort_order) VALUES (?, ?) ON CONFLICT (name) DO NOTHING', [name, i + 1]);
    }
    await api.run("INSERT INTO app_settings (key, value) VALUES ('subjects_initialized', '1') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
    return;
  }
  const columns = sqlite.prepare('PRAGMA table_info(students)').all();
  if (columns.some(c => c.name === 'chinese')) {
    console.log('[迁移] 检测到旧版单表结构，开始迁移到三表...');
    sqlite.exec(`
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
    sqlite.exec(`
      INSERT INTO students_new
        (id, student_no, name, gender, grade, class_name, address,
         parent_name, relation, parent_phone, notes, created_at, updated_at)
      SELECT id, student_no, name, gender, grade, class_name, address,
             parent_name, relation, parent_phone, notes, created_at, updated_at
      FROM students
    `);
    sqlite.exec('ALTER TABLE students RENAME TO students_old');
    sqlite.exec('ALTER TABLE students_new RENAME TO students');
    sqlite.exec('DROP TABLE students_old');
    console.log('[迁移] 完成：学生固定信息已保留，旧成绩已清空');
  }

  // 必须先加列，再执行 schema.sql（其中的索引引用了 cohort / seat_no 列）
  const cols = sqlite.prepare('PRAGMA table_info(students)').all();
  if (!cols.some(c => c.name === 'cohort')) {
    console.log('[迁移] 给 students 表增加 cohort（届别）列...');
    sqlite.exec('ALTER TABLE students ADD COLUMN cohort TEXT');
  }
  if (!cols.some(c => c.name === 'seat_no')) {
    console.log('[迁移] 给 students 表增加 seat_no（座位号）列...');
    sqlite.exec('ALTER TABLE students ADD COLUMN seat_no TEXT');
  }
  const hasLegacyScores = (() => {
    try { return sqlite.prepare('PRAGMA table_info(scores)').all().some(c => c.name === 'chinese'); }
    catch { return false; }
  })();
  const needsExtraColumn = !sqlite.prepare('PRAGMA table_info(students)').all().some(c => c.name === 'extra');
  if (hasLegacyScores || needsExtraColumn) {
    const backupPath = path.join(__dirname, 'data', 'students.db.bak-metadata');
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(DB_PATH, backupPath);
      console.log('[迁移] 已备份数据库到 students.db.bak-metadata');
    }
  }
  if (needsExtraColumn) {
    console.log('[迁移] 给 students 表增加 extra（自定义字段 JSON）列...');
    sqlite.exec("ALTER TABLE students ADD COLUMN extra TEXT NOT NULL DEFAULT '{}'");
  }
  await api.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));

  // 首次初始化：默认科目 + 旧成绩迁移
  const initialized = await api.get("SELECT 1 FROM app_settings WHERE key = 'subjects_initialized'");
  if (!initialized) {
    for (const [i, name] of ['语文', '数学', '英语'].entries()) {
      await api.run(
        'INSERT INTO subject_defs (name, sort_order) VALUES (?, ?) ON CONFLICT (name) DO NOTHING',
        [name, i + 1]
      );
    }
    if (hasLegacyScores) {
      console.log('[迁移] 将旧 scores 表的语数英成绩迁移到 score_values...');
      const moved = [['语文', 'chinese'], ['数学', 'math'], ['英语', 'english']].reduce((sum, [name, col]) => {
        const sid = sqlite.prepare('SELECT id FROM subject_defs WHERE name = ?').get(name).id;
        const info = sqlite.prepare(`
          INSERT OR IGNORE INTO score_values (student_id, exam_id, subject_id, value)
          SELECT sc.student_id, sc.exam_id, ?, sc.${col} FROM scores sc WHERE sc.${col} IS NOT NULL
        `).run(sid);
        return sum + Number(info.changes);
      }, 0);
      console.log(`[迁移] 完成：已迁移 ${moved} 条成绩明细`);
      sqlite.exec('ALTER TABLE scores RENAME TO scores_legacy');
    }
    await api.run("INSERT INTO app_settings (key, value) VALUES ('subjects_initialized', '1') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
  }
}

// ---------- 两种驱动共用的初始化（建表 + 种子数据 + 届别/学号回填） ----------
async function init() {
  if (driver === 'sqlite') {
    await migrateLegacySqlite();
  } else {
    console.log('[数据库] 使用 PostgreSQL 连接池');
    await pool.query(toPgSchema(fs.readFileSync(SCHEMA_PATH, 'utf8')));
    // 新库首次建表后写入默认科目（用户主动删光科目后重启不会恢复）
    const initialized = await api.get("SELECT 1 FROM app_settings WHERE key = 'subjects_initialized'");
    if (!initialized) {
      for (const [i, name] of ['语文', '数学', '英语'].entries()) {
        await api.run(
          'INSERT INTO subject_defs (name, sort_order) VALUES (?, ?) ON CONFLICT (name) DO NOTHING',
          [name, i + 1]
        );
      }
      await api.run("INSERT INTO app_settings (key, value) VALUES ('subjects_initialized', '1') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
    }
  }

  const gradeOpt = await api.get("SELECT 1 FROM app_settings WHERE key = 'grade_options'");
  if (!gradeOpt) {
    const defaults = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '初一', '初二', '初三', '高一', '高二', '高三'];
    await api.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', ['grade_options', JSON.stringify(defaults)]);
  }

  // 当前届：沿用已设置的，否则默认当前年份届（如 2026届）
  const currentRow = await api.get('SELECT name FROM cohorts WHERE is_current = 1 LIMIT 1');
  const activeCohort = currentRow ? currentRow.name : CURRENT_COHORT;

  const backfill = await api.run(
    "UPDATE students SET cohort = ?, updated_at = datetime('now') WHERE cohort IS NULL OR TRIM(cohort) = ''",
    [activeCohort]
  );
  if (backfill.changes > 0) console.log(`[迁移] 已为 ${backfill.changes} 名历史学生自动填入届别：${activeCohort}`);

  const syncCohorts = await api.run(`
    INSERT INTO cohorts (name)
    SELECT DISTINCT TRIM(cohort) FROM students
    WHERE cohort IS NOT NULL AND TRIM(cohort) <> ''
    ON CONFLICT (name) DO NOTHING
  `);
  if (syncCohorts.changes > 0) console.log(`[迁移] 已同步 ${syncCohorts.changes} 个历史届别到 cohorts 表`);

  await api.run('INSERT INTO cohorts (name, is_current) VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET is_current = 1', [activeCohort]);
  await api.run('UPDATE cohorts SET is_current = 1 WHERE name = ?', [activeCohort]);

  // 按「届别 + 班级 + 座位号」回填座位号并重算内部学号
  const noSeatRows = await api.get("SELECT id FROM students WHERE seat_no IS NULL OR TRIM(seat_no) = '' LIMIT 1");
  if (noSeatRows) {
    console.log('[迁移] 按「届别+班级+座位号」回填座位号并重算学号...');
    const rows = await api.all('SELECT id, student_no, cohort, class_name, seat_no FROM students ORDER BY id');
    const groupSeq = new Map();
    let changed = 0;
    await api.tx(async () => {
      for (const r of rows) {
        const coh = String(r.cohort || '').replace(/\s+/g, '');
        const cls = String(r.class_name || '').replace(/\s+/g, '');
        const key = `${coh}|${cls}`;
        let seat = String(r.seat_no || '').trim();
        if (!seat) {
          const next = (groupSeq.get(key) || 0) + 1;
          seat = String(next).padStart(2, '0');
        }
        const num = Number.parseInt(seat, 10);
        if (Number.isFinite(num)) groupSeq.set(key, Math.max(groupSeq.get(key) || 0, num));
        const newNo = `${coh}${cls}${seat}`;
        try {
          await api.run('UPDATE students SET seat_no = ?, student_no = ? WHERE id = ?', [seat, newNo, r.id]);
          if (newNo !== r.student_no) changed++;
        } catch {
          await api.run('UPDATE students SET seat_no = ? WHERE id = ?', [seat, r.id]);
          console.log(`[迁移] 学号冲突，仅回填座位号：id=${r.id} ${newNo}`);
        }
      }
    });
    console.log(`[迁移] 完成：${rows.length} 人已回填座位号，重算学号 ${changed} 条`);
  }
}

api.init = init;
module.exports = api;
