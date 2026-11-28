/**
 * Salted PBKDF2-SHA256 passcode hashing & constant-time verification
 * using browser Web Crypto API so workspace lock passcodes are never
 * stored or compared in plaintext.
 */

const ITERATIONS = 100_000;
const SALT_BYTES = 16;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function derivePbkdf2Hex(passcode: string, salt: Uint8Array): Promise<string> {
  const enc = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    'raw',
    enc.encode(passcode),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await window.crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations: ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

export async function hashWorkspacePasscode(passcode: string): Promise<string> {
  const clean = passcode.trim();
  if (!clean) {
    throw new Error('Passcode cannot be empty.');
  }
  const salt = new Uint8Array(SALT_BYTES);
  window.crypto.getRandomValues(salt);
  const hashHex = await derivePbkdf2Hex(clean, salt);
  return `v1:${bytesToHex(salt)}:${hashHex}`;
}

export async function verifyWorkspacePasscode(
  passcode: string,
  storedHash: string | null | undefined
): Promise<boolean> {
  if (!storedHash) return true;
  const clean = passcode.trim();
  if (!clean) return false;

  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const saltHex = parts[1];
  const expectedHex = parts[2];
  if (!saltHex || !expectedHex) return false;

  const salt = hexToBytes(saltHex);
  const candidateHex = await derivePbkdf2Hex(clean, salt);
  return constantTimeEqual(candidateHex, expectedHex);
}
