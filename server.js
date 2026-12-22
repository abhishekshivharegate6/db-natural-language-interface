// DB Chat: ask your MySQL / Aurora MySQL database questions in plain English.
// Read-only. Runs locally on http://127.0.0.1:<PORT>.

const http = require('http');
const fs = require('fs');
const path = require('path');

loadEnvFile(path.join(__dirname, '.env'));

const mysql = require('mysql2/promise');
const { checkReadOnly } = require('./lib/sqlguard');
const { runClaude, extractJson } = require('./lib/claude');

const cfg = {
  port: Number(process.env.PORT || 3456),
  maxRows: Number(process.env.MAX_ROWS || 500),
  queryTimeoutMs: Number(process.env.QUERY_TIMEOUT_MS || 15000),
  model: process.env.CLAUDE_MODEL || '',
  summarize: (process.env.SUMMARIZE || 'true').toLowerCase() !== 'false',
  summaryRows: Number(process.env.SUMMARY_ROWS || 50),
  maxSchemaChars: Number(process.env.MAX_SCHEMA_CHARS || 60000),
};

for (const key of ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_DB']) {
  if (!process.env[key]) {
    console.error(`Missing ${key}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
}

let ssl;
if (process.env.MYSQL_SSL_CA) {
  ssl = { ca: fs.readFileSync(process.env.MYSQL_SSL_CA, 'utf8') };
} else if ((process.env.MYSQL_SSL || '').toLowerCase() === 'insecure') {
  ssl = { rejectUnauthorized: false };
}

const pool = mysql.createPool({
  host: process.env.MYSQL_HOST,
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASS || '',
  database: process.env.MYSQL_DB,
  ssl,
  connectionLimit: 3,
  multipleStatements: false,
  dateStrings: true,
  supportBigNumbers: true,
  bigNumberStrings: true,
  connectTimeout: 10000,
});

// ---------- Schema ----------

let schema = null; // { database, tables: [{name, rows, comment, columns:[{name,type,key,ref}]}], text }

async function loadSchema() {
  const [cols] = await pool.query(
    `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c, c.COLUMN_TYPE AS ty, c.COLUMN_KEY AS k
       FROM information_schema.COLUMNS c
      WHERE c.TABLE_SCHEMA = DATABASE()
      ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`
  );
  const [tabs] = await pool.query(
    `SELECT TABLE_NAME AS t, TABLE_ROWS AS r, TABLE_COMMENT AS cm, TABLE_TYPE AS tt
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()`
  );
  const [fks] = await pool.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, REFERENCED_TABLE_NAME AS rt, REFERENCED_COLUMN_NAME AS rc
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`
  );

  const fkMap = new Map(fks.map((f) => [`${f.t}.${f.c}`, `${f.rt}.${f.rc}`]));
  const tabMap = new Map(tabs.map((t) => [t.t, t]));
  const tables = new Map();
  for (const col of cols) {
    if (!tables.has(col.t)) {
      const info = tabMap.get(col.t) || {};
      tables.set(col.t, {
        name: col.t,
        rows: info.r == null ? null : Number(info.r),
        comment: info.cm || '',
        view: info.tt === 'VIEW',
        columns: [],
      });
    }
    tables.get(col.t).columns.push({
      name: col.c,
      type: col.ty,
      key: col.k || '',
      ref: fkMap.get(`${col.t}.${col.c}`) || '',
    });
  }

  const list = [...tables.values()];
  let text = list
    .map((t) => {
      const colText = t.columns
        .map((c) => `${c.name} ${c.type}${c.key === 'PRI' ? ' PK' : ''}${c.ref ? ` -> ${c.ref}` : ''}`)
        .join(', ');
      const meta = [t.view ? 'view' : null, t.rows != null ? `~${t.rows} rows` : null, t.comment || null]
        .filter(Boolean)
        .join('; ');
      return `${t.name}(${colText})${meta ? `  -- ${meta}` : ''}`;
    })
    .join('\n');
  if (text.length > cfg.maxSchemaChars) {
    text = text.slice(0, cfg.maxSchemaChars) + '\n-- (schema truncated: too many tables to include all)';
  }

  const [[{ db }]] = await pool.query('SELECT DATABASE() AS db');
  schema = { database: db, tables: list, text };
  return schema;
}

// ---------- Running SQL (read-only) ----------

function cleanValue(v) {
  if (Buffer.isBuffer(v)) {
    return v.length <= 32 ? `0x${v.toString('hex')}` : `<binary ${v.length} bytes>`;
  }
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return v;
}

async function runReadOnly(rawSql) {
  const check = checkReadOnly(rawSql);
  if (!check.ok) {
    const err = new Error(check.reason);
    err.kind = 'guard';
    throw err;
  }
  const conn = await pool.getConnection();
  let healthy = true;
  const started = Date.now();
  try {
    try {
      await conn.query('SET SESSION max_execution_time = ?', [cfg.queryTimeoutMs]);
    } catch {
      /* older MySQL: fall back to the client-side timeout below */
    }
    await conn.query('START TRANSACTION READ ONLY');
    const [rows, fields] = await conn.query({
      sql: check.sql,
      rowsAsArray: true,
      timeout: cfg.queryTimeoutMs + 2000,
    });
    await conn.query('ROLLBACK');
    const ms = Date.now() - started;
    if (!Array.isArray(rows)) {
      return { columns: [], rows: [], rowCount: 0, truncated: false, ms, sql: check.sql };
    }
    const columns = (fields || []).map((f) => f.name);
    const rowCount = rows.length;
    const kept = rows.slice(0, cfg.maxRows).map((r) => r.map(cleanValue));
    return { columns, rows: kept, rowCount, truncated: rowCount > cfg.maxRows, ms, sql: check.sql };
  } catch (e) {
    healthy = false;
    e.kind = e.kind || 'db';
    throw e;
  } finally {
    if (healthy) conn.release();
    else {
      try { await conn.query('ROLLBACK'); } catch { /* ignore */ }
      conn.destroy();
    }
  }
}

// ---------- Prompts ----------

function sqlPrompt(question, history, previousAttempt) {
  const hist = (history || [])
    .slice(-6)
    .map((h, i) => `Q${i + 1}: ${h.question}\nSQL${i + 1}: ${h.sql || '(none)'}\nAnswer${i + 1}: ${(h.answer || '').slice(0, 400)}`)
    .join('\n\n');

  return `You turn questions about a MySQL database into ONE read-only SQL query.
Database: ${schema.database} (MySQL / Amazon Aurora MySQL)

Schema (table(column type, ...), PK = primary key, -> = foreign key):
${schema.text}

Rules:
- Write exactly one statement: SELECT, WITH ... SELECT, SHOW, DESCRIBE or EXPLAIN.
- Never write INSERT, UPDATE, DELETE, DDL, SET, CALL, SELECT ... INTO, or anything that changes data.
- Use only tables and columns from the schema above. Quote identifiers with backticks when needed.
- Unless the question asks for everything, add LIMIT ${Math.min(cfg.maxRows, 200)} or less to queries that can return many rows.
- Prefer clear column aliases so the result table is easy to read.
- If the question can be answered from the schema alone (e.g. "what tables are there?"), you may set "sql" to null and answer directly.
- If the question is ambiguous, make a reasonable assumption and say it in "explanation".
- This tool is read-only. If the user asks to add, change or delete data, set "sql" to null and say in "answer" that this tool can only read data (you may show what the query would look like as plain text).
${hist ? `\nEarlier in this conversation (use for follow-up questions):\n${hist}\n` : ''}${
    previousAttempt
      ? `\nYour previous attempt failed.\nSQL: ${previousAttempt.sql}\nError: ${previousAttempt.error}\nFix it.\n`
      : ''
  }
Question: ${question}

Reply with ONLY a JSON object, no other text:
{"sql": "<the query or null>", "explanation": "<one short sentence on what the query does or any assumption>", "answer": "<only when sql is null: the answer>"}`;
}

function summaryPrompt(question, result) {
  const sample = result.rows.slice(0, cfg.summaryRows).map((r) =>
    Object.fromEntries(result.columns.map((c, i) => [c, r[i]]))
  );
  let sampleText = JSON.stringify(sample);
  if (sampleText.length > 15000) sampleText = sampleText.slice(0, 15000) + ' ...(cut)';
  return `A user asked a question about their database. A query was run and returned the result below.
Answer the question in plain language, in 1 to 4 short sentences. Lead with the direct answer (numbers, names).
Don't describe the SQL. Don't invent anything that isn't in the result. If the result is empty, say so plainly.
${result.rowCount > sample.length ? `Note: the query returned ${result.rowCount} rows; only the first ${sample.length} are shown here. The user can see the full table.` : ''}

Question: ${question}
SQL: ${result.sql}
Rows returned: ${result.rowCount}
Result (JSON): ${sampleText}

Reply with only the answer text.`;
}

// ---------- Ask flow ----------

async function ask(question, history) {
  if (!schema) await loadSchema();
  const timings = {};
  let attempt = null;
  let plan;
  let result;

  for (let tries = 0; tries < 2; tries++) {
    const t0 = Date.now();
    const reply = await runClaude(sqlPrompt(question, history, attempt), { model: cfg.model });
    timings.claudeSqlMs = (timings.claudeSqlMs || 0) + (Date.now() - t0);
    try {
      plan = extractJson(reply);
    } catch {
      attempt = { sql: '(not JSON)', error: 'Reply was not a JSON object. Return only JSON.' };
      continue;
    }
    if (!plan.sql) {
      return { question, sql: null, explanation: plan.explanation || '', answer: plan.answer || plan.explanation || '', timings };
    }
    try {
      result = await runReadOnly(plan.sql);
      break;
    } catch (e) {
      attempt = { sql: plan.sql, error: e.message };
      // A guard block means the request itself was a write: don't retry into a different question.
      if (tries === 1 || e.kind === 'guard') {
        return {
          question,
          sql: plan.sql,
          explanation: plan.explanation || '',
          error: (e.kind === 'guard' ? 'Blocked by read-only guard: ' : 'Database error: ') + e.message,
          timings,
        };
      }
    }
  }
  if (!result) {
    return { question, sql: plan && plan.sql, error: 'Claude could not produce a usable query. Try rephrasing.', timings };
  }

  let answer = '';
  if (cfg.summarize) {
    const t1 = Date.now();
    try {
      answer = (await runClaude(summaryPrompt(question, result), { model: cfg.model })).trim();
    } catch (e) {
      answer = `(Couldn't write a summary: ${e.message})`;
    }
    timings.claudeSummaryMs = Date.now() - t1;
  }
  timings.queryMs = result.ms;

  return {
    question,
    sql: result.sql,
    explanation: plan.explanation || '',
    answer,
    columns: result.columns,
    rows: result.rows,
    rowCount: result.rowCount,
    truncated: result.truncated,
    timings,
  };
}

// ---------- HTTP ----------

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Invalid JSON')); }
    });
  });
}

const INDEX = path.join(__dirname, 'public', 'index.html');

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/') {
      return send(res, 200, fs.readFileSync(INDEX, 'utf8'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/schema') {
      if (!schema) await loadSchema();
      return send(res, 200, { database: schema.database, tables: schema.tables, summarize: cfg.summarize, maxRows: cfg.maxRows });
    }
    if (req.method === 'POST' && url.pathname === '/api/schema/refresh') {
      await loadSchema();
      return send(res, 200, { database: schema.database, tables: schema.tables, summarize: cfg.summarize, maxRows: cfg.maxRows });
    }
    if (req.method === 'POST' && url.pathname === '/api/ask') {
      const { question, history } = await readBody(req);
      if (!question || typeof question !== 'string') return send(res, 400, { error: 'Missing question' });
      const out = await ask(question.trim(), Array.isArray(history) ? history : []);
      return send(res, 200, out);
    }
    if (req.method === 'POST' && url.pathname === '/api/run') {
      const { sql } = await readBody(req);
      try {
        const r = await runReadOnly(sql);
        return send(res, 200, { sql: r.sql, columns: r.columns, rows: r.rows, rowCount: r.rowCount, truncated: r.truncated, timings: { queryMs: r.ms } });
      } catch (e) {
        return send(res, 200, { sql, error: (e.kind === 'guard' ? 'Blocked by read-only guard: ' : 'Database error: ') + e.message });
      }
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
});

// Only listen on this computer, never on the network.
server.listen(cfg.port, '127.0.0.1', async () => {
  console.log(`DB Chat running at http://127.0.0.1:${cfg.port}`);
  try {
    const s = await loadSchema();
    console.log(`Connected to "${s.database}" (${s.tables.length} tables/views). Read-only mode.`);
  } catch (e) {
    console.error(`Could not read the database schema: ${e.message}`);
    console.error('Check your VPN, .env settings and that the user can read information_schema.');
  }
});

// ---------- tiny .env loader (no extra dependency) ----------
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let val = m[2];
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = val;
  }
}
