/**
 * Certificates for the https webhook receiver.
 *
 * A receiver's `/.well-known/mcp-webhook-receiver.json` only counts on an
 * https origin, and a server under test rejects a certificate it does not
 * trust. So the harness signs its receiver's certificate with a CA the server
 * can be told to trust: one the caller keeps in a directory, or a fresh one per
 * run when there is none.
 *
 * Node parses certificates but cannot create them, so pkijs builds and signs
 * them over WebCrypto. Only the fields a TLS client checks are set: the CA
 * flag on the CA, and the IP and DNS names and serverAuth usage on the leaf.
 */

import { createPrivateKey, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';

pkijs.setEngine(
  'node',
  new pkijs.CryptoEngine({ name: 'node', crypto: globalThis.crypto })
);

/** A certificate and its private key, both PEM. */
export interface PemPair {
  cert: string;
  key: string;
}

/** What an https receiver serves, plus the CA a server has to trust. */
export interface ReceiverTls extends PemPair {
  /** The CA certificate, PEM. */
  ca: string;
  /** Where the CA certificate is on disk, for the server's trust settings. */
  caPath: string;
}

/** The names the leaf answers for. The receiver only listens on loopback. */
const LEAF_HOSTS = ['127.0.0.1', 'localhost'];

const CA_CERT_FILE = 'ca.pem';
const CA_KEY_FILE = 'ca-key.pem';
const CA_SUBJECT = 'MCP conformance test CA';
const DAY_MS = 24 * 60 * 60 * 1000;

type KeyType = 'ec' | 'rsa';

const ALGORITHMS: Record<KeyType, RsaHashedImportParams | EcKeyImportParams> = {
  ec: { name: 'ECDSA', namedCurve: 'P-256' },
  rsa: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
};

const GENERATE: Record<KeyType, RsaHashedKeyGenParams | EcKeyGenParams> = {
  ec: { name: 'ECDSA', namedCurve: 'P-256' },
  rsa: {
    name: 'RSASSA-PKCS1-v1_5',
    hash: 'SHA-256',
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1])
  }
};

function pem(label: string, der: ArrayBuffer): string {
  const body = Buffer.from(der)
    .toString('base64')
    .match(/.{1,64}/g)!
    .join('\n');
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

function der(pemText: string): ArrayBuffer {
  const body = pemText.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const buf = Buffer.from(body, 'base64');
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function commonName(value: string): pkijs.AttributeTypeAndValue {
  return new pkijs.AttributeTypeAndValue({
    type: '2.5.4.3',
    value: new asn1js.Utf8String({ value })
  });
}

/** A positive 128-bit serial; TLS stacks reject negative ones. */
function serialNumber(): asn1js.Integer {
  const bytes = randomBytes(16);
  bytes[0] &= 0x7f;
  bytes[0] |= 0x01;
  return new asn1js.Integer({ valueHex: bytes });
}

function ipBytes(ip: string): ArrayBuffer {
  return new Uint8Array(ip.split('.').map(Number)).buffer;
}

async function sign(
  cert: pkijs.Certificate,
  publicKey: CryptoKey,
  signingKey: CryptoKey,
  validityMs: number
): Promise<string> {
  cert.version = 2;
  cert.serialNumber = serialNumber();
  cert.notBefore.value = new Date(Date.now() - 60_000);
  cert.notAfter.value = new Date(Date.now() + validityMs);
  await cert.subjectPublicKeyInfo.importKey(publicKey);
  await cert.sign(signingKey, 'SHA-256');
  return pem('CERTIFICATE', cert.toSchema(true).toBER(false));
}

async function exportKey(key: CryptoKey): Promise<string> {
  return pem(
    'PRIVATE KEY',
    await globalThis.crypto.subtle.exportKey('pkcs8', key)
  );
}

/**
 * Make a self-signed CA. EC P-256 unless `keyType` says RSA, which exists so
 * the tests can stand in for a CA made by openssl's RSA default.
 */
export async function createCa(
  keyType: KeyType = 'ec',
  validityMs = 30 * DAY_MS
): Promise<PemPair> {
  const keys = (await globalThis.crypto.subtle.generateKey(
    GENERATE[keyType],
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const cert = new pkijs.Certificate();
  cert.subject.typesAndValues.push(commonName(CA_SUBJECT));
  cert.issuer.typesAndValues.push(commonName(CA_SUBJECT));
  cert.extensions = [
    new pkijs.Extension({
      extnID: '2.5.29.19',
      critical: true,
      extnValue: new pkijs.BasicConstraints({ cA: true, pathLenConstraint: 0 })
        .toSchema()
        .toBER(false)
    })
  ];
  return {
    cert: await sign(cert, keys.publicKey, keys.privateKey, validityMs),
    key: await exportKey(keys.privateKey)
  };
}

/** The CA key's type, read from the key itself. */
function keyTypeOf(keyPem: string): KeyType {
  const key = createPrivateKey(keyPem);
  if (key.asymmetricKeyType === 'rsa') return 'rsa';
  if (
    key.asymmetricKeyType === 'ec' &&
    key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
  ) {
    return 'ec';
  }
  throw new Error(
    `The CA key is ${key.asymmetricKeyType}${key.asymmetricKeyDetails?.namedCurve ? ` (${key.asymmetricKeyDetails.namedCurve})` : ''}; the harness signs with an RSA or EC P-256 key.`
  );
}

/**
 * Issue a one-day leaf for the loopback receiver, signed by `ca`. The leaf's
 * key is always EC P-256, whatever the CA's.
 */
export async function issueLeaf(ca: PemPair): Promise<PemPair> {
  const caType = keyTypeOf(ca.key);
  const caKey = await globalThis.crypto.subtle.importKey(
    'pkcs8',
    der(
      createPrivateKey(ca.key).export({
        type: 'pkcs8',
        format: 'pem'
      }) as string
    ),
    ALGORITHMS[caType],
    false,
    ['sign']
  );
  const caCert = pkijs.Certificate.fromBER(der(ca.cert));
  const keys = (await globalThis.crypto.subtle.generateKey(GENERATE.ec, true, [
    'sign',
    'verify'
  ])) as CryptoKeyPair;

  const cert = new pkijs.Certificate();
  cert.subject.typesAndValues.push(commonName(LEAF_HOSTS[0]));
  cert.issuer = caCert.subject;
  cert.extensions = [
    new pkijs.Extension({
      extnID: '2.5.29.19',
      critical: true,
      extnValue: new pkijs.BasicConstraints({ cA: false })
        .toSchema()
        .toBER(false)
    }),
    new pkijs.Extension({
      extnID: '2.5.29.17',
      critical: false,
      extnValue: new pkijs.GeneralNames({
        names: LEAF_HOSTS.map((host) =>
          /^\d+\.\d+\.\d+\.\d+$/.test(host)
            ? new pkijs.GeneralName({
                type: 7,
                value: new asn1js.OctetString({ valueHex: ipBytes(host) })
              })
            : new pkijs.GeneralName({ type: 2, value: host })
        )
      })
        .toSchema()
        .toBER(false)
    }),
    // serverAuth: rustls-webpki refuses a TLS server certificate without it.
    new pkijs.Extension({
      extnID: '2.5.29.37',
      critical: false,
      extnValue: new pkijs.ExtKeyUsage({
        keyPurposes: ['1.3.6.1.5.5.7.3.1']
      })
        .toSchema()
        .toBER(false)
    })
  ];
  return {
    cert: await sign(cert, keys.publicKey, caKey, DAY_MS),
    key: await exportKey(keys.privateKey)
  };
}

/**
 * The receiver's certificate, and the CA that signed it.
 *
 * With `dir`, the CA is `dir/ca.pem` and `dir/ca-key.pem`: reused when both
 * exist, made and written there when neither does. That lets a server start
 * already trusting the CA, before the harness runs. Without `dir`, a fresh CA
 * goes in a new temp directory, so `caPath` always names a real file.
 */
export async function receiverTls(dir?: string): Promise<ReceiverTls> {
  const target = dir ?? (await mkdtemp(path.join(tmpdir(), 'events-ca-')));
  const certPath = path.join(target, CA_CERT_FILE);
  const keyPath = path.join(target, CA_KEY_FILE);
  const hasCert = existsSync(certPath);
  const hasKey = existsSync(keyPath);
  if (hasCert !== hasKey) {
    throw new Error(
      `${target} has ${hasCert ? CA_CERT_FILE : CA_KEY_FILE} but not ${hasCert ? CA_KEY_FILE : CA_CERT_FILE}. Provide both, or neither and the harness makes them.`
    );
  }

  let ca: PemPair;
  if (hasCert) {
    ca = {
      cert: await readFile(certPath, 'utf8'),
      key: await readFile(keyPath, 'utf8')
    };
  } else {
    ca = await createCa();
    await mkdir(target, { recursive: true });
    await writeFile(certPath, ca.cert);
    await writeFile(keyPath, ca.key, { mode: 0o600 });
  }

  const leaf = await issueLeaf(ca);
  return { ...leaf, ca: ca.cert, caPath: certPath };
}
