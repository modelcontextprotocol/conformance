import { describe, test, expect } from 'vitest';
import { X509Certificate, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCa, issueLeaf, receiverTls } from './tls';

/** GET / over https, trusting only `ca`; resolves to the body or the error. */
async function fetchWith(
  leaf: { cert: string; key: string },
  ca: string | undefined
): Promise<string> {
  const server = https.createServer(leaf, (_req, res) => res.end('ok'));
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve())
  );
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<string>((resolve) => {
      https
        .get({ host: '127.0.0.1', port, ca, agent: false }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve(body));
        })
        .on('error', (err) => resolve(`error: ${err.message}`));
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const tempDir = () => mkdtemp(path.join(tmpdir(), 'events-tls-test-'));

describe('receiver certificates', () => {
  test('the leaf names loopback and chains to the CA', async () => {
    const ca = await createCa();
    const leaf = await issueLeaf(ca);
    const caCert = new X509Certificate(ca.cert);
    const leafCert = new X509Certificate(leaf.cert);
    expect(caCert.ca).toBe(true);
    expect(leafCert.ca).toBe(false);
    expect(leafCert.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(leafCert.checkHost('localhost')).toBe('localhost');
    expect(leafCert.verify(caCert.publicKey)).toBe(true);
  });

  test('the leaf is marked for server authentication', async () => {
    // rustls-webpki (rmcp, and any reqwest client on rustls) refuses a server
    // certificate without the serverAuth extended key usage (EkuError).
    const leaf = new X509Certificate((await issueLeaf(await createCa())).cert);
    expect(leaf.keyUsage).toContain('1.3.6.1.5.5.7.3.1');
  });

  test('a client that trusts the CA completes the handshake', async () => {
    const ca = await createCa();
    expect(await fetchWith(await issueLeaf(ca), ca.cert)).toBe('ok');
  });

  test('a client that trusts nothing extra refuses the leaf', async () => {
    const ca = await createCa();
    const result = await fetchWith(await issueLeaf(ca), undefined);
    expect(result).toMatch(/^error: /);
  });

  test('a CA made from an RSA key signs leaves too', async () => {
    const ca = await createCa('rsa');
    expect(await fetchWith(await issueLeaf(ca), ca.cert)).toBe('ok');
  });

  test('a CA key on a curve the harness cannot sign with is named in the error', async () => {
    const ca = await createCa();
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const key = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    await expect(issueLeaf({ cert: ca.cert, key })).rejects.toThrow(
      'secp384r1'
    );
  });
});

describe('the CA directory', () => {
  test('an empty directory gets a CA, and the next run reuses it', async () => {
    const dir = await tempDir();
    const first = await receiverTls(dir);
    expect(first.caPath).toBe(path.join(dir, 'ca.pem'));
    expect(await readFile(first.caPath, 'utf8')).toBe(first.ca);

    const second = await receiverTls(dir);
    expect(second.ca).toBe(first.ca);
    expect(second.cert).not.toBe(first.cert);
    expect(await fetchWith(second, first.ca)).toBe('ok');
  });

  test("a caller's own CA in the directory signs the leaf", async () => {
    const dir = await tempDir();
    const own = await createCa('rsa');
    await writeFile(path.join(dir, 'ca.pem'), own.cert);
    await writeFile(path.join(dir, 'ca-key.pem'), own.key);
    const tls = await receiverTls(dir);
    expect(tls.ca).toBe(own.cert);
    expect(await fetchWith(tls, own.cert)).toBe('ok');
  });

  test('a certificate without its key is refused by name', async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, 'ca.pem'), (await createCa()).cert);
    await expect(receiverTls(dir)).rejects.toThrow(
      'has ca.pem but not ca-key.pem'
    );
  });

  test('no directory still gives a CA path that exists', async () => {
    const tls = await receiverTls();
    expect(await readFile(tls.caPath, 'utf8')).toBe(tls.ca);
  });
});
