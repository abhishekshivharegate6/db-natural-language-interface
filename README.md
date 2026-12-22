# DB Chat

Ask your MySQL / Aurora MySQL database questions in plain English. Claude writes a
**read-only** SQL query, the app runs it, and you get a short answer plus the result table.
It runs on your Claude Code login, so you don't need an API key.

## Setup (one time)

1. You need **Node.js 18+** and **Claude Code** installed and logged in
   (`claude` should work in your terminal).
2. Unzip this folder, open a terminal in it and run:
   ```bash
   npm install
   ```
3. Copy `.env.example` to `.env` and fill in your database host, user, password and database name.
   Use a **read-only database user** (`GRANT SELECT ON your_db.* TO ...`).

## Run

1. Connect your **VPN**.
2. Start the app:
   ```bash
   npm start
   ```
3. Open **http://127.0.0.1:3456** in your browser.

The terminal should say `Connected to "<your db>" (N tables/views). Read-only mode.`

## How it works

```
Your question -> claude -p (writes SQL) -> read-only checks -> your DB -> claude -p (short answer) -> UI
```

- The app sends Claude your **schema** (table and column names) and your **question**.
- With `SUMMARIZE=true` (default), Claude also sees up to 50 result rows to write the answer.
  Set `SUMMARIZE=false` in `.env` to keep result data on your machine.
- Each question uses about two Claude Code requests, which count toward your plan's usage.
  Answers usually take 10 to 30 seconds. `CLAUDE_MODEL=haiku` or `sonnet` makes it faster.

## Read-only protection (several layers)

1. Claude is told to write only SELECT / SHOW / DESCRIBE / EXPLAIN.
2. A SQL guard blocks anything else: INSERT, UPDATE, DELETE, DDL, multiple statements,
   `SELECT ... INTO`, `LOAD_FILE`, executable comments and so on.
3. Every query runs inside `START TRANSACTION READ ONLY` and is rolled back.
4. Query time limit (`QUERY_TIMEOUT_MS`) and a row cap (`MAX_ROWS`).
5. **Your read-only DB user**: this is the one that really matters. Use it.

The server only listens on `127.0.0.1`, so nobody else on your network can open it.

## UI

- The left sidebar lists your tables and columns (PK in gold, foreign keys in blue). Use **+** to insert a table name into your question.
- Every answer shows its SQL. **Edit** lets you change the SQL and **Run** it yourself (same read-only checks).
- **Download CSV** exports the result table.
- Follow-up questions ("now only for last month") use the last few questions as context.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Could not find the claude command` | Make sure `claude` works in the same terminal, or set `CLAUDE_BIN` in `.env` to its full path. |
| `connect ETIMEDOUT` / `ENOTFOUND` | VPN not connected, or wrong host. Test with `nc -vz HOST 3306` (Mac) or `Test-NetConnection HOST -Port 3306` (Windows). |
| `Access denied` | Wrong user/password, or the user can't connect from your VPN IP. |
| TLS / SSL errors | Set `MYSQL_SSL_CA` to the AWS RDS CA bundle (`global-bundle.pem`). |
| Claude Code error about login | Run `claude` once in a terminal and log in. |
