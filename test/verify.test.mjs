// Cross-implementation round-trip for the public verifier (spec §14.13).
//
// The vectors in test/vectors/ were produced by the Get Patient Consent app's
// OWN signer (shared/consent-signing.ts → signConsentRecord), with a throwaway
// test key. This proves the independent, zero-dependency verify.mjs accepts a
// real app-produced signature byte-for-byte — and that tampering or a wrong key
// is rejected. If the two implementations ever drift (e.g. signature encoding),
// this test fails.
//
// Run: `npm test`  (node --test, no dependencies).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';
import { verify, publicKeyFingerprint, markSvg } from '../verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const vec = (name) => join(here, 'vectors', name);

const canonicalBytes = readFileSync(vec('sample.canonical.json'));
const integrity = JSON.parse(readFileSync(vec('sample.integrity.json'), 'utf8'));
const publicKeyPem = readFileSync(vec('sample.public.pem'), 'utf8');

test('accepts an app-produced signature (intact, authentic, right key)', () => {
  const result = verify({ canonicalBytes, integrity, publicKeyPem });
  assert.equal(result.verified, true);
  assert.deepEqual(result.checks, { hash: true, signature: true, fingerprint: true });
});

test('the published fingerprint matches the public key', () => {
  assert.equal(publicKeyFingerprint(publicKeyPem), integrity.key_fingerprint_sha256);
});

test('rejects a one-byte tamper of the canonical bytes', () => {
  const tampered = Buffer.from(canonicalBytes);
  tampered[tampered.length - 5] ^= 0x01; // flip a bit well inside the JSON
  const result = verify({ canonicalBytes: tampered, integrity, publicKeyPem });
  assert.equal(result.verified, false);
  assert.equal(result.checks.hash, false);
});

test('rejects verification under the wrong key', () => {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const wrongPem = publicKey.export({ type: 'spki', format: 'pem' });
  const result = verify({ canonicalBytes, integrity, publicKeyPem: wrongPem });
  assert.equal(result.verified, false);
  assert.equal(result.checks.signature, false);
});

// Schema 1.5: the drawn signature is inside the canonical bytes (MARK-FORMAT.md).
// This vector was also produced by the app's own signer, with a throwaway key.
const v15 = {
  canonicalBytes: readFileSync(vec('sample-1.5.canonical.json')),
  integrity: JSON.parse(readFileSync(vec('sample-1.5.integrity.json'), 'utf8')),
  publicKeyPem: readFileSync(vec('sample-1.5.public.pem'), 'utf8'),
};

test('a schema 1.5 record (mark inside the signed bytes) verifies', () => {
  assert.equal(verify(v15).verified, true);
});

test('the drawn mark is redrawn from the record alone, as SVG', () => {
  const svg = markSvg(v15.canonicalBytes);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 1000 400"/);
  assert.ok((svg.match(/<path /g) ?? []).length > 0);
});

test('a record sealed before 1.5 has no mark to draw', () => {
  assert.equal(markSvg(canonicalBytes), null);
});

test('moving one point of the mark breaks verification', () => {
  const tampered = Buffer.from(v15.canonicalBytes.toString('utf8').replace('"strokes":[[235,', '"strokes":[[236,'));
  assert.notDeepEqual(tampered, v15.canonicalBytes);
  assert.equal(verify({ ...v15, canonicalBytes: tampered }).verified, false);
});

// Schema 1.6: a record sealed by the running application on 17 Oct 2026 with
// the PUBLISHED key gpc-2026-06 (keys/), so no vector key file is needed and
// this also proves the published key verifies a real production-signed record.
const v16 = {
  canonicalBytes: readFileSync(vec('sample-1.6.canonical.json')),
  integrity: JSON.parse(readFileSync(vec('sample-1.6.integrity.json'), 'utf8')),
  publicKeyPem: readFileSync(join(here, '..', 'keys', 'gpc-2026-06.pem'), 'utf8'),
};

test('a schema 1.6 record verifies under the published gpc-2026-06 key', () => {
  const result = verify(v16);
  assert.equal(result.verified, true);
  assert.equal(publicKeyFingerprint(v16.publicKeyPem), v16.integrity.key_fingerprint_sha256);
  assert.equal(JSON.parse(v16.canonicalBytes.toString('utf8')).schema_version, '1.6');
});

// Schema 1.9: built by the app's own record builder from its test fixture and
// signed by its own signer, with a throwaway key, at GetPatientConsent ad88f6d~1
// (the last commit sealing 1.9). It carries a question thread in the 1.7/1.8 shape.
const v19 = {
  canonicalBytes: readFileSync(vec('sample-1.9.canonical.json')),
  integrity: JSON.parse(readFileSync(vec('sample-1.9.integrity.json'), 'utf8')),
  publicKeyPem: readFileSync(vec('sample-1.9.public.pem'), 'utf8'),
};

test('a schema 1.9 record verifies, and tampering with a question thread breaks it', () => {
  assert.equal(verify(v19).verified, true);
  const record = JSON.parse(v19.canonicalBytes.toString('utf8'));
  assert.equal(record.schema_version, '1.9');
  const tampered = Buffer.from(v19.canonicalBytes.toString('utf8').replace(`"status":"${record.render.questions[0].status}"`, '"status":"withdrawn"'));
  assert.notDeepEqual(tampered, v19.canonicalBytes);
  assert.equal(verify({ ...v19, canonicalBytes: tampered }).verified, false);
});

// Schema 1.10: made the same way at GetPatientConsent e46e9c9. 1.10 removes
// render.context, which the 1.9 vector still carries in its signed bytes.
const v110 = {
  canonicalBytes: readFileSync(vec('sample-1.10.canonical.json')),
  integrity: JSON.parse(readFileSync(vec('sample-1.10.integrity.json'), 'utf8')),
  publicKeyPem: readFileSync(vec('sample-1.10.public.pem'), 'utf8'),
};

test('a schema 1.10 record verifies and carries no render.context; a 1.9 record still does', () => {
  assert.equal(verify(v110).verified, true);
  const record = JSON.parse(v110.canonicalBytes.toString('utf8'));
  assert.equal(record.schema_version, '1.10');
  assert.equal('context' in record.render, false);
  assert.equal('context' in JSON.parse(v19.canonicalBytes.toString('utf8')).render, true);
});

test('CLI runs when invoked through a symlink in a path with a space (npm bin, macOS /var)', () => {
  // Regression: the entry-point guard compared import.meta.url to argv[1] as
  // strings, so this exited 0 with no output — indistinguishable from a pass.
  const dir = mkdtempSync(join(tmpdir(), 'gpc verify '));
  const link = join(dir, 'gpc-verify.mjs');
  symlinkSync(join(here, '..', 'verify.mjs'), link);
  const res = spawnSync('node', [link, '--canonical', vec('sample.canonical.json'), '--integrity', vec('sample.integrity.json'), '--pubkey', vec('sample.public.pem')], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /VERIFIED OK/);
});
