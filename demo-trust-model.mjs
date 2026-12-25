#!/usr/bin/env node
// Demo — what `verify()` proves, and the one thing it cannot prove.
//
// Runs the REAL verifier from verify.mjs against three bundles: a genuine one,
// a tampered one, and a forgery. Zero dependencies, no setup.
//
//   node demo-trust-model.mjs
//
// Background — why ECDSA and not HMAC:
//   HMAC-SHA256 uses ONE shared secret. Anyone who can verify can also forge,
//   so it can never be given to a third party. ECDSA P-256 (ES256) uses a
//   KEYPAIR: the private key signs, the public key only checks. Publishing the
//   public key hands out no forgery power — which is what makes independent
//   verification possible at all.
//
// The catch this demo exists to show: "unforgeable" applies to a SPECIFIC
// keypair. It says nothing about WHOSE keypair it is. Anyone can generate one.

import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { verify, publicKeyFingerprint } from './verify.mjs';

const rule = (s) => console.log(`\n${'─'.repeat(68)}\n${s}\n${'─'.repeat(68)}`);
const mark = (b) => (b ? 'PASS' : 'FAIL');

/** Produce a signed bundle the way the app's sealer does (canonical bytes + detached integrity). */
function seal({ record, privateKey, publicKeyPem, keyId, publicKeyUrl }) {
  // The app uses RFC 8785 JCS; sorted-key JSON is close enough to demonstrate.
  const canonicalBytes = Buffer.from(JSON.stringify(record, Object.keys(record).sort()));
  const signature = sign('sha256', canonicalBytes, { key: privateKey, dsaEncoding: 'der' });
  return {
    canonicalBytes,
    integrity: {
      consent_event_id: record.consent_event_id,
      canonical_sha256: createHash('sha256').update(canonicalBytes).digest('hex'),
      server_signature: signature.toString('base64'),
      algorithm: 'ES256',
      key_id: keyId,
      key_fingerprint_sha256: publicKeyFingerprint(publicKeyPem),
      public_key_url: publicKeyUrl,
    },
    publicKeyPem,
  };
}

const newKeypair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
};

// ── 1. Get Patient Consent's key, and the registry entry for it ─────────────
rule('1. The signing key and its published registry entry');

const gpc = newKeypair();
const GPC_KEY_ID = 'gpc-test-key';

// Shape mirrors keys/INDEX.json — in reality this file IS the registry, and it
// is published here, independently of any signed document.
const PUBLISHED_REGISTRY = {
  algorithm: 'ES256 (ECDSA P-256, SHA-256)',
  keys: [
    {
      key_id: GPC_KEY_ID,
      fingerprint_sha256: publicKeyFingerprint(gpc.publicKeyPem),
      status: 'active',
    },
  ],
};

console.log(`key_id      ${GPC_KEY_ID}`);
console.log(`fingerprint ${PUBLISHED_REGISTRY.keys[0].fingerprint_sha256}`);
console.log('\nThis fingerprint is the anchor. It is published HERE, not inside any document.');

const record = {
  consent_event_id: 'evt_demo_0001',
  patient: 'A. Patient',
  procedure: 'Right inguinal hernia repair',
  signed_at: '2026-08-02T09:15:00Z',
};

// ── 2. A genuine bundle ─────────────────────────────────────────────────────
rule('2. Genuine document');

const genuine = seal({
  record,
  privateKey: gpc.privateKey,
  publicKeyPem: gpc.publicKeyPem,
  keyId: GPC_KEY_ID,
  publicKeyUrl: `https://example.invalid/keys/${GPC_KEY_ID}.pem`,
});

const genuineResult = verify({
  canonicalBytes: genuine.canonicalBytes,
  integrity: genuine.integrity,
  publicKeyPem: gpc.publicKeyPem,
});
console.log(`verify() -> ${JSON.stringify(genuineResult)}`);

// ── 3. Someone edits the record ─────────────────────────────────────────────
rule('3. Tampered document (procedure changed to the LEFT side)');

const tamperedBytes = Buffer.from(
  genuine.canonicalBytes.toString().replace('Right inguinal', 'Left inguinal'),
);
const tamperedResult = verify({
  canonicalBytes: tamperedBytes,
  integrity: genuine.integrity,
  publicKeyPem: gpc.publicKeyPem,
});
console.log(`verify() -> ${JSON.stringify(tamperedResult)}`);
console.log('\nHash and signature both fail. This is the case the design handles well.');

// ── 4. A forgery: fabricated from scratch under the forger's own key ────────
rule("4. Forgery — fabricated record, signed with the FORGER's own keypair");

const forger = newKeypair();
const forged = seal({
  record: { ...record, procedure: 'Left inguinal hernia repair' },
  privateKey: forger.privateKey,
  publicKeyPem: forger.publicKeyPem,
  keyId: GPC_KEY_ID, // they simply claim our key_id
  publicKeyUrl: `https://example.invalid/keys/${GPC_KEY_ID}.pem`,
});

// The trap: verifying with the public key that came WITH the document.
const forgedResult = verify({
  canonicalBytes: forged.canonicalBytes,
  integrity: forged.integrity,
  publicKeyPem: forged.publicKeyPem, // <- supplied by the forger
});
console.log(`verify() -> ${JSON.stringify(forgedResult)}`);
console.log(`
verified: true — and verify() is not wrong. It answers "are these bytes, this
signature and this key mutually consistent?" They are. The forger made them so.
Nothing about a signature can tell you the key was ours.`);

// ── 5. The step that catches it ─────────────────────────────────────────────
rule('5. Resolve the key from the PUBLISHED registry instead');

const registryFingerprint = (keyId) =>
  PUBLISHED_REGISTRY.keys.find((k) => k.key_id === keyId)?.fingerprint_sha256 ?? null;

function trustCheck(label, bundle) {
  const claimed = bundle.integrity.key_fingerprint_sha256;
  const published = registryFingerprint(bundle.integrity.key_id);
  const ok = published !== null && claimed === published;
  console.log(`${label.padEnd(22)} claimed ${claimed.slice(0, 16)}…  published ${String(published).slice(0, 16)}…  ${mark(ok)}`);
  return ok;
}

trustCheck('Genuine document', genuine);
trustCheck('Forged document', forged);

console.log(`
This is why verify.mjs resolves keys/<key_id>.pem from THIS REPO and never from
the document. Passing --pubkey with a key that travelled with the document
re-opens exactly the hole in step 4.

  Signature check  ->  "signed by whoever holds this keypair"
  Fingerprint pin  ->  "and that keypair is ours"

Both are required, and the second cannot come from inside the document.
`);
