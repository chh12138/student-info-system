// ai.js —— 大模型接入：密钥只放后端 .env，前端永远拿不到
// 用 OpenAI 兼容的 /chat/completions 接口，换服务商只需改 .env 的 BASE_URL / MODEL
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');

// 轻量读取 .env（不引入额外依赖）
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const idx = s.indexOf('=');
    if (idx < 0) continue;
    const key = s.slice(0, idx).trim();
    let val = s.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = val;
  }
}
loadEnvFile(path.join(__dirname, '.env'));

function aiConfig() {
  const apiKey = (process.env.AI_API_KEY || '').trim();
  return {
    configured: !!apiKey && apiKey !== 'your_api_key_here',
    apiKey,
    baseUrl: (process.env.AI_BASE_URL || 'https://api.openai.com/v1').trim().replace(/\/+$/, ''),
    model: (process.env.AI_MODEL || 'gpt-4o-mini').trim()
  };
}

// 由后端实时计算当前日期时间，避免让模型猜日期或凭训练截止日回答
function currentDateTimeLine() {
  const now = new Date();
  const dateText = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric', weekday: 'long'
  }).format(now);
  const timeText = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false
  }).format(now);
  return `当前日期时间：${dateText} ${timeText}（系统实时提供，北京时间）`;
}

// 只把当前筛选范围内、脱敏后的成绩数据喂给模型（不含家长电话与住址）
function buildDataContext({ examId, cohort, class_name } = {}) {
  const conditions = [];
  const params = [];
  const coh = String(cohort || '').trim();
  const cls = String(class_name || '').trim();
  if (coh === '__none__') conditions.push("(s.cohort IS NULL OR TRIM(s.cohort) = '')");
  else if (coh) { conditions.push('s.cohort = ?'); params.push(coh); }
  if (cls === '__none__') conditions.push("(s.class_name IS NULL OR TRIM(s.class_name) = '')");
  else if (cls) { conditions.push('s.class_name = ?'); params.push(cls); }
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';

  const students = db.prepare(
    `SELECT s.id, s.name, s.cohort, s.grade, s.class_name, s.seat_no FROM students s${where}
     ORDER BY s.cohort, s.class_name, s.seat_no, s.id`
  ).all(...params);

  const exam = examId
    ? db.prepare('SELECT * FROM exams WHERE id = ?').get(examId)
    : db.prepare('SELECT * FROM exams ORDER BY exam_date DESC, id DESC LIMIT 1').get();
  const subjects = db.prepare('SELECT * FROM subject_defs ORDER BY sort_order, id').all();
  const subjectNames = subjects.map(s => s.name);
  const nameById = new Map(subjects.map(s => [s.id, s.name]));

  const scoresByStudent = new Map();
  if (exam) {
    for (const r of db.prepare('SELECT student_id, subject_id, value FROM score_values WHERE exam_id = ?').all(exam.id)) {
      const name = nameById.get(r.subject_id);
      if (!name) continue;
      if (!scoresByStudent.has(r.student_id)) scoresByStudent.set(r.student_id, {});
      scoresByStudent.get(r.student_id)[name] = r.value;
    }
  }

  const rows = students.map(s => {
    const subject_scores = scoresByStudent.get(s.id) || {};
    const vals = Object.values(subject_scores).filter(v => typeof v === 'number');
    return {
      ...s, subject_scores,
      total: vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) * 10) / 10 : null
    };
  });

  // 总分排名（同分并列跳号），供模型直接引用
  const ranked = rows.filter(r => r.total != null).sort((a, b) => b.total - a.total);
  let rank = 0, prev = null;
  ranked.forEach((r, i) => {
    if (prev === null || r.total !== prev) { rank = i + 1; prev = r.total; }
    r.total_rank = rank;
  });

  const lines = [
    currentDateTimeLine(),
    `查询范围：届别 ${coh || '全部'}，班级 ${cls || '全部'}；考试 ${exam ? exam.name + (exam.exam_date ? '（' + exam.exam_date + '）' : '') : '无'}`,
    `学生 ${rows.length} 人，科目：${subjectNames.join('、') || '无'}`
  ];
  const statParts = [];
  for (const n of subjectNames) {
    const vals = rows.map(r => r.subject_scores[n]).filter(v => typeof v === 'number');
    if (vals.length) statParts.push(`${n}均分 ${(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1)}`);
  }
  const totals = rows.map(r => r.total).filter(v => v != null);
  if (totals.length) {
    statParts.push(`平均总分 ${(totals.reduce((a, b) => a + b, 0) / totals.length).toFixed(1)}`);
    statParts.push(`最高总分 ${Math.max(...totals)}`);
  }
  if (statParts.length) lines.push('汇总：' + statParts.join('；'));
  if (rows.length) {
    const boards = [['总分', r => r.total], ...subjectNames.map(n => [n, r => r.subject_scores[n]])];
    for (const [label, pick] of boards) {
      const list = rows.filter(r => typeof pick(r) === 'number').sort((a, b) => pick(b) - pick(a));
      if (!list.length) continue;
      const topN = label === '总分' ? 10 : 5;
      lines.push(`【系统精确计算：${label}榜（同分并列跳号，禁止自行重排）】`);
      let rank = 0, prev = null;
      list.slice(0, topN).forEach((r, i) => {
        const v = pick(r);
        if (prev === null || v !== prev) { rank = i + 1; prev = v; }
        lines.push(`第 ${rank} 名：${r.class_name || '-'}/${r.seat_no || '-'} ${r.name}，${label} ${v}`);
      });
    }
  }
  lines.push('明细（班级/座位号 姓名 | 各科分数 | 总分 | 总分排名）：');
  rows.slice(0, 100).forEach(r => {
    const parts = subjectNames.map(n => `${n}${r.subject_scores[n] ?? '-'}`);
    lines.push(`${r.class_name || '-'}/${r.seat_no || '-'} ${r.name} | ${parts.join(' ')} | ${r.total ?? '-'} | ${r.total_rank ?? '-'}`);
  });
  if (rows.length > 100) lines.push(`（仅展示前 100 行，共 ${rows.length} 行）`);

  return {
    text: lines.join('\n'),
    summary: { students: rows.length, exam: exam ? exam.name : '', subjects: subjectNames }
  };
}

// 通用模型调用：错误提示统一，供成绩问答与表头映射复用
async function callModel(systemPrompt, userContent, temperature = 0.2) {
  const cfg = aiConfig();
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: cfg.model,
      temperature,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ]
    }),
    signal: AbortSignal.timeout(30000)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (body.error && body.error.message) || `HTTP ${res.status}`;
    if (res.status === 401) throw new Error('API Key 无效或已过期，请检查 .env 中的 AI_API_KEY');
    if (res.status === 429) throw new Error('模型服务限流或余额不足，请稍后再试');
    throw new Error('模型调用失败：' + msg);
  }
  const answer = body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
  if (!answer) throw new Error('模型返回内容为空，请检查 .env 中的 AI_MODEL 是否正确');
  return answer.trim();
}

async function askModel(question, contextText) {
  const systemPrompt = [
    '你是学校学生成绩管理系统的 AI 助手，既能查成绩，也能回答学习、教学、常识、日期时间等各类问题，正常对话即可，不要动辄回答「数据中没有这项信息」。',
    '涉及具体学生、分数、名次、人数、考试、均分等数据问题时，必须严格依据下面提供的「数据上下文」回答，禁止编造数据或凭空猜测；上下文确实没有某项学生数据时，才如实说明。',
    '涉及当前日期、星期、时间的问题，直接依据上下文中的「当前日期时间」回答。',
    '涉及排名、前 N 名、最高/最低分时，必须直接引用「系统精确计算：总分榜 / 对应科目榜」，禁止从明细中自行挑选、比较或重新排序。',
    '涉及教学建议、学习方法、知识点讲解等开放问题时，可以结合通用知识自由作答；若引用具体班级或学生数据，仍须以上下文为准。',
    '用简洁中文回答，可分点列出，不要输出冗长套话。',
    '',
    '【数据上下文】',
    contextText
  ].join('\n');
  return callModel(systemPrompt, question, 0.2);
}

// 从模型输出中容错提取 JSON 对象（兼容 ```json 代码块包裹）
function parseJsonObject(text) {
  const s = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
}

// 表头语义映射：先套用已保存的映射记忆，仅把不确定的表头交给模型给建议
async function suggestHeaderMapping({ headers, mode, targets, savedMappings = {} }) {
  const result = [];
  const pending = [];
  for (const raw of headers) {
    const h = String(raw == null ? '' : raw).trim();
    if (!h || /^__EMPTY/.test(h) || /^Unnamed:/i.test(h)) continue;
    const saved = savedMappings[h];
    if (saved === '__IGNORE__') {
      result.push({ from: h, to: '', action: 'ignore', confidence: 1, reason: '套用已保存的忽略规则', from_memory: true });
      continue;
    }
    if (saved && targets.includes(saved)) {
      result.push({ from: h, to: saved, action: 'map', confidence: 1, reason: '套用已保存的映射', from_memory: true });
      continue;
    }
    pending.push(h);
  }
  if (!pending.length) return { mappings: result, used_model: false };

  const isStudent = mode === 'student';
  const systemPrompt = [
    '你是学校学生信息管理系统的数据导入助手。',
    '任务：把上传表格的列名映射到系统中已存在的字段或科目名称。',
    isStudent
      ? 'action 只能是 map（映射到已有字段）、create（新建自定义字段）、ignore（忽略该列）。'
      : 'action 只能是 map（映射到已有定位列或科目）、create（新建科目）、ignore（忽略该列）；表格里的「姓名」列映射到「姓名」即可，它只用于核对，不会成为科目。',
    '系统字段「学号」由「届别+班级+座位号」自动生成，任何表头都不能映射到它；总分、平均分、排名、序号、考试名称等计算或元信息列应 ignore。',
    '只在语义确实对应时选 map；无法对应但看起来是学生业务信息（如兴趣小组、宿舍、社团）时选 create（新建字段或科目）并把 confidence 降到 0.6 左右；只有明确的元信息或计算列（序号、学号、总分、平均分、排名、名次、考试、日期、考号、学校）才选 ignore。',
    '只输出一个 JSON 对象，格式：{"mappings":[{"from":"原表头","to":"目标名称","action":"map|create|ignore","confidence":0.9,"reason":"简短理由"}]}，不要输出其他文字。',
    '',
    '系统已存在的目标名称：' + targets.join('、')
  ].join('\n');

  const rawText = await callModel(systemPrompt, '待映射表头：' + JSON.stringify(pending), 0);
  const parsed = parseJsonObject(rawText);
  const byFrom = new Map();
  if (parsed && Array.isArray(parsed.mappings)) {
    for (const m of parsed.mappings) {
      const k = String(m && m.from || '').trim();
      if (k) byFrom.set(k, m);
    }
  }
  for (const h of pending) {
    const m = byFrom.get(h) || {};
    const action = ['map', 'create', 'ignore'].includes(m.action) ? m.action : 'create';
    const to = action === 'ignore' ? '' : String(m.to || '').trim();
    result.push({
      from: h, to, action,
      confidence: Number.isFinite(Number(m.confidence)) ? Number(m.confidence) : 0.5,
      reason: String(m.reason || '').slice(0, 120),
      from_memory: false
    });
  }
  return { mappings: result, used_model: true };
}

module.exports = { aiConfig, buildDataContext, askModel, suggestHeaderMapping };
