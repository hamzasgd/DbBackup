import readline from 'readline';
import { configProblem, createBridge, sendsKeyInTheClear } from './services/mcp-stdio-bridge';

/**
 * DbBackup's MCP server over stdio, for clients that start a program instead of
 * calling a URL:
 *
 *   DBBACKUP_MCP_URL=https://backups.example.com/mcp \
 *   DBBACKUP_MCP_KEY=dbbk_mcp_... \
 *   node dist/mcp-stdio.js
 *
 * One JSON-RPC message per line on stdin, one answer per line on stdout. Everything
 * else (warnings, errors) goes to stderr, never to stdout. See mcp-stdio-bridge.ts.
 */

const url = process.env.DBBACKUP_MCP_URL?.trim() || undefined;
const key = process.env.DBBACKUP_MCP_KEY?.trim() || undefined;

const note = (text: string) => process.stderr.write(`dbbackup-mcp: ${text}\n`);

const problem = configProblem(url, key);
if (problem) note(`${problem}. The tools are listed, but calls will not reach a DbBackup.`);
else if (url && sendsKeyInTheClear(url)) note(`${new URL(url).host} is reached over plain http: the API key crosses the network unencrypted.`);

const handle = createBridge({ url, key });
const send = (answer: unknown) => process.stdout.write(`${JSON.stringify(answer)}\n`);

const pending = new Set<Promise<void>>();
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', (line) => {
  if (!line.trim()) return;
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const work = handle(message)
    .then((answer) => { if (answer !== null) send(answer); })
    .catch((err) => { note(`unexpected error: ${err instanceof Error ? err.message : String(err)}`); })
    .finally(() => { pending.delete(work); });
  pending.add(work);
});

// The client closed stdin: answer what is still running, then leave
lines.on('close', () => {
  void Promise.allSettled([...pending]).then(() => process.exit(0));
});
