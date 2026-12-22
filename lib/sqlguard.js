// Read-only SQL guard.
// This is one of several layers. The real safety net is a database user that
// only has SELECT rights, plus the READ ONLY transaction the server opens.

const ALLOWED_START = /^\s*(SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN)\b/i;

const FORBIDDEN = new RegExp(
  '\\b(' +
    [
      // REPLACE is left out on purpose: REPLACE() is a common string function,
      // and a REPLACE statement is already blocked by the start-of-query check.
      'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'LOAD_FILE',
      'DROP', 'ALTER', 'CREATE', 'TRUNCATE', 'RENAME',
      'GRANT', 'REVOKE', 'CALL', 'EXECUTE', 'PREPARE', 'DEALLOCATE',
      'LOAD', 'HANDLER', 'LOCK', 'UNLOCK', 'SET', 'DO', 'KILL',
      'SHUTDOWN', 'FLUSH', 'RESET', 'PURGE', 'INSTALL', 'UNINSTALL',
      'OPTIMIZE', 'REPAIR', 'ANALYZE', 'SLEEP', 'BENCHMARK', 'GET_LOCK',
      'OUTFILE', 'DUMPFILE', 'INTO',
    ].join('|') +
    ')\\b',
  'i'
);

// Replace string literals, quoted identifiers and comments so keywords inside
// them (e.g. WHERE status = 'DELETED') don't trigger false alarms.
function stripLiteralsAndComments(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    // Executable comments /*! ... */ and optimizer hints /*+ ... */ run code in MySQL.
    if (c === '/' && next === '*') {
      if (sql[i + 2] === '!' || sql[i + 2] === '+') {
        throw new Error('MySQL executable comments (/*! */ or /*+ */) are not allowed');
      }
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) throw new Error('Unclosed comment');
      out += ' ';
      i = end + 2;
      continue;
    }
    if ((c === '-' && next === '-') || c === '#') {
      const end = sql.indexOf('\n', i);
      out += ' ';
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      let j = i + 1;
      while (j < n) {
        if (sql[j] === '\\' && quote !== '`') { j += 2; continue; }
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) { j += 2; continue; } // doubled quote escape
          break;
        }
        j++;
      }
      if (j >= n) throw new Error('Unclosed quote in SQL');
      out += quote === '`' ? ' _ident_ ' : ' _str_ ';
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function checkReadOnly(rawSql) {
  if (typeof rawSql !== 'string' || !rawSql.trim()) {
    return { ok: false, reason: 'Empty SQL' };
  }
  let stripped;
  try {
    stripped = stripLiteralsAndComments(rawSql);
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  // Allow trailing semicolons only.
  const body = stripped.replace(/[;\s]+$/, '');
  if (body.includes(';')) {
    return { ok: false, reason: 'Only one statement at a time is allowed' };
  }
  if (!ALLOWED_START.test(body)) {
    return { ok: false, reason: 'Only SELECT, WITH, SHOW, DESCRIBE and EXPLAIN queries are allowed' };
  }
  const bad = body.match(FORBIDDEN);
  if (bad) {
    return { ok: false, reason: `Blocked keyword in read-only mode: ${bad[1].toUpperCase()}` };
  }
  // Return the original SQL minus trailing semicolons/whitespace.
  const sql = rawSql.replace(/[;\s]+$/, '');
  return { ok: true, sql };
}

module.exports = { checkReadOnly };
