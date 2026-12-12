import { spawn } from 'child_process';
import { createWriteStream, statSync, mkdtempSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { BaseEngine, BackupResult, BackupOptions, RestoreOptions, TestConnectionResult, ConnectionConfig, DbInfo } from './base.engine';
import { SSHTunnel } from '../ssh.service';
import { TlsFiles, TlsRelay, mongoCliTlsArgs } from './tls';
import { buildBackupPath } from './backup-path';
import { watchOutputSize, watchProcessReads } from './output-watcher';
import { cliEnv } from './cli-safety';

/**
 * NoSQL engines via native CLIs (same philosophy as the SQL engines):
 *   MongoDB  → mongodump --archive --gzip / mongorestore --archive
 *   Redis    → redis-cli --rdb (RDB snapshot); restore is not supported
 *              (restoring an RDB requires a server restart — by design)
 *
 * Both are SSH-tunnel aware and follow the same lifecycle as the SQL
 * engines (tunnel per operation, closed in finally).
 *
 * Passwords are never passed on the command line (argv is visible to other
 * users via `ps`): MongoDB tools get them from a private --config file and
 * redis-cli from the REDISCLI_AUTH environment variable.
 */

abstract class CliEngine extends BaseEngine {
  /**
   * Run a CLI command; resolves stdout, rejects with stderr on non-zero exit.
   * `timeoutMs` 0 means no limit (a dump or restore of a big database can take hours).
   */
  protected runCli(
    cmd: string,
    args: string[],
    env: NodeJS.ProcessEnv = cliEnv(),
    timeoutMs = 300_000,
    onSpawn?: (pid: number | undefined) => void,
  ): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const proc = spawn(cmd, args, { env });
      onSpawn?.(proc.pid);
      let stdout = '';
      let stderr = '';
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            proc.kill('SIGKILL');
            reject(new Error(`${cmd} timed out after ${timeoutMs / 1000}s`));
          }, timeoutMs)
        : undefined;
      proc.stdout.on('data', (d) => { stdout += d.toString(); });
      proc.stderr.on('data', (d) => { stderr += d.toString(); });
      proc.on('error', (err) => { clearTimeout(timer); reject(err); });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve({ stdout, stderr });
        else reject(new Error(`${cmd} exited ${code}: ${stderr.trim().slice(0, 300)}`));
      });
    });
  }

  /** Open an SSH tunnel if configured; returns the local port to target. */
  protected async openTunnel(): Promise<{ tunnel: SSHTunnel | null; port: number }> {
    if (!this.config.sshEnabled) return { tunnel: null, port: this.config.port };
    const tunnel = new SSHTunnel(this.config);
    const localPort = await tunnel.connect();
    (this.config as any)._localPort = localPort;
    return { tunnel, port: localPort };
  }
}

export class MongoEngine extends CliEngine {
  private commonArgs(port: number): string[] {
    return [
      '--host', this.config.sshEnabled ? '127.0.0.1' : this.config.host,
      '--port', String(port),
      ...(this.config.username ? ['--username', this.config.username] : []),
      '--authenticationDatabase', 'admin',
      // (no --connectTimeoutMS: the tools reject it as an unknown option, which made every
      // MongoDB operation fail; runCli's own timeout bounds each command instead)
    ];
  }

  /**
   * Run a mongo tool with the password supplied via a private --config file
   * (mode 0600 inside a fresh temp dir, removed afterwards) instead of argv.
   */
  private async runMongo(
    cmd: 'mongodump' | 'mongorestore',
    port: number,
    extraArgs: string[],
    timeoutMs?: number,
    onSpawn?: (pid: number | undefined) => void,
  ) {
    const files = new TlsFiles();
    try {
      const args = [...this.commonArgs(port), ...mongoCliTlsArgs(this.config, files), ...extraArgs];
      if (!this.config.password) return await this.runCli(cmd, args, undefined, timeoutMs, onSpawn);

      const dir = mkdtempSync(path.join(os.tmpdir(), 'dbbk-mongo-'));
      const configFile = path.join(dir, 'auth.yaml');
      try {
        // A JSON string literal is a valid YAML double-quoted scalar, so this escapes safely
        writeFileSync(configFile, `password: ${JSON.stringify(this.config.password)}\n`, { mode: 0o600 });
        return await this.runCli(cmd, [`--config=${configFile}`, ...args], undefined, timeoutMs, onSpawn);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      files.cleanup();
    }
  }

  async testConnection(): Promise<TestConnectionResult> {
    const { tunnel, port } = await this.openTunnel();
    try {
      // Dump the tiny admin.system.version collection — validates auth + connectivity cheaply
      const { stdout } = await this.runMongo('mongodump', port, [
        '--db', 'admin', '--collection', 'system.version',
        '--archive', '--gzip',
      ], 30_000);
      void stdout;
      return { success: true, version: 'connected', message: 'Connection successful' };
    } catch (e) {
      return { success: false, message: e instanceof Error ? e.message : String(e) };
    } finally {
      tunnel?.close();
    }
  }

  async backup(outputDir: string, options: BackupOptions = {}): Promise<BackupResult> {
    const { tunnel, port } = await this.openTunnel();
    try {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const { fileName, filePath } = buildBackupPath(outputDir, 'mongodb', this.config.database, timestamp, '.archive.gz');
      options.onOutputPath?.(filePath);
      options.onProgress?.(5);

      const stopWatch = watchOutputSize(filePath, options.onBytes);
      await this.runMongo('mongodump', port, [
        '--db', this.config.database,
        `--archive=${filePath}`,
        '--gzip',
      ], 0).finally(stopWatch); // no time limit: a big database dumps for hours
      options.onProgress?.(95);
      const stats = statSync(filePath);
      options.onProgress?.(100);
      return { fileName, filePath, fileSize: stats.size };
    } finally {
      tunnel?.close();
    }
  }

  async restore(backupFilePath: string, targetDatabase?: string, options: RestoreOptions = {}): Promise<void> {
    const { tunnel, port } = await this.openTunnel();
    let stopReads: () => void = () => undefined;
    try {
      const args = [
        `--archive=${backupFilePath}`,
        '--gzip',
        '--drop',
      ];
      if (targetDatabase && targetDatabase !== this.config.database) {
        args.push('--nsFrom', `${this.config.database}.*`, '--nsTo', `${targetDatabase}.*`);
      }
      // No time limit (a big archive restores for hours); follow mongorestore's read offset
      await this.runMongo('mongorestore', port, args, 0, (pid) => {
        stopReads = watchProcessReads(pid, backupFilePath, options.onBytes);
      });
    } finally {
      stopReads();
      tunnel?.close();
    }
  }

  async listDatabases(): Promise<string[]> {
    throw new Error('Listing databases is not supported for MongoDB yet');
  }
  async getDbInfo(): Promise<DbInfo> {
    throw new Error('Database info is not supported for MongoDB yet');
  }
  async ping(timeoutMs = 5000): Promise<{ up: boolean; latencyMs: number; error?: string }> {
    const started = Date.now();
    const { tunnel, port } = await this.openTunnel();
    try {
      await this.runMongo('mongodump', port, [
        '--db', 'admin', '--collection', 'system.version',
        '--archive', '--gzip',
      ], timeoutMs);
      return { up: true, latencyMs: Date.now() - started };
    } catch (e) {
      return { up: false, latencyMs: Date.now() - started, error: e instanceof Error ? e.message : String(e) };
    } finally {
      tunnel?.close();
    }
  }
}

export class RedisEngine extends CliEngine {
  /** redis-cli reads the password from REDISCLI_AUTH, which keeps it out of argv. */
  private redisEnv(): NodeJS.ProcessEnv {
    return cliEnv({ REDISCLI_AUTH: this.config.password || undefined });
  }

  /**
   * Runs `fn` with the redis-cli arguments that reach the server: through the SSH
   * tunnel if there is one, and with SSL enabled through a TlsRelay (redis-cli's
   * own TLS does not check the host name, and its password and the snapshot
   * must not travel in plain text).
   */
  private async withServer<T>(fn: (cli: (args: string[], timeoutMs?: number) => Promise<{ stdout: string }>) => Promise<T>): Promise<T> {
    const { tunnel, port } = await this.openTunnel();
    let relay: TlsRelay | null = null;
    try {
      const host = this.config.sshEnabled ? '127.0.0.1' : this.config.host;
      if (this.config.sslEnabled) relay = await TlsRelay.open(this.config, host, port);
      const target = relay ? ['-s', relay.path] : ['-h', host, '-p', String(port)];
      // redis-cli only sees the socket close: report why the TLS connection failed
      const tlsFailure = () => relay?.error && new Error(`TLS connection to Redis failed: ${relay.error.message}`);
      return await fn(async (args, timeoutMs) => {
        let result: { stdout: string };
        try {
          result = await this.runCli('redis-cli', [...target, ...args], this.redisEnv(), timeoutMs);
        } catch (err) {
          throw tlsFailure() || err;
        }
        const failure = tlsFailure();
        if (failure) throw failure;
        return result;
      });
    } finally {
      relay?.close();
      tunnel?.close();
    }
  }

  /**
   * The fields of `INFO <section>` for each section (e.g. clients, memory), read over one tunnel / TLS relay.
   * `config` names are read with CONFIG GET as well; a server that refuses CONFIG (managed Redis) leaves them out
   */
  async info(sections: string[], config: string[] = [], timeoutMs = 5000): Promise<Record<string, string>> {
    return (await this.stats(sections, config, 0, timeoutMs)).info;
  }

  /**
   * INFO and CONFIG GET as info() does, and `pings` PINGs timed in ms, over one tunnel / TLS relay. Each command is
   * its own redis-cli run, so a timing includes starting redis-cli and connecting (but not the SSH tunnel).
   */
  async stats(sections: string[], config: string[], pings: number, timeoutMs = 5000): Promise<{ info: Record<string, string>; pings: number[] }> {
    return this.withServer(async (cli) => {
      const times: number[] = [];
      for (let i = 0; i < pings; i++) {
        const started = performance.now();
        const { stdout } = await cli(['PING'], timeoutMs);
        if (!/PONG/.test(stdout)) throw new Error(stdout.trim().slice(0, 200) || 'Redis did not answer PING');
        times.push(Math.round((performance.now() - started) * 10) / 10);
      }
      const out: Record<string, string> = {};
      for (const section of sections) {
        const { stdout } = await cli(['INFO', section], timeoutMs);
        if (/^(ERR|NOAUTH|WRONGPASS)/m.test(stdout)) throw new Error(stdout.trim().slice(0, 200));
        Object.assign(out, parseRedisInfo(stdout));
      }
      for (const name of config) {
        try {
          const lines = (await cli(['CONFIG', 'GET', name], timeoutMs)).stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          if (lines.length >= 2 && lines[0] === name && !(name in out)) out[name] = lines[1];
        } catch { /* CONFIG is often turned off on managed Redis */ }
      }
      return { info: out, pings: times };
    });
  }

  async testConnection(): Promise<TestConnectionResult> {
    try {
      return await this.withServer(async (cli) => {
        const { stdout } = await cli(['PING'], 10_000);
        if (!stdout.includes('PONG')) {
          return { success: false, message: `Unexpected reply: ${stdout.trim().slice(0, 100)}` };
        }
        // Try to surface the server version for the UI
        let version = '';
        try {
          const info = await cli(['INFO', 'server'], 10_000);
          const m = /redis_version:([^\r\n]+)/.exec(info.stdout);
          if (m) version = m[1].trim();
        } catch { /* version is optional */ }
        return { success: true, version, message: 'Connection successful' };
      });
    } catch (e) {
      return { success: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  async backup(outputDir: string, options: BackupOptions = {}): Promise<BackupResult> {
    return this.withServer(async (cli) => {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const { fileName, filePath } = buildBackupPath(outputDir, 'redis', this.config.database, timestamp, '.rdb');
      options.onOutputPath?.(filePath);
      options.onProgress?.(10);

      // redis-cli --rdb streams a BGSAVE snapshot to the given file
      const stopWatch = watchOutputSize(filePath, options.onBytes);
      await cli(['--rdb', filePath]).finally(stopWatch);
      options.onProgress?.(95);
      const stats = statSync(filePath);
      options.onProgress?.(100);
      return { fileName, filePath, fileSize: stats.size };
    });
  }

  async restore(_backupFilePath: string): Promise<void> {
    throw new Error('Redis restores require a server restart with the RDB file — restore manually: stop redis, replace dump.rdb, start');
  }
  async listDatabases(): Promise<string[]> {
    return [this.config.database]; // single namespace
  }
  async getDbInfo(): Promise<DbInfo> {
    throw new Error('Database info is not supported for Redis yet');
  }
  async ping(timeoutMs = 5000): Promise<{ up: boolean; latencyMs: number; error?: string }> {
    const started = Date.now();
    try {
      return await this.withServer(async (cli) => {
        const { stdout } = await cli(['PING'], timeoutMs);
        if (!stdout.includes('PONG')) throw new Error(`Unexpected reply: ${stdout.trim()}`);
        return { up: true, latencyMs: Date.now() - started };
      });
    } catch (e) {
      return { up: false, latencyMs: Date.now() - started, error: e instanceof Error ? e.message : String(e) };
    }
  }
}

// keep the writer import referenced (parity with other engines)
void createWriteStream;

/** `INFO` output ("# Clients\r\nconnected_clients:3\r\n...") as name → value */
export function parseRedisInfo(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  return out;
}
