const SALT_STORAGE_KEY = 'llmVaultSalt';
const ENC_PREFIX = 'drishti-enc-v1:';

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function getOrCreateSalt(): Promise<Uint8Array> {
  const res = await chrome.storage.local.get(SALT_STORAGE_KEY);
  if (typeof res[SALT_STORAGE_KEY] === 'string' && res[SALT_STORAGE_KEY].length >= 16) {
    return fromBase64(res[SALT_STORAGE_KEY]);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  await chrome.storage.local.set({ [SALT_STORAGE_KEY]: toBase64(salt) });
  return salt;
}

async function deriveVaultKey(salt: Uint8Array): Promise<CryptoKey> {
  const runtimeSecret = `${chrome?.runtime?.id || 'drishti-local-vault'}:drishti-aes-gcm-v1`;
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(runtimeSecret),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations: 60000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptSecret(plaintext: string): Promise<string> {
  const trimmed = plaintext.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith(ENC_PREFIX)) return trimmed;
  const salt = await getOrCreateSalt();
  const key = await deriveVaultKey(salt);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    new TextEncoder().encode(trimmed)
  );
  return `${ENC_PREFIX}${toBase64(iv)}:${toBase64(new Uint8Array(cipherBuf))}`;
}

export async function decryptSecret(stored: string): Promise<string> {
  const raw = String(stored || '').trim();
  if (!raw) return '';
  if (!raw.startsWith(ENC_PREFIX)) return raw;
  const parts = raw.slice(ENC_PREFIX.length).split(':');
  if (parts.length !== 2) return '';
  try {
    const salt = await getOrCreateSalt();
    const key = await deriveVaultKey(salt);
    const iv = fromBase64(parts[0]);
    const cipherBytes = fromBase64(parts[1]);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      key,
      cipherBytes as unknown as BufferSource
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    return '';
  }
}

export function isEncryptedSecret(value: string): boolean {
  return String(value || '').startsWith(ENC_PREFIX);
}

export function redactSecrets(input: string): string {
  return String(input || '')
    .replace(/\b(sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gsk_[a-zA-Z0-9]{16,})\b/g, '[REDACTED_KEY]')
    .replace(/(Bearer\s+)[a-zA-Z0-9._-]{12,}/gi, '$1[REDACTED]');
}
