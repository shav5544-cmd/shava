/**
 * Бюджет-бот: анализ доходов и расходов из экспорта MoneyLover.
 * Берёт экспорт с Google Диска, считает по категориям MoneyLover (примечания — подкатегории)
 * и отвечает в Telegram по кнопкам «📈 Расходы» и «💰 Доходы». Работает целиком в Google Apps Script.
 * Инструкция по установке — в README.md рядом.
 */

// ===== Настройки =====
const RULES_VERSION = '2026-12-26-analysis'; // при смене правил бот пересчитывает историю заново
// «Питание» делим по примечаниям на группы. Пустое примечание — обед.
function foodGroup(note) {
  const n = String(note || '').toLowerCase().trim();
  if (!n) return 'Обед';
  if (/семь|оила/.test(n)) return 'Ужин с семьёй';
  if (/пив|водк|вино|коньяк|виски|алко|шампан/.test(n)) return 'Алкоголь';
  if (/сигар|iqos|айкос|вейп|табак/.test(n)) return 'Сигареты';
  if (/гушт|мяс|уйга|домой|продукт|бозор|базар|курица|тову?қ/.test(n)) return 'Домой';
  if (/торт|шоколад|конфет|сладк|десерт|морожен/.test(n)) return 'Сладкое';
  return 'Кафе/еда';
}
const KEYBOARD = {
  keyboard: [[{ text: '📈 Расходы' }, { text: '💰 Доходы' }], [{ text: '🔄 Обновить' }]],
  resize_keyboard: true,
  is_persistent: true,
};

// ===== Служебное =====
const props = () => PropertiesService.getScriptProperties();
const P = (k) => props().getProperty(k);
const owner = () => P('OWNER_CHAT_ID');
function fmt(v) {
  return Math.round(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}
function k(v) {
  const a = Math.abs(v), s = v < 0 ? '−' : '';
  if (a < 1000) return s + fmt(a) + ' сум';
  if (a >= 1e6) return s + (Math.round(a / 1e4) / 100).toString().replace('.', ',') + ' млн';
  return s + fmt(a / 1000) + ' тыс.';
}
function esc(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}
const MON = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MON_N = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
function dayStart(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function monthStart(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
// ===== Telegram =====
function tg(method, payload) {
  const res = UrlFetchApp.fetch(`https://api.telegram.org/bot${P('TOKEN')}/${method}`, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true,
  });
  return JSON.parse(res.getContentText() || '{}');
}
function send(text, markup) {
  const chat = owner();
  if (!chat) return;
  text = text.replace(/\.\.(\s|$)/g, '.$1');
  const r = tg('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', reply_markup: markup || KEYBOARD, disable_web_page_preview: true });
  if (!r.ok) {
    console.error('sendMessage: ' + JSON.stringify(r));
    tg('sendMessage', { chat_id: chat, text: text.replace(/<[^>]+>/g, ''), reply_markup: markup || KEYBOARD });
  }
}

/**
 * Забирает новые сообщения из Telegram (запускается раз в минуту).
 * Вебхук Google Apps Script отвечает Telegram переадресацией 302, из-за этого
 * Telegram «вешает» очередь, поэтому бот сам опрашивает Telegram.
 */
function poll() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    if (P('RULES') !== RULES_VERSION) migrate();
    if (Date.now() - (+P('LAST_CLEAN') || 0) > 7 * 864e5) {
      const n = cleanupExports();
      if (n) send(`🧹 Убрал в корзину ${n} старых экспортов MoneyLover. Оставил годовой и последний за каждый месяц.`);
    }
    let offset = +P('OFFSET') || 0;
    const r = tg('getUpdates', { offset, timeout: 0, limit: 20, allowed_updates: ['message'] });
    if (!r.ok) { console.error('getUpdates: ' + JSON.stringify(r)); return; }
    r.result.forEach((u) => {
      offset = u.update_id + 1;
      props().setProperty('OFFSET', String(offset)); // сначала сдвигаем, чтобы сбойное сообщение не повторялось
      try { handle(u); } catch (err) {
        console.error(err && err.stack || err);
        try { send('⚠️ Ошибка в боте: ' + esc(err && err.message || err) + '\nПришлите этот текст Claude.'); } catch (e2) { console.error(e2); }
      }
    });
  } finally { lock.releaseLock(); }
}

/** Переход на версию «только анализ»: чистим кэш истории и старые расписания (кроме poll). */
function migrate() {
  props().setProperty('RULES', RULES_VERSION);
  ['LIMITS', 'LAST_IMPORT', 'SECRET', 'WEBAPP_URL'].forEach((p) => props().deleteProperty(p));
  clearHistory();
  ScriptApp.getProjectTriggers().forEach((t) => { if (t.getHandlerFunction() !== 'poll') ScriptApp.deleteTrigger(t); });
  send('✅ Бот теперь только про анализ: нажмите <b>📈 Расходы</b> или <b>💰 Доходы</b>.\nЛимиты, советы по покупкам и итоги дня убраны.');
}
function clearHistory() {
  const h = sheet('История');
  if (h.getLastRow() > 1) h.deleteRows(2, h.getLastRow() - 1);
}

function handle(u) {
  const msg = u.message;
  if (!msg) return;
  const chatId = String(msg.chat.id);
  if (!owner()) {
    if (/^\/start/.test(msg.text || '')) {
      props().setProperty('OWNER_CHAT_ID', chatId);
      welcome();
    }
    return;
  }
  if (chatId !== owner()) return; // бот отвечает только владельцу
  const text = (msg.text || '').trim();
  if (!text) return;

  if (/^\/start/.test(text)) return welcome();
  if (/^\/help|^помощь/i.test(text)) return help();
  if (/^\/expenses|^📈/.test(text)) { send('⏳ Считаю расходы…'); return [].concat(expensesText()).forEach((m) => send(m)); }
  if (/^\/income|^💰/.test(text)) { send('⏳ Считаю доходы…'); return [].concat(incomeText()).forEach((m) => send(m)); }
  if (/^\/clean/.test(text)) { const n = cleanupExports(); return send(n ? `🧹 Убрал в корзину ${n} старых экспортов MoneyLover.` : 'Лишних экспортов нет 👍'); }
  if (/^\/reset|^\/import|^\/update|^🔄/.test(text)) { send('⏳ Обновляю данные…'); return send(refreshText()); }
  send('Нажмите <b>📈 Расходы</b> или <b>💰 Доходы</b>. /help — подсказка.');
}

function welcome() {
  send('Привет! Я показываю анализ доходов и расходов из MoneyLover.\n\n' +
    '📈 <b>Расходы</b> — по категориям MoneyLover, примечания как подкатегории: 3 последних полных месяца и текущий, сравнение с текущим.\n' +
    '💰 <b>Доходы</b> — то же для доходов, плюс расходы и остаток.\n\n' +
    '🔄 <b>Обновить</b> — после новой выгрузки MoneyLover на Google Диск (кошелёк «Итого», период — нужный месяц): пересчитаю все месяцы и покажу, какие файлы взял. Отвечаю в течение минуты.');
}
function help() {
  send('<b>Команды</b>\n📈 /expenses — расходы по месяцам\n💰 /income — доходы по месяцам\n' +
    '🔄 /update — взять свежие экспорты и пересчитать все месяцы заново\n/clean — убрать старые экспорты MoneyLover в корзину\n\n' +
    'Данные берутся из экспортов MoneyLover на Google Диске. Раз в неделю бот сам убирает лишние старые экспорты.');
}

// ===== Данные =====
/** Лист «История» — кэш итогов закрытых месяцев. */
function sheet(name) {
  const id = P('SHEET_ID');
  let ss;
  if (id) ss = SpreadsheetApp.openById(id);
  else {
    ss = SpreadsheetApp.create('Бюджет-бот — данные');
    props().setProperty('SHEET_ID', ss.getId());
  }
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.appendRow(['месяц', 'тип', 'категория', 'примечание', 'сумма']);
    sh.setFrozenRows(1);
    const def = ss.getSheetByName('Sheet1') || ss.getSheetByName('Лист1');
    if (def && ss.getSheets().length > 1) ss.deleteSheet(def);
  }
  return sh;
}

// ===== MoneyLover =====
function findExport(since, coverDate) {
  const q = `title contains 'MoneyLover' and (title contains 'Пластик' or title contains 'Итого') and mimeType = 'application/vnd.google-apps.spreadsheet' and modifiedDate > '${Utilities.formatDate(since, 'UTC', "yyyy-MM-dd'T'HH:mm:ss")}' and trashed = false`;
  const it = DriveApp.searchFiles(q);
  let best = null;
  while (it.hasNext()) {
    const f = it.next();
    const r = f.getName().match(/(\d{2})\/(\d{2})\/(\d{4})-(\d{2})\/(\d{2})\/(\d{4})/);
    if (r && coverDate) {
      const from = new Date(+r[3], +r[2] - 1, +r[1]), to = new Date(+r[6], +r[5] - 1, +r[4]);
      if (dayStart(coverDate) < from || dayStart(coverDate) > to) continue; // сравниваем дни, а не время: 31-го в 10:00 экспорт «…-31/10» подходит
    }
    if (!best || f.getDateCreated() > best.getDateCreated()) best = f;
  }
  return best;
}
const EXPORT_MEMO = {}; // в рамках одного запуска не читаем один и тот же экспорт дважды
function readExportAll(file) {
  const id = file.getId ? file.getId() : file.getName() + file.getDateCreated();
  if (!EXPORT_MEMO[id]) EXPORT_MEMO[id] = readExportAllRaw(file);
  return EXPORT_MEMO[id].map((r) => Object.assign({}, r));
}
function readExportAllRaw(file) {
  const ss = SpreadsheetApp.open(file);
  const sh = ss.getSheetByName('Операции') || ss.getSheets()[0];
  const range = sh.getDataRange();
  const v = range.getDisplayValues(), raw = range.getValues();
  const h = v[0];
  const col = (name) => h.findIndex((x) => String(x).indexOf(name) === 0);
  const iD = col('Дата'), iC = col('Категория'), iS = col('Сумма'), iN = col('Примечание'), iX = col('Исключить'), iW = col('Кошел');
  // Экспорт «Итого» — все кошельки. Снятие наличных с карты (категория «Наличка») считаем расходом,
  // а траты из кошелька «Наличка» — отдельно, только для справки (иначе деньги посчитаются дважды).
  return v.slice(1).map((r, i) => {
    const rd = raw[i + 1][iD], rs = raw[i + 1][iS];
    let d = null;
    if (rd instanceof Date) d = new Date(rd.getFullYear(), rd.getMonth(), rd.getDate());
    else {
      const dm = String(r[iD]).match(/(\d{1,2})[./](\d{1,2})[./](\d{4})/);
      if (dm) d = new Date(+dm[3], +dm[2] - 1, +dm[1]);
    }
    const s = typeof rs === 'number' ? rs : parseFloat(String(rs).replace(/[\s ]/g, '').replace('−', '-').replace(',', '.'));
    const cat = String(r[iC]).trim();
    return d ? { d, ds: Utilities.formatDate(d, Session.getScriptTimeZone(), 'dd/MM/yyyy'), cat, s, note: String(r[iN] || '').trim(), wallet: iW >= 0 ? String(r[iW]).trim() : '', cashWallet: iW >= 0 && String(r[iW]).trim() === 'Наличка', excl: iX >= 0 && String(r[iX]).trim() !== '' } : null;
  }).filter((r) => r && !r.excl && isFinite(r.s));
}

// ===== Анализ по месяцам =====
// Считаем по категориям MoneyLover, примечания — подкатегории.
const MON_S = ['Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек'];
const MON_DAT = ['январю', 'февралю', 'марту', 'апрелю', 'маю', 'июню', 'июлю', 'августу', 'сентябрю', 'октябрю', 'ноябрю', 'декабрю'];
const MON_PREP = ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре'];
const ym = (d) => Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM');
// Короткие названия категорий MoneyLover, чтобы таблица влезала в экран телефона
const SHORT = {
  'Исходящий перевод': 'Переводы', 'Входящий перевод': 'Вход.перев', 'Прочие поступления': 'Прочие пост',
  'Счет за телефон': 'Телефон', 'Счет за электроэнергию': 'Электричес', 'Счет за интернет': 'Интернет',
  'Счет за газ': 'Газ', 'Счет за воду': 'Вода', 'Другие счета': 'Др. счета', 'Личные предметы': 'Личн.вещи',
  'Подарки и пожертвования': 'Подарки', 'Обслуживание дома': 'Обсл.дома', 'Домашние расходы': 'Дом.расход',
  'Прочие расходы': 'Прочие', 'Медицинский осмотр': 'Медосмотр', 'Проценты по долгам': '% по долгам',
  'Предметы быта': 'Быт', 'Образование': 'Образован.', 'Развлечения': 'Развлеч.', 'Возврат долга': 'Возвр.долга',
};
const LW = 10; // ширина подписи в таблице
const NO_NOTE = '—';

const normNote = (n) => { n = String(n || '').trim().replace(/\s+/g, ' '); return n ? n.charAt(0).toUpperCase() + n.slice(1).toLowerCase() : NO_NOTE; };
/** Суммы за период: {exp: {кат: {sum, notes: {прим: сумма}}}, inc: {...}} в сумах. */
function totalsFromRows(rows, first, last) {
  const t = { exp: {}, inc: {} };
  rows.filter((r) => r.d >= first && r.d <= last && r.s !== 0 && !r.cashWallet).forEach((r) => {
    const kind = r.s < 0 ? 'exp' : 'inc', a = Math.abs(r.s), c = r.cat || 'Без категории';
    const n = c === 'Питание' ? foodGroup(r.note) : normNote(r.note);
    const node = t[kind][c] || (t[kind][c] = { sum: 0, notes: {} });
    node.sum += a;
    node.notes[n] = (node.notes[n] || 0) + a;
  });
  return t;
}
/** Экспорт, где есть весь месяц целиком (сделан не раньше последнего дня месяца). */
let EXPORT_LIST = null;
function allExports() {
  if (EXPORT_LIST) return EXPORT_LIST;
  EXPORT_LIST = [];
  const it = DriveApp.searchFiles("title contains 'MoneyLover' and (title contains 'Пластик' or title contains 'Итого') and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false");
  while (it.hasNext()) EXPORT_LIST.push(it.next());
  return EXPORT_LIST;
}
/**
 * Убирает в корзину лишние экспорты MoneyLover. Оставляет:
 *  - экспорты за длинный период (больше месяца, например годовой) — из них считается история;
 *  - самый свежий файл для каждого периода (например, последний за октябрь).
 * Файлы из корзины Google Диска можно восстановить в течение 30 дней.
 */
function cleanupExports() {
  props().setProperty('LAST_CLEAN', String(Date.now()));
  const newest = {};
  const files = allExports();
  files.forEach((f) => {
    const r = f.getName().match(/(\d{2}\/\d{2}\/\d{4})-(\d{2}\/\d{2}\/\d{4})/);
    if (!r) return;
    const k = r[1] + '-' + r[2];
    // «Итого» (все кошельки) важнее «Пластика» за тот же период, дальше — самый свежий
    const rank = (x) => (/Итого/.test(x.getName()) ? 1e15 : 0) + x.getDateCreated().getTime();
    if (!newest[k] || rank(f) > rank(newest[k])) newest[k] = f;
  });
  let trashed = 0;
  files.forEach((f) => {
    const r = f.getName().match(/(\d{2})\/(\d{2})\/(\d{4})-(\d{2})\/(\d{2})\/(\d{4})/);
    if (!r) return;
    const from = new Date(+r[3], +r[2] - 1, +r[1]), to = new Date(+r[6], +r[5] - 1, +r[4]);
    if ((to - from) / 864e5 > 35) return; // длинный период — оставляем
    if (newest[r[0]] === f) return; // самый свежий за этот период — оставляем
    if (Date.now() - f.getDateCreated().getTime() < 864e5) return; // сегодняшние не трогаем
    try { f.setTrashed(true); trashed++; } catch (e) { console.error(e); }
  });
  EXPORT_LIST = null;
  return trashed;
}

function findExportForMonth(first, last) {
  let best = null;
  allExports().forEach((f) => {
    const r = f.getName().match(/(\d{2})\/(\d{2})\/(\d{4})-(\d{2})\/(\d{2})\/(\d{4})/);
    if (!r) return;
    const from = new Date(+r[3], +r[2] - 1, +r[1]), to = new Date(+r[6], +r[5] - 1, +r[4]);
    if (from > first || to < last || f.getDateCreated() < last) return;
    if (!best || f.getDateCreated() > best.getDateCreated()) best = f;
  });
  return best;
}
/** Итоги закрытого месяца: из листа История, иначе из экспорта (и сохраняет в История). */
function monthTotals(first) {
  const key = ym(first), sh = sheet('История');
  const v = sh.getDataRange().getValues().slice(1).filter((r) => (r[0] instanceof Date ? ym(r[0]) : String(r[0]).replace(/^'/, '')) === key);
  if (v.length) {
    const t = { exp: {}, inc: {} };
    v.forEach((r) => {
      if (!r[2]) return;
      const node = t[r[1]][r[2]] || (t[r[1]][r[2]] = { sum: 0, notes: {} });
      node.sum += +r[4];
      node.notes[String(r[3])] = (node.notes[String(r[3])] || 0) + +r[4];
    });
    return t;
  }
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  const file = findExportForMonth(first, last);
  if (!file) return null;
  const t = totalsFromRows(readExportAll(file), first, last);
  const out = [];
  ['exp', 'inc'].forEach((kind) => Object.keys(t[kind]).forEach((c) => Object.keys(t[kind][c].notes).forEach((n) => out.push(["'" + key, kind, c, n, t[kind][c].notes[n]]))));
  if (!out.length) out.push(["'" + key, 'exp', '', '', 0]);
  sh.getRange(sh.getLastRow() + 1, 1, out.length, 5).setValues(out);
  return t;
}
/** Текущий месяц — из самого свежего экспорта, где он есть. */
function currentTotals(now) {
  const file = findExport(new Date(now.getTime() - 40 * 864e5), now);
  return file ? totalsFromRows(readExportAll(file), monthStart(now), now) : null;
}
function curMonth(now) {
  const t = currentTotals(now);
  return t ? { first: monthStart(now), t, partial: true } : null;
}
function last3() {
  const now = new Date(), res = [];
  for (let i = 3; i >= 1; i--) {
    const first = new Date(now.getFullYear(), now.getMonth() - i, 1);
    res.push({ first, t: monthTotals(first) });
  }
  return res;
}
// число для ячейки шириной 5: 13.9 / 101 / +9.5 / -15
const m1 = (v, signed) => { const p = signed && v >= 0 ? '+' : ''; const x = p + (v / 1e6).toFixed(1); return x.length > 4 ? p + Math.round(v / 1e6) : x; };
const sgn = (v) => (Math.abs(v) < 0.05e6 ? '0.0' : m1(v, true));
const pad = (s, n) => (String(s) + ' '.repeat(n)).slice(0, n);
const lpad = (s, n) => (' '.repeat(n) + String(s)).slice(-n);
const pct = (a, b) => (b ? Math.round((a - b) / b * 100) : 0);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const pctS = (a, b) => { const p = pct(a, b); return (p > 0 ? '+' : p < 0 ? '−' : '') + Math.abs(p) + '%'; };
const mm = (v) => (Math.abs(v) / 1e6).toFixed(1).replace('.', ',');
const signed = (v) => (v >= 0 ? '+' : '−') + mm(v);
const kindTotal = (t, kind) => Object.keys(t[kind]).reduce((a, c) => a + t[kind][c].sum, 0);
const catSum = (t, kind, c) => (t[kind][c] ? t[kind][c].sum : 0);
const noteSum = (t, kind, c, n) => (t[kind][c] && t[kind][c].notes[n]) || 0;

/**
 * Таблица по категориям MoneyLover с примечаниями-подкатегориями.
 * cols — 3 закрытых месяца (+ текущий). Δ — последний столбец (текущий месяц) к предыдущему.
 */
function catTable(kind, closed, cur, extra) {
  const cols = cur ? closed.concat([cur]) : closed;
  const label = (s, sub) => pad(sub ? ' ·' + s : (SHORT[s] || s), LW);
  const head = pad(kind === 'exp' ? 'Категория' : 'Доход', LW) + cols.map((m) => lpad(MON_S[m.first.getMonth()] + (m.partial ? '*' : ''), 5)).join('') + lpad('Δ', 5);
  const line = (lab, vals) => lab + vals.map((v) => lpad(m1(v), 5)).join('') + lpad(sgn(vals[vals.length - 1] - vals[vals.length - 2]), 5);
  const cats = {};
  cols.forEach((m) => Object.keys(m.t[kind]).forEach((c) => { cats[c] = 1; }));
  const total4 = (c) => cols.reduce((a, m) => a + catSum(m.t, kind, c), 0);
  const order = Object.keys(cats).sort((a, b) => total4(b) - total4(a));
  const body = [];
  let small = cols.map(() => 0);
  order.forEach((c) => {
    const vals = cols.map((m) => catSum(m.t, kind, c));
    if (Math.max.apply(null, vals) < 0.15e6) { small = small.map((s, i) => s + vals[i]); return; }
    body.push(line(label(c), vals));
    const notes = {};
    cols.forEach((m) => { if (m.t[kind][c]) Object.keys(m.t[kind][c].notes).forEach((n) => { notes[n] = 1; }); });
    const names = Object.keys(notes);
    if (names.length < 2 && (names[0] === NO_NOTE || !names.length)) return; // нет примечаний — подстроки не нужны
    const nt = (n) => cols.reduce((a, m) => a + noteSum(m.t, kind, c, n), 0);
    const sorted = names.sort((a, b) => nt(b) - nt(a));
    const maxShown = c === 'Питание' ? 6 : 4, minShown = c === 'Питание' ? 0.01e6 : 0.1e6;
    const shown = sorted.filter((n, i) => i < maxShown && Math.max.apply(null, cols.map((m) => noteSum(m.t, kind, c, n))) >= minShown);
    shown.forEach((n) => body.push(line(label(n === NO_NOTE && c === 'Зарплата' ? 'оклад' : n === NO_NOTE ? 'без прим.' : n, true), cols.map((m) => noteSum(m.t, kind, c, n)))));
    const restVals = cols.map((m, i) => vals[i] - shown.reduce((a, n) => a + noteSum(m.t, kind, c, n), 0));
    if (shown.length && Math.max.apply(null, restVals) >= 0.05e6) body.push(line(label('остальное', true), restVals));
  });
  if (Math.max.apply(null, small) > 0) body.push(line(label('Мелкие'), small));
  body.push(line(pad('ИТОГО', LW), cols.map((m) => kindTotal(m.t, kind))));
  const lines = body.concat(extra || []), blocks = [];
  let curB = [head];
  lines.forEach((l) => {
    if ((curB.join('\n').length + l.length) > 3300) { blocks.push(curB); curB = [head]; }
    curB.push(l);
  });
  blocks.push(curB);
  return blocks.map((b) => '<pre>' + esc(b.join('\n')) + '</pre>');
}
// Последний месяц (текущий, если он есть) сравниваем с каждым из прошлых.
function changeLines(months, kind) {
  const last = months[months.length - 1], a = kindTotal(last.t, kind), out = [];
  for (let i = months.length - 2; i >= 0; i--) {
    const b = kindTotal(months[i].t, kind);
    out.push(`• ${cap(MON_N[last.first.getMonth()])}${last.partial ? '*' : ''} к ${MON_DAT[months[i].first.getMonth()]}: <b>${signed(a - b)} млн (${pctS(a, b)})</b>`);
  }
  return out.join('\n');
}
function moversText(months, kind) {
  months = months.slice(-3);
  const b = months[1].t, a = months[2].t, cats = {};
  [a, b].forEach((t) => Object.keys(t[kind]).forEach((c) => { cats[c] = 1; }));
  const diffs = Object.keys(cats).map((c) => [c, catSum(a, kind, c) - catSum(b, kind, c), catSum(a, kind, c), catSum(b, kind, c)]);
  const up = diffs.filter((d) => d[1] > 0.3e6).sort((x, y) => y[1] - x[1]).slice(0, 3);
  const down = diffs.filter((d) => d[1] < -0.3e6).sort((x, y) => x[1] - y[1]).slice(0, 4);
  const mon = MON_PREP[months[2].first.getMonth()];
  let t = '';
  if (up.length) t += `\n\n<b>${kind === 'exp' ? 'Выросло' : 'Больше пришло'} в ${mon}:</b>\n` + up.map((d) => `${kind === 'exp' ? '🔴' : '🟢'} ${d[0]}: +${mm(d[1])} млн (${mm(d[2])} против ${mm(d[3])})`).join('\n');
  if (down.length) t += `\n\n<b>${kind === 'exp' ? 'Уменьшилось' : 'Меньше пришло'}:</b>\n${kind === 'exp' ? '🟢' : '🔴'} ` + down.map((d) => `${d[0]} −${mm(d[1])}`).join(' · ') + ' млн';
  return t;
}
/** Ручное обновление: забываем кэш, заново ищем экспорты и показываем, какой файл взят за каждый месяц. */
function refreshText() {
  clearHistory();
  EXPORT_LIST = null;
  const now = new Date(), tz = Session.getScriptTimeZone();
  const when = (f) => Utilities.formatDate(f.getDateCreated(), tz, 'dd.MM HH:mm');
  const nm = (f) => { const n = f.getName(), p = n.match(/\d{2}\/\d{2}\/\d{4}-\d{2}\/\d{2}\/\d{4}/); return esc((/Итого/.test(n) ? 'Итого ' : 'Пластик ') + (p ? p[0] : n)); };
  const lines = [];
  for (let i = 3; i >= 1; i--) {
    const first = new Date(now.getFullYear(), now.getMonth() - i, 1), last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
    const f = findExportForMonth(first, last);
    lines.push(f ? `✅ ${cap(MON_N[first.getMonth()])}: ${nm(f)} (выгружен ${when(f)})`
      : `❌ ${cap(MON_N[first.getMonth()])}: нет полного экспорта`);
    if (f) monthTotals(first);
  }
  const cf = findExport(new Date(now.getTime() - 40 * 864e5), now);
  lines.push(cf ? `✅ ${cap(MON_N[now.getMonth()])} (идёт): ${nm(cf)} (выгружен ${when(cf)})`
    : `❌ ${cap(MON_N[now.getMonth()])} (идёт): нет экспорта за этот месяц`);
  const bad = lines.some((l) => l[0] === '❌');
  return '<b>🔄 Данные обновлены</b>\n' + lines.join('\n') +
    (bad ? '\n\nДля ❌ выгрузите MoneyLover на Диск: «Итого» → Экспорт → период за этот месяц целиком (для прошлых — уже после конца месяца), потом снова 🔄.' : '') +
    '\n\nТеперь нажмите 📈 Расходы или 💰 Доходы.';
}
function missingText(months) {
  const miss = months.filter((m) => !m.t);
  return miss.length ? 'Нет полного экспорта MoneyLover за: ' + miss.map((m) => MON_N[m.first.getMonth()]).join(', ') +
    '. Выгрузите на Диск экспорт за весь период (или за каждый из этих месяцев целиком) и нажмите кнопку ещё раз.' : '';
}
function footnote(now, cm, more) {
  return `<i>млн сум; ${cm ? `${MON_S[now.getMonth()]}* — 1–${now.getDate()} число; ` : ''}Δ — ${cm ? MON_N[now.getMonth()] : 'последний месяц'} к ${MON_DAT[(now.getMonth() + (cm ? 11 : 10)) % 12]}; «·» — примечания${more ? '; ' + more : ''}</i>`;
}

function expensesText() {
  const months = last3();
  const miss = missingText(months);
  if (miss) return miss;
  const now = new Date(), cm = curMonth(now), cur = cm && cm.t;
  const tb = catTable('exp', months, cm);
  const parts = tb.map((b, i) => (i ? '' : '<b>📈 Расходы по категориям MoneyLover</b>\n') + b);
  const all = cm ? months.concat([cm]) : months;
  let t = footnote(now, cm) + '\n\n<b>Сравнение:</b>\n' + changeLines(all, 'exp') + moversText(all, 'exp');
  if (cur) {
    const a = months[2].t, days = now.getDate(), dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const loans = (x) => catSum(x, 'exp', 'Погашение');
    const noLoans = kindTotal(cur, 'exp') - loans(cur), prevNoLoans = kindTotal(a, 'exp') - loans(a);
    t += `\n\n<b>${cap(MON_N[now.getMonth()])} (идёт, 1–${days}):</b> уже ${mm(kindTotal(cur, 'exp'))} млн, из них погашение кредитов ${mm(loans(cur))} млн.` +
      `\nБез кредитов в том же темпе выйдет ~${mm(noLoans / days * dim)} млн за месяц (в ${MON_PREP[months[2].first.getMonth()]} — ${mm(prevNoLoans)} млн).`;
  }
  t += cashWalletText(now);
  const top = cur ? topText(now, months, cur) : '';
  return parts.concat([t]).concat(top ? [top] : []);
}
/** Самые крупные траты текущего месяца и сколько уходило на ту же категорию в 3 прошлых месяцах. */
function topText(now, months, cur, n) {
  const file = findExport(new Date(now.getTime() - 40 * 864e5), now);
  if (!file) return '';
  const first = monthStart(now);
  const rows = readExportAll(file).filter((r) => r.d >= first && r.d <= now && r.s < 0 && !r.cashWallet && !/^(Погашение|Наличка)$/.test(r.cat))
    .sort((x, y) => x.s - y.s).slice(0, n || 10);
  if (!rows.length) return '';
  const seen = {};
  const lines = rows.map((r, i) => {
    const c = r.cat || 'Без категории', note = r.note ? ' — ' + esc(r.note) : '';
    const past = months.map((m) => `${MON_S[m.first.getMonth()]} ${mm(catSum(m.t, 'exp', c))}`).join(' · ');
    const avg = months.reduce((a, m) => a + catSum(m.t, 'exp', c), 0) / months.length;
    const flag = !avg ? ' 🆕' : -r.s > avg ? ' 🔴' : '';
    const head = `${i + 1}. <b>${mm(-r.s)} млн</b> · ${r.d.getDate()} ${MON[r.d.getMonth()]} · ${esc(c)}${note}${flag}`;
    if (seen[c]) return head;
    seen[c] = 1;
    return head + `\n    <i>${esc(c)}: сейчас ${mm(catSum(cur, 'exp', c))} · ${past}</i>`;
  });
  return `<b>💸 Самые крупные траты в ${MON_PREP[now.getMonth()]}</b>\n` + lines.join('\n') +
    '\n\n<i>Курсивом — вся категория: сейчас и в 3 прошлых месяцах, млн. 🔴 — одна покупка больше, чем обычно уходит на категорию за месяц; 🆕 — в прошлые 3 месяца на это не тратили. Кредиты и снятие наличных не входят — они в таблице выше.</i>';
}
/** Справка: на что ушли наличные (кошелёк «Наличка») в текущем месяце. В итоги не входит — там уже есть снятие. */
function cashWalletText(now) {
  const file = findExport(new Date(now.getTime() - 40 * 864e5), now);
  if (!file) return '';
  const ms = monthStart(now), rows = readExportAll(file).filter((r) => r.d >= ms && r.d <= now);
  const out = rows.filter((r) => r.cashWallet && r.s < 0);
  const took = rows.filter((r) => !r.cashWallet && r.cat === 'Наличка' && r.s < 0).reduce((a, r) => a - r.s, 0);
  if (!out.length && !took) return '';
  const spent = out.reduce((a, r) => a - r.s, 0);
  const by = {};
  out.forEach((r) => { const key = r.cat + (r.note ? ' · ' + r.note : ''); by[key] = (by[key] || 0) - r.s; });
  const list = Object.keys(by).sort((a, b) => by[b] - by[a]).slice(0, 6).map((x) => `• ${esc(x)} — ${k(by[x])}`).join('\n');
  return `\n\n<b>💵 Наличные в ${MON_PREP[now.getMonth()]}:</b> снято ${k(took)}, записано трат из кошелька «Наличка» ${k(spent)}` +
    (took > spent ? ` (не записано ${k(took - spent)})` : '') + (list ? '\n' + list : '');
}

function incomeText() {
  const months = last3();
  const miss = missingText(months);
  if (miss) return miss;
  const now = new Date(), cm = curMonth(now), cur = cm && cm.t;
  const cols = cm ? months.concat([cm]) : months;
  const rest = (t) => kindTotal(t, 'inc') - kindTotal(t, 'exp');
  const extra = [
    pad('Расходы', LW) + cols.map((m) => lpad(m1(kindTotal(m.t, 'exp')), 5)).join(''),
    pad('Остаток', LW) + cols.map((m) => lpad(m1(rest(m.t), true), 5)).join(''),
  ];
  const notes = [];
  const bon = months.map((m) => noteSum(m.t, 'inc', 'Зарплата', 'Бонус'));
  if (bon[2] < bon[1] && bon[1] < bon[0]) notes.push(`🟡 Бонус снижается 3-й месяц подряд: ${bon.map(mm).join(' → ')} млн`);
  else if (bon[2] > bon[1]) notes.push(`🟢 Бонус вырос: ${mm(bon[1])} → ${mm(bon[2])} млн`);
  months.forEach((m) => { if (rest(m.t) < 0) notes.push(`🔴 В ${MON_PREP[m.first.getMonth()]} расходы больше доходов на ${mm(rest(m.t))} млн`); });
  const best = months.slice().sort((x, y) => rest(y.t) - rest(x.t))[0];
  if (rest(best.t) > 0) notes.push(`🟢 Лучший остаток — ${MON_N[best.first.getMonth()]}: +${mm(rest(best.t))} млн`);
  let t = '<b>💰 Доходы по категориям MoneyLover</b>\n' + catTable('inc', months, cm, extra).join('\n') + footnote(now, cm) +
    '\n\n<b>Сравнение:</b>\n' + changeLines(cols, 'inc') + moversText(cols, 'inc') +
    (notes.length ? '\n\n' + notes.join('\n') : '');
  if (cur) t += `\n\n<b>${cap(MON_N[now.getMonth()])} (идёт):</b> пришло ${mm(kindTotal(cur, 'inc'))} млн, из них зарплата ${mm(catSum(cur, 'inc', 'Зарплата'))} млн.`;
  t += salaryText(cols);
  return t;
}
/** Зарплата: текущий месяц против каждого из прошлых — всего и по примечаниям (оклад, бонус…). */
function salaryText(cols) {
  const C = 'Зарплата', last = cols[cols.length - 1], prev = cols.slice(0, -1);
  if (!cols.some((m) => catSum(m.t, 'inc', C))) return '';
  const lab = `${cap(MON_N[last.first.getMonth()])}${last.partial ? '*' : ''}`;
  const cmp = (f) => prev.slice().reverse().map((m) => {
    const a = f(last.t), b = f(m.t);
    return `${MON_DAT[m.first.getMonth()]}: ${signed(a - b)}${b ? ` (${pctS(a, b)})` : ''}`;
  }).join(' · ');
  const notes = {};
  cols.forEach((m) => Object.keys((m.t.inc[C] || { notes: {} }).notes).forEach((n) => { notes[n] = (notes[n] || 0) + noteSum(m.t, 'inc', C, n); }));
  let t = `\n\n<b>💼 Зарплата — ${lab} против прошлых месяцев</b>\n` +
    `<b>Всего:</b> ${lab} ${mm(catSum(last.t, 'inc', C))} млн; ${prev.map((m) => `${MON_S[m.first.getMonth()]} ${mm(catSum(m.t, 'inc', C))}`).join(' · ')}\n` +
    `   к ${cmp((x) => catSum(x, 'inc', C))} млн`;
  Object.keys(notes).sort((x, y) => notes[y] - notes[x]).forEach((n) => {
    const f = (x) => noteSum(x, 'inc', C, n);
    t += `\n<b>${esc(n === NO_NOTE ? 'Оклад' : n)}:</b> ${lab} ${mm(f(last.t))}; ${prev.map((m) => `${MON_S[m.first.getMonth()]} ${mm(f(m.t))}`).join(' · ')}\n   к ${cmp(f)} млн`;
  });
  if (last.partial) t += '\n<i>* месяц ещё идёт — часть выплат может прийти позже.</i>';
  return t;
}

// ===== Запуск =====
/** Запустите один раз: удаляет вебхук и ставит расписание — опрос Telegram раз в минуту. */
function setup() {
  if (!P('TOKEN')) throw new Error('Сначала добавьте TOKEN в «Свойства скрипта» (Настройки проекта).');
  sheet('История');
  // Работаем без вебхука: удаляем его и сбрасываем застрявшие сообщения
  const r = tg('deleteWebhook', { drop_pending_updates: true });
  console.log('deleteWebhook:', JSON.stringify(r));
  props().deleteProperty('OFFSET');
  props().setProperty('RULES', RULES_VERSION);
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('poll').timeBased().everyMinutes(1).create();
  console.log('Готово. Бот проверяет сообщения раз в минуту — напишите ему /start и подождите до минуты.');
}
