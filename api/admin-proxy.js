import crypto from 'crypto';
import { handleYrbsoTelecom } from './_yrbso.js';
import { getYrbsoConfig, getYrbsoNorthConfig, getFirebaseConfig } from './_env.js';
import { sendUserDeviceNotification } from './_notify.js';
import { handleBackupAction } from './_backup.js';
import { getAlwadiPartnerBalance } from './_alwadi.js';

function getSessionSecret() {
  const secret = (process.env.ADMIN_WEBHOOK_SECRET || '').trim();
  if (!secret) throw new Error('ADMIN_WEBHOOK_SECRET is not configured in Vercel');
  return secret;
}

function signAdminSession(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(data)
    .digest('base64url');
  return `${data}.${sig}`;
}

function verifyAdminSession(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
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

let tokenCache = {};

async function getGoogleAccessTokenServer(scope) {
  const now = Math.floor(Date.now() / 1000);
  const cached = tokenCache[scope];
  if (cached && now < cached.exp - 300) {
    return { access_token: cached.token, expires_in: cached.exp - now };
  }

  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '')
    .replace(/\\n/g, '\n')
    .trim();

  if (!clientEmail || !privateKey) {
    throw new Error('Missing FIREBASE_CLIENT_EMAIL or FIREBASE_PRIVATE_KEY in Vercel env');
  }

  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: clientEmail,
    scope,
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  };
  const data = `${b64(header)}.${b64(claim)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(data);
  const jwt = `${data}.${signer.sign(privateKey, 'base64url')}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(json.error_description || json.error || `OAuth error ${res.status}`);
  }
  const exp = now + (json.expires_in || 3600);
  tokenCache[scope] = { token: json.access_token, exp };
  return { access_token: json.access_token, expires_in: json.expires_in || 3600 };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-session');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  try {
    const body =
      typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    const action = String(body.action || '').trim();

    if (action === 'verify_admin_login') {
      const phone = String(body.phone || '').trim();
      const password = String(body.password || '').trim();
      const expectedPassword = (process.env.ADMIN_LOGIN_PASSWORD || '').trim();
      if (!expectedPassword) {
        return res.status(500).json({
          success: false,
          message: 'ADMIN_LOGIN_PASSWORD is not configured in Vercel',
        });
      }
      if (phone === '770326828' && password === expectedPassword) {
        const sessionToken = signAdminSession({
          phone,
          role: 'super_admin',
          exp: Date.now() + 24 * 60 * 60 * 1000,
        });
        return res.status(200).json({
          success: true,
          sessionToken,
          user: {
            id: 'usr-1',
            name: 'ستار موبايل',
            phone: '770326828',
            role: 'super_admin',
            roleTitle: 'مدير عام بصلاحيات كاملة',
          },
        });
      }
      return res.status(401).json({
        success: false,
        message: 'رقم الهاتف أو كلمة المرور غير صحيحة.',
      });
    }

    const sessionToken = req.headers['x-admin-session'];
    const session = verifyAdminSession(sessionToken);
    if (!session) {
      return res.status(401).json({
        success: false,
        message: 'انتهت جلسة الإدارة، يرجى تسجيل الدخول مجدداً.',
      });
    }

    if (String(action || '').startsWith('backup_')) {
      return await handleBackupAction(req, res, { ...body, action: String(action).slice(7) });
    }

    if (action === 'get_google_token') {
      const scope = String(
        body.scope || 'https://www.googleapis.com/auth/firebase.messaging'
      ).trim();
      const tokenResult = await getGoogleAccessTokenServer(scope);
      return res.status(200).json({ success: true, ...tokenResult });
    }

    if (action === 'starmobile_proxy' || action === 'provider_proxy') {
      const cleanEndpoint = String(body.endpoint || '')
        .replace(/^\/+/, '')
        .replace(/^api\/external\/v1\//, '');

      if (cleanEndpoint === 'balance' || cleanEndpoint.startsWith('balance?')) {
        const baityKey = String(process.env.BAITYNET_API_KEY || '').trim();
        const baityBase = String(process.env.BAITYNET_BASE_URL || 'https://apis.baitynet.net/api')
          .trim()
          .replace(/\/+$/, '');
        const fetchBaityBalance = baityKey
          ? fetch(`${baityBase}/partner/balance`, {
              headers: { 'x-api-key': baityKey },
              signal: AbortSignal.timeout(12000),
            })
              .then((r) => (r.ok ? r.json() : null))
              .catch(() => null)
          : Promise.resolve(null);

        const [southRes, northRes, baityRes, alwadiRes] = await Promise.all([
          handleYrbsoTelecom({ action: 'balance', service: 'yemen' }).catch(() => null),
          handleYrbsoTelecom({ action: 'balance', service: 'yemen_north' }).catch(() => null),
          fetchBaityBalance,
          getAlwadiPartnerBalance().catch(() => null),
        ]);
        const sd = southRes?.data || {};
        const nd = northRes?.data || {};
        const southOk = String(sd.resultCode ?? '') === '0';
        const northOk = String(nd.resultCode ?? '') === '0';
        const baityOk = baityRes && baityRes.status === 200 && baityRes.data && typeof baityRes.data.balance !== 'undefined';
        const alwadiOk = alwadiRes !== null && alwadiRes !== undefined && Number.isFinite(Number(alwadiRes));
        const southBalance = southOk ? Number(sd.balance ?? 0) : null;
        const northBalance = northOk ? Number(nd.balance ?? 0) : null;
        const baityBalance = baityOk ? Number(baityRes.data.balance ?? 0) : null;
        const alwadiBalance = alwadiOk ? Number(alwadiRes) : null;
        const ok = southOk || northOk || baityOk || alwadiOk;
        const totalBalance = (southBalance || 0) + (northBalance || 0) + (baityBalance || 0) + (alwadiBalance || 0);
        return res.status(ok ? 200 : 502).json({
          success: ok,
          data: ok
            ? {
                balance: totalBalance,
                southBalance,
                northBalance,
                baityBalance,
                alwadiBalance,
                currency: 'YER',
                user: getYrbsoConfig().username,
                northUser: getYrbsoNorthConfig().username,
              }
            : null,
          message: sd.resultDesc || nd.resultDesc || (ok ? 'success' : 'تعذر جلب رصيد المزود'),
        });
      }

      return res.status(200).json({
        success: false,
        message: 'هذه الخدمة غير مرتبطة حالياً بالمزود الجديد.',
      });
    }

    if (action === 'send_personal_notification') {
      const uid = String(body.uid || '').trim();
      const title = String(body.title || '').trim();
      const msgBody = String(body.body || '').trim();
      const type = String(body.type || 'operation_status').trim();
      const data = body.data && typeof body.data === 'object' ? body.data : {};
      if (!uid || !title || !msgBody) {
        return res.status(400).json({ success: false, message: 'Missing uid/title/body' });
      }
      const fbCfg = getFirebaseConfig();
      const tokRes = await getGoogleAccessTokenServer(
        'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging'
      );
      await sendUserDeviceNotification({
        accessToken: tokRes.access_token,
        projectId: fbCfg.projectId,
        firestoreBase: fbCfg.baseUrl,
        uid,
        title,
        body: msgBody,
        type,
        data,
      });
      return res.status(200).json({ success: true });
    }

    return res.status(400).json({ success: false, message: 'Unknown action' });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message || 'Internal Server Error',
    });
  }
};
