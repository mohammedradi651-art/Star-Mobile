import { getStarMobileConfig } from './_env.js';
import { verifyFirebaseIdToken, isAdminAuthorized } from './_auth.js';
import { isYrbsoTelecomBody, handleYrbsoTelecom } from './_yrbso.js';

const ALLOWED_PATH_PREFIXES = [
  '/api/telecom',
  '/api/external/v1/',
  '/api/alwadi/',
  '/api/alsafaa',
  '/api/electricity/',
  '/api/water/',
];

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, x-webhook-secret, x-admin-session'
  );
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  try {
    const user = await verifyFirebaseIdToken(req);
    const adminOk = isAdminAuthorized(req);
    if (!user && !adminOk) {
      return res.status(401).json({
        success: false,
        message: 'غير مصرح. يرجى تسجيل الدخول أولاً.',
      });
    }

    const reqBody =
      typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};

    const target = String(reqBody.target || 'external').trim();
    const method = String(reqBody.method || 'POST').toUpperCase();

    let targetUrl = '';
    const upstreamHeaders = {
      'Content-Type': 'application/json',
    };
    let upstreamBody = reqBody.body;

    if (target === 'telecom' && isYrbsoTelecomBody(upstreamBody)) {
      const result = await handleYrbsoTelecom(upstreamBody);
      return res.status(result.httpStatus).json(result.data);
    }

    const starCfg = getStarMobileConfig();

    if (target === 'telecom') {
      targetUrl = starCfg.telecomUrl;
      upstreamBody = {
        ...(upstreamBody && typeof upstreamBody === 'object' ? upstreamBody : {}),
        apiKey: starCfg.apiKey,
      };
    } else {
      const path = String(reqBody.path || '').trim();
      const allowed = ALLOWED_PATH_PREFIXES.some((p) => path.startsWith(p));
      if (!allowed) {
        return res.status(400).json({
          success: false,
          message: 'مسار الخدمة غير مسموح به.',
        });
      }
      targetUrl = `${starCfg.baseUrl.replace(/\/+$/, '')}${path}`;
      upstreamHeaders.Authorization = `Bearer ${starCfg.apiKey}`;
      if (
        method !== 'GET' &&
        method !== 'HEAD' &&
        upstreamBody &&
        typeof upstreamBody === 'object' &&
        (path.includes('/alwadi') ||
          path.includes('/telecom') ||
          path.includes('/electricity/') ||
          path.includes('/water/'))
      ) {
        upstreamBody = {
          ...upstreamBody,
          apiKey: starCfg.apiKey,
        };
      }
    }

    const fetchOpts = {
      method,
      headers: upstreamHeaders,
    };
    if (method !== 'GET' && method !== 'HEAD' && upstreamBody !== undefined) {
      fetchOpts.body = JSON.stringify(upstreamBody);
    }

    const upstream = await fetch(targetUrl, fetchOpts);
    const text = await upstream.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (_) {}

    if (parsed !== null) {
      return res.status(upstream.status).json(parsed);
    }
    return res.status(upstream.status).send(text);
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message || 'Internal Server Error',
    });
  }
}
