import crypto from 'crypto';
import { getFirebaseConfig, getSecrets } from './_env.js';

export async function verifyFirebaseIdToken(req) {
  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return null;
  const idToken = authHeader.slice(7).trim();
  if (!idToken) return null;

  const { apiKey } = getFirebaseConfig();
  if (!apiKey) return null;

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const user = data?.users?.[0];
    if (!user || !user.localId) return null;
    return {
      uid: String(user.localId),
      email: String(user.email || ''),
    };
  } catch (_) {
    return null;
  }
}

export async function verifyAdminFirebaseIdToken(req) {
  const user = await verifyFirebaseIdToken(req);
  if (!user) return null;

  const allowedUids = new Set(
    String(process.env.ADMIN_UIDS || '')
      .split(',')
      .map((uid) => uid.trim())
      .filter(Boolean)
  );
  return allowedUids.has(user.uid) ? user : null;
}

export function verifyAdminSessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const { adminWebhookSecret } = getSecrets();
  const secret = adminWebhookSecret;
  if (!secret) return null;

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(data)
    .digest('base64url');
  if (sig.length !== expectedSig.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed || !parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

export function isAdminAuthorized(req) {
  const { adminWebhookSecret } = getSecrets();
  const headerSecret = String(req.headers?.['x-webhook-secret'] || '').trim();
  if (headerSecret && adminWebhookSecret && headerSecret === adminWebhookSecret) {
    return true;
  }
  const sessionToken = String(req.headers?.['x-admin-session'] || '').trim();
  if (sessionToken && verifyAdminSessionToken(sessionToken)) {
    return true;
  }
  return false;
}

function normalizePhoneTail(raw) {
  const digits = String(raw || '').replace(/[^\d]/g, '');
  if (digits.length >= 9) return digits.slice(-9);
  return digits;
}

export function signOtpResetToken({ phone, code }) {
  const { adminWebhookSecret } = getSecrets();
  const secret = adminWebhookSecret;
  if (!secret) return '';
  const payload = {
    p: normalizePhoneTail(phone),
    h: crypto.createHash('sha256').update(String(code || '').trim()).digest('hex'),
    exp: Date.now() + 10 * 60 * 1000,
  };
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyOtpResetToken({ token, phone, code }) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [data, sig] = parts;
  const { adminWebhookSecret } = getSecrets();
  const secret = adminWebhookSecret;
  if (!secret) return false;

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(data)
    .digest('base64url');
  if (sig.length !== expectedSig.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
    return false;
  }

  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed || !parsed.exp || Date.now() > parsed.exp) return false;
    const expectedHash = crypto
      .createHash('sha256')
      .update(String(code || '').trim())
      .digest('hex');
    if (parsed.h !== expectedHash) return false;
    const reqPhone = normalizePhoneTail(phone);
    if (!reqPhone || parsed.p !== reqPhone) return false;
    return true;
  } catch (_) {
    return false;
  }
}
