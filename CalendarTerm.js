
/** Admin-managed school calendar and academic terms (cached + cache invalidation). */
const CT_CAL_HEADERS_ = ['Date', 'Day_Type', 'Description', 'Is_School_Day'];
const CT_TERM_HEADERS_ = ['Academic_Year', 'Term', 'Start_Date', 'End_Date'];

function ctSheet_(name, headers) {
  const sheet = getRequiredSheet(name);
  if (sheet.getLastRow() === 0) sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  const existing = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
  headers.forEach(h => {
    if (!existing.includes(h)) {
      throw new Error(name + ' sheet is missing column ' + h + '. Add it to row 1 (existing data was not modified).');
    }
  });
  return { sheet, headers: existing };
}

function ctIso_(value) {
  const d = attDate_(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || isNaN(Date.parse(d + 'T12:00:00Z')) ||
      new Date(d + 'T12:00:00Z').toISOString().slice(0, 10) !== d) {
    throw new Error('Invalid date: ' + value);
  }
  return d;
}

function ctWrite_(sheet, headers, obj) {
  sheet.getRange(sheet.getLastRow() + 1, 1, 1, headers.length).setValues([
    headers.map(h => Object.prototype.hasOwnProperty.call(obj, h) ? obj[h] : '')
  ]);
}

function ctAudit_(user, action, details, targetType, targetId, oldValue, newValue, reason) {
  const sh = getRequiredSheet('Audit_Log');
  const headers = attHeaders_(sh, []);
  const who = String(user.username || user.name || 'Admin');
  const auditId = Utilities.getUuid();
  const actionName = String(action || '').toUpperCase();
  const targetIdFromDetails = String(details || '').trim().split(/[ |]/)[0].slice(0, 100);
  const targetTypeFromAction = targetType || (actionName.indexOf('STUDENT_') === 0 ? 'STUDENT'
    : actionName.indexOf('CLASS_') === 0 ? 'CLASS'
    : actionName.indexOf('TEACHER_') === 0 ? 'TEACHER'
    : actionName.indexOf('CALENDAR_') === 0 ? 'CALENDAR'
    : actionName.indexOf('TERM_') === 0 ? 'ACADEMIC_TERM'
    : actionName.indexOf('POLICY_') >= 0 ? 'POLICY' : 'SYSTEM');
  const record = {
    Log_ID: auditId,
    Audit_ID: auditId,
    Timestamp: new Date(),
    Date: attToday_(),
    Action: action,
    Event: action,
    Actor: who,
    Username: who,
    Performed_By: who,
    Target_Type: targetType || targetTypeFromAction,
    Target_ID: targetId || targetIdFromDetails,
    Old_Value: oldValue || '',
    New_Value: newValue || '',
    Details: details,
    Reason: reason || details
  };
  ctWrite_(sh, headers, record);
}

function adminGetCalendarTerms(token, year) {
  authRequire_(token, 'ADMIN');
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw new Error('Invalid year');

  const calendar = getCalendarCached_()
    .filter(r => r.date.startsWith(String(y)))
    .sort((a, b) => a.date.localeCompare(b.date));

  const terms = getTermsCached_()
    .filter(r => r.year === y)
    .map(r => ({ term: r.term, start: r.start, end: r.end }))
    .sort((a, b) => a.start.localeCompare(b.start));

  return { calendar, terms };
}

function adminSaveCalendarDay(token, date, type, description) {
  const user = authRequire_(token, 'ADMIN');
  const d = ctIso_(date), t = String(type || '').toUpperCase();
  if (!['HOLIDAY', 'CLOSED', 'SCHOOL_DAY'].includes(t)) throw new Error('Invalid calendar type');
  const desc = String(description || '').trim();
  if (!desc || desc.length > 200) throw new Error('Description required (max 200 characters).');

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('System busy');
  try {
    const { sheet, headers } = ctSheet_('School_Calendar', CT_CAL_HEADERS_);
    appBumpCacheVersion_('CAL');
    if (getCalendarCached_().some(r => r.date === d)) {
      throw new Error('This date already has an entry. Delete it first to replace it.');
    }
    const record = {
      Date: d, Calendar_Date: d, Day_Type: t, Type: t, Status: t,
      Description: desc, Is_School_Day: t === 'SCHOOL_DAY'
    };
    const row = sheet.getLastRow() + 1;
    ctWrite_(sheet, headers, record);
    try {
      ctAudit_(user, 'CALENDAR_CREATED', d + ' ' + t + ' ' + desc, 'CALENDAR', d, '', t + ' ' + desc, 'Calendar entry created');
    } catch (e) {
      sheet.deleteRow(row);
      appBumpCacheVersion_('CAL');
      throw e;
    }
    appBumpCacheVersion_('CAL');
    return { success: true };
  } finally {
    lock.releaseLock();
  }
}

function adminDeleteCalendarDay(token, date) {
  const user = authRequire_(token, 'ADMIN'), d = ctIso_(date);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('System busy');
  try {
    const { sheet } = ctSheet_('School_Calendar', CT_CAL_HEADERS_);
    const rows = sheet.getDataRange().getValues(), headers = rows[0].map(String);
    const idx = headers.indexOf('Date') >= 0 ? headers.indexOf('Date') : headers.indexOf('Calendar_Date');
    const found = [];
    for (let i = 1; i < rows.length; i++) {
      if (attDate_(rows[i][idx]) === d) found.push(i + 1);
    }
    if (found.length !== 1) throw new Error('Expected exactly one entry for this date.');
    ctAudit_(user, 'CALENDAR_DELETED', d, 'CALENDAR', d, 'Configured', 'Deleted', 'Calendar entry deleted');
    sheet.deleteRow(found[0]);
    appBumpCacheVersion_('CAL');
    return { success: true };
  } finally {
    lock.releaseLock();
  }
}

function adminSaveAcademicTerm(token, year, term, start, end) {
  const user = authRequire_(token, 'ADMIN'), y = Number(year), name = String(term || '').trim();
  const a = ctIso_(start), b = ctIso_(end);
  if (!Number.isInteger(y) || y < 2000 || y > 2100 || !name || name.length > 50 ||
      a > b || Number(a.slice(0, 4)) !== y || Number(b.slice(0, 4)) !== y) {
    throw new Error('Invalid term/year/date range.');
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('System busy');
  try {
    const { sheet, headers } = ctSheet_('Academic_Terms', CT_TERM_HEADERS_);
    appBumpCacheVersion_('TERM');
    const terms = getTermsCached_().filter(r => r.year === y);
    if (terms.some(r => r.term.toLowerCase() === name.toLowerCase())) {
      throw new Error('Term name already exists for this year.');
    }
    if (terms.some(r => a <= r.end && b >= r.start)) {
      throw new Error('Term overlaps an existing term.');
    }
    const row = sheet.getLastRow() + 1;
    ctWrite_(sheet, headers, { Academic_Year: y, Term: name, Start_Date: a, End_Date: b });
    try {
      ctAudit_(user, 'TERM_CREATED', y + ' ' + name + ' ' + a + ' to ' + b, 'ACADEMIC_TERM', y + ' ' + name, '', a + ' to ' + b, 'Academic term created');
    } catch (e) {
      sheet.deleteRow(row);
      appBumpCacheVersion_('TERM');
      throw e;
    }
    appBumpCacheVersion_('TERM');
    return { success: true };
  } finally {
    lock.releaseLock();
  }
}
