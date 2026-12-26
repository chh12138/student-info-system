// app.js —— 前端逻辑：元数据驱动（自定义档案字段 + 任意考试科目）
// 两个入口：学生档案（固定信息 + 自定义字段）与成绩查询（按考试、按科目），通过「详情」「历史成绩」互相跳转
// 所有数据操作都通过 fetch 调后端接口

const $ = id => document.getElementById(id);
// 前后端分开部署：index.html 里可通过 window.__API_BASE__ 指定后端地址；留空为同源。
// 本地若用独立静态服务器打开 web/（端口不是 3000），默认连本机 3000 端口的后端。
const API_BASE = (() => {
  const configured = String(window.__API_BASE__ || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);
  if (location.protocol === 'file:' || (isLocal && location.port && location.port !== '3000')) {
    return 'http://localhost:3000';
  }
  return '';
})();
const API = '/api/students';
// SheetJS 约 0.9 MB，改为首次导入/导出时按需加载，避免拖慢首屏（尤其带宽受限的云主机）
let xlsxPromise = null;
function ensureXlsx() {
  if (window.XLSX) return Promise.resolve();
  if (!xlsxPromise) {
    showLoading('正在加载 Excel 组件…', '首次使用需下载约 0.9 MB，请稍候');
    xlsxPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/xlsx.full.min.js';
      s.onload = () => resolve();
      s.onerror = () => {
        xlsxPromise = null;
        reject(new Error('Excel 组件加载失败，请检查网络后重试'));
      };
      document.head.appendChild(s);
    }).finally(() => hideLoading());
  }
  return xlsxPromise;
}
const BUILTIN_PROFILE_HEADS = ['届别', '座位号', '姓名', '性别', '年级班级', '家长姓名', '关系', '家长电话', '住址'];
const STUDENT_HEADERS = ['姓名', '性别', '年级', '班级', '座位号', '住址', '家长姓名', '关系', '家长电话', '备注'];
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
  ...Object.fromEntries(['student_no', 'name', 'cohort', 'gender', 'grade', 'class_name',
    'address', 'parent_name', 'relation', 'parent_phone', 'notes'].map(f => [f, f]))
};
const BUILTIN_LABELS = {
  cohort: '届别', seat_no: '座位号', student_no: '学号', name: '姓名', gender: '性别', grade: '年级',
  class_name: '班级', address: '住址', parent_name: '家长姓名', relation: '关系',
  parent_phone: '家长电话', notes: '备注'
};
// 前端表单只采集这些字段；student_no 由后端按「届别+班级+座位号」自动生成
const STUDENT_FIELDS = ['name', 'cohort', 'seat_no', 'gender', 'grade', 'class_name',
  'parent_name', 'relation', 'parent_phone', 'address', 'notes'];
const SCORE_RESERVED = new Set([
  '座位号', '座位', '座号', '学号', '学生学号', '姓名', '学生姓名', '年级', '班级', '届别', '届', '性别',
  '住址', '家庭住址', '家长姓名', '家长电话', '关系', '备注',
  '总分', '平均分', '总成绩', '平均成绩', '合计', '排名', '名次',
  '考试', '考试名称', '考试日期', '日期', '考号', '准考证号', '序号', '学校',
  ...STUDENT_FIELDS
]);
function normalizeHeader(h) { return String(h == null ? '' : h).trim().replace(/\s+/g, ''); }
function isIgnoredHeader(h) { return !h || /^__EMPTY/.test(h) || /^Unnamed:/i.test(h); }
function isNumericVal(v) {
  const s = String(v == null ? '' : v).trim();
  return s !== '' && Number.isFinite(Number(s));
}

let activeView = 'profile';
let currentExamId = '';
let exams = [];
let currentStudent = null;
let detailStudentId = null;
let sortState = { key: '', order: '' };
let importMode = 'student';
let importDraft = null;
let mappingCtx = null;
let pendingImport = [];
let pendingNewFields = [];
let pendingNewSubjects = [];
let pendingStudentsFromScore = [];
let classOptions = { currentCohort: '', latestCohort: '', cohorts: [], hasUnsetCohort: false, cohortCounts: {}, classes: [] };
let studentIndex = { rows: [], classes: [], currentCohort: '' };
let currentCohort = '';
let activeCohort = '';
let grouped = false;
// 从 /api/settings 拉取的元数据：字段、科目、年级选项
let settings = { fields: [], subjects: [], gradeOptions: [], builtinFields: [] };
let editingFieldId = null;
let editingSubjectId = null;

// 统一请求封装
async function request(url, options = {}) {
  const res = await fetch(API_BASE + url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const result = await res.json().catch(() => ({ ok: false }));
  if (res.status === 401 && !url.startsWith('/api/auth/')) {
    showLogin(false, '登录已失效，请重新登录');
  }
  if (!res.ok || !result.ok) throw new Error(result.error || '请求失败');
  return result;
}
function esc(v) {
  return v == null ? '' : String(v).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg, isError) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (isError ? ' error' : '');
  el.hidden = false;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.hidden = true; }, 2400);
}
// 全局加载遮罩：同一时间只显示一个提示，重复调用即更新文字
function showLoading(text, sub) {
  $('loadingText').textContent = text || '正在处理…';
  const subEl = $('loadingSub');
  if (sub) { subEl.textContent = sub; subEl.hidden = false; } else { subEl.hidden = true; }
  $('loadingMask').hidden = false;
}
function hideLoading() { $('loadingMask').hidden = true; }

// ============ 视图入口切换 ============

function switchView(view) {
  activeView = view;
  $('viewProfile').hidden = view !== 'profile';
  $('viewScores').hidden = view !== 'scores';
  $('tabProfile').classList.toggle('active', view === 'profile');
  $('tabScores').classList.toggle('active', view === 'scores');
  if (view === 'profile') loadProfileList();
  else loadScoreList();
}
function refreshCurrentView() {
  if (activeView === 'profile') loadProfileList();
  else loadScoreList();
}
$('tabProfile').addEventListener('click', () => switchView('profile'));
$('tabScores').addEventListener('click', () => switchView('scores'));

// ============ 元数据：动态表头、表单、统计卡片 ============

async function loadSettings() {
  const { data } = await request('/api/settings');
  settings = data;
  renderDynamicHeads();
  renderRankOptions();
  renderCustomFormFields();
  renderScoreFormFields();
  renderStats();
  renderSettingsLists();
}

function renderDynamicHeads() {
  const customHeads = settings.fields.map(f => `<th>${esc(f.label)}</th>`).join('');
  $('profileHead').innerHTML = BUILTIN_PROFILE_HEADS.map(h => `<th>${h}</th>`).join('') + customHeads + '<th>操作</th>';
  const subjectHeads = settings.subjects.map(s =>
    `<th class="sortable" data-sort="${esc(s.name)}">${esc(s.name)}</th>`).join('');
  $('scoreHead').innerHTML = '<th>座位号</th><th>姓名</th><th>年级班级</th>' + subjectHeads +
    '<th class="sortable" data-sort="total">总分</th><th class="sortable" data-sort="rank">排名</th><th>操作</th>';
  updateSortIndicators();
}

// 排名依据选项跟随科目设置动态生成
function renderRankOptions() {
  const sel = $('rankBySelect');
  const prev = sel.value;
  const options = ['<option value="">不排名</option>', '<option value="total">按总分</option>',
    ...settings.subjects.map(s => `<option value="${esc(s.name)}">按${esc(s.name)}</option>`)];
  sel.innerHTML = options.join('');
  const exists = [...sel.options].some(o => o.value === prev);
  sel.value = exists ? prev : '';
}

function fieldInputHtml(f, value) {
  const id = 'cf_' + f.key;
  const val = value == null ? '' : String(value);
  let control;
  if (f.type === 'select') {
    const opts = (f.options || []).map(o =>
      `<option value="${esc(o)}" ${val === o ? 'selected' : ''}>${esc(o)}</option>`).join('');
    control = `<select id="${id}"><option value="">请选择</option>${opts}</select>`;
  } else {
    const type = f.type === 'number' ? 'number' : (f.type === 'date' ? 'date' : 'text');
    const step = f.type === 'number' ? ' step="any"' : '';
    control = `<input id="${id}" type="${type}"${step} value="${esc(val)}">`;
  }
  return `<label>${esc(f.label)}${f.required ? ' *' : ''} ${control}</label>`;
}

function renderCustomFormFields() {
  const box = $('customFields');
  if (settings.fields.length === 0) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="custom-title">学校自定义字段</div>' +
    settings.fields.map(f => fieldInputHtml(f, '')).join('');
  $('gradeOptionsList').innerHTML = settings.gradeOptions.map(g => `<option value="${esc(g)}"></option>`).join('');
}

function renderScoreFormFields() {
  $('scoreFields').innerHTML = settings.subjects.length === 0
    ? '<p class="tip">还没有科目，请先到「字段与科目设置」添加科目。</p>'
    : settings.subjects.map(s =>
      `<label>${esc(s.name)} <input type="number" step="0.1" data-subject="${esc(s.name)}" value="0"></label>`).join('');
}

// 统计卡片随科目动态生成
function renderStats(data) {
  const cards = [
    ['参考人数', data ? `${data.scored_count}/${data.student_count}` : '—'],
    ...settings.subjects.map(s => [`${s.name}均分`, data ? (data.subject_avg[s.name] ?? '—') : '—']),
    ['平均总分', data ? (data.avg_total_avg ?? '—') : '—'],
    ['最高总分', data ? (data.max_total ?? '—') : '—']
  ];
  $('stats').innerHTML = cards.map(([label, val]) =>
    `<div class="stat-card"><span class="stat-label">${esc(label)}</span><strong>${esc(val)}</strong></div>`
  ).join('');
  $('stats').style.gridTemplateColumns = `repeat(${Math.min(cards.length, 8)}, 1fr)`;
}

// ============ 届别 / 班级联动筛选 ============

const FILTER_PREFIXES = ['profile', 'score'];

async function loadStudentIndex() {
  try {
    const res = await request('/api/student-index');
    studentIndex = { rows: res.data || [], classes: res.classes || [], currentCohort: res.currentCohort || '' };
  } catch (e) {
    studentIndex = { rows: [], classes: [], currentCohort: '' };
  }
}

async function loadOptions() {
  const { data } = await request('/api/classes');
  classOptions = data;
  currentCohort = data.currentCohort || data.latestCohort || '';
  if (!activeCohort) activeCohort = data.latestCohort || currentCohort;
  renderCohortSwitch();
  renderClassSelects();
  await loadStudentIndex();
}

function renderCohortSwitch() {
  const label = activeCohort === '__all__' ? '全部届别' : (activeCohort || currentCohort);
  $('cohortLabel').textContent = label;
  $('formCohortLabel').textContent = currentCohort;
  $('f_cohort').value = currentCohort;

  const allCohorts = classOptions.cohorts || [];
  const items = [];
  if (currentCohort) {
    items.push({ value: currentCohort, label: currentCohort, count: classOptions.cohortCounts[currentCohort] || 0, isCohort: true });
  }
  allCohorts.filter(c => c !== currentCohort)
    .forEach(c => items.push({ value: c, label: c, count: classOptions.cohortCounts[c] || 0, isCohort: true }));
  if (classOptions.hasUnsetCohort) {
    items.push({ value: '__none__', label: '未填届别', count: classOptions.cohortCounts[''] || 0, isCohort: false });
  }
  items.push({ value: '__all__', label: '全部届别', count: '', isCohort: false });

  $('cohortOptions').innerHTML = items.map(it => {
    const isDefault = it.isCohort && it.value === currentCohort;
    const defaultBtn = it.isCohort
      ? `<button type="button" class="cohort-default-btn ${isDefault ? 'is-current' : ''}" data-default="${esc(it.value)}" title="设为默认届别">${isDefault ? '默认' : '设为默认'}</button>`
      : '';
    return `<div class="cohort-row">
      <button type="button" class="cohort-option ${it.value === activeCohort ? 'active' : ''}" data-cohort="${esc(it.value)}">${esc(it.label)}<span>${it.count === '' ? '' : it.count + '人'}</span></button>
      ${defaultBtn}
    </div>`;
  }).join('');
  updateClearButton();
}

function updateClearButton() {
  const btn = $('clearCohortBtn');
  const canClear = !!activeCohort && activeCohort !== '__all__' && activeCohort !== '__none__';
  btn.disabled = !canClear;
  btn.title = canClear
    ? `清空 ${activeCohort} 的全部学生档案与成绩`
    : '请先在上方「切换届别」选择具体届别';
}

function toggleCohortPopover(show) {
  const pop = $('cohortPopover');
  pop.hidden = show === undefined ? !pop.hidden : !show;
  $('historyCohortBtn').setAttribute('aria-expanded', String(!pop.hidden));
}

$('historyCohortBtn').addEventListener('click', e => {
  e.stopPropagation();
  $('c_name').value = '';
  toggleCohortPopover();
});
$('cohortOptions').addEventListener('click', async e => {
  const defBtn = e.target.closest('button[data-default]');
  if (defBtn) {
    const name = defBtn.dataset.default;
    try {
      const res = await request('/api/cohorts', {
        method: 'POST', body: JSON.stringify({ name, setCurrent: true })
      });
      toggleCohortPopover(false);
      await loadOptions();
      currentCohort = res.currentCohort;
      activeCohort = res.currentCohort;
      FILTER_PREFIXES.forEach(p => { $(p + 'Class').value = ''; });
      renderCohortSwitch();
      renderClassSelects();
      refreshCurrentView();
      toast(`已将 ${name} 设为默认届别`);
    } catch (err) { toast(err.message, true); }
    return;
  }
  const btn = e.target.closest('button[data-cohort]');
  if (!btn) return;
  activeCohort = btn.dataset.cohort;
  toggleCohortPopover(false);
  renderCohortSwitch();
  FILTER_PREFIXES.forEach(p => { $(p + 'Class').value = ''; });
  renderClassSelects();
  refreshCurrentView();
});
document.addEventListener('click', e => {
  if (!e.target.closest('.cohort-switch')) toggleCohortPopover(false);
});

async function addCohort() {
  const name = $('c_name').value.trim();
  if (!name) { toast('请填写届别名称', true); return; }
  const setCurrent = $('c_setCurrent').checked;
  try {
    const res = await request('/api/cohorts', {
      method: 'POST', body: JSON.stringify({ name, setCurrent })
    });
    $('c_name').value = '';
    toggleCohortPopover(false);
    await loadOptions();
    if (setCurrent) {
      currentCohort = res.currentCohort;
      activeCohort = res.currentCohort;
      FILTER_PREFIXES.forEach(p => { $(p + 'Class').value = ''; });
      renderCohortSwitch();
      renderClassSelects();
    }
    refreshCurrentView();
    toast(`已新增届别：${name}${setCurrent ? '（已设为默认）' : ''}`);
  } catch (e) { toast(e.message, true); }
}
$('cohortSaveBtn').addEventListener('click', addCohort);
$('c_name').addEventListener('keydown', e => { if (e.key === 'Enter') addCohort(); });

// ============ 清空当前届别（先预览影响范围，再二次确认） ============
let clearTargetCohort = '';

$('clearCohortBtn').addEventListener('click', async () => {
  const cohort = activeCohort;
  if (!cohort || cohort === '__all__' || cohort === '__none__') {
    toast('请先切换到具体届别', true);
    return;
  }
  try {
    const { data } = await request('/api/cohorts/summary?cohort=' + encodeURIComponent(cohort));
    clearTargetCohort = cohort;
    $('clearTitle').textContent = `清空 ${cohort} 的数据`;
    $('clearDesc').innerHTML = data.students === 0
      ? `${esc(cohort)} 目前没有学生档案，无需清空。`
      : `即将永久删除 <strong>${esc(cohort)}</strong> 的 <strong>${data.students}</strong> 名学生档案，以及关联的 <strong>${data.scores}</strong> 条考试成绩。`;
    $('clearAck').checked = false;
    $('clearConfirmBtn').disabled = data.students === 0;
    $('clearModal').hidden = false;
  } catch (e) { toast(e.message, true); }
});
$('clearAck').addEventListener('change', () => {
  $('clearConfirmBtn').disabled = !$('clearAck').checked;
});
$('clearCancelBtn').addEventListener('click', () => { $('clearModal').hidden = true; });
$('clearConfirmBtn').addEventListener('click', async () => {
  const btn = $('clearConfirmBtn');
  btn.disabled = true;
  btn.textContent = '清空中…';
  try {
    const res = await request('/api/cohorts/clear', {
      method: 'DELETE', body: JSON.stringify({ cohort: clearTargetCohort })
    });
    $('clearModal').hidden = true;
    toast(`已清空 ${res.cohort}：${res.deleted_students} 名学生、${res.deleted_scores} 条成绩`);
    await loadOptions();
    refreshCurrentView();
  } catch (e) { toast(e.message, true); }
  finally { btn.textContent = '确认清空'; btn.disabled = !$('clearAck').checked; }
});

function renderClassSelects() {
  FILTER_PREFIXES.forEach(p => {
    const sel = $(p + 'Class');
    const prev = sel.value;
    let list = classOptions.classes;
    if (activeCohort === '__none__') list = list.filter(c => !c.cohort);
    else if (activeCohort && activeCohort !== '__all__') list = list.filter(c => c.cohort === activeCohort);
    const map = new Map();
    list.forEach(c => {
      const key = c.class_name || '__none__';
      if (!map.has(key)) {
        const label = c.class_name
          ? c.class_name + (c.grade ? `（${c.grade}）` : '')
          : '未填班级';
        map.set(key, { label, count: 0 });
      }
      map.get(key).count += c.count;
    });
    let html = '<option value="">全部班级</option>';
    map.forEach((v, k) => {
      const value = k === '__none__' ? '__none__' : k;
      html += `<option value="${esc(value)}">${esc(v.label)}（${v.count}人）</option>`;
    });
    sel.innerHTML = html;
    sel.value = prev && [...sel.options].some(o => o.value === prev) ? prev : '';
  });
}

function scopeParams(prefix) {
  const p = {};
  if (activeCohort && activeCohort !== '__all__') p.cohort = activeCohort;
  const className = $(prefix + 'Class').value;
  if (className) p.class_name = className;
  return p;
}
function scopeQuery(prefix) {
  return Object.entries(scopeParams(prefix))
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
}
FILTER_PREFIXES.forEach(p => {
  $(p + 'Class').addEventListener('change', () => {
    if (p === 'profile') loadProfileList();
    else loadScoreList();
  });
});
$('groupBtn').addEventListener('click', () => {
  grouped = !grouped;
  $('groupBtn').classList.toggle('active', grouped);
  $('groupBtn').textContent = grouped ? '平铺显示' : '按届班分组';
  loadProfileList();
});

// ============ 考试场次 ============

async function loadExams() {
  const { data } = await request('/api/exams');
  exams = data;
  const sel = $('examSelect');
  sel.innerHTML = '';
  if (data.length === 0) {
    sel.innerHTML = '<option value="">暂无考试，请点「新建考试」</option>';
    $('examHint').textContent = '';
    return;
  }
  data.forEach(e => {
    const opt = document.createElement('option');
    opt.value = e.id;
    opt.textContent = e.name + (e.exam_date ? '（' + e.exam_date + '）' : '');
    sel.appendChild(opt);
  });
  if (!currentExamId || !data.find(e => String(e.id) === String(currentExamId))) {
    currentExamId = data[0].id;
  }
  sel.value = String(currentExamId);
  const cur = data.find(e => String(e.id) === String(currentExamId));
  $('examHint').textContent = cur ? `共 ${data.length} 场考试` : '';
}
$('examSelect').addEventListener('change', e => {
  currentExamId = e.target.value;
  loadScoreList();
});
$('newExamBtn').addEventListener('click', () => { $('examModal').hidden = false; });
$('examCancelBtn').addEventListener('click', () => { $('examModal').hidden = true; });
$('examSaveBtn').addEventListener('click', async () => {
  const name = $('e_name').value.trim();
  if (!name) { toast('请填考试名称', true); return; }
  try {
    const { data } = await request('/api/exams', {
      method: 'POST', body: JSON.stringify({ name, exam_date: $('e_date').value || null })
    });
    $('examModal').hidden = true;
    $('e_name').value = ''; $('e_date').value = '';
    currentExamId = data.id;
    await loadExams();
    loadScoreList();
    toast('考试已创建');
  } catch (e) { toast(e.message, true); }
});

// ============ 入口一：学生档案（固定信息 + 自定义字段） ============

function profileRow(s) {
  const tr = document.createElement('tr');
  const builtin = [
    esc(s.cohort) || '—', esc(s.seat_no) || '—', esc(s.name), esc(s.gender),
    `${esc(s.grade)} ${esc(s.class_name)}`, esc(s.parent_name), esc(s.relation),
    esc(s.parent_phone), esc(s.address)
  ].map(v => `<td>${v}</td>`).join('');
  const custom = settings.fields.map(f => `<td>${esc(s[f.key]) || '—'}</td>`).join('');
  tr.innerHTML = builtin + custom + `
    <td class="ops">
      <button class="detail" onclick="showDetail(${s.id})">详情</button>
      <button class="hist" onclick="showHistory(${s.id})">历史成绩</button>
      <button onclick="editStudent(${s.id})">编辑</button>
      <button class="danger" onclick="deleteStudent(${s.id})">删除</button>
    </td>`;
  return tr;
}

async function loadProfileList() {
  const params = [];
  const scope = scopeQuery('profile');
  if (scope) params.push(scope);
  const search = $('profileSearch').value.trim();
  if (search) params.push(`search=${encodeURIComponent(search)}`);
  const query = params.length ? '?' + params.join('&') : '';
  const { data } = await request(API + query);
  const tbody = $('profileList');
  tbody.innerHTML = '';
  $('profileEmpty').hidden = data.length > 0;
  if (!grouped) {
    data.forEach(s => tbody.appendChild(profileRow(s)));
    return;
  }
  const groups = new Map();
  data.forEach(s => {
    const key = (s.cohort || '未填届别') + ' · ' + (s.class_name || '未填班级');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  });
  const colspan = BUILTIN_PROFILE_HEADS.length + settings.fields.length + 1;
  [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN')).forEach(([key, rows]) => {
    const head = document.createElement('tr');
    head.className = 'group-head';
    head.innerHTML = `<td colspan="${colspan}">${esc(key)}（${rows.length}人）</td>`;
    tbody.appendChild(head);
    rows.forEach(s => tbody.appendChild(profileRow(s)));
  });
}
$('profileSearchBtn').addEventListener('click', () => loadProfileList());
$('profileSearch').addEventListener('keydown', e => { if (e.key === 'Enter') loadProfileList(); });

// ============ 入口二：成绩查询（当前考试，科目动态） ============

async function loadScoreList() {
  const params = [];
  if (currentExamId) params.push(`examId=${encodeURIComponent(currentExamId)}`);
  const scope = scopeQuery('score');
  if (scope) params.push(scope);
  const search = $('scoreSearch').value.trim();
  if (search) params.push(`search=${encodeURIComponent(search)}`);
  if (sortState.key) {
    params.push(`sort=${encodeURIComponent(sortState.key)}`, `order=${sortState.order}`);
  }
  const rankBy = $('rankBySelect').value;
  if (rankBy) {
    params.push(`rankBy=${encodeURIComponent(rankBy)}`, `rankScope=${encodeURIComponent($('rankScopeSelect').value)}`);
  }
  const query = params.length ? '?' + params.join('&') : '';
  const { data } = await request(API + query);
  const tbody = $('list');
  tbody.innerHTML = '';
  $('empty').hidden = data.length > 0;
  data.forEach(s => {
    const hasScore = Object.keys(s.subject_scores || {}).length > 0;
    const subjectCells = settings.subjects.map(sub =>
      `<td class="num">${s.subject_scores[sub.name] ?? '—'}</td>`).join('');
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${esc(s.seat_no) || '—'}</td><td>${esc(s.name)}</td>
      <td>${esc(s.grade)} ${esc(s.class_name)}</td>` + subjectCells + `
      <td class="num total">${hasScore ? s.total : '—'}</td>
      <td class="num rank">${s.rank != null ? s.rank : '—'}</td>
      <td class="ops">
        <button class="detail" onclick="showDetail(${s.id})">详情</button>
        <button onclick="openScore(${s.id})">成绩</button>
        <button class="hist" onclick="showHistory(${s.id})">历史</button>
      </td>`;
    tbody.appendChild(tr);
  });
  updateSortIndicators();
  loadStats();
}

$('rankBySelect').addEventListener('change', () => {
  if ($('rankBySelect').value) sortState = { key: 'rank', order: 'asc' };
  else if (sortState.key === 'rank') sortState = { key: '', order: '' };
  loadScoreList();
});
$('rankScopeSelect').addEventListener('change', () => loadScoreList());

// 事件委托：表头是动态生成的，只需绑定一次
$('scoreHead').addEventListener('click', e => {
  const th = e.target.closest('th.sortable');
  if (!th) return;
  const key = th.dataset.sort;
  if (sortState.key === key) sortState.order = sortState.order === 'desc' ? 'asc' : 'desc';
  else { sortState.key = key; sortState.order = 'desc'; }
  loadScoreList();
});
function updateSortIndicators() {
  document.querySelectorAll('#scoreHead th.sortable').forEach(th => {
    th.classList.remove('asc', 'desc');
    if (th.dataset.sort === sortState.key) th.classList.add(sortState.order);
  });
}

async function loadStats() {
  const params = [];
  if (currentExamId) params.push(`examId=${encodeURIComponent(currentExamId)}`);
  const scope = scopeQuery('score');
  if (scope) params.push(scope);
  const query = params.length ? '?' + params.join('&') : '';
  const { data } = await request('/api/stats' + query);
  renderStats(data);
}
$('scoreSearchBtn').addEventListener('click', () => loadScoreList());
$('scoreSearch').addEventListener('keydown', e => { if (e.key === 'Enter') loadScoreList(); });

// ============ 学生详情弹窗 ============

window.showDetail = async function (studentId) {
  try {
    const { data: s } = await request(API + '/' + studentId);
    detailStudentId = studentId;
    $('detailTitle').textContent = `学生详情 · ${s.name}`;
    const fields = [
      ['届别', s.cohort], ['座位号', s.seat_no], ['姓名', s.name], ['性别', s.gender],
      ['年级', s.grade], ['班级', s.class_name],
      ['家长姓名', s.parent_name], ['关系', s.relation], ['家长电话', s.parent_phone],
      ['住址', s.address],
      ...settings.fields.map(f => [f.label, s[f.key]]),
      ['备注', s.notes], ['创建时间', s.created_at], ['更新时间', s.updated_at]
    ];
    $('detailInfo').innerHTML = fields.map(([k, v]) =>
      `<div class="detail-item"><span class="k">${esc(k)}</span><span class="v">${esc(v) || '—'}</span></div>`
    ).join('');
    $('detailModal').hidden = false;
  } catch (e) { toast(e.message, true); }
};
$('detailCloseBtn').addEventListener('click', () => { $('detailModal').hidden = true; });
$('detailHistoryBtn').addEventListener('click', () => {
  $('detailModal').hidden = true;
  showHistory(detailStudentId);
});
$('detailEditBtn').addEventListener('click', () => {
  $('detailModal').hidden = true;
  editStudent(detailStudentId);
});

// ============ 学生增删改（含自定义字段） ============

function openModal(student) {
  $('modalTitle').textContent = student ? '编辑学生' : '新增学生';
  STUDENT_FIELDS.forEach(f => { $('f_' + f).value = student && student[f] != null ? student[f] : ''; });
  const coh = student ? (student.cohort || currentCohort) : currentCohort;
  $('f_cohort').value = coh;
  $('formCohortLabel').textContent = coh;
  $('f_id').value = student ? student.id : '';
  settings.fields.forEach(f => {
    const el = $('cf_' + f.key);
    if (el) el.value = student && student[f.key] != null ? student[f.key] : '';
  });
  $('modal').hidden = false;
}
function closeModal() { $('modal').hidden = true; }
async function editStudent(id) {
  const { data } = await request(API + '/' + id);
  openModal(data);
}
async function deleteStudent(id) {
  if (!confirm('确定删除这个学生吗？其所有考试成绩也会一并删除。')) return;
  try {
    await request(API + '/' + id, { method: 'DELETE' });
    toast('已删除');
    await loadOptions();
    refreshCurrentView();
  } catch (e) { toast(e.message, true); }
}
$('form').addEventListener('submit', async e => {
  e.preventDefault();
  const body = {};
  STUDENT_FIELDS.forEach(f => { body[f] = $('f_' + f).value; });
  settings.fields.forEach(f => {
    const el = $('cf_' + f.key);
    if (el) body[f.key] = el.value;
  });
  const id = $('f_id').value;
  try {
    if (id) await request(API + '/' + id, { method: 'PUT', body: JSON.stringify(body) });
    else await request(API, { method: 'POST', body: JSON.stringify(body) });
    closeModal();
    toast(id ? '已更新' : '已新增');
    await loadOptions();
    refreshCurrentView();
  } catch (err) { toast(err.message, true); }
});
$('addBtn').addEventListener('click', () => openModal(null));
$('cancelBtn').addEventListener('click', closeModal);

// ============ 成绩录入（动态科目） ============

window.openScore = async function (studentId) {
  if (!currentExamId) { toast('请先创建并选择一场考试', true); return; }
  if (settings.subjects.length === 0) { toast('请先到「字段与科目设置」添加科目', true); return; }
  try {
    const [{ data: s }, { data: list }] = await Promise.all([
      request(API + '/' + studentId),
      request(API + '?examId=' + encodeURIComponent(currentExamId))
    ]);
    currentStudent = { id: studentId, name: s.name };
    const exam = exams.find(e => String(e.id) === String(currentExamId));
    $('scoreModalTitle').textContent = `录入成绩 · ${s.name}`;
    $('scoreHint').textContent = `考试：${exam ? exam.name : ''}`;
    const row = list.find(x => x.id === studentId);
    settings.subjects.forEach(sub => {
      const el = document.querySelector(`#scoreFields input[data-subject="${CSS.escape(sub.name)}"]`);
      if (el) el.value = (row && row.subject_scores && row.subject_scores[sub.name] != null)
        ? row.subject_scores[sub.name] : 0;
    });
    $('scoreModal').hidden = false;
  } catch (e) { toast(e.message, true); }
};

$('scoreCancelBtn').addEventListener('click', () => { $('scoreModal').hidden = true; });
$('scoreSaveBtn').addEventListener('click', async () => {
  const subject_scores = {};
  document.querySelectorAll('#scoreFields input[data-subject]').forEach(el => {
    subject_scores[el.dataset.subject] = el.value;
  });
  try {
    await request('/api/scores', {
      method: 'POST',
      body: JSON.stringify({ student_id: currentStudent.id, exam_id: currentExamId, subject_scores })
    });
    $('scoreModal').hidden = true;
    toast('成绩已保存');
    loadScoreList();
  } catch (e) { toast(e.message, true); }
});

// 考试历史（动态科目列）
window.showHistory = async function (studentId) {
  try {
    const [{ data: s }, { data }] = await Promise.all([
      request(API + '/' + studentId),
      request('/api/scores/' + studentId)
    ]);
    $('historyTitle').textContent = `考试历史 · ${s.name}`;
    const subs = settings.subjects.map(x => x.name);
    $('historyHead').innerHTML = '<tr><th>考试</th><th>日期</th>' +
      subs.map(n => `<th>${esc(n)}</th>`).join('') + '<th>总分</th></tr>';
    const tbody = $('historyList');
    tbody.innerHTML = '';
    if (data.length === 0) {
      tbody.innerHTML = `<tr><td colspan="${subs.length + 3}" style="text-align:center;color:#9ca3af">暂无考试成绩</td></tr>`;
    } else {
      data.forEach(r => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${esc(r.exam_name)}</td><td>${esc(r.exam_date)}</td>` +
          subs.map(n => `<td>${r.subject_scores[n] ?? '—'}</td>`).join('') +
          `<td class="total">${r.total ?? '—'}</td>`;
        tbody.appendChild(tr);
      });
    }
    $('historyModal').hidden = false;
  } catch (e) { toast(e.message, true); }
};
$('historyCloseBtn').addEventListener('click', () => { $('historyModal').hidden = true; });

// ============ Excel：学生档案导入导出（动态列） ============

const STUDENT_EXPORT_COLS = STUDENT_HEADERS.map(cn => [cn, BUILTIN_HEADER_MAP[cn]]);
function studentExportHeaders() {
  return [...STUDENT_HEADERS, ...settings.fields.map(f => f.label)];
}
$('templateBtn').addEventListener('click', async () => {
  try { await ensureXlsx(); } catch (e) { toast(e.message, true); return; }
  const heads = studentExportHeaders();
  const sheet = XLSX.utils.aoa_to_sheet([heads]);
  sheet['!cols'] = heads.map(h => ({ wch: Math.max(h.length * 2 + 2, 10) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, '学生');
  XLSX.writeFile(wb, '学生信息模板.xlsx');
  toast('模板已下载（含当前自定义字段）');
});

$('exportProfileBtn').addEventListener('click', async () => {
  const params = [];
  const scope = scopeQuery('profile');
  if (scope) params.push(scope);
  const search = $('profileSearch').value.trim();
  if (search) params.push(`search=${encodeURIComponent(search)}`);
  const query = params.length ? '?' + params.join('&') : '';
  try {
    await ensureXlsx();
    const { data } = await request(API + query);
    if (data.length === 0) { toast('没有数据可导出', true); return; }
    const heads = studentExportHeaders();
    const rows = data.map(s => {
      const o = {};
      STUDENT_EXPORT_COLS.forEach(([cn, f]) => { o[cn] = s[f] ?? ''; });
      settings.fields.forEach(f => { o[f.label] = s[f.key] ?? ''; });
      return o;
    });
    const sheet = XLSX.utils.json_to_sheet(rows, { header: heads });
    sheet['!cols'] = heads.map(h => ({ wch: Math.max(h.length * 2 + 2, 10) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, '学生档案');
    XLSX.writeFile(wb, `学生档案_${new Date().toISOString().slice(0, 10)}.xlsx`);
    toast(`已导出 ${data.length} 条档案`);
  } catch (e) { toast('导出失败：' + e.message, true); }
});

$('importBtn').addEventListener('click', () => { importMode = 'student'; $('fileInput').click(); });
$('fileInput').addEventListener('change', handleFile);
function handleFile(e) {
  const file = e.target.files[0];
  if (!file) return;
  showLoading('正在读取表格…', file.name);
  const reader = new FileReader();
  reader.onload = async evt => {
    try {
      showLoading('正在解析表格内容…', file.name);
      await ensureXlsx();
      const wb = XLSX.read(new Uint8Array(evt.target.result), { type: 'array' });
      // raw:false 让日期/长学号按单元格显示文本读取，避免被转成数字序列号或科学计数法
      const raw = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '', raw: false });
      if (raw.length === 0) { toast('表格没有数据行', true); return; }
      await prepareImport(raw, importMode);
    } catch (err) { toast('解析失败：' + err.message, true); }
    finally { hideLoading(); e.target.value = ''; }
  };
  reader.onerror = () => {
    hideLoading();
    toast('文件读取失败，请重试或检查文件是否损坏', true);
    e.target.value = '';
  };
  reader.readAsArrayBuffer(file);
}

// ============ 导入表头智能映射（AI 只给建议，用户确认后改写表头） ============
function applyHeaderMapping(raw, mappings) {
  const map = new Map();
  for (const m of mappings) {
    if (!m || !m.from) continue;
    if (m.action === 'ignore') map.set(normalizeHeader(m.from), '__IGNORE__');
    else if (m.to) map.set(normalizeHeader(m.from), normalizeHeader(m.to));
  }
  if (!map.size) return raw;
  return raw.map(row => {
    const out = {};
    Object.entries(row).forEach(([k, v]) => {
      const target = map.get(normalizeHeader(k)) || normalizeHeader(k);
      if (target === '__IGNORE__') return;
      out[target] = v;
    });
    return out;
  });
}

function showMappingModal(raw, mode, mappings, targets) {
  mappingCtx = { raw, mode, mappings, targets };
  $('mappingSummary').textContent = `系统识别出 ${mappings.length} 列表头，建议如下（标黄的低置信度项请重点核对；应用后仍会进入导入预览）`;
  $('mappingList').innerHTML = mappings.map((m, i) => {
    const action = ['map', 'create', 'ignore'].includes(m.action) ? m.action : 'create';
    const low = !m.from_memory && Number(m.confidence) < 0.85;
    const pct = m.from_memory ? '已保存映射' : `${Math.round(Number(m.confidence || 0) * 100)}%`;
    return `<tr class="mapping-row ${low ? 'mapping-low' : ''}" data-mi="${i}">
      <td>${esc(m.from)}</td>
      <td><input type="text" class="map-target" value="${esc(m.to || '')}" ${action === 'ignore' ? 'disabled' : ''} placeholder="目标名称"></td>
      <td><select class="map-action">
        <option value="map" ${action === 'map' ? 'selected' : ''}>映射到已有</option>
        <option value="create" ${action === 'create' ? 'selected' : ''}>${mode === 'score' ? '新建科目' : '新建字段'}</option>
        <option value="ignore" ${action === 'ignore' ? 'selected' : ''}>忽略此列</option>
      </select></td>
      <td class="map-reason">${esc(pct)}${m.reason ? ' · ' + esc(m.reason) : ''}</td>
    </tr>`;
  }).join('');
  $('mappingModal').hidden = false;
}

async function prepareImport(raw, mode) {
  try {
    showLoading('正在校验学生档案…');
    await loadStudentIndex();   // 预览前先拿最新学生档案，提前发现匹配不到的问题
    const status = await request('/api/ai/status');
    if (!status.data || !status.data.configured) { setupImport(mode, raw); $('importModal').hidden = false; return; }
    const headers = [...new Set(Object.keys(raw[0] || {}).map(normalizeHeader).filter(h => !isIgnoredHeader(h)))];
    showLoading('正在用 AI 识别表头…', '正在比对列名与系统字段，通常需要几秒');
    const res = await request('/api/ai/map-headers', {
      method: 'POST', body: JSON.stringify({ headers, mode })
    });
    const { mappings = [], targets = [], used_model: usedModel = false } = res.data || {};
    const hasChange = mappings.some(m => m.action === 'ignore' || (m.action === 'map' && m.to && m.to !== m.from));
    if (!hasChange) { setupImport(mode, raw); $('importModal').hidden = false; return; }
    if (!usedModel) {
      // 全部命中已保存的映射记忆：直接套用，不打扰用户
      setupImport(mode, applyHeaderMapping(raw, mappings));
      importDraft.mappingNote = `已套用 ${mappings.length} 条已保存的列映射`;
      renderImportPreview();
      $('importModal').hidden = false;
      return;
    }
    showMappingModal(raw, mode, mappings, targets);
  } catch (err) {
    // 映射服务异常不阻断原导入流程
    setupImport(mode, raw);
    $('importModal').hidden = false;
  } finally {
    hideLoading();
  }
}

$('mappingList').addEventListener('change', e => {
  if (!e.target.classList.contains('map-action')) return;
  const input = e.target.closest('.mapping-row') && e.target.closest('.mapping-row').querySelector('.map-target');
  if (input) input.disabled = e.target.value === 'ignore';
});
$('mappingSkipBtn').addEventListener('click', () => {
  $('mappingModal').hidden = true;
  setupImport(mappingCtx.mode, mappingCtx.raw);
  $('importModal').hidden = false;
});
$('mappingApplyBtn').addEventListener('click', async () => {
  if (!mappingCtx) return;
  const mappings = [...document.querySelectorAll('#mappingList .mapping-row')].map(tr => ({
    from: mappingCtx.mappings[Number(tr.dataset.mi)].from,
    action: tr.querySelector('.map-action').value,
    to: tr.querySelector('.map-target').value.trim()
  }));
  try {
    await request('/api/ai/map-headers/save', {
      method: 'POST', body: JSON.stringify({ mode: mappingCtx.mode, mappings })
    });
  } catch {}
  $('mappingModal').hidden = true;
  setupImport(mappingCtx.mode, applyHeaderMapping(mappingCtx.raw, mappings));
  $('importModal').hidden = false;
});

// ============ Excel：表头识别与「自动创建字段/科目」 ============

// 类型推断保持保守：默认文本，只有表头像日期且值都像日期时才推断为日期
function inferFieldType(label, values) {
  const nonEmpty = values.map(v => String(v == null ? '' : v).trim()).filter(Boolean);
  if (nonEmpty.length && /日期|出生|时间/.test(label) &&
      nonEmpty.every(v => /^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/.test(v))) return 'date';
  return 'text';
}

function setupImport(mode, raw) {
  const uniqueHeaders = [];
  const seen = new Set();
  Object.keys(raw[0] || {}).map(normalizeHeader).forEach(h => {
    if (!isIgnoredHeader(h) && !seen.has(h)) { seen.add(h); uniqueHeaders.push(h); }
  });
  const valuesOf = h => raw.map(r => {
    const found = Object.entries(r).find(([k]) => normalizeHeader(k) === h);
    return found ? found[1] : '';
  });
  const candidates = [];
  const matched = [];
  const ignored = [];
  if (mode === 'student') {
    const customLabels = new Set(settings.fields.map(f => f.label));
    const customKeys = new Set(settings.fields.map(f => f.key));
    uniqueHeaders.forEach(h => {
      const builtin = BUILTIN_HEADER_MAP[h];
      if (builtin === 'student_no') { ignored.push(`${h}（学号由系统自动生成，已忽略）`); return; }
      if (builtin) { matched.push(`${h} → ${BUILTIN_LABELS[builtin]}`); return; }
      if (customLabels.has(h) || customKeys.has(h)) { matched.push(`${h}（已有字段）`); return; }
      const vals = valuesOf(h);
      candidates.push({
        original: h, label: h, type: inferFieldType(h, vals), checked: true, options: '',
        sample: vals.map(v => String(v == null ? '' : v).trim()).filter(Boolean).slice(0, 3).join('、')
      });
    });
  } else {
    const subjectNames = new Set(settings.subjects.map(s => s.name));
    uniqueHeaders.forEach(h => {
      if (BUILTIN_HEADER_MAP[h] === 'student_no' || h === 'student_no') {
        ignored.push(`${h}（学号由系统生成，已忽略）`); return;
      }
      if (BUILTIN_HEADER_MAP[h] === 'seat_no' || ['届别', '班级', '座位号'].includes(h)) {
        matched.push(`${h}（学生定位列）`); return;
      }
      if (SCORE_RESERVED.has(h)) { ignored.push(`${h}（保留列）`); return; }
      if (subjectNames.has(h)) { matched.push(`${h}（已有科目）`); return; }
      const vals = valuesOf(h).map(v => String(v == null ? '' : v).trim()).filter(Boolean);
      if (vals.length > 0 && vals.filter(isNumericVal).length / vals.length >= 0.5) {
        candidates.push({ original: h, label: h, checked: true, sample: vals.slice(0, 3).join('、') });
      } else {
        ignored.push(`${h}（非数值列，已忽略）`);
      }
    });
  }
  importDraft = { mode, raw, candidates, matched, ignored, mappingNote: '' };
  renderAutoCreateList();
  renderImportPreview();
}

function renderAutoCreateList() {
  const box = $('autoCreateBox');
  if (!importDraft || importDraft.candidates.length === 0) { box.hidden = true; return; }
  box.hidden = false;
  const isStudent = importDraft.mode === 'student';
  $('autoCreateTitle').textContent = isStudent
    ? '检测到表格里有尚未定义的列，可勾选后自动创建为档案字段'
    : '检测到表格里有尚未定义的数值列，可勾选后自动创建为考试科目';
  $('autoCreateHint').textContent = isStudent
    ? '默认按文本导入，可改类型；取消勾选则不创建、不导入该列'
    : '取消勾选则不创建、不导入该科；总分/姓名等保留列不会误建';
  $('autoCreateList').innerHTML = importDraft.candidates.map((c, i) => `
    <div class="auto-create-row" data-ci="${i}">
      <label class="check-row" style="margin:0"><input type="checkbox" class="ac-check" ${c.checked ? 'checked' : ''}></label>
      <input type="text" class="ac-name" value="${esc(c.label)}" title="可修改要创建的名称">
      ${isStudent ? `
        <select class="ac-type">
          <option value="text" ${c.type === 'text' ? 'selected' : ''}>文本</option>
          <option value="number" ${c.type === 'number' ? 'selected' : ''}>数字</option>
          <option value="date" ${c.type === 'date' ? 'selected' : ''}>日期</option>
          <option value="select" ${c.type === 'select' ? 'selected' : ''}>下拉选项</option>
        </select>
        <input type="text" class="ac-options" placeholder="下拉选项，逗号分隔" value="${esc(c.options || '')}" hidden>
      ` : ''}
      <span class="ac-sample" title="示例值：${esc(c.sample)}">示例：${esc(c.sample || '（空）')}</span>
    </div>`).join('');
}

$('autoCreateList').addEventListener('change', e => {
  if (!importDraft) return;
  const row = e.target.closest('.auto-create-row');
  if (!row) return;
  const c = importDraft.candidates[Number(row.dataset.ci)];
  if (e.target.classList.contains('ac-check')) c.checked = e.target.checked;
  else if (e.target.classList.contains('ac-type')) {
    c.type = e.target.value;
    const opt = row.querySelector('.ac-options');
    if (opt) opt.hidden = c.type !== 'select';
  } else if (e.target.classList.contains('ac-options')) c.options = e.target.value;
  renderImportPreview();
});
$('autoCreateList').addEventListener('input', e => {
  if (!importDraft) return;
  const row = e.target.closest('.auto-create-row');
  if (!row) return;
  const c = importDraft.candidates[Number(row.dataset.ci)];
  if (e.target.classList.contains('ac-name')) c.label = normalizeHeader(e.target.value);
  else if (e.target.classList.contains('ac-options')) c.options = e.target.value;
  renderImportPreview();
});

// ===== 导入前校验：把「为什么不行、怎么改」提前告诉用户 =====
function lookupStudent(cohort, cls, seat, legacyNo) {
  if (legacyNo) {
    const hit = studentIndex.rows.find(s => s.student_no === legacyNo);
    if (hit) return hit;
  }
  if (!cls || !seat) return null;
  return studentIndex.rows.find(s =>
    s.cohort === cohort && s.class_name === cls && s.seat_no === seat) || null;
}
function showImportAlert(title, text, showGoStudents, quickCount = 0) {
  $('importAlertTitle').textContent = title;
  $('importAlertText').textContent = text;
  $('goImportStudentsBtn').hidden = !showGoStudents;
  $('useScoreStudentsBtn').hidden = quickCount <= 0;
  if (quickCount > 0) $('useScoreStudentsBtn').textContent = `用这份表格导入学生档案（${quickCount} 人）`;
  $('importAlert').hidden = false;
}
// 从成绩表原始行里提取「姓名、届别、班级、座位号」，只保留尚未建档的学生
function extractStudentsFromScore(raw) {
  const out = [];
  const seen = new Set();
  (raw || []).forEach(r => {
    const o = {};
    Object.entries(r || {}).forEach(([k, v]) => { o[normalizeHeader(k)] = String(v == null ? '' : v).trim(); });
    const name = o['姓名'] || o['学生姓名'] || '';
    const cls = o['班级'] || o['所在班级'] || '';
    const seat = o['座位号'] || o['座位'] || o['座号'] || '';
    const coh = o['届别'] || o['届'] || currentCohort;
    if (!name || !cls || !seat) return;
    if (lookupStudent(coh, cls, seat, '')) return;   // 已有档案跳过，避免座位号冲突
    const key = `${coh}|${cls}|${seat}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ '姓名': name, '届别': coh, '班级': cls, '座位号': seat });
  });
  return out;
}
function buildScoreAlert(unmatched, matchedCount, total) {
  if (unmatched.length === 0) { $('importAlert').hidden = true; return; }
  const sample = unmatched.slice(0, 3)
    .map(u => `${u.coh} / ${u.cls || '未填班级'} / 座位号 ${u.seat || '空'}`).join('；');
  const parts = [`${unmatched.length}/${total} 行匹配不到学生档案（如：${sample}），这些行导入后会被跳过。`];
  const extracted = extractStudentsFromScore(importDraft && importDraft.raw);
  if (studentIndex.rows.length === 0) {
    parts.push(`当前系统还没有任何学生档案：请先导入含「姓名、班级、座位号」的学生表（届别留空自动填 ${currentCohort}），再回来录成绩。`);
  } else {
    const classList = studentIndex.classes.map(c => `${c.cohort || '未填届别'}/${c.class_name || '未填班级'}`).join('、');
    parts.push(`库中已有 ${studentIndex.rows.length} 名学生，届别/班级：${classList || '（未填班级）'}。`);
    parts.push(`请核对：①表格是否漏了「届别」列（不填默认按 ${currentCohort} 匹配）；②班级写法必须与档案一字不差（如档案是「802」就不要写「802班」）；③座位号是否补零不一致（「35」与「035」算不同）；④该班学生若尚未录入，请先导入学生档案。`);
  }
  if (extracted.length > 0) {
    parts.push(`也可以直接点下方按钮，用这份表格里尚未建档的 ${extracted.length} 名学生信息（姓名/届别/班级/座位号）快速建档，再回来导入成绩。`);
  }
  showImportAlert(
    `${unmatched.length} 行无法匹配学生，请先修改`,
    parts.join(' '),
    studentIndex.rows.length === 0 && extracted.length === 0,
    extracted.length
  );
}
function buildStudentAlert(issues, total) {
  if (issues.length === 0) { $('importAlert').hidden = true; return; }
  const sample = issues.slice(0, 3).map(r => `第 ${r.line} 行：${r.error}`).join('；');
  showImportAlert(
    `${issues.length}/${total} 行学生档案有问题`,
    `${sample}。建议：按下方状态列补填姓名/班级，或修改同届同班重复的座位号；届别留空自动填 ${currentCohort}，座位号留空自动递增。`,
    false
  );
}

function renderImportPreview() {
  if (!importDraft) return;
  $('importAlert').hidden = true;
  const { mode, raw, candidates, matched, ignored } = importDraft;
  const active = candidates.filter(c => c.checked);
  // 校验新建名称不能与内置/已有/其他新建列重名，重名时禁用确认按钮
  const taken = new Set();
  if (mode === 'student') {
    Object.keys(BUILTIN_HEADER_MAP).forEach(h => taken.add(h));
    settings.fields.forEach(f => { taken.add(f.label); taken.add(f.key); });
  } else {
    SCORE_RESERVED.forEach(h => taken.add(h));
    settings.subjects.forEach(s => taken.add(s.name));
  }
  const nameCount = new Map();
  active.forEach(c => nameCount.set(c.label, (nameCount.get(c.label) || 0) + 1));
  document.querySelectorAll('#autoCreateList .auto-create-row').forEach((row, i) => {
    const c = importDraft.candidates[i];
    const bad = c.checked && (!c.label || taken.has(c.label) || (nameCount.get(c.label) || 0) > 1);
    row.classList.toggle('invalid', bad);
  });
  $('importConfirmBtn').disabled = [...nameCount.entries()].some(([label, n]) =>
    n > 1 || !label || taken.has(label));
  const renameOf = Object.fromEntries(active.map(c => [c.original, c.label]));
  const rows = raw.map(r => {
    const o = {};
    Object.entries(r).forEach(([k, v]) => {
      o[normalizeHeader(k)] = String(v == null ? '' : v).trim();
    });
    return o;
  });
  const tbody = $('previewList');
  tbody.innerHTML = '';
  const pending = [];

  if (mode === 'student') {
    const customHeads = [...settings.fields.map(f => f.label), ...active.map(c => c.label)];
    $('importTitle').textContent = '导入学生信息预览';
    $('previewHead').innerHTML = '<th>行</th><th>届别</th><th>班级</th><th>座位号</th><th>姓名</th><th>年级</th>' +
      customHeads.map(h => `<th>${esc(h)}</th>`).join('') + '<th>状态</th>';
    let valid = 0;
    const existingSeats = new Set(studentIndex.rows.map(s => `${s.cohort}|${s.class_name}|${s.seat_no}`));
    const fileSeats = new Set();
    const issues = [];
    rows.forEach((r, i) => {
      const o = {};
      Object.entries(r).forEach(([h, v]) => {
        const target = renameOf[h] || h;
        const key = BUILTIN_HEADER_MAP[target];
        if (key && key !== 'student_no' && BUILTIN_LABELS[key]) o[BUILTIN_LABELS[key]] = v;
        else if (customHeads.includes(target)) o[target] = v;
      });
      const coh = o['届别'] || currentCohort;
      const seat = String(o['座位号'] || '').trim();
      let reason = '';
      if (!o['姓名']) reason = '缺姓名';
      else if (!o['班级']) reason = '缺班级';
      else if (seat) {
        const k = `${coh}|${o['班级']}|${seat}`;
        if (existingSeats.has(k) || fileSeats.has(k)) reason = `座位号 ${seat} 已存在`;
        else fileSeats.add(k);
      }
      const ok = !reason;
      if (ok) { valid++; pending.push(o); }
      else issues.push({ line: i + 2, error: reason });
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${i + 2}</td><td>${esc(o['届别'] || currentCohort + '（自动）')}</td>
        <td>${esc(o['班级'] || '—')}</td><td>${esc(o['座位号'] || '自动分配')}</td>
        <td>${esc(o['姓名'] || '—')}</td><td>${esc(o['年级'] || '')}</td>` +
        customHeads.map(h => `<td>${esc(o[h] || '')}</td>`).join('') +
        `<td class="${ok ? 'good' : 'bad'}">${ok ? '有效' : esc(reason)}</td>`;
      tbody.appendChild(tr);
    });
    buildStudentAlert(issues, rows.length);
    pendingImport = pending;
    pendingNewFields = active.map(c => ({
      label: c.label, type: c.type || 'text', required: false,
      options: c.type === 'select' ? (c.options || '').split(/[,，]/).map(s => s.trim()).filter(Boolean) : []
    }));
    pendingNewSubjects = [];
    const summary = [`共 ${rows.length} 行，${valid} 行有效。届别留空自动填 ${currentCohort}，座位号留空按班内自动递增；学号由「届别+班级+座位号」自动生成。`];
    if (active.length) summary.push(`将新建 ${active.length} 个字段：${active.map(c => c.label).join('、')}`);
    if (matched.length) summary.push(`已匹配 ${matched.length} 列`);
    if (ignored.length) summary.push(`忽略 ${ignored.length} 列`);
    if (importDraft.mappingNote) summary.unshift(importDraft.mappingNote);
    $('importSummary').textContent = summary.join(' ');
  } else {
    const subHeads = [...settings.subjects.map(s => s.name), ...active.map(c => c.label)];
    $('importTitle').textContent = '批量录入成绩预览';
    $('previewHead').innerHTML = '<th>行</th><th>届别</th><th>班级</th><th>座位号</th>' +
      subHeads.map(n => `<th>${esc(n)}</th>`).join('') + '<th>状态</th>';
    const unmatched = [];
    let valid = 0;
    rows.forEach((r, i) => {
      const coh = r['届别'] || currentCohort;
      const cls = r['班级'] || r['所在班级'] || '';
      const seat = r['座位号'] || r['座位'] || r['座号'] || '';
      const legacyNo = r['学号'] || r['学生学号'] || '';
      const o = { '届别': coh, '班级': cls, '座位号': seat };
      Object.entries(r).forEach(([h, v]) => {
        const target = renameOf[h] || h;
        if (subHeads.includes(target)) o[target] = isNumericVal(v) ? Number(v) : '';
      });
      const hasKey = !!(cls && seat) || !!legacyNo;
      const hit = hasKey ? lookupStudent(coh, cls, seat, legacyNo) : null;
      const status = !hasKey ? '缺班级或座位号' : (hit ? '匹配成功' : '未找到学生');
      if (hasKey) pending.push(o);
      if (status === '匹配成功') valid++;
      if (status === '未找到学生') unmatched.push({ coh, cls, seat });
      const tr = document.createElement('tr');
      tr.innerHTML = `<td>${i + 2}</td><td>${esc(coh)}</td><td>${esc(cls || '—')}</td><td>${esc(seat || '—')}</td>` +
        subHeads.map(n => `<td>${o[n] === '' || o[n] == null ? '—' : o[n]}</td>`).join('') +
        `<td class="${status === '匹配成功' ? 'good' : 'bad'}">${esc(status)}</td>`;
      tbody.appendChild(tr);
    });
    buildScoreAlert(unmatched, valid, rows.length);
    pendingImport = pending;
    pendingNewSubjects = active.map(c => c.label);
    pendingNewFields = [];
    const exam = exams.find(e => String(e.id) === String(currentExamId));
    const summary = [`考试：${exam ? exam.name : ''} · 共 ${rows.length} 行，按「届别+班级+座位号」匹配学生；已存在的成绩会按科目覆盖。`];
    if (active.length) summary.push(`将新建 ${active.length} 个科目：${active.map(c => c.label).join('、')}`);
    if (matched.length) summary.push(`已匹配 ${matched.length} 列`);
    if (ignored.length) summary.push(`忽略 ${ignored.length} 列`);
    if (importDraft.mappingNote) summary.unshift(importDraft.mappingNote);
    $('importSummary').textContent = summary.join(' ');
  }
}

$('importCancelBtn').addEventListener('click', () => { $('importModal').hidden = true; });
$('resultCloseBtn').addEventListener('click', () => { $('resultModal').hidden = true; });
$('goImportStudentsBtn').addEventListener('click', () => {
  $('importModal').hidden = true;
  switchView('profile');
  $('importBtn').click();
});
$('useScoreStudentsBtn').addEventListener('click', () => {
  if (!importDraft || importDraft.mode !== 'score') return;
  pendingStudentsFromScore = extractStudentsFromScore(importDraft.raw);
  if (pendingStudentsFromScore.length === 0) return;
  const cohs = [...new Set(pendingStudentsFromScore.map(r => r['届别']))];
  const classSet = [...new Set(pendingStudentsFromScore.map(r => r['班级']))];
  const seats = pendingStudentsFromScore.map(r => r['座位号']);
  const nums = seats.map(Number);
  const seatText = nums.every(Number.isFinite)
    ? `${Math.min(...nums)}～${Math.max(...nums)}` : seats.slice(0, 10).join('、') + (seats.length > 10 ? '…' : '');
  const sample = pendingStudentsFromScore.slice(0, 3).map(r => `${r['姓名']}(${r['座位号']}号)`).join('、');
  $('sfsDesc').textContent =
    `从当前成绩表识别到尚未建档的 ${pendingStudentsFromScore.length} 名学生：届别 ${cohs.join('、')}，班级 ${classSet.join('、')}，座位号 ${seatText}。例如：${sample}。导入后即可继续录这份成绩。`;
  $('studentFromScoreModal').hidden = false;
});
$('sfsCancelBtn').addEventListener('click', () => { $('studentFromScoreModal').hidden = true; });
$('sfsConfirmBtn').addEventListener('click', async () => {
  const btn = $('sfsConfirmBtn');
  btn.disabled = true; btn.textContent = '导入中…';
  try {
    const result = await request('/api/students/batch', {
      method: 'POST', body: JSON.stringify({ rows: pendingStudentsFromScore })
    });
    $('studentFromScoreModal').hidden = true;
    showImportResult(result, 'student');
    await loadSettings();
    await loadOptions();      // 刷新学生定位索引
    renderImportPreview();    // 成绩预览立即重新匹配，全部成功时红色提示会自动消失
    if (result.success > 0) {
      toast(`已创建 ${result.success} 名学生档案，现在可以点「确认导入」录成绩`);
    }
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = '确认导入学生档案'; }
});

function showImportResult(result, mode) {
  const failedRows = (result.results || []).filter(r => !r.ok);
  const created = mode === 'student' ? result.created_fields : result.created_subjects;
  const createdNames = (created || []).map(x => typeof x === 'string' ? x : x.label);
  const createdText = createdNames.length
    ? `；自动新建 ${createdNames.length} ${mode === 'student' ? '字段' : '科目'}：${createdNames.join('、')}` : '';
  if (result.failed === 0) {
    toast(`导入完成：成功 ${result.success} 条${createdText}`);
    return;
  }
  $('resultTitle').textContent = '导入完成，部分行未成功';
  $('resultSummary').textContent = `共 ${result.total} 行，成功 ${result.success} 行，失败 ${result.failed} 行${createdText}`;
  const guidance = result.guidance || (failedRows[0] && failedRows[0].hint) || '请按下方失败原因修改表格后重新导入';
  $('resultGuidance').hidden = false;
  $('resultGuidance').innerHTML = `<strong>怎么改</strong>${esc(guidance)}`;
  $('resultDetails').innerHTML = failedRows.map(r =>
    `<tr><td>${r.line}</td><td class="bad">${esc(r.error)}</td><td class="hint">${esc(r.hint || '按提示修改表格后重新导入')}</td></tr>`
  ).join('');
  $('resultModal').hidden = false;
}

$('importConfirmBtn').addEventListener('click', async () => {
  const btn = $('importConfirmBtn');
  btn.disabled = true; btn.textContent = '导入中…';
  try {
    let result;
    if (importMode === 'student') {
      result = await request('/api/students/batch', {
        method: 'POST', body: JSON.stringify({ rows: pendingImport, new_fields: pendingNewFields })
      });
    } else {
      result = await request('/api/scores/batch', {
        method: 'POST', body: JSON.stringify({ exam_id: currentExamId, rows: pendingImport, new_subjects: pendingNewSubjects })
      });
    }
    $('importModal').hidden = true;
    showImportResult(result, importMode);
    await loadSettings();   // 表头、表单、详情、统计卡片立即刷新
    await loadOptions();
    refreshCurrentView();
  } catch (e) { toast(e.message, true); }
  finally { btn.textContent = '确认导入'; btn.disabled = false; }
});

// ============ Excel：成绩导入导出（动态科目） ============

function scoreHeaders() {
  return ['届别', '班级', '座位号', ...settings.subjects.map(s => s.name)];
}
$('scoreTemplateBtn').addEventListener('click', async () => {
  try { await ensureXlsx(); } catch (e) { toast(e.message, true); return; }
  const heads = scoreHeaders();
  const sheet = XLSX.utils.aoa_to_sheet([heads]);
  sheet['!cols'] = heads.map(h => ({ wch: Math.max(h.length * 2 + 2, 10) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, '成绩');
  XLSX.writeFile(wb, '成绩导入模板.xlsx');
  toast('成绩模板已下载（含当前科目）');
});
$('scoreImportBtn').addEventListener('click', () => {
  if (!currentExamId) { toast('请先创建并选择一场考试', true); return; }
  importMode = 'score';
  $('fileInput').click();
});
$('exportBtn').addEventListener('click', async () => {
  const params = [];
  if (currentExamId) params.push(`examId=${encodeURIComponent(currentExamId)}`);
  const scope = scopeQuery('score');
  if (scope) params.push(scope);
  const search = $('scoreSearch').value.trim();
  if (search) params.push(`search=${encodeURIComponent(search)}`);
  const rankBy = $('rankBySelect').value;
  if (rankBy) {
    params.push(`rankBy=${encodeURIComponent(rankBy)}`, `rankScope=${encodeURIComponent($('rankScopeSelect').value)}`);
  }
  const query = params.length ? '?' + params.join('&') : '';
  try {
    await ensureXlsx();
    const { data } = await request(API + query);
    if (data.length === 0) { toast('没有数据可导出', true); return; }
    const subs = settings.subjects.map(s => s.name);
    const heads = ['届别', '座位号', '姓名', '年级', '班级', ...subs, '总分', ...(rankBy ? ['排名'] : [])];
    const rows = data.map(s => {
      const o = { '届别': s.cohort || '', '座位号': s.seat_no || '', '姓名': s.name, '年级': s.grade || '', '班级': s.class_name || '' };
      subs.forEach(n => { o[n] = s.subject_scores[n] ?? ''; });
      o['总分'] = s.total ?? '';
      if (rankBy) o['排名'] = s.rank ?? '';
      return o;
    });
    const sheet = XLSX.utils.json_to_sheet(rows, { header: heads });
    sheet['!cols'] = heads.map(h => ({ wch: Math.max(h.length * 2 + 2, 10) }));
    const wb = XLSX.utils.book_new();
    const exam = exams.find(e => String(e.id) === String(currentExamId));
    XLSX.utils.book_append_sheet(wb, sheet, (exam ? exam.name : '成绩').slice(0, 30));
    XLSX.writeFile(wb, `成绩_${exam ? exam.name : '全部'}_${new Date().toISOString().slice(0, 10)}.xlsx`);
    toast(`已导出 ${data.length} 条`);
  } catch (e) { toast('导出失败：' + e.message, true); }
});

// ============ 字段与科目设置弹窗 ============

$('settingsBtn').addEventListener('click', () => {
  $('gradeOptionsInput').value = settings.gradeOptions.join('\n');
  resetFieldEdit();
  resetSubjectEdit();
  $('settingsModal').hidden = false;
});
$('settingsCloseBtn').addEventListener('click', () => { $('settingsModal').hidden = true; });
document.querySelectorAll('.settings-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.settings-tab').forEach(b => b.classList.toggle('active', b === btn));
    ['fields', 'subjects', 'grades'].forEach(k => {
      $('set' + k[0].toUpperCase() + k.slice(1)).hidden = k !== btn.dataset.st;
    });
    if (btn.dataset.st === 'grades') {
      $('gradeOptionsInput').value = settings.gradeOptions.join('\n');
    }
  });
});

function renderSettingsLists() {
  const builtinHtml = settings.builtinFields.map(f =>
    `<div class="setting-row"><span class="setting-name">${esc(f)}</span>
     <span class="setting-tag">内置字段</span><span class="setting-ops"></span></div>`).join('');
  const customHtml = settings.fields.map(f => `
    <div class="setting-row">
      <span class="setting-name">${esc(f.label)}${f.required ? ' <em>*</em>' : ''}</span>
      <span class="setting-tag">${esc({ text: '文本', number: '数字', date: '日期', select: '下拉' }[f.type] || f.type)}</span>
      <span class="setting-ops">
        <button type="button" data-act="up" data-id="${f.id}" title="上移">↑</button>
        <button type="button" data-act="down" data-id="${f.id}" title="下移">↓</button>
        <button type="button" data-act="edit" data-id="${f.id}">编辑</button>
        <button type="button" class="del" data-act="del" data-id="${f.id}">删除</button>
      </span>
    </div>`).join('');
  $('fieldList').innerHTML = builtinHtml + customHtml;

  $('subjectList').innerHTML = settings.subjects.map(s => `
    <div class="setting-row">
      <span class="setting-name">${esc(s.name)}</span>
      <span class="setting-tag">科目</span>
      <span class="setting-ops">
        <button type="button" data-act="up" data-id="${s.id}" title="上移">↑</button>
        <button type="button" data-act="down" data-id="${s.id}" title="下移">↓</button>
        <button type="button" data-act="edit" data-id="${s.id}">编辑</button>
        <button type="button" class="del" data-act="del" data-id="${s.id}">删除</button>
      </span>
    </div>`).join('') || '<p class="tip">暂无科目，请在下方添加。</p>';
}

$('nf_type').addEventListener('change', () => {
  $('nf_options').hidden = $('nf_type').value !== 'select';
});
function resetFieldEdit() {
  editingFieldId = null;
  $('fieldAddBtn').textContent = '+ 添加字段';
  $('fieldCancelEditBtn').hidden = true;
  $('nf_label').value = ''; $('nf_type').value = 'text'; $('nf_options').value = ''; $('nf_required').checked = false;
  $('nf_options').hidden = true;
}
function resetSubjectEdit() {
  editingSubjectId = null;
  $('subjectAddBtn').textContent = '+ 添加科目';
  $('subjectCancelEditBtn').hidden = true;
  $('ns_name').value = '';
}
$('fieldCancelEditBtn').addEventListener('click', resetFieldEdit);
$('subjectCancelEditBtn').addEventListener('click', resetSubjectEdit);

async function afterSettingsChange(msg) {
  await loadSettings();
  await refreshCurrentView();
  toast(msg);
}

$('fieldAddBtn').addEventListener('click', async () => {
  const label = $('nf_label').value.trim();
  if (!label) { toast('请填写字段名称', true); return; }
  const type = $('nf_type').value;
  const options = type === 'select' ? $('nf_options').value.split(/[,，]/).map(s => s.trim()).filter(Boolean) : [];
  if (type === 'select' && options.length === 0) { toast('下拉类型请填写至少一个选项', true); return; }
  const payload = { label, type, options, required: $('nf_required').checked };
  try {
    if (editingFieldId) {
      await request('/api/fields/' + editingFieldId, { method: 'PUT', body: JSON.stringify(payload) });
      resetFieldEdit();
      await afterSettingsChange('字段已更新');
    } else {
      await request('/api/fields', { method: 'POST', body: JSON.stringify(payload) });
      resetFieldEdit();
      await afterSettingsChange(`已添加字段：${label}`);
    }
  } catch (e) { toast(e.message, true); }
});
$('nf_label').addEventListener('keydown', e => { if (e.key === 'Enter') $('fieldAddBtn').click(); });

$('fieldList').addEventListener('click', async e => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.dataset.id), act = btn.dataset.act;
  const list = settings.fields;
  const idx = list.findIndex(x => x.id === id);
  if (idx < 0) return;
  if (act === 'up' || act === 'down') {
    const j = act === 'up' ? idx - 1 : idx + 1;
    if (j < 0 || j >= list.length) return;
    const ids = list.map(x => x.id);
    [ids[idx], ids[j]] = [ids[j], ids[idx]];
    try {
      await request('/api/fields/reorder', { method: 'POST', body: JSON.stringify({ ids }) });
      await afterSettingsChange('字段顺序已更新');
    } catch (err) { toast(err.message, true); }
  } else if (act === 'edit') {
    const f = list[idx];
    editingFieldId = f.id;
    $('nf_label').value = f.label;
    $('nf_type').value = f.type;
    $('nf_options').value = (f.options || []).join(', ');
    $('nf_options').hidden = f.type !== 'select';
    $('nf_required').checked = !!f.required;
    $('fieldAddBtn').textContent = '保存修改';
    $('fieldCancelEditBtn').hidden = false;
    $('nf_label').focus();
  } else if (act === 'del') {
    if (!confirm(`确定删除字段「${list[idx].label}」吗？所有学生在该字段上的填写内容也会被移除。`)) return;
    try {
      await request('/api/fields/' + id, { method: 'DELETE' });
      if (editingFieldId === id) resetFieldEdit();
      await afterSettingsChange('字段已删除');
    } catch (err) { toast(err.message, true); }
  }
});

$('subjectAddBtn').addEventListener('click', async () => {
  const name = $('ns_name').value.trim();
  if (!name) { toast('请填写科目名称', true); return; }
  try {
    if (editingSubjectId) {
      await request('/api/subjects/' + editingSubjectId, { method: 'PUT', body: JSON.stringify({ name }) });
      resetSubjectEdit();
      await afterSettingsChange('科目已改名');
    } else {
      await request('/api/subjects', { method: 'POST', body: JSON.stringify({ name }) });
      resetSubjectEdit();
      await afterSettingsChange(`已添加科目：${name}`);
    }
  } catch (e) { toast(e.message, true); }
});
$('ns_name').addEventListener('keydown', e => { if (e.key === 'Enter') $('subjectAddBtn').click(); });

$('subjectList').addEventListener('click', async e => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.dataset.id), act = btn.dataset.act;
  const list = settings.subjects;
  const idx = list.findIndex(x => x.id === id);
  if (idx < 0) return;
  if (act === 'up' || act === 'down') {
    const j = act === 'up' ? idx - 1 : idx + 1;
    if (j < 0 || j >= list.length) return;
    const ids = list.map(x => x.id);
    [ids[idx], ids[j]] = [ids[j], ids[idx]];
    try {
      await request('/api/subjects/reorder', { method: 'POST', body: JSON.stringify({ ids }) });
      await afterSettingsChange('科目顺序已更新');
    } catch (err) { toast(err.message, true); }
  } else if (act === 'edit') {
    editingSubjectId = id;
    $('ns_name').value = list[idx].name;
    $('subjectAddBtn').textContent = '保存修改';
    $('subjectCancelEditBtn').hidden = false;
    $('ns_name').focus();
  } else if (act === 'del') {
    if (!confirm(`确定删除科目「${list[idx].name}」吗？该科目所有考试的成绩都会一并删除。`)) return;
    try {
      await request('/api/subjects/' + id, { method: 'DELETE' });
      if (editingSubjectId === id) resetSubjectEdit();
      await afterSettingsChange('科目已删除');
    } catch (err) { toast(err.message, true); }
  }
});

$('gradeSaveBtn').addEventListener('click', async () => {
  const options = $('gradeOptionsInput').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  try {
    await request('/api/settings/grades', { method: 'PUT', body: JSON.stringify({ options }) });
    await loadSettings();
    toast('年级选项已保存');
  } catch (e) { toast(e.message, true); }
});

// ============ AI 助手（全局入口；后端代理调用模型，密钥不进前端） ============

function aiAppend(role, text) {
  const div = document.createElement('div');
  div.className = 'ai-msg ' + role;
  div.textContent = text;
  $('aiLog').appendChild(div);
  $('aiLog').scrollTop = $('aiLog').scrollHeight;
}
// 全局 AI 入口跟随当前所在视图的班级筛选；两个视图都隐藏时默认用成绩页筛选
function aiScopePrefix() {
  return $('viewScores').hidden ? 'profile' : 'score';
}
async function refreshAiStatus() {
  const payload = await request('/api/ai/status');
  const data = payload.data || payload;
  const scope = scopeParams(aiScopePrefix());
  const exam = exams.find(e => String(e.id) === String(currentExamId));
  const range = `当前范围：${scope.cohort || '全部届别'} / ${scope.class_name || '全部班级'} / ${exam ? exam.name : '未选考试'}`;
  $('aiStatus').textContent = data.configured
    ? `${range} · 模型 ${data.model} · 可查成绩（不含家长电话与住址），也可回答其他问题`
    : `${range} · 尚未配置模型密钥：请把 .env.example 复制为 .env，填入 AI_API_KEY 后重启服务`;
}
$('aiBtn').addEventListener('click', async () => {
  $('aiModal').hidden = false;
  try { await refreshAiStatus(); } catch (e) { toast(e.message, true); }
});
$('aiCloseBtn').addEventListener('click', () => { $('aiModal').hidden = true; });
$('aiClearBtn').addEventListener('click', () => { $('aiLog').innerHTML = ''; });
async function sendAiQuestion() {
  const question = $('aiQuestion').value.trim();
  if (!question) { toast('请先输入问题', true); return; }
  const btn = $('aiSendBtn');
  btn.disabled = true; btn.textContent = '思考中…';
  aiAppend('user', question);
  $('aiQuestion').value = '';
  const thinking = document.createElement('div');
  thinking.className = 'ai-msg assistant pending';
  thinking.textContent = '正在分析…';
  $('aiLog').appendChild(thinking);
  $('aiLog').scrollTop = $('aiLog').scrollHeight;
  try {
    const scope = scopeParams(aiScopePrefix());
    const result = await request('/api/ai', {
      method: 'POST',
      body: JSON.stringify({ question, examId: currentExamId, ...scope })
    });
    thinking.className = 'ai-msg assistant';
    thinking.textContent = result.answer;
    await refreshAiStatus();
  } catch (e) {
    thinking.className = 'ai-msg error';
    thinking.textContent = e.message;
  } finally {
    btn.disabled = false; btn.textContent = '发送';
  }
}
$('aiSendBtn').addEventListener('click', sendAiQuestion);
$('aiQuestion').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendAiQuestion(); }
});

// ============ 登录鉴权 ============
let authSetupMode = false;

function showLogin(isSetup, message) {
  authSetupMode = !!isSetup;
  $('loginOverlay').hidden = false;
  $('loginTitle').textContent = isSetup ? '首次使用 · 设置管理员' : '登录';
  $('loginDesc').textContent = isSetup
    ? '当前还没有老师账号，请设置用户名和密码，之后即可登录管理'
    : '登录后即可管理学生档案与成绩';
  $('loginConfirmWrap').hidden = !isSetup;
  $('loginSubmitBtn').textContent = isSetup ? '创建并进入' : '登录';
  $('loginFoot').textContent = isSetup
    ? '账号密码只保存在本机数据库，密码经加盐哈希处理'
    : '学生成绩管理系统 · 老师端';
  const err = $('loginError');
  err.textContent = message || '';
  err.hidden = !message;
  if (!message) $('loginForm').reset();
  $('loginUsername').focus();
}

function showLoggedIn(user) {
  $('loginOverlay').hidden = true;
  $('currentUser').textContent = (user && (user.display_name || user.username)) || '';
  $('currentUser').hidden = false;
  $('changePwdBtn').hidden = false;
  $('logoutBtn').hidden = false;
}

$('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  const username = $('loginUsername').value.trim();
  const password = $('loginPassword').value;
  const confirm = $('loginConfirm').value;
  const err = $('loginError');
  err.hidden = true;
  if (authSetupMode && password !== confirm) {
    err.textContent = '两次输入的密码不一致'; err.hidden = false; return;
  }
  const btn = $('loginSubmitBtn');
  btn.disabled = true; btn.textContent = '处理中…';
  try {
    const url = authSetupMode ? '/api/auth/setup' : '/api/auth/login';
    const body = authSetupMode
      ? { username, password, display_name: username }
      : { username, password };
    const res = await request(url, { method: 'POST', body: JSON.stringify(body) });
    showLoggedIn(res.data.user);
    await init();
  } catch (ex) {
    err.textContent = ex.message; err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = authSetupMode ? '创建并进入' : '登录';
  }
});

$('logoutBtn').addEventListener('click', async () => {
  try { await request('/api/auth/logout', { method: 'POST' }); } catch {}
  $('currentUser').hidden = true;
  $('changePwdBtn').hidden = true;
  $('logoutBtn').hidden = true;
  $('aiLog').innerHTML = '';
  showLogin(false);
});

$('changePwdBtn').addEventListener('click', () => {
  $('pwdOld').value = ''; $('pwdNew').value = ''; $('pwdConfirm').value = '';
  $('pwdError').hidden = true;
  $('pwdModal').hidden = false;
});
$('pwdCancelBtn').addEventListener('click', () => { $('pwdModal').hidden = true; });
$('pwdSaveBtn').addEventListener('click', async () => {
  const old_password = $('pwdOld').value;
  const new_password = $('pwdNew').value;
  const err = $('pwdError');
  err.hidden = true;
  if (new_password.length < 6) { err.textContent = '新密码至少 6 位'; err.hidden = false; return; }
  if (new_password !== $('pwdConfirm').value) { err.textContent = '两次输入的新密码不一致'; err.hidden = false; return; }
  try {
    await request('/api/auth/password', {
      method: 'POST', body: JSON.stringify({ old_password, new_password })
    });
    $('pwdModal').hidden = true;
    toast('密码已修改');
  } catch (ex) { err.textContent = ex.message; err.hidden = false; }
});

// ============ 家长查询码管理 ============
let pcRows = [];
let pcIssued = [];

function pcScopeParams() {
  const o = {};
  if ($('pcCohort').value) o.cohort = $('pcCohort').value;
  if ($('pcClass').value) o.class_name = $('pcClass').value;
  return o;
}
function pcScopeQuery() {
  return Object.entries(pcScopeParams())
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}
function pcCsv(rows, withCode) {
  const q = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const lines = [withCode
    ? ['届别', '班级', '座位号', '姓名', '查询码'].map(q).join(',')
    : ['届别', '班级', '座位号', '姓名', '状态', '最后使用'].map(q).join(',')];
  for (const r of rows) {
    lines.push(withCode
      ? [r.cohort, r.class_name, r.seat_no, r.name, r.code].map(q).join(',')
      : [r.cohort, r.class_name, r.seat_no, r.name, r.statusText, r.last_used_at].map(q).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}
function pcDownload(filename, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function showPcIssued(issued) {
  pcIssued = issued || [];
  $('pcResult').hidden = pcIssued.length === 0;
  $('pcResultBody').innerHTML = pcIssued.map(r =>
    `<tr><td>${esc(r.name)}</td><td>${esc(r.cohort || '')} ${esc(r.class_name || '')}</td><td class="pc-code">${esc(r.code)}</td></tr>`
  ).join('');
}
function renderParentCodes() {
  $('pcBody').innerHTML = pcRows.map(r => {
    const status = !r.has_code ? '<span class="pc-status-off">未生成</span>'
      : (!r.active ? '<span class="pc-status-off">已停用</span>'
      : (r.expired ? '<span class="pc-status-off">已过期</span>' : '<span class="pc-status-on">已启用</span>'));
    const ops = !r.has_code
      ? `<button type="button" data-pc-action="generate" data-id="${r.student_id}">生成</button>`
      : `<button type="button" data-pc-action="reset" data-id="${r.student_id}">重置</button>
         <button type="button" data-pc-action="disable" data-id="${r.student_id}">停用</button>`;
    return `<tr><td>${esc(r.seat_no) || '—'}</td><td>${esc(r.name)}</td>` +
      `<td>${esc(r.cohort || '')} ${esc(r.class_name || '')}</td><td>${status}</td>` +
      `<td>${esc((r.last_used_at || '').slice(0, 16).replace('T', ' ')) || '—'}</td><td>${ops}</td></tr>`;
  }).join('');
}
async function loadParentCodes() {
  const qs = pcScopeQuery();
  const { data } = await request('/api/parent/codes' + (qs ? '?' + qs : ''));
  pcRows = data;
  const coh = $('pcCohort').value;
  const classes = [...new Set(pcRows.filter(r => !coh || r.cohort === coh).map(r => r.class_name).filter(Boolean))];
  const prev = $('pcClass').value;
  $('pcClass').innerHTML = '<option value="">全部班级</option>' +
    classes.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  if (classes.includes(prev)) $('pcClass').value = prev;
  renderParentCodes();
}
async function postParentCodes(body) {
  showLoading('正在处理查询码…');
  try {
    const { data } = await request('/api/parent/codes', {
      method: 'POST', body: JSON.stringify(body)
    });
    showPcIssued(data.issued);
    await loadParentCodes();
    const msg = [];
    if (data.issued && data.issued.length) msg.push(`生成 ${data.issued.length} 个`);
    if (data.disabled) msg.push(`停用 ${data.disabled} 个`);
    if (data.skipped) msg.push(`跳过 ${data.skipped} 个已有码`);
    toast(msg.join('，') || '操作完成');
  } finally {
    hideLoading();
  }
}

$('parentCodesBtn').addEventListener('click', async () => {
  const cohorts = [...new Set([activeCohort, ...(classOptions.cohorts || [])].filter(Boolean))];
  $('pcCohort').innerHTML = '<option value="">全部届别</option>' +
    cohorts.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  $('pcCohort').value = activeCohort || '';
  $('pcClass').value = '';
  showPcIssued([]);
  $('parentCodesModal').hidden = false;
  showLoading('正在读取查询码…');
  try { await loadParentCodes(); }
  catch (e) { toast('读取查询码失败：' + e.message, true); }
  finally { hideLoading(); }
});
$('pcCloseBtn').addEventListener('click', () => {
  $('parentCodesModal').hidden = true;
  showPcIssued([]);
});
$('pcCohort').addEventListener('change', () => { $('pcClass').value = ''; loadParentCodes().catch(e => toast(e.message, true)); });
$('pcClass').addEventListener('change', () => loadParentCodes().catch(e => toast(e.message, true)));
$('pcGenerateBtn').addEventListener('click', () =>
  postParentCodes({ action: 'generate', ...pcScopeParams() }).catch(e => toast(e.message, true)));
$('pcResetBtn').addEventListener('click', () => {
  if (!confirm('重置会让所选范围内家长手上的旧查询码立即失效，确定继续吗？')) return;
  postParentCodes({ action: 'reset', ...pcScopeParams() }).catch(e => toast(e.message, true));
});
$('pcBody').addEventListener('click', async e => {
  const btn = e.target.closest('button[data-pc-action]');
  if (!btn) return;
  const action = btn.dataset.pcAction;
  if ((action === 'reset' || action === 'disable') && !confirm(action === 'reset' ? '重置后旧查询码立即失效，确定吗？' : '停用后家长将无法再查询成绩，确定吗？')) return;
  postParentCodes({ action, student_ids: [Number(btn.dataset.id)] }).catch(err => toast(err.message, true));
});
$('pcDownloadCodesBtn').addEventListener('click', () => {
  if (!pcIssued.length) return;
  pcDownload('家长查询码.csv', pcCsv(pcIssued, true));
});

// ============ 初始化 ============
async function init() {
  // 这三个接口互不依赖，并行请求，减少云端高延迟网络下的等待
  await Promise.all([loadSettings(), loadOptions(), loadExams()]);
  await loadProfileList(); // 依赖 loadOptions 确定的默认届别与筛选条件
}

async function authInit() {
  showLoading('正在连接服务…', '首次打开需初始化数据库，请稍候');
  try {
    const res = await request('/api/auth/status');
    const st = res.data || res;
    if (st.logged_in) { showLoggedIn(st.user); await init(); }
    else showLogin(st.needs_setup);
  } catch (e) {
    showLogin(false);
    $('loginError').textContent = '无法连接服务：' + e.message;
    $('loginError').hidden = false;
  } finally {
    hideLoading();
  }
}
authInit();
