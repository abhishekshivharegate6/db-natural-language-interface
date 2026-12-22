const assert = require('assert');
const { checkReadOnly } = require('../lib/sqlguard');

const allowed = [
  'SELECT * FROM orders LIMIT 10',
  'select count(*) from users;',
  "SELECT * FROM orders WHERE status = 'DELETED'",
  "SELECT REPLACE(name, 'a', 'b') FROM t",
  'SELECT `update`, `delete` FROM t',
  'SELECT updated_at, created_at FROM t ORDER BY id DESC',
  'WITH x AS (SELECT 1 AS a) SELECT * FROM x',
  'SHOW TABLES',
  'DESCRIBE orders',
  'EXPLAIN SELECT * FROM orders',
  "SELECT FIND_IN_SET('b', 'a,b,c')",
  '-- top customers\nSELECT * FROM customers',
  "SELECT 'it''s; fine' AS s",
];

const blocked = [
  'DELETE FROM orders',
  'UPDATE users SET name = 1',
  'INSERT INTO t VALUES (1)',
  'REPLACE INTO t VALUES (1)',
  'DROP TABLE t',
  'SELECT 1; DROP TABLE t',
  'WITH x AS (SELECT 1) DELETE FROM t',
  'SELECT * FROM t FOR UPDATE',
  "SELECT * INTO OUTFILE '/tmp/x' FROM t",
  'SELECT a INTO @v FROM t',
  'SELECT /*! 1; DROP TABLE t */ 1',
  "SELECT LOAD_FILE('/etc/passwd')",
  'SELECT SLEEP(100)',
  'SET GLOBAL x = 1',
  'CALL do_stuff()',
  'TRUNCATE t',
  "SELECT 'unclosed",
  '',
];

for (const sql of allowed) {
  const r = checkReadOnly(sql);
  assert.ok(r.ok, `should allow: ${sql}  (${r.reason})`);
}
for (const sql of blocked) {
  const r = checkReadOnly(sql);
  assert.ok(!r.ok, `should block: ${sql}`);
}
console.log(`sqlguard: ${allowed.length} allowed and ${blocked.length} blocked cases passed`);
