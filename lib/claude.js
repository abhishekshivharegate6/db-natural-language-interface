// Talks to Claude through the Claude Code CLI in print mode (`claude -p`).
// This uses your normal Claude Code login, so no API key is needed.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Run Claude in an empty folder so it doesn't pick up any project files.
const WORK_DIR = path.join(os.tmpdir(), 'db-chat-claude');
fs.mkdirSync(WORK_DIR, { recursive: true });

const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';

function runClaude(prompt, { model, timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-p',
      '--output-format', 'json',
      // No MCP servers and no file/shell/web tools: Claude only writes text here.
      '--strict-mcp-config',
      '--disallowedTools', 'Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Task',
    ];
    if (model) args.push('--model', model);

    const child = spawn(CLAUDE_BIN, args, {
      cwd: WORK_DIR,
      shell: process.platform === 'win32', // lets Windows find claude.cmd / claude.exe
      env: process.env,
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Claude took longer than ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new Error('Could not find the `claude` command. Is Claude Code installed and on your PATH? You can also set CLAUDE_BIN in .env.'));
      } else {
        reject(err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed;
      try {
        parsed = JSON.parse(stdout.trim());
      } catch {
        const msg = (stderr || stdout || `claude exited with code ${code}`).trim();
        return reject(new Error(`Claude Code error: ${msg.slice(0, 800)}`));
      }
      if (parsed.is_error) {
        return reject(new Error(`Claude Code error: ${String(parsed.result || parsed.subtype || 'unknown').slice(0, 800)}`));
      }
      resolve(String(parsed.result ?? ''));
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

// Pull the first JSON object out of Claude's reply (tolerates ```json fences).
function extractJson(text) {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('Claude did not return JSON');
  return JSON.parse(cleaned.slice(start, end + 1));
}

module.exports = { runClaude, extractJson };
