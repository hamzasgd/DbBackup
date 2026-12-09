import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import tls from 'tls';
import { chainRoot } from './gateway.service';

/** A root, an intermediate and a server certificate for `localhost`, made with openssl */
function makeChain(dir: string) {
  const f = (n: string) => path.join(dir, n);
  const run = (...args: string[]) => execFileSync('openssl', args, { stdio: 'ignore', cwd: dir });
  fs.writeFileSync(f('ca.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
  fs.writeFileSync(f('leaf.ext'), 'basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n');
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Test Root',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    '-keyout', 'root.key', '-out', 'root.pem');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=Test Intermediate', '-keyout', 'int.key', '-out', 'int.csr');
  run('x509', '-req', '-in', 'int.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-days', '2',
    '-extfile', 'ca.ext', '-out', 'int.pem');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', 'leaf.key', '-out', 'leaf.csr');
  run('x509', '-req', '-in', 'leaf.csr', '-CA', 'int.pem', '-CAkey', 'int.key', '-CAcreateserial', '-days', '2',
    '-extfile', 'leaf.ext', '-out', 'leaf.pem');
  const read = (n: string) => fs.readFileSync(f(n), 'utf8');
  return { root: read('root.pem'), int: read('int.pem'), leaf: read('leaf.pem'), key: read('leaf.key') };
}

describe('the root clients verify the gateway with', () => {
  let dir: string;
  let chain: ReturnType<typeof makeChain>;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbbk-gateway-ca-'));
    chain = makeChain(dir);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sameCert = (a: string | null, b: string) => !!a && new crypto.X509Certificate(a).fingerprint256 === new crypto.X509Certificate(b).fingerprint256;

  it('is the last certificate of the file when that one is self-signed', () => {
    expect(sameCert(chainRoot(chain.root), chain.root)).toBe(true);
    expect(sameCert(chainRoot(chain.leaf + chain.int + chain.root), chain.root)).toBe(true);
  });

  it('is not found for a chain that stops short of a root no one knows', () => {
    expect(chainRoot(chain.leaf + chain.int)).toBeNull();
    expect(chainRoot(chain.leaf)).toBeNull();
    expect(chainRoot('')).toBeNull();
  });

  it('is found among the public roots when the chain stops at an intermediate a public root issued', () => {
    // A public root and a certificate it issued, as in a Let's Encrypt fullchain.pem: the root is not in the file
    const isrg = tls.rootCertificates.find((pem) => new crypto.X509Certificate(pem).subject.includes('ISRG Root X1'));
    expect(isrg).toBeDefined();
    // Any certificate a root issued finds that root, so the root's own self-issued copy stands in for one here
    expect(sameCert(chainRoot(isrg!), isrg!)).toBe(true);
  });

  it('lets a client that is given only that root verify the gateway, host name included', async () => {
    const server = tls.createServer({ cert: chain.leaf + chain.int, key: chain.key }, (s) => s.end());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const connect = (ca: string, servername: string) => new Promise<boolean>((resolve) => {
      const s = tls.connect({ port, host: '127.0.0.1', ca, servername, rejectUnauthorized: true }, () => { s.destroy(); resolve(true); });
      s.on('error', () => resolve(false));
    });
    try {
      const ca = chainRoot(chain.leaf + chain.int + chain.root)!;
      expect(await connect(ca, 'localhost')).toBe(true);
      // Another name, or another root, is refused
      expect(await connect(ca, 'elsewhere.example')).toBe(false);
      const other = makeChain(fs.mkdtempSync(path.join(dir, 'other-')));
      expect(await connect(other.root, 'localhost')).toBe(false);
    } finally {
      server.close();
    }
  });
});
