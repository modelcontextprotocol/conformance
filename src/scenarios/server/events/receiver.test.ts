import { describe, test, expect } from 'vitest';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { startReceiver } from './receiver';
import { receiverTls } from './tls';

/** POST a verification challenge over https, trusting only `ca`. */
async function challenge(url: string, ca: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      `${url}/hook`,
      { method: 'POST', ca, agent: false },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve(body));
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify({ type: 'verification', challenge: 'nonce-1' }));
  });
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe('the webhook receiver', () => {
  test('with a certificate it serves https and echoes the challenge', async () => {
    const tls = await receiverTls();
    const receiver = await startReceiver({ tls });
    try {
      expect(receiver.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
      expect(await challenge(receiver.url, tls.ca)).toBe(
        JSON.stringify({ challenge: 'nonce-1' })
      );
      expect(receiver.on('/hook')).toHaveLength(1);
    } finally {
      await receiver.close();
    }
  });

  test('a fixed port is the one it listens on', async () => {
    const port = await freePort();
    const receiver = await startReceiver({ port });
    try {
      expect(receiver.url).toBe(`http://127.0.0.1:${port}`);
    } finally {
      await receiver.close();
    }
  });

  test('a fixed port already in use is refused by name', async () => {
    const holder = await startReceiver();
    const port = Number(new URL(holder.url).port);
    try {
      await expect(startReceiver({ port })).rejects.toThrow(
        `cannot listen on 127.0.0.1:${port}: the port is in use`
      );
    } finally {
      await holder.close();
    }
  });
});
