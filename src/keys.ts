// Encrypts app keys at rest with AES-GCM under a key derived from ADMIN_SECRET.
// Only someone holding ADMIN_SECRET can decrypt, i.e. exactly the people who
// are allowed to call the /admin/* endpoints.

function b64(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

function unb64(s: string): ArrayBuffer {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function kek(adminSecret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(adminSecret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptKey(rawKey: string, adminSecret: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await kek(adminSecret), new TextEncoder().encode(rawKey));
  return `${b64(iv.buffer)}:${b64(ct)}`;
}

export async function decryptKey(enc: string, adminSecret: string): Promise<string> {
  const [ivB64, ctB64] = enc.split(":");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(ivB64) }, await kek(adminSecret), unb64(ctB64));
  return new TextDecoder().decode(pt);
}
