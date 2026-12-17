import crypto from 'crypto';
import { getFirebaseConfig, getFcmConfig } from './_env.js';
import { isAdminAuthorized } from './_auth.js';

let cachedToken = null;
let cachedTokenExp = 0;

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 300) return cachedToken;
  const fcm = getFcmConfig();
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: fcm.clientEmail,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
  })}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(data);
  const jwt = `${data}.${signer.sign(fcm.privateKey, 'base64url')}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  if (!res.ok) throw new Error(`OAuth failed: ${res.status}`);
  const tok = await res.json();
  cachedToken = tok.access_token;
  cachedTokenExp = now + (tok.expires_in || 3600);
  return cachedToken;
}

function fromFsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFsValue);
  if ('mapValue' in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) {
      out[k] = fromFsValue(val);
    }
    return out;
  }
  return null;
}

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFsValue) } };
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) fields[k] = toFsValue(v);
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function relPathFromName(docName, projectId) {
  const prefix = `projects/${projectId}/databases/(default)/documents/`;
  return String(docName || '').startsWith(prefix)
    ? String(docName).slice(prefix.length)
    : String(docName || '');
}

async function listCollectionDocs(baseUrl, token, colPath) {
  const docs = [];
  let pageToken = '';
  do {
    const qs = new URLSearchParams({ pageSize: '300' });
    if (pageToken) qs.set('pageToken', pageToken);
    const res = await fetch(`${baseUrl}/${colPath}?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) break;
    const data = await res.json();
    if (Array.isArray(data.documents)) {
      docs.push(...data.documents);
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return docs;
}

async function listCollectionIds(baseUrl, token, parentPath = '') {
  const url = parentPath
    ? `${baseUrl}/${parentPath}:listCollectionIds`
    : `${baseUrl}:listCollectionIds`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageSize: 100 }),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data.collectionIds) ? data.collectionIds : [];
}

async function runPool(items, concurrency, fn) {
  const results = [];
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur], cur);
    }
  });
  await Promise.all(workers);
  return results;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-session, x-webhook-secret');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ ok: false, error: 'غير مصرح. يرجى تسجيل الدخول كمدير.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const action = String(body.action || '').trim();
    const { baseUrl, projectId } = getFirebaseConfig();
    const token = await getAccessToken();

    if (action === 'metadata') {
      const rootCols = await listCollectionIds(baseUrl, token);
      let customers = [];
      try {
        const dirRes = await fetch(`${baseUrl}/Lineage/customers_directory`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (dirRes.ok) {
          const dirDoc = await dirRes.json();
          const items = fromFsValue(dirDoc.fields?.items) || {};
          customers = Object.values(items)
            .filter((it) => it && typeof it === 'object' && it.uid)
            .map((it) => ({
              uid: String(it.uid),
              name: String(it.fullName || it.name || 'بدون اسم'),
              accountNumber: String(it.accountNumber || ''),
              phone: String(it.phoneNumber || ''),
              isAgent: it.agentEnabled === true || it.isAgent === true,
            }))
            .sort((a, b) => a.name.localeCompare(b.name, 'ar'));
        }
      } catch (_) {}
      return res.status(200).json({ ok: true, collections: rootCols, customers });
    }

    if (action === 'export') {
      const collections = Array.isArray(body.collections) ? body.collections.map(String) : [];
      const includeUsers = Boolean(body.includeUsers);
      const userIds = Array.isArray(body.userIds) ? body.userIds.map((u) => String(u).trim()).filter(Boolean) : [];
      const userSubcollections = Array.isArray(body.userSubcollections)
        ? body.userSubcollections.map((s) => String(s).trim()).filter(Boolean)
        : [];
      const skipUserRootDoc = Boolean(body.skipUserRootDoc);

      const exportedDocs = [];
      const seenPaths = new Set();
      const pushDoc = (d) => {
        if (!d || !d.name) return;
        const p = relPathFromName(d.name, projectId);
        if (!p || seenPaths.has(p)) return;
        seenPaths.add(p);
        exportedDocs.push({ path: p, fields: d.fields || {} });
      };

      for (const col of collections) {
        if (!col || col === 'users') continue;
        const docs = await listCollectionDocs(baseUrl, token, encodeURIComponent(col));
        docs.forEach(pushDoc);
      }

      if (includeUsers) {
        let targetUids = [...userIds];
        if (targetUids.length === 0) {
          const uDocs = await listCollectionDocs(baseUrl, token, 'users');
          for (const d of uDocs) {
            const uid = relPathFromName(d.name, projectId).split('/').pop();
            if (uid) {
              targetUids.push(uid);
              if (!skipUserRootDoc) pushDoc(d);
            }
          }
        } else if (!skipUserRootDoc) {
          await runPool(targetUids, 10, async (uid) => {
            const r = await fetch(`${baseUrl}/users/${encodeURIComponent(uid)}`, {
              headers: { Authorization: `Bearer ${token}` },
            });
            if (r.ok) pushDoc(await r.json());
          });
        }

        if (userSubcollections.length > 0 && targetUids.length > 0) {
          await runPool(targetUids, 6, async (uid) => {
            for (const sub of userSubcollections) {
              const subDocs = await listCollectionDocs(baseUrl, token, `users/${encodeURIComponent(uid)}/${encodeURIComponent(sub)}`);
              subDocs.forEach(pushDoc);
              if (sub === 'commissions') {
                for (const cd of subDocs) {
                  const subId = relPathFromName(cd.name, projectId).split('/').pop();
                  if (/^\d{2}-\d{4}$/.test(subId)) {
                    const appRes = await fetch(
                      `${baseUrl}/users/${encodeURIComponent(uid)}/commissions/${encodeURIComponent(subId)}/monthly_approval/approval`,
                      { headers: { Authorization: `Bearer ${token}` } }
                    );
                    if (appRes.ok) pushDoc(await appRes.json());
                  }
                }
              }
            }
          });
        }
      }

      return res.status(200).json({
        ok: true,
        exportedAt: new Date().toISOString(),
        projectId,
        docCount: exportedDocs.length,
        documents: exportedDocs,
      });
    }

    if (action === 'import') {
      const documents = Array.isArray(body.documents) ? body.documents : [];
      const mode = String(body.mode || 'overwrite');
      const preserveBalances = body.preserveBalances !== false;
      if (documents.length === 0) {
        return res.status(400).json({ ok: false, error: 'لا توجد مستندات للاستيراد.' });
      }

      let importedCount = 0;
      let failedCount = 0;

      if (mode === 'merge_transactions') {
        await runPool(documents, 6, async (doc) => {
          const path = String(doc?.path || '').trim();
          if (!path.endsWith('/transactions/history')) return;
          try {
            const incomingList = fromFsValue(doc.fields?.list);
            if (!Array.isArray(incomingList)) return;
            const curRes = await fetch(`${baseUrl}/${path}`, {
              headers: { Authorization: `Bearer ${token}` },
            });
            let merged = [];
            if (curRes.ok) {
              const curDoc = await curRes.json();
              const curList = fromFsValue(curDoc.fields?.list);
              if (Array.isArray(curList)) merged = [...curList];
            }
            const seen = new Set(
              merged.map((it) => String(it?.id || it?.trxId || it?.transid || '')).filter(Boolean)
            );
            for (const it of incomingList) {
              const k = String(it?.id || it?.trxId || it?.transid || '');
              if (k && seen.has(k)) continue;
              if (k) seen.add(k);
              merged.push(it);
            }
            const pRes = await fetch(`${baseUrl}/${path}?updateMask.fieldPaths=list&updateMask.fieldPaths=lastUpdated`, {
              method: 'PATCH',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                fields: {
                  list: toFsValue(merged),
                  lastUpdated: toFsValue(new Date().toISOString()),
                },
              }),
            });
            if (pRes.ok) importedCount++;
            else failedCount++;
          } catch (_) {
            failedCount++;
          }
        });
      } else {
        await runPool(documents, 10, async (doc) => {
          const path = String(doc?.path || '').trim();
          const fields = doc?.fields;
          if (!path || !fields || typeof fields !== 'object') {
            failedCount++;
            return;
          }
          try {
            let finalFields = { ...fields };
            let query = '';
            const isUserRoot = /^users\/[^/]+$/.test(path);
            if (preserveBalances && isUserRoot) {
              delete finalFields.balance;
              const masks = Object.keys(finalFields)
                .map((k) => `updateMask.fieldPaths=${encodeURIComponent(`\`${k}\``)}`)
                .join('&');
              if (!masks) {
                importedCount++;
                return;
              }
              query = `?${masks}`;
            }
            const pRes = await fetch(`${baseUrl}/${path}${query}`, {
              method: 'PATCH',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ fields: finalFields }),
            });
            if (pRes.ok) importedCount++;
            else failedCount++;
          } catch (_) {
            failedCount++;
          }
        });
      }

      return res.status(200).json({ ok: true, importedCount, failedCount });
    }

    if (action === 'archive_year_end') {
      const userIds = Array.isArray(body.userIds) ? body.userIds.map((u) => String(u).trim()).filter(Boolean) : [];
      const clearRecent = body.clearRecentTransactions !== false;
      const clearCommissions = Boolean(body.clearCommissions);
      const clearNotifications = Boolean(body.clearNotifications);

      let targetUids = [...userIds];
      if (targetUids.length === 0) {
        const uDocs = await listCollectionDocs(baseUrl, token, 'users');
        targetUids = uDocs.map((d) => relPathFromName(d.name, projectId).split('/').pop()).filter(Boolean);
      }

      let clearedDocs = 0;
      await runPool(targetUids, 6, async (uid) => {
        const txDocs = await listCollectionDocs(baseUrl, token, `users/${encodeURIComponent(uid)}/transactions`);
        for (const td of txDocs) {
          const p = relPathFromName(td.name, projectId);
          if (p.endsWith('/transactions/history')) {
            const r = await fetch(`${baseUrl}/${p}?updateMask.fieldPaths=list&updateMask.fieldPaths=lastUpdated`, {
              method: 'PATCH',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                fields: {
                  list: { arrayValue: { values: [] } },
                  lastUpdated: toFsValue(new Date().toISOString()),
                },
              }),
            });
            if (r.ok) clearedDocs++;
          } else {
            const r = await fetch(`${baseUrl}/${p}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            });
            if (r.ok) clearedDocs++;
          }
        }
        if (clearCommissions) {
          const cDocs = await listCollectionDocs(baseUrl, token, `users/${encodeURIComponent(uid)}/commissions`);
          for (const cd of cDocs) {
            const p = relPathFromName(cd.name, projectId);
            const subId = p.split('/').pop();
            if (/^\d{2}-\d{4}$/.test(subId)) {
              await fetch(`${baseUrl}/${p}/monthly_approval/approval`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${token}` },
              }).catch(() => {});
            }
            const r = await fetch(`${baseUrl}/${p}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            });
            if (r.ok) clearedDocs++;
          }
        }
        if (clearNotifications) {
          const nDocs = await listCollectionDocs(baseUrl, token, `users/${encodeURIComponent(uid)}/notifications`);
          for (const nd of nDocs) {
            const p = relPathFromName(nd.name, projectId);
            const r = await fetch(`${baseUrl}/${p}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            });
            if (r.ok) clearedDocs++;
          }
        }
      });

      if (clearRecent) {
        const r = await fetch(`${baseUrl}/Lineage/recent_transactions?updateMask.fieldPaths=list&updateMask.fieldPaths=updatedAt`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: {
              list: { arrayValue: { values: [] } },
              updatedAt: toFsValue(new Date().toISOString()),
            },
          }),
        });
        if (r.ok) clearedDocs++;
      }

      return res.status(200).json({ ok: true, archivedUsers: targetUids.length, clearedDocs });
    }

    return res.status(400).json({ ok: false, error: 'إجراء غير مدعوم.' });
  } catch (err) {
    console.error('backup handler error:', err);
    return res.status(500).json({ ok: false, error: err.message || 'خطأ في الخادم أثناء النسخ الاحتياطي.' });
  }
}
