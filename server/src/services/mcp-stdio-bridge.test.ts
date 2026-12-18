import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { AddressInfo } from 'net';
import { configProblem, createBridge, sendsKeyInTheClear } from './mcp-stdio-bridge';
import { MCP_PROTOCOL_VERSION, MCP_TOOL_CATALOG } from './mcp-tool-catalog';

const KEY = 'dbbk_mcp_test_key';

interface Seen { auth?: string; body: unknown }

/** A stand-in for DbBackup's /mcp: it records what arrives and answers as told */
function fakeDbBackup() {
  const seen: Seen[] = [];
  let answer: (req: http.IncomingMessage, res: http.ServerResponse, body: { id?: unknown; method?: string }) => void = () => undefined;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ auth: req.headers.authorization, body });
      answer(req, res, body);
    });
  });
  return {
    seen,
    server,
    reply(fn: typeof answer) { answer = fn; },
    json(res: http.ServerResponse, status: number, value: unknown) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    },
  };
}

describe('MCP stdio bridge', () => {
  const remote = fakeDbBackup();
  let url = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => remote.server.listen(0, '127.0.0.1', () => resolve()));
    url = `http://127.0.0.1:${(remote.server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(() => new Promise((resolve) => remote.server.close(resolve)));
  beforeEach(() => {
    remote.seen.length = 0;
    remote.reply((_req, res, body) => remote.json(res, 200, { jsonrpc: '2.0', id: body.id, result: { from: 'dbbackup', method: body.method } }));
  });

  describe('without a DbBackup', () => {
    const handle = createBridge({});

    it('answers the handshake itself', async () => {
      const answer = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) as { result: { protocolVersion: string; serverInfo: { name: string } } };
      expect(answer.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
      expect(answer.result.serverInfo.name).toBe('dbbackup');
      expect(await handle({ jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
    });

    it('lists every tool from the catalog, without the scope', async () => {
      const answer = await handle({ jsonrpc: '2.0', id: 'a', method: 'tools/list' }) as { id: string; result: { tools: Record<string, unknown>[] } };
      expect(answer.id).toBe('a');
      expect(answer.result.tools.map((t) => t.name)).toEqual(MCP_TOOL_CATALOG.map((t) => t.name));
      expect(Object.keys(answer.result.tools[0]).sort()).toEqual(['description', 'inputSchema', 'name']);
    });

    it('says a tool call reached no DbBackup, as a tool error', async () => {
      const answer = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_backups', arguments: {} } }) as { result: { isError: boolean; content: { text: string }[] } };
      expect(answer.result.isError).toBe(true);
      expect(answer.result.content[0].text).toContain('DBBACKUP_MCP_URL is not set');
    });

    it('answers nothing to a notification and refuses what is not a request', async () => {
      expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
      expect(await handle([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).toMatchObject({ id: null, error: { code: -32600 } });
      expect(await handle('nonsense')).toMatchObject({ id: null, error: { code: -32600 } });
      expect(await handle({ jsonrpc: '2.0', id: {}, method: 'ping' })).toMatchObject({ id: null, error: { code: -32600 } });
      expect(await handle({ jsonrpc: '2.0', id: 4, method: 'resources/list' })).toMatchObject({ id: 4, error: { code: -32601 } });
    });
  });

  describe('with a DbBackup', () => {
    it('sends a tool call on with the key and returns the answer unchanged', async () => {
      const handle = createBridge({ url, key: KEY });
      const message = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_backup', arguments: { backupId: 'b1' } } };
      remote.reply((_req, res, body) => remote.json(res, 200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } }));

      expect(await handle(message)).toEqual({ jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'ok' }], isError: false } });
      expect(remote.seen).toEqual([{ auth: `Bearer ${KEY}`, body: message }]);
    });

    it('asks DbBackup for the tool list, so the key decides what is listed', async () => {
      const handle = createBridge({ url, key: KEY });
      remote.reply((_req, res, body) => remote.json(res, 200, { jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'list_backups' }] } }));

      expect(await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'list_backups' }] } });
    });

    it('does not send the handshake or a notification to DbBackup', async () => {
      const handle = createBridge({ url, key: KEY });
      await handle({ jsonrpc: '2.0', id: 1, method: 'initialize' });
      await handle({ jsonrpc: '2.0', id: 2, method: 'ping' });
      await handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(remote.seen).toEqual([]);
    });

    it('gives a refusal that came without an id the id of the request', async () => {
      const handle = createBridge({ url, key: 'dbbk_mcp_revoked' });
      remote.reply((_req, res) => remote.json(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Invalid or revoked MCP API key' } }));

      // The key is wrong, not the network: the list must fail too, not fall back to the catalog
      expect(await handle({ jsonrpc: '2.0', id: 9, method: 'tools/list' })).toEqual({ jsonrpc: '2.0', id: 9, error: { code: -32001, message: 'Invalid or revoked MCP API key' } });
      expect(await handle({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'list_backups' } })).toMatchObject({ id: 10, error: { code: -32001 } });
    });

    it('does not follow a redirect with the key', async () => {
      const handle = createBridge({ url, key: KEY });
      // The place it points to would answer: only refusing the redirect makes this call fail
      remote.reply((req, res, body) => {
        if (req.url === '/mcp') { res.writeHead(307, { Location: '/moved' }); res.end(); return; }
        remote.json(res, 200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'followed' }], isError: false } });
      });

      const answer = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_backups' } }) as { result: { isError: boolean; content: { text: string }[] } };
      expect(answer.result.isError).toBe(true);
      expect(answer.result.content[0].text).toContain('Could not reach DbBackup');
      expect(remote.seen).toHaveLength(1);
    });

    it('says so when the URL is not an MCP endpoint', async () => {
      const handle = createBridge({ url, key: KEY });
      remote.reply((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>the app</html>'); });

      const answer = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_backups' } }) as { result: { content: { text: string }[] } };
      expect(answer.result.content[0].text).toContain('is this the MCP endpoint?');
    });

    it('never puts the key in an answer', async () => {
      const handle = createBridge({ url: 'http://127.0.0.1:1/mcp', key: KEY });
      const call = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_backups' } });
      const other = await handle({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
      expect(JSON.stringify([call, other])).not.toContain(KEY);
    });
  });

  describe('when DbBackup cannot be reached', () => {
    // A port on this machine that was just given back: nothing listens there
    let dead = '';
    beforeAll(async () => {
      const gone = http.createServer();
      await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', () => resolve()));
      dead = `http://127.0.0.1:${(gone.address() as AddressInfo).port}`;
      await new Promise((resolve) => gone.close(resolve));
    });

    it('lists the catalog for /mcp, and fails a call as a tool error', async () => {
      const handle = createBridge({ url: `${dead}/mcp`, key: KEY });

      const list = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: { name: string }[] } };
      expect(list.result.tools).toHaveLength(MCP_TOOL_CATALOG.length);

      const call = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_backups' } }) as { result: { isError: boolean; content: { text: string }[] } };
      expect(call.result.isError).toBe(true);
      expect(call.result.content[0].text).toContain(`Could not reach DbBackup at ${dead}/mcp`);
      // The reason, not only "fetch failed"
      expect(call.result.content[0].text).toContain('ECONNREFUSED');
    });

    it('does not list the /mcp catalog for another endpoint', async () => {
      const handle = createBridge({ url: `${dead}/mcp/db`, key: KEY });
      expect(await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toMatchObject({ id: 1, error: { code: -32000 } });
    });

    it('gives up on a DbBackup that does not answer in time', async () => {
      const handle = createBridge({ url, key: KEY, timeoutMs: 100 });
      remote.reply(() => undefined);

      const answer = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'verify_backup' } }) as { result: { isError: boolean } };
      expect(answer.result.isError).toBe(true);
    });
  });

  describe('settings', () => {
    it('names what is missing or wrong', () => {
      expect(configProblem(undefined, KEY)).toContain('DBBACKUP_MCP_URL is not set');
      expect(configProblem('backups.example.com/mcp', KEY)).toContain('is not a URL');
      expect(configProblem('ftp://backups.example.com/mcp', KEY)).toContain('http:// or https://');
      expect(configProblem('https://me:secret@backups.example.com/mcp', KEY)).toContain('must not hold a user name or password');
      expect(configProblem('https://backups.example.com/mcp', undefined)).toContain('DBBACKUP_MCP_KEY is not set');
      expect(configProblem('https://backups.example.com/mcp', KEY)).toBeNull();
    });

    it('knows when the key would cross a network unencrypted', () => {
      expect(sendsKeyInTheClear('http://192.168.1.20:3001/mcp')).toBe(true);
      expect(sendsKeyInTheClear('http://backups.example.com/mcp')).toBe(true);
      expect(sendsKeyInTheClear('https://backups.example.com/mcp')).toBe(false);
      expect(sendsKeyInTheClear('http://localhost:3001/mcp')).toBe(false);
      expect(sendsKeyInTheClear('http://127.0.0.1:3001/mcp')).toBe(false);
      expect(sendsKeyInTheClear('http://[::1]:3001/mcp')).toBe(false);
      expect(sendsKeyInTheClear('http://host.docker.internal:3001/mcp')).toBe(false);
    });
  });

  describe('the program', () => {
    /** Runs mcp-stdio.ts, writes the lines to its stdin and closes it */
    function run(env: Record<string, string>, input: string[]) {
      return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
        const child = spawn(process.execPath, [require.resolve('tsx/cli'), path.join(__dirname, '..', 'mcp-stdio.ts')], {
          env: { PATH: process.env.PATH ?? '', ...env },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('error', reject);
        child.on('close', (code) => resolve({ stdout, stderr, code }));
        child.stdin.end(input.map((l) => `${l}\n`).join(''));
      });
    }

    it('writes only JSON-RPC to stdout, one answer per line, and leaves when stdin closes', async () => {
      const out = await run({}, [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        '',
        'not json',
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      ]);

      expect(out.code).toBe(0);
      const answers = out.stdout.trim().split('\n').map((l) => JSON.parse(l));
      expect(answers).toHaveLength(3);
      expect(answers.find((a) => a.id === 1).result.serverInfo.name).toBe('dbbackup');
      expect(answers.find((a) => a.id === 2).result.tools).toHaveLength(MCP_TOOL_CATALOG.length);
      expect(answers.find((a) => a.id === null).error.code).toBe(-32700);
      expect(out.stderr).toContain('DBBACKUP_MCP_URL is not set');
    }, 30_000);

    it('reaches DbBackup with the URL and key from the environment, and waits for the answer before leaving', async () => {
      remote.reply((_req, res, body) => {
        setTimeout(() => remote.json(res, 200, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'late' }], isError: false } }), 300);
      });
      const out = await run({ DBBACKUP_MCP_URL: url, DBBACKUP_MCP_KEY: KEY }, [
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_backups', arguments: {} } }),
      ]);

      expect(JSON.parse(out.stdout.trim())).toEqual({ jsonrpc: '2.0', id: 5, result: { content: [{ type: 'text', text: 'late' }], isError: false } });
      expect(remote.seen[0].auth).toBe(`Bearer ${KEY}`);
      expect(out.stderr).toBe('');
      expect(`${out.stdout}${out.stderr}`).not.toContain(KEY);
    }, 30_000);
  });
});
