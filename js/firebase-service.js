class FirebaseService {
  constructor(engine) {
    this.engine = engine;
    this.projectId = 'star-mobile-aeaf3';
    this.apiKey = 'AIzaSyCx-sqUEWocqUtN4kQ5V-qbX_PNsJc__8o';
    this.baseUrl = `https://firestore.googleapis.com/v1/projects/${this.projectId}/databases/(default)/documents`;
    this._summaryLoaded = false;
  }

  async _authFetch(url, options = {}) {
    const urlStr = String(url || '');
    if (urlStr.includes('firestore.googleapis.com')) {
      const hasAuth =
        options?.headers &&
        (options.headers.Authorization || options.headers.authorization);
      const sessionToken = window.authManager?.getSessionToken?.() || '';
      if (!hasAuth && sessionToken) {
        try {
          const token = await this.getGoogleAccessToken(
            'https://www.googleapis.com/auth/datastore'
          );
          if (token) {
            options = {
              ...options,
              headers: {
                ...(options.headers || {}),
                Authorization: `Bearer ${token}`,
              },
            };
          }
        } catch (_) {}
      }
    }
    return fetch(url, options);
  }

  _generateRandomOpId(extraIds = []) {
    const used = new Set(Array.isArray(extraIds) ? extraIds.map(String) : []);
    try {
      const state = this.engine?.getState?.();
      (state?.transactions || []).forEach(t => {
        if (t?.trxId) used.add(String(t.trxId));
        if (t?.id) used.add(String(t.id));
      });
    } catch (_) {}
    for (let i = 0; i < 30; i++) {
      const num = String(Math.floor(10000000 + Math.random() * 90000000));
      if (!used.has(num)) return num;
    }
    return String(Math.floor(10000000 + Math.random() * 90000000));
  }

  _normalizeOpTypeName(typeName) {
    const t = String(typeName || '').trim();
    if (!t) return 'عملية';
    if (t === 'سحب رصيد إداري') return 'سحب نقدي';
    return t;
  }

  _parseYemenDate(dateInput) {
    if (typeof window !== 'undefined' && window.yemenTime?.parseDate) {
      return window.yemenTime.parseDate(dateInput);
    }
    if (!dateInput) return null;
    if (dateInput instanceof Date) return isNaN(dateInput.getTime()) ? null : dateInput;
    const s = String(dateInput).trim();
    const naiveIso = s.match(/^(\d{4}-\d{2}-\d{2})[T\s]+(\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)$/);
    if (naiveIso) {
      const timePart = naiveIso[2].length === 5 ? `${naiveIso[2]}:00` : naiveIso[2];
      const d = new Date(`${naiveIso[1]}T${timePart.replace(/(\.\d{3})\d+/, '$1')}+03:00`);
      return isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  _yemenIso(dateInput = new Date()) {
    if (typeof window !== 'undefined' && window.yemenTime?.getLocalIso) {
      return window.yemenTime.getLocalIso(dateInput);
    }
    const d = this._parseYemenDate(dateInput) || new Date();
    const y = new Date(d.getTime() + 3 * 3600000);
    const pad2 = (n) => String(n).padStart(2, '0');
    const pad3 = (n) => String(n).padStart(3, '0');
    return `${y.getUTCFullYear()}-${pad2(y.getUTCMonth() + 1)}-${pad2(y.getUTCDate())}T${pad2(y.getUTCHours())}:${pad2(y.getUTCMinutes())}:${pad2(y.getUTCSeconds())}.${pad3(y.getUTCMilliseconds())}`;
  }

  _formatYemenDate(dateInput, options) {
    const d = this._parseYemenDate(dateInput);
    if (!d) return typeof dateInput === 'string' ? dateInput : '';
    const y = new Date(d.getTime() + 3 * 3600000);
    const months = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
    const pad2 = (n) => String(n).padStart(2, '0');
    return `${y.getUTCDate()}-${months[y.getUTCMonth()]}-${y.getUTCFullYear()} - ${pad2(y.getUTCHours())}:${pad2(y.getUTCMinutes())}:${pad2(y.getUTCSeconds())}`;
  }

  _mapUserDoc(doc) {
    const f = doc.fields || {};
    const uid = doc.name.split('/').pop();
    const name = f.name?.stringValue || f.fullName?.stringValue || 'عميل بدون اسم';
    const rawEmail = f.email?.stringValue || '';
    const emailPhone = /^\d{7,12}@/.test(rawEmail) ? rawEmail.split('@')[0] : '';
    const phone = String(
      f.phoneNumber?.stringValue || f.phoneNumber?.integerValue ||
      f.phone?.stringValue || f.phone?.integerValue ||
      f.mobile?.stringValue || f.mobile?.integerValue ||
      f.customerPhone?.stringValue || f.whatsapp?.stringValue ||
      f.tel?.stringValue || emailPhone || ''
    ).trim();
    const accountNumber = (f.accountNumber?.stringValue || f.clientNumber?.stringValue || '').trim();
    const balance = Number(f.balance?.doubleValue ?? f.balance?.integerValue ?? 0);
    const email = f.email?.stringValue || '';
    const rawDate = f.createdAt?.timestampValue || doc.createTime;
    const createdAt = rawDate ? this._yemenIso(rawDate).split('T')[0] : '2026-01-01';
    const fcmToken = (f.fcmToken?.stringValue || '').trim();
    const rawStatus = (f.status?.stringValue || 'active').trim().toLowerCase();
    const isSuspended = (f.isSuspended?.booleanValue === true) || rawStatus === 'suspended' || rawStatus === 'disabled';
    const agentEnabled = (f.agentEnabled?.booleanValue === true) || (f.isAgent?.booleanValue === true);
    const agentActivatedAt = String(f.agentActivatedAt?.stringValue || '').trim();
    const parentAgentId = String(f.parentAgentId?.stringValue || '').trim();
    const agentPermissions = this._fromFirestoreValue(f.agentPermissions) || {};
    return {
      id: uid, uid, name: name.trim(), fullName: name.trim(),
      phone, phoneNumber: phone, accountNumber, fcmToken, agentEnabled, agentActivatedAt,
      parentAgentId, agentPermissions, balance,
      totalDeposits: 0.0, totalRecharge: 0.0, totalOperations: 0,
      lastOperationName: '', lastOperationAt: '', createdAt,
      status: isSuspended ? 'suspended' : 'active', isSuspended, email,
      notes: `حساب مستخدم معتمد في التطبيق - رقم الحساب: ${accountNumber || phone}`
    };
  }

  async fetchCustomersSummary() {
    try {
      const aggUrl = `https://firestore.googleapis.com/v1/projects/${this.projectId}/databases/(default)/documents:runAggregationQuery?key=${this.apiKey}`;
      const res = await this._authFetch(aggUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredAggregationQuery: {
            structuredQuery: { from: [{ collectionId: 'users' }] },
            aggregations: [
              { alias: 'totalCount', count: {} },
              { alias: 'totalBalance', sum: { field: { fieldPath: 'balance' } } }
            ]
          }
        })
      });
      if (!res.ok) return null;
      const rows = await res.json();
      const af = rows?.[0]?.result?.aggregateFields || {};
      const totalCount = af.totalCount?.integerValue !== undefined ? Number(af.totalCount.integerValue) : null;
      const totalBalance = Number(af.totalBalance?.doubleValue ?? af.totalBalance?.integerValue ?? 0);
      return { totalCount, totalBalance };
    } catch (_) {
      return null;
    }
  }

  async fetchAgentsWithCounts() {
    try {
      const qUrl = `${this.baseUrl}:runQuery?key=${this.apiKey}`;
      const res = await this._authFetch(qUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'users' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'agentEnabled' },
                op: 'EQUAL',
                value: { booleanValue: true }
              }
            }
          }
        })
      });
      if (!res.ok) return [];
      const rows = await res.json();
      const agents = (Array.isArray(rows) ? rows : []).filter(r => r.document).map(r => this._mapUserDoc(r.document));
      const aggUrl = `https://firestore.googleapis.com/v1/projects/${this.projectId}/databases/(default)/documents:runAggregationQuery?key=${this.apiKey}`;
      await Promise.all(agents.map(async (ag) => {
        try {
          const cRes = await this._authFetch(aggUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              structuredAggregationQuery: {
                structuredQuery: {
                  from: [{ collectionId: 'users' }],
                  where: {
                    fieldFilter: {
                      field: { fieldPath: 'parentAgentId' },
                      op: 'EQUAL',
                      value: { stringValue: ag.uid }
                    }
                  }
                },
                aggregations: [{ alias: 'total', count: {} }]
              }
            })
          });
          if (cRes.ok) {
            const cRows = await cRes.json();
            const val = cRows?.[0]?.result?.aggregateFields?.total?.integerValue;
            if (val !== undefined) ag.subordinatesCount = Number(val);
          }
        } catch (_) {}
      }));
      return agents;
    } catch (_) {
      return [];
    }
  }

  async reconcileCustomersDirectoryBalances(dirCustomers) {
    if (!Array.isArray(dirCustomers) || dirCustomers.length === 0) return null;
    try {
      const users = [];
      let pageToken = '';
      do {
        const url = `${this.baseUrl}/users?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}&key=${this.apiKey}`;
        const res = await this._authFetch(url);
        if (!res.ok) return null;
        const data = await res.json();
        for (const doc of (data.documents || [])) {
          users.push(this._mapUserDoc(doc));
        }
        pageToken = data.nextPageToken || '';
      } while (pageToken);

      const dirByUid = new Map(dirCustomers.map(c => [String(c.uid || c.id), c]));
      const patchItems = {};
      const patchMasks = [];
      const nowIso = new Date().toISOString();

      for (const u of users) {
        const uid = String(u.uid || u.id || '');
        if (!uid) continue;
        const trueBal = Number(u.balance || 0);
        const dirEntry = dirByUid.get(uid);
        if (dirEntry && Math.abs(Number(dirEntry.balance || 0) - trueBal) > 0.001) {
          dirEntry.balance = trueBal;
          patchItems[uid] = {
            mapValue: {
              fields: {
                balance: this._toFirestoreValue(trueBal),
                updatedAt: { stringValue: nowIso },
              }
            }
          };
          patchMasks.push(`updateMask.fieldPaths=${encodeURIComponent(`items.\`${uid}\`.balance`)}`);
          patchMasks.push(`updateMask.fieldPaths=${encodeURIComponent(`items.\`${uid}\`.updatedAt`)}`);
        }
      }

      if (patchMasks.length > 0 && patchMasks.length <= 80) {
        patchMasks.push('updateMask.fieldPaths=updatedAt');
        await this._authFetch(`${this.baseUrl}/Lineage/customers_directory?${patchMasks.join('&')}&key=${this.apiKey}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: {
              items: { mapValue: { fields: patchItems } },
              updatedAt: { stringValue: nowIso },
            }
          })
        }).catch(() => null);
      }

      const newTotal = dirCustomers.reduce((s, c) => s + (Number(c.balance) || 0), 0);
      this._customersMeta = { ...(this._customersMeta || {}), totalBalance: newTotal };
      return newTotal;
    } catch (_) {
      return null;
    }
  }

  async fetchCustomers(forceRefresh = false) {
    const CACHE_KEY = 'alqahoum_cached_customers_v4';
    const CACHE_TIME_KEY = 'alqahoum_cached_customers_time_v4';

    try {
      const dirRes = await this._authFetch(`${this.baseUrl}/Lineage/customers_directory?key=${this.apiKey}`);
      if (dirRes.ok) {
        const dirDoc = await dirRes.json();
        const rawItems = this._fromFirestoreValue(dirDoc.fields?.items);
        if (rawItems && typeof rawItems === 'object' && Object.keys(rawItems).length > 0) {
          const customers = Object.values(rawItems)
            .filter(it => it && typeof it === 'object' && it.uid)
            .map(it => {
              const isAgent = it.agentEnabled === true || it.isAgent === true;
              const rawPh = String(
                it.phoneNumber || it.phone || it.mobile || it.tel ||
                (/^\d{7,12}@/.test(String(it.email || '')) ? String(it.email).split('@')[0] : '') || ''
              ).trim();
              return {
                uid: String(it.uid),
                id: String(it.uid),
                name: String(it.fullName || it.name || 'بدون اسم'),
                fullName: String(it.fullName || it.name || 'بدون اسم'),
                phone: rawPh,
                phoneNumber: rawPh,
                accountNumber: String(it.accountNumber || ''),
                balance: Number(it.balance || 0),
                status: String(it.status || 'active'),
                isSuspended: it.status === 'suspended',
                isAgent,
                agentEnabled: isAgent,
                accountType: String(it.accountType || 'user'),
                parentAgentId: String(it.parentAgentId || ''),
                agentName: String(it.agentName || ''),
                governorate: String(it.governorate || ''),
                district: String(it.district || ''),
                createdAt: String(it.createdAt || ''),
                subordinatesCount: 0,
                totalOperations: 0,
                totalDeposits: 0,
              };
            });
          const countMap = {};
          customers.forEach(c => {
            if (c.parentAgentId) countMap[c.parentAgentId] = (countMap[c.parentAgentId] || 0) + 1;
          });
          customers.forEach(c => { if (c.isAgent) c.subordinatesCount = countMap[c.uid] || 0; });
          const missingPhoneCusts = customers.filter(c => !c.phone).slice(0, 30);
          if (missingPhoneCusts.length > 0) {
            try {
              const patchItems = {};
              const patchMasks = [];
              await Promise.all(missingPhoneCusts.map(async (c) => {
                try {
                  const uRes = await this._authFetch(`${this.baseUrl}/users/${encodeURIComponent(c.uid)}?key=${this.apiKey}`);
                  if (!uRes.ok) return;
                  const uDoc = await uRes.json();
                  const mapped = this._mapUserDoc(uDoc);
                  if (mapped.phone) {
                    c.phone = mapped.phone;
                    c.phoneNumber = mapped.phone;
                    patchItems[c.uid] = {
                      mapValue: {
                        fields: {
                          phoneNumber: this._toFirestoreValue(mapped.phone),
                          updatedAt: { stringValue: new Date().toISOString() },
                        }
                      }
                    };
                    patchMasks.push(`updateMask.fieldPaths=${encodeURIComponent(`items.\`${c.uid}\`.phoneNumber`)}`);
                    patchMasks.push(`updateMask.fieldPaths=${encodeURIComponent(`items.\`${c.uid}\`.updatedAt`)}`);
                  }
                } catch (_) {}
              }));
              if (patchMasks.length > 0) {
                patchMasks.push('updateMask.fieldPaths=updatedAt');
                this._authFetch(`${this.baseUrl}/Lineage/customers_directory?${patchMasks.join('&')}&key=${this.apiKey}`, {
                  method: 'PATCH',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    fields: {
                      items: { mapValue: { fields: patchItems } },
                      updatedAt: { stringValue: new Date().toISOString() },
                    }
                  })
                }).catch(() => {});
              }
            } catch (_) {}
          }
          if (forceRefresh && Number(this._customersMeta?.totalCount || 0) > customers.length) {
            try {
              const qRes = await this._authFetch(`${this.baseUrl}:runQuery?key=${this.apiKey}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'users' }] } })
              });
              if (qRes.ok) {
                const rows = await qRes.json();
                const existingSet = new Set(customers.map(c => c.uid));
                const missingFields = {};
                const fieldPaths = [];
                for (const row of (Array.isArray(rows) ? rows : [])) {
                  if (!row.document) continue;
                  const mapped = this._mapUserDoc(row.document);
                  if (mapped.uid && !existingSet.has(mapped.uid)) {
                    customers.push(mapped);
                    existingSet.add(mapped.uid);
                    const entry = {
                      uid: mapped.uid,
                      name: mapped.name,
                      fullName: mapped.fullName,
                      phoneNumber: mapped.phoneNumber || mapped.phone || '',
                      accountNumber: mapped.accountNumber,
                      balance: mapped.balance,
                      status: mapped.status || 'active',
                      isAgent: mapped.isAgent,
                      agentEnabled: mapped.agentEnabled,
                      accountType: mapped.accountType || 'user',
                      parentAgentId: mapped.parentAgentId || '',
                      agentName: mapped.agentName || '',
                      governorate: mapped.governorate || '',
                      district: mapped.district || '',
                      createdAt: mapped.createdAt || '',
                      updatedAt: new Date().toISOString()
                    };
                    missingFields[mapped.uid] = this._toFirestoreValue(entry);
                    fieldPaths.push(`updateMask.fieldPaths=${encodeURIComponent(`items.\`${mapped.uid}\``)}`);
                  }
                }
                if (fieldPaths.length > 0) {
                  fieldPaths.push('updateMask.fieldPaths=updatedAt');
                  await this._authFetch(`${this.baseUrl}/Lineage/customers_directory?${fieldPaths.join('&')}&key=${this.apiKey}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      fields: {
                        items: { mapValue: { fields: missingFields } },
                        updatedAt: { stringValue: new Date().toISOString() }
                      }
                    })
                  }).catch(() => {});
                }
              }
            } catch (_) {}
          }
          customers.sort((a, b) => {
            if (a.isAgent !== b.isAgent) return a.isAgent ? -1 : 1;
            return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
          });
          const totalCount = customers.length;
          const totalBalance = customers.reduce((s, c) => s + (Number(c.balance) || 0), 0);
          this._customersMeta = { totalCount, totalBalance, nextPageToken: '' };
          try {
            localStorage.setItem(CACHE_KEY, JSON.stringify({ customers, totalCount, totalBalance, nextPageToken: '' }));
            localStorage.setItem(CACHE_TIME_KEY, String(Date.now()));
          } catch (_) {}
          this._liveCustomersFetched = true;
          return customers;
        }
      }
    } catch (_) {}

    try {
      const url = `${this.baseUrl}/users?pageSize=20&key=${this.apiKey}`;
      const [response, summary, agents] = await Promise.all([
        this._authFetch(url),
        this.fetchCustomersSummary(),
        this.fetchAgentsWithCounts()
      ]);
      if (!response.ok) {
        throw new Error(`HTTP Error ${response.status}`);
      }
      const data = await response.json();
      const customers = (data.documents || []).map(doc => this._mapUserDoc(doc));
      const byId = new Map(customers.map(c => [c.uid, c]));
      (agents || []).forEach(ag => {
        const existing = byId.get(ag.uid);
        if (existing) {
          existing.subordinatesCount = ag.subordinatesCount;
        } else {
          customers.unshift(ag);
          byId.set(ag.uid, ag);
        }
      });
      const nextPageToken = data.nextPageToken || '';
      const totalCount = summary?.totalCount ?? customers.length;
      const totalBalance = summary?.totalBalance ?? customers.reduce((s, c) => s + (Number(c.balance) || 0), 0);
      this._customersMeta = { totalCount, totalBalance, nextPageToken };

      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ customers, totalCount, totalBalance, nextPageToken }));
        localStorage.setItem(CACHE_TIME_KEY, String(Date.now()));
      } catch (err) {}

      this._liveCustomersFetched = true;
      return customers;
    } catch (e) {
      console.error('Error fetching customers from Firebase:', e);
      return [];
    }
  }

  async loadMoreCustomers() {
    const token = this._customersMeta?.nextPageToken || '';
    if (!token) return [];
    const url = `${this.baseUrl}/users?pageSize=20&pageToken=${encodeURIComponent(token)}&key=${this.apiKey}`;
    const response = await this._authFetch(url);
    if (!response.ok) throw new Error(`HTTP Error ${response.status}`);
    const data = await response.json();
    const more = (data.documents || []).map(doc => this._mapUserDoc(doc));
    this._customersMeta = {
      ...(this._customersMeta || {}),
      nextPageToken: data.nextPageToken || ''
    };
    return more;
  }

  async searchCustomersRemote(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (q.length < 2) return [];
    const digits = q.replace(/[^\d]/g, '');
    const seen = new Set();
    const results = [];
    const runPrefix = async (fieldPath, val) => {
      const url = `${this.baseUrl}:runQuery?key=${this.apiKey}`;
      const res = await this._authFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'users' }],
            where: {
              compositeFilter: {
                op: 'AND',
                filters: [
                  { fieldFilter: { field: { fieldPath }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: val } } },
                  { fieldFilter: { field: { fieldPath }, op: 'LESS_THAN_OR_EQUAL', value: { stringValue: `${val}\uf8ff` } } }
                ]
              }
            },
            limit: 20
          }
        })
      });
      if (!res.ok) return;
      const rows = await res.json();
      (Array.isArray(rows) ? rows : []).forEach(r => {
        if (!r.document) return;
        const c = this._mapUserDoc(r.document);
        if (!seen.has(c.uid)) {
          seen.add(c.uid);
          results.push(c);
        }
      });
    };
    if (digits.length >= 2) {
      await Promise.all([runPrefix('phoneNumber', digits), runPrefix('accountNumber', digits)]);
    }
    if (!/^\d+$/.test(q)) {
      await Promise.all([runPrefix('fullName', q), runPrefix('name', q)]);
      if (results.length === 0 && this._customersMeta?.nextPageToken) {
        const qLow = q.toLowerCase();
        const loadedAll = [];
        let guard = 0;
        while (this._customersMeta?.nextPageToken && guard < 30) {
          guard++;
          const batch = await this.loadMoreCustomers().catch(() => []);
          if (!batch || batch.length === 0) break;
          loadedAll.push(...batch);
        }
        if (loadedAll.length > 0) {
          try {
            const CACHE_KEY = 'alqahoum_cached_customers_v4';
            const CACHE_TIME_KEY = 'alqahoum_cached_customers_time_v4';
            const prev = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
            const prevList = Array.isArray(prev.customers) ? prev.customers : [];
            const seenCached = new Set(prevList.map(c => c.uid));
            const merged = [...prevList];
            loadedAll.forEach(c => { if (!seenCached.has(c.uid)) { seenCached.add(c.uid); merged.push(c); } });
            localStorage.setItem(CACHE_KEY, JSON.stringify({
              customers: merged,
              totalCount: this._customersMeta?.totalCount ?? merged.length,
              totalBalance: this._customersMeta?.totalBalance ?? null,
              nextPageToken: this._customersMeta?.nextPageToken || ''
            }));
            localStorage.setItem(CACHE_TIME_KEY, String(Date.now()));
          } catch (_) {}
          loadedAll.forEach(c => {
            const hay = `${c.fullName || ''} ${c.name || ''} ${c.phoneNumber || ''} ${c.accountNumber || ''}`.toLowerCase();
            if (hay.includes(qLow) && !seen.has(c.uid)) {
              seen.add(c.uid);
              results.push(c);
            }
          });
        }
      }
    }
    return results;
  }

  async fetchAgentSubordinates(agentUid) {
    if (!agentUid) return [];
    const url = `${this.baseUrl}:runQuery?key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'users' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'parentAgentId' },
              op: 'EQUAL',
              value: { stringValue: String(agentUid) }
            }
          }
        }
      })
    });
    if (!res.ok) return [];
    const rows = await res.json();
    return (Array.isArray(rows) ? rows : []).filter(r => r.document).map(r => this._mapUserDoc(r.document));
  }

  _toFirestoreValue(val) {
    if (val === null || val === undefined) return { nullValue: null };
    if (typeof val === 'boolean') return { booleanValue: val };
    if (typeof val === 'number') {
      return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
    }
    if (typeof val === 'string') return { stringValue: val };
    if (Array.isArray(val)) {
      return { arrayValue: { values: val.map(v => this._toFirestoreValue(v)) } };
    }
    if (typeof val === 'object') {
      const fields = {};
      for (const k of Object.keys(val)) {
        fields[k] = this._toFirestoreValue(val[k]);
      }
      return { mapValue: { fields } };
    }
    return { stringValue: String(val) };
  }

  _fromFirestoreValue(val) {
    if (!val) return null;
    if (val.stringValue !== undefined) return val.stringValue;
    if (val.doubleValue !== undefined) return Number(val.doubleValue);
    if (val.integerValue !== undefined) return Number(val.integerValue);
    if (val.booleanValue !== undefined) return val.booleanValue;
    if (val.timestampValue !== undefined) return val.timestampValue;
    if (val.nullValue !== undefined) return null;
    if (val.arrayValue) {
      return (val.arrayValue.values || []).map(v => this._fromFirestoreValue(v));
    }
    if (val.mapValue) {
      const res = {};
      const fields = val.mapValue.fields || {};
      for (const k of Object.keys(fields)) {
        res[k] = this._fromFirestoreValue(fields[k]);
      }
      return res;
    }
    return null;
  }

  async appendTransactionToHistory(uid, newRecord) {
    try {
      const baseHistUrl = `${this.baseUrl}/users/${uid}/transactions/history?key=${this.apiKey}`;
      const res = await this._authFetch(baseHistUrl);
      let baseList = [];
      let activePart = 0;
      if (res.ok) {
        const json = await res.json();
        const rawValues = json.fields?.list?.arrayValue?.values || [];
        baseList = rawValues.map(v => this._fromFirestoreValue(v)).filter(Boolean);
        activePart = Math.max(0, Number(json.fields?.activePart?.integerValue ?? json.fields?.activePart?.doubleValue ?? 0));
      }

      let targetDocName = 'history';
      let list = baseList;
      let nextActivePart = activePart;

      if (activePart === 0) {
        if (baseList.length >= 2500) {
          nextActivePart = 1;
          targetDocName = 'history1';
          const pRes = await this._authFetch(`${this.baseUrl}/users/${uid}/transactions/history1?key=${this.apiKey}`);
          if (pRes.ok) {
            const pJson = await pRes.json();
            list = (pJson.fields?.list?.arrayValue?.values || []).map(v => this._fromFirestoreValue(v)).filter(Boolean);
          } else {
            list = [];
          }
        }
      } else {
        targetDocName = `history${activePart}`;
        const pRes = await this._authFetch(`${this.baseUrl}/users/${uid}/transactions/${targetDocName}?key=${this.apiKey}`);
        if (pRes.ok) {
          const pJson = await pRes.json();
          list = (pJson.fields?.list?.arrayValue?.values || []).map(v => this._fromFirestoreValue(v)).filter(Boolean);
        } else {
          list = [];
        }
        if (list.length >= 2500) {
          nextActivePart = activePart + 1;
          targetDocName = `history${nextActivePart}`;
          const p2Res = await this._authFetch(`${this.baseUrl}/users/${uid}/transactions/${targetDocName}?key=${this.apiKey}`);
          if (p2Res.ok) {
            const p2Json = await p2Res.json();
            list = (p2Json.fields?.list?.arrayValue?.values || []).map(v => this._fromFirestoreValue(v)).filter(Boolean);
          } else {
            list = [];
          }
        }
      }

      const existingIds = list.map(item => item?.id || item?.transactionId).filter(Boolean);
      const docId = String(newRecord.trxId || newRecord.id || newRecord.transactionId || this._generateRandomOpId(existingIds));
      const typeName = this._normalizeOpTypeName(newRecord.typeName || newRecord.transactionType || 'عملية');
      const amount = Number(newRecord.amount || 0);
      const prevBal = Number(newRecord.sourceBalanceBefore !== undefined ? newRecord.sourceBalanceBefore : (newRecord.previousBalance || 0));
      const newBal = Number(newRecord.sourceBalanceAfter !== undefined ? newRecord.sourceBalanceAfter : (newRecord.newBalance || 0));
      const dateStr = newRecord.rawDate || newRecord.date || this._yemenIso();
      const statusStr = newRecord.status || 'completed';

      const compactEntry = {
        id: docId,
        t: typeName,
        a: amount,
        pb: prevBal,
        nb: newBal,
        d: dateStr,
        s: statusStr
      };
      if (newRecord.network) compactEntry.net = newRecord.network;
      if (newRecord.category) compactEntry.cat = newRecord.category;
      if (newRecord.cardNumber) compactEntry.card = newRecord.cardNumber;
      if (newRecord.targetPhone) compactEntry.ph = newRecord.targetPhone;
      if (newRecord.notes) compactEntry.note = newRecord.notes;
      if (newRecord.receiptNumber && newRecord.receiptNumber !== docId) compactEntry.rcpt = newRecord.receiptNumber;

      list.unshift(compactEntry);
      const targetUrl = `${this.baseUrl}/users/${uid}/transactions/${targetDocName}?key=${this.apiKey}`;
      const fields = {
        totalCount: { integerValue: String(list.length) },
        lastUpdated: { timestampValue: new Date().toISOString() },
        schema: { stringValue: 'compact_v1' },
        list: this._toFirestoreValue(list)
      };
      if (targetDocName === 'history') {
        fields.activePart = { integerValue: String(nextActivePart) };
      }
      await this._authFetch(targetUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields })
      });
      if (targetDocName !== 'history') {
        await this._authFetch(`${this.baseUrl}/users/${uid}/transactions/history?updateMask.fieldPaths=activePart&updateMask.fieldPaths=lastUpdated&key=${this.apiKey}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: {
              activePart: { integerValue: String(nextActivePart) },
              lastUpdated: { timestampValue: new Date().toISOString() }
            }
          })
        });
      }
    } catch (e) {
      console.warn('Failed to append transaction to history document:', e);
    }
  }

  _normalizeTxStatus(statusStr, readinessStr = '') {
    const raw = String(statusStr || '').toLowerCase().trim();
    const ready = String(readinessStr || '').trim();
    if (raw === 'pending' || (!raw && ready.includes('انتظار'))) return 'pending';
    if (raw === 'failed' || raw === 'error' || raw === 'fail') return 'failed';
    if (raw === 'cancelled' || raw === 'canceled' || raw === 'rejected') return 'cancelled';
    return 'completed';
  }

  _cleanHtmlErrorNote(noteStr) {
    if (!noteStr) return '';
    let text = String(noteStr);
    const hasHtml = /<!DOCTYPE|<html|<body/i.test(text);
    const isHttp404 = /\b404\s*not\s*found\b/i.test(text);
    if (hasHtml || isHttp404) {
      const cutIdx = text.search(/<!DOCTYPE|<html/i);
      let prefix = cutIdx !== -1 ? text.substring(0, cutIdx).trim() : '';
      prefix = prefix.replace(/[-:\s]*السبب:\s*$/i, '').trim();
      return (prefix ? `${prefix} - ` : '') + 'خطأ من المزود (الصفحة المطلوبة غير موجودة 404)';
    }
    text = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (/error\s*desc\s*:/i.test(text)) {
      const parts = text.split(/error\s*desc\s*:/i).map(s => s.trim()).filter(Boolean);
      const last = (parts[parts.length - 1] || '').replace(/error\s*code\s*:\s*\d+/gi, '').replace(/خطأ من نظام المزود\.?/g, '').trim();
      if (last) return last;
    }
    return text.replace(/error\s*code\s*:\s*\d+/gi, '').replace(/(خطأ من نظام المزود\.?\s*)+/g, '').replace(/(تعذر التنفيذ\s*[:\-]?\s*)+/g, '').replace(/^[\s\-:\.]+/, '').trim();
  }

  _repairCorruptText(str) {
    let s = String(str || '');
    if (!s.includes('\uFFFD')) return s;
    s = s
      .replace(/يمن\s*موباي\uFFFD+/g, 'يمن موبايل')
      .replace(/سداد\s*\uFFFD+اتورة/g, 'سداد فاتورة')
      .replace(/\uFFFD+/g, '');
    return s.replace(/\s+/g, ' ').trim();
  }

  _mapHistoryEntryToTx(item, uid, customerName, accNum) {
    const docId = String(item.id || item.transactionId || item.transid || item.operationId || '');
    const amount = Number(item.a !== undefined ? item.a : (item.amount || 0));
    const prevBal = Number(item.pb !== undefined ? item.pb : (item.previousBalance || 0));
    const newBal = Number(item.nb !== undefined ? item.nb : (item.newBalance || 0));
    const typeName = this._repairCorruptText(this._normalizeOpTypeName(item.t || item.transactionType || item.operationType || 'عملية'));
    const dateStr = item.d || item.date || item.createdAt || '';
    const statusKey = this._normalizeTxStatus(item.s || item.status, item.r || item.readiness);
    let network = this._repairCorruptText(item.net || item.network || item.networkName || item.op || item.serviceName || '');
    const category = this._repairCorruptText(item.cat || item.category || item.className || '');
    const solfa = Number(item.solfa || item.loanAmount || 0);
    const cardNumber = item.card || item.cardNumber || '';
    const targetPhone = item.ph || item.phone || item.targetPhone || item.targetNumber || '';
    const rawNotes = item.failureReason || item.note || item.notes || '';
    let notes = this._repairCorruptText(this._cleanHtmlErrorNote(rawNotes));
    const recName = String(item.recipientName || item.subscriberName || '').trim();
    const sndName = String(item.senderName || '').trim();
    if (typeName.includes('استلام') && sndName && !notes.includes(sndName)) {
      notes = `استلام حوالة من ${sndName}${notes && notes !== 'استلام حوالة من مشترك' ? ` - ${notes}` : ''}`;
    } else if (typeName.includes('تحويل لمشترك') && recName && !notes.includes(recName)) {
      notes = `تحويل لمشترك ${recName}${notes && notes !== 'تحويل لمشترك' ? ` - ${notes}` : ''}`;
    }
    if ((network.includes('الإنترنت') || network.includes('الانترنت')) && network.includes('الهاتف')) {
      const hint = `${category} ${item.op || ''} ${item.t || ''} ${notes}`.toLowerCase();
      network = (hint.includes('ثابت') && !hint.includes('انترنت') && !hint.includes('إنترنت')) ? 'الهاتف الثابت' : 'الإنترنت الأرضي';
    }
    const solfaText = solfa > 0 ? ` (شامل سلفة ${solfa})` : '';
    if (statusKey === 'completed' && (!notes || notes.includes('تم تسديد المبلغ بنجاح') || notes.includes('تم تسديد عملية الرصيد بنجاح'))) {
      if (category) {
        notes = `${category}${solfaText}`;
      } else if (solfa > 0) {
        notes = `${notes || 'تم التسديد بنجاح'}${solfaText}`;
      }
    } else if (solfa > 0 && notes && !notes.includes('سلفة')) {
      notes = `${notes}${solfaText}`;
    }
    const rcpt = item.rcpt || item.receiptNumber || '';

    const isCredit = item.type === 'deposit' || category === 'إيداع' || (newBal > prevBal) || typeName.includes('شحن') || typeName.includes('إيداع') || typeName.includes('تغذية');
    const isDebit = !isCredit && ((prevBal > newBal) || typeName.includes('سحب') || typeName.includes('سداد') || typeName.includes('تسديد') || typeName.includes('شراء') || typeName.includes('تحويل إلى') || (amount < 0));

    return {
      trxId: docId,
      id: docId,
      type: isDebit ? 'customer_withdraw' : (isCredit ? 'customer_deposit' : 'customer_operation'),
      typeName: typeName,
      date: this._formatYemenDate(dateStr),
      rawDate: dateStr,
      amount: Math.abs(amount),
      direction: isDebit ? 'debit' : 'credit',
      source: 'customer',
      sourceName: customerName || `العميل: ${accNum || uid}`,
      customerId: uid,
      accountNumber: accNum || '',
      destination: 'service',
      destinationName: notes || network || typeName,
      receiptNumber: rcpt,
      cardNumber: cardNumber,
      network: network,
      category: category,
      targetPhone: targetPhone,
      notes: notes,
      description: `${typeName} ${notes ? `(${notes})` : ''} بمبلغ ${Math.abs(amount).toLocaleString()} ريال`,
      sourceBalanceBefore: prevBal,
      sourceBalanceAfter: newBal,
      status: statusKey
    };
  }

  async fetchCustomerTransactionsDirect(customerId, accountNumber = null) {
    try {
      const state = this.engine.getState();
      const customer = (state.customers || []).find(
        c => String(c.id) === String(customerId) || String(c.uid) === String(customerId) || (accountNumber && String(c.accountNumber) === String(accountNumber))
      );
      const uid = customer?.uid || customer?.id || customerId;
      const accNum = accountNumber || customer?.accountNumber || '';

      let liveCustomer = customer ? { ...customer } : { id: uid, uid: uid, name: 'عميل', balance: 0 };
      try {
        const userUrl = `${this.baseUrl}/users/${uid}?key=${this.apiKey}`;
        const userRes = await this._authFetch(userUrl);
        if (userRes.ok) {
          const userDoc = await userRes.json();
          const uf = userDoc.fields || {};
          liveCustomer.name = uf.name?.stringValue || uf.fullName?.stringValue || liveCustomer.name;
          liveCustomer.phone = uf.phone?.stringValue || uf.phoneNumber?.stringValue || liveCustomer.phone;
          liveCustomer.accountNumber = uf.accountNumber?.stringValue || uf.clientNumber?.stringValue || liveCustomer.accountNumber;
          liveCustomer.balance = Number(uf.balance?.doubleValue ?? uf.balance?.integerValue ?? uf.balance?.stringValue ?? liveCustomer.balance ?? 0);
          liveCustomer.status = uf.status?.stringValue || liveCustomer.status || 'active';
          liveCustomer.governorate = uf.governorate?.stringValue || liveCustomer.governorate || '';
          liveCustomer.district = uf.district?.stringValue || uf.city?.stringValue || liveCustomer.district || '';
          liveCustomer.createdAt = uf.createdAt?.timestampValue || uf.createdAt?.stringValue || uf.registrationDate?.stringValue || liveCustomer.createdAt || '';
          if (customer && Math.abs(Number(customer.balance || 0) - Number(liveCustomer.balance || 0)) > 0.001) {
            customer.balance = liveCustomer.balance;
            const uidPath = encodeURIComponent(`items.\`${uid}\``);
            this._authFetch(`${this.baseUrl}/Lineage/customers_directory?updateMask.fieldPaths=${uidPath}.balance&updateMask.fieldPaths=${uidPath}.updatedAt&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                fields: {
                  items: { mapValue: { fields: { [uid]: { mapValue: { fields: { balance: this._toFirestoreValue(liveCustomer.balance), updatedAt: { stringValue: new Date().toISOString() } } } } } } },
                  updatedAt: { stringValue: new Date().toISOString() }
                }
              })
            }).catch(() => {});
          }
        }
      } catch (e) {
        console.warn('Could not fetch live customer doc:', e);
      }

      const transactions = [];
      const seenIds = new Set();

      try {
        const historyUrl = `${this.baseUrl}/users/${uid}/transactions/history?key=${this.apiKey}`;
        const hRes = await this._authFetch(historyUrl);
        if (hRes.ok) {
          const hData = await hRes.json();
          const rawItems = hData.fields?.list?.arrayValue?.values || [];
          rawItems.forEach(itemVal => {
            const item = this._fromFirestoreValue(itemVal);
            if (!item) return;
            const mapped = this._mapHistoryEntryToTx(item, uid, liveCustomer.name, accNum || liveCustomer.accountNumber);
            if (!mapped.id || mapped.id === 'history' || seenIds.has(mapped.id)) return;
            seenIds.add(mapped.id);
            if (mapped.trxId) seenIds.add(mapped.trxId);
            transactions.push(mapped);
          });
        }
      } catch (hErr) {
        console.warn('Error reading history document, falling back:', hErr);
      }

      try {
        let pageToken = '';
        let pageCount = 0;
        do {
          pageCount++;
          let txUrl = `${this.baseUrl}/users/${uid}/transactions?pageSize=300&key=${this.apiKey}`;
          if (pageToken) txUrl += `&pageToken=${encodeURIComponent(pageToken)}`;
          const txRes = await this._authFetch(txUrl);
          if (!txRes.ok) break;

          const txData = await txRes.json();
          const docs = txData.documents || [];

          docs.forEach(doc => {
            if (doc.name.endsWith('/transactions/history')) return;
            const f = doc.fields || {};
            const docId = doc.name.split('/').pop();
            if (/^history\d+$/.test(docId) && Array.isArray(f.list?.arrayValue?.values)) {
              f.list.arrayValue.values.forEach(itemVal => {
                const item = this._fromFirestoreValue(itemVal);
                if (!item) return;
                const mapped = this._mapHistoryEntryToTx(item, uid, liveCustomer.name, accNum || liveCustomer.accountNumber);
                if (!mapped.id || mapped.id === 'history' || seenIds.has(mapped.id)) return;
                seenIds.add(mapped.id);
                if (mapped.trxId) seenIds.add(mapped.trxId);
                transactions.push(mapped);
              });
              return;
            }
            const trxNumber = f.transactionId?.stringValue || f.transid?.stringValue || f.operationId?.stringValue || docId;
            if (docId === 'history' || seenIds.has(docId) || seenIds.has(trxNumber)) return;
            seenIds.add(docId);
            seenIds.add(trxNumber);

            const amount = Number(f.amount?.doubleValue ?? f.amount?.integerValue ?? f.amount?.stringValue ?? 0);
            const typeName = this._normalizeOpTypeName(f.transactionType?.stringValue || f.operationType?.stringValue || f.type?.stringValue || 'عملية');
            const rawDate = f.transactionDate?.timestampValue || f.createdAt?.timestampValue || f.preparationDate?.timestampValue || doc.createTime;
            const dateFormatted = rawDate ? this._formatYemenDate(rawDate) : '';
            const prevBal = Number(f.previousBalance?.doubleValue ?? f.previousBalance?.integerValue ?? f.previousBalance?.stringValue ?? 0);
            const newBal = Number(f.newBalance?.doubleValue ?? f.newBalance?.integerValue ?? f.newBalance?.stringValue ?? 0);
            const statusKey = this._normalizeTxStatus(f.status?.stringValue, f.readiness?.stringValue);
            const targetPhone = f.targetPhone?.stringValue || f.recipientPhoneNumber?.stringValue || f.phone?.stringValue || '';
            const networkName = f.networkName?.stringValue || f.network?.stringValue || f.op?.stringValue || f.serviceName?.stringValue || '';
            const rawNotes = f.notes?.stringValue || '';
            const notes = this._cleanHtmlErrorNote(rawNotes);
            const destName = notes || networkName || f.className?.stringValue || typeName;

            const isCredit = (newBal > prevBal) || typeName.includes('شحن') || typeName.includes('إيداع') || typeName.includes('تغذية');
            const isDebit = !isCredit && ((prevBal > newBal) || typeName.includes('سحب') || typeName.includes('سداد') || typeName.includes('تسديد') || typeName.includes('شراء') || typeName.includes('تحويل إلى') || (amount < 0));

            transactions.push({
              trxId: trxNumber,
              id: docId,
              type: isDebit ? 'customer_withdraw' : (isCredit ? 'customer_deposit' : 'customer_operation'),
              typeName: typeName,
              date: dateFormatted,
              rawDate: rawDate,
              amount: Math.abs(amount),
              direction: isDebit ? 'debit' : 'credit',
              source: 'customer',
              sourceName: liveCustomer.name,
              customerId: uid,
              accountNumber: accNum || liveCustomer.accountNumber,
              destination: 'service',
              destinationName: destName,
              receiptNumber: f.receiptNumber?.stringValue || '',
              cardNumber: f.cardNumber?.stringValue || '',
              network: networkName,
              category: f.category?.stringValue || f.itemType?.stringValue || '',
              targetPhone: targetPhone,
              notes: notes,
              description: `${typeName} ${notes ? `(${notes})` : ''} بمبلغ ${Math.abs(amount).toLocaleString()} ريال`,
              sourceBalanceBefore: prevBal,
              sourceBalanceAfter: newBal,
              status: statusKey
            });
          });

          pageToken = txData.nextPageToken || '';
        } while (pageToken && pageCount < 5);
      } catch (e) {
        console.warn('Error fetching fallback transactions:', e);
      }

      transactions.sort((a, b) => (this._parseYemenDate(b.rawDate || b.date)?.getTime() || 0) - (this._parseYemenDate(a.rawDate || a.date)?.getTime() || 0));

      return {
        customer: liveCustomer,
        transactions: transactions
      };
    } catch (e) {
      console.error('Error fetching live customer transactions:', e);
      return { customer: null, transactions: [] };
    }
  }

  _accumulateCustomerStats(cust, { typeName, date, rawDate, amount, statusKey, isCredit }) {
    if (!cust) return;
    cust.totalOperations = (cust.totalOperations || 0) + 1;
    if (statusKey === 'completed' && isCredit) {
      const amt = Math.abs(Number(amount) || 0);
      cust.totalDeposits = (cust.totalDeposits || 0) + amt;
      cust.totalRecharge = (cust.totalRecharge || 0) + amt;
    }
    const ts = rawDate ? (this._parseYemenDate(rawDate)?.getTime() || 0) : 0;
    if ((ts > (cust._lastOpTs || 0)) || (!cust.lastOperationName && ts === 0)) {
      if (ts > 0) cust._lastOpTs = ts;
      cust.lastOperationName = this._normalizeOpTypeName(typeName || 'عملية');
      cust.lastOperationAt = date || '';
    }
  }

  async fetchTransactions(customers = []) {
    try {
      const url = `${this.baseUrl}:runQuery?key=${this.apiKey}`;
      const response = await this._authFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'transactions', allDescendants: true }],
            limit: 50
          }
        })
      });

      if (!response.ok) {
        throw new Error(`HTTP Error ${response.status}`);
      }

      const results = await response.json();
      const userMap = {};
      customers.forEach(c => {
        c.totalOperations = 0;
        c.totalDeposits = 0;
        c.totalRecharge = 0;
        c._lastOpTs = 0;
        c.lastOperationName = '';
        c.lastOperationAt = '';
        if (c.uid) userMap[c.uid] = c;
        if (c.id) userMap[c.id] = c;
        if (c.accountNumber) userMap[c.accountNumber] = c;
        if (c.phone) userMap[c.phone] = c;
      });

      const transactions = [];
      const seenGlobalIds = new Set();
      (results || []).forEach(item => {
        if (!item.document) return;
        const doc = item.document;
        const f = doc.fields || {};
        const docId = doc.name.split('/').pop();
        const parts = doc.name.split('/');
        const userIndex = parts.indexOf('users');
        const uid = f.userId?.stringValue || (userIndex !== -1 ? parts[userIndex + 1] : '');
        const accNum = f.accountNumber?.stringValue || f.clientNumber?.stringValue || '';
        const cust = userMap[uid] || userMap[accNum];

        if (docId === 'history' || /^history\d+$/.test(docId)) {
          const rawItems = f.list?.arrayValue?.values || [];
          rawItems.forEach(itemVal => {
            const entry = this._fromFirestoreValue(itemVal);
            if (!entry) return;
            const mapped = this._mapHistoryEntryToTx(entry, uid, cust ? `العميل: ${cust.name}` : `العميل: ${accNum || uid}`, accNum || cust?.accountNumber || '');
            if (!mapped.id || mapped.id === 'history' || seenGlobalIds.has(mapped.id)) return;
            seenGlobalIds.add(mapped.id);
            if (mapped.trxId) seenGlobalIds.add(mapped.trxId);
            mapped.executor = cust ? cust.name : 'المستخدم عبر التطبيق';
            this._accumulateCustomerStats(cust, {
              typeName: mapped.typeName,
              date: mapped.date,
              rawDate: mapped.rawDate,
              amount: mapped.amount,
              statusKey: mapped.status,
              isCredit: mapped.direction === 'credit' || mapped.type === 'customer_deposit'
            });
            transactions.push(mapped);
          });
          return;
        }

        const trxNumber = f.transactionId?.stringValue || f.transid?.stringValue || f.operationId?.stringValue || docId;
        if (docId === 'history' || seenGlobalIds.has(docId) || seenGlobalIds.has(trxNumber)) return;
        seenGlobalIds.add(docId);
        seenGlobalIds.add(trxNumber);

        const amount = Number(f.amount?.doubleValue ?? f.amount?.integerValue ?? f.amount?.stringValue ?? 0);
        const typeName = this._normalizeOpTypeName(f.transactionType?.stringValue || f.operationType?.stringValue || f.type?.stringValue || 'عملية');
        const rawDate = f.transactionDate?.timestampValue || f.createdAt?.timestampValue || f.preparationDate?.timestampValue || doc.createTime;
        const dateFormatted = rawDate ? this._formatYemenDate(rawDate) : '';
        const prevBal = Number(f.previousBalance?.doubleValue ?? f.previousBalance?.integerValue ?? f.previousBalance?.stringValue ?? 0);
        const newBal = Number(f.newBalance?.doubleValue ?? f.newBalance?.integerValue ?? f.newBalance?.stringValue ?? 0);
        const statusKey = this._normalizeTxStatus(f.status?.stringValue, f.readiness?.stringValue);
        const targetPhone = f.targetPhone?.stringValue || f.recipientPhoneNumber?.stringValue || f.phone?.stringValue || '';
        const rawNotes = f.notes?.stringValue || '';
        const notes = this._cleanHtmlErrorNote(rawNotes);

        const isDebit = (prevBal > newBal) || typeName.includes('سحب') || typeName.includes('سداد') || typeName.includes('تسديد') || typeName.includes('شراء') || typeName.includes('تحويل إلى') || (amount < 0);
        const isCredit = (newBal > prevBal) || typeName.includes('شحن') || typeName.includes('إيداع') || typeName.includes('تغذية');

        this._accumulateCustomerStats(cust, {
          typeName,
          date: dateFormatted,
          rawDate,
          amount,
          statusKey,
          isCredit
        });

        const networkName = f.networkName?.stringValue || f.network?.stringValue || '';
        const destName = notes || networkName || f.className?.stringValue || typeName;

        transactions.push({
          trxId: trxNumber,
          id: docId,
          type: isDebit ? 'customer_withdraw' : (isCredit ? 'customer_deposit' : 'customer_operation'),
          typeName: typeName,
          date: dateFormatted,
          rawDate: rawDate,
          amount: Math.abs(amount),
          direction: isDebit ? 'debit' : 'credit',
          source: 'customer',
          sourceName: cust ? `العميل: ${cust.name}` : `العميل: ${accNum || uid}`,
          customerId: uid,
          accountNumber: accNum,
          destination: 'service',
          destinationName: destName,
          executor: cust ? cust.name : 'المستخدم عبر التطبيق',
          receiptNumber: f.receiptNumber?.stringValue || '',
          targetPhone: targetPhone,
          notes: notes,
          description: `${typeName} ${notes ? `(${notes})` : ''} بمبلغ ${Math.abs(amount).toLocaleString()} ريال`,
          sourceBalanceBefore: prevBal,
          sourceBalanceAfter: newBal,
          status: statusKey
        });
      });

      const missingUids = [...new Set(
        transactions
          .filter(t => t.customerId && (!userMap[t.customerId] || t.executor === 'المستخدم عبر التطبيق'))
          .map(t => t.customerId)
      )].slice(0, 20);
      if (missingUids.length > 0) {
        const nameMap = {};
        await Promise.all(missingUids.map(async (mUid) => {
          try {
            const uRes = await this._authFetch(`${this.baseUrl}/users/${encodeURIComponent(mUid)}?mask.fieldPaths=fullName&mask.fieldPaths=name&key=${this.apiKey}`);
            if (uRes.ok) {
              const uDoc = await uRes.json();
              const nm = uDoc.fields?.fullName?.stringValue || uDoc.fields?.name?.stringValue || '';
              if (nm) nameMap[mUid] = nm.trim();
            }
          } catch (_) {}
        }));
        transactions.forEach(t => {
          if (t.customerId && nameMap[t.customerId]) {
            t.executor = nameMap[t.customerId];
            t.sourceName = `العميل: ${nameMap[t.customerId]}`;
          }
        });
      }

      transactions.sort((a, b) => (this._parseYemenDate(b.rawDate || b.date)?.getTime() || 0) - (this._parseYemenDate(a.rawDate || a.date)?.getTime() || 0));
      return transactions;
    } catch (e) {
      console.error('Error fetching user transactions from Firebase:', e);
      return [];
    }
  }

  async _syncDirectoryFields(uid, patch = {}) {
    if (!uid) return;
    try {
      const entries = Object.entries(patch);
      if (entries.length === 0) return;
      const uidPath = encodeURIComponent(`items.\`${uid}\``);
      const masks = entries.map(([k]) => `updateMask.fieldPaths=${uidPath}.${encodeURIComponent(`\`${k}\``)}`).join('&');
      const fields = {};
      entries.forEach(([k, v]) => { fields[k] = this._toFirestoreValue(v); });
      fields.updatedAt = this._toFirestoreValue(new Date().toISOString());
      const url = `${this.baseUrl}/Lineage/customers_directory?${masks}&updateMask.fieldPaths=${uidPath}.updatedAt&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`;
      await this._authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            items: { mapValue: { fields: { [uid]: { mapValue: { fields } } } } },
            updatedAt: this._toFirestoreValue(new Date().toISOString())
          }
        })
      });
      localStorage.removeItem('alqahoum_cached_customers_v4');
    } catch (_) {}
  }

  async _pushRecentTx(entry) {
    if (!entry || (!entry.id && !entry.trxId)) return;
    try {
      const url = `${this.baseUrl}/Lineage/recent_transactions?key=${this.apiKey}`;
      const res = await this._authFetch(url);
      let list = [];
      if (res.ok) {
        const doc = await res.json();
        const parsed = this._fromFirestoreValue(doc.fields?.list);
        if (Array.isArray(parsed)) list = parsed;
      }
      const eid = String(entry.id || entry.trxId || '');
      const updated = [entry, ...list.filter(x => String(x?.id || x?.trxId || '') !== eid)].slice(0, 30);
      await this._authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            list: this._toFirestoreValue(updated),
            updatedAt: this._toFirestoreValue(new Date().toISOString())
          }
        })
      });
    } catch (_) {}
  }

  async fetchLiveRecentTransactions(limit = 30) {
    try {
      const res = await this._authFetch(`${this.baseUrl}/Lineage/recent_transactions?key=${this.apiKey}`);
      if (res.ok) {
        const doc = await res.json();
        const list = this._fromFirestoreValue(doc.fields?.list);
        if (Array.isArray(list) && list.length > 0) {
          const stateCusts = this.engine.getState().customers || [];
          const nameByUid = {};
          stateCusts.forEach(c => {
            if (c?.uid && c?.name) nameByUid[String(c.uid)] = String(c.name);
          });
          const sliced = list.slice(0, limit);
          const missingUids = [...new Set(
            sliced
              .map(it => String(it.customerId || it.uid || '').trim())
              .filter((uid, idx) => {
                const nm = String(sliced[idx]?.customerName || '').trim();
                return uid && (!nm || nm === uid) && !nameByUid[uid];
              })
          )].slice(0, 10);
          if (missingUids.length > 0) {
            await Promise.all(missingUids.map(async (mUid) => {
              try {
                const uRes = await this._authFetch(`${this.baseUrl}/users/${encodeURIComponent(mUid)}?mask.fieldPaths=fullName&mask.fieldPaths=name&mask.fieldPaths=displayName&key=${this.apiKey}`);
                if (uRes.ok) {
                  const uDoc = await uRes.json();
                  const nm = uDoc.fields?.fullName?.stringValue || uDoc.fields?.name?.stringValue || uDoc.fields?.displayName?.stringValue || '';
                  if (nm) nameByUid[mUid] = nm.trim();
                }
              } catch (_) {}
            }));
          }
          const pendingItems = sliced.filter(it => {
            const st = this._normalizeTxStatus(it?.s || it?.status, it?.r || it?.readiness);
            return st === 'pending' && String(it?.customerId || it?.uid || '').trim();
          });
          let healedAny = false;
          if (pendingItems.length > 0) {
            const pendingUids = [...new Set(pendingItems.map(it => String(it.customerId || it.uid || '').trim()).filter(Boolean))].slice(0, 6);
            const historyByUid = {};
            await Promise.all(pendingUids.map(async (pUid) => {
              try {
                const hRes = await this._authFetch(`${this.baseUrl}/users/${encodeURIComponent(pUid)}/transactions/history?key=${this.apiKey}`);
                if (hRes.ok) {
                  const hDoc = await hRes.json();
                  const hList = this._fromFirestoreValue(hDoc.fields?.list);
                  if (Array.isArray(hList)) historyByUid[pUid] = hList;
                }
              } catch (_) {}
            }));
            for (let idx = 0; idx < list.length; idx++) {
              const it = list[idx];
              if (!it || typeof it !== 'object') continue;
              const pUid = String(it.customerId || it.uid || '').trim();
              const hList = historyByUid[pUid];
              if (!hList) continue;
              const st = this._normalizeTxStatus(it.s || it.status, it.r || it.readiness);
              if (st !== 'pending') continue;
              const itIds = [it.id, it.trxId, it.transid, it.operationId, it.rcpt].map(v => String(v || '').trim()).filter(Boolean);
              if (itIds.length === 0) continue;
              const realEntry = hList.find(h => {
                if (!h || typeof h !== 'object') return false;
                const hIds = [h.id, h.trxId, h.transid, h.operationId, h.rcpt].map(v => String(v || '').trim()).filter(Boolean);
                return hIds.some(hid => itIds.includes(hid));
              });
              if (!realEntry) continue;
              const realSt = this._normalizeTxStatus(realEntry.s || realEntry.status, realEntry.r || realEntry.readiness);
              if (realSt !== 'pending') {
                const realReadiness = realSt === 'completed' ? 'جاهز' : 'فاشلة';
                list[idx] = {
                  ...it,
                  ...realEntry,
                  customerId: pUid,
                  customerName: it.customerName || '',
                  accountNumber: it.accountNumber || '',
                  s: realSt,
                  status: realSt,
                  r: realReadiness,
                  readiness: realReadiness,
                };
                healedAny = true;
              }
            }
            if (healedAny) {
              this._authFetch(`${this.baseUrl}/Lineage/recent_transactions?updateMask.fieldPaths=list&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  fields: {
                    list: this._toFirestoreValue(list),
                    updatedAt: this._toFirestoreValue(new Date().toISOString())
                  }
                })
              }).catch(() => {});
            }
          }
          const finalSliced = list.slice(0, limit);
          return finalSliced.map(item => {
            const uid = String(item.customerId || item.uid || '').trim();
            const rawName = String(item.customerName || '').trim();
            const resolvedName = (rawName && rawName !== uid) ? rawName : (nameByUid[uid] || rawName);
            return this._mapHistoryEntryToTx(item, uid, resolvedName, item.accountNumber || '');
          });
        }
      }
    } catch (_) {}
    return [];
  }

  _bankToFirestoreValue(b) {
    return {
      mapValue: {
        fields: {
          id: { stringValue: String(b.id || '') },
          bankName: { stringValue: String(b.bankName || '') },
          accountHolder: { stringValue: String(b.accountHolder || b.accountName || '') },
          accountNumber: { stringValue: String(b.accountNumber || '') },
          initialBalance: { doubleValue: Number(b.initialBalance) || 0 },
          balance: { doubleValue: Number(b.balance) || 0 },
          status: { stringValue: String(b.status || 'active') },
          icon: { stringValue: String(b.icon || 'building-columns') },
          logoUrl: { stringValue: String(b.logoUrl || '') },
          createdAt: { stringValue: String(b.createdAt || new Date().toISOString()) }
        }
      }
    };
  }

  _firestoreValueToBank(item) {
    const f = item.mapValue?.fields || {};
    return {
      id: f.id?.stringValue || `bank-${Date.now().toString().slice(-4)}`,
      bankName: f.bankName?.stringValue || 'بنك',
      accountHolder: f.accountHolder?.stringValue || f.accountName?.stringValue || '',
      accountNumber: f.accountNumber?.stringValue || '',
      initialBalance: Number(f.initialBalance?.doubleValue ?? f.initialBalance?.integerValue ?? 0),
      balance: Number(f.balance?.doubleValue ?? f.balance?.integerValue ?? 0),
      status: f.status?.stringValue || 'active',
      icon: f.icon?.stringValue || 'building-columns',
      logoUrl: f.logoUrl?.stringValue || '',
      createdAt: f.createdAt?.stringValue || new Date().toISOString()
    };
  }

  async _saveAllBanksToFirestore(banks) {
    try {
      const url = `${this.baseUrl}/banks/all_banks?key=${this.apiKey}`;
      const payload = {
        fields: {
          banksList: {
            arrayValue: {
              values: banks.map(b => this._bankToFirestoreValue(b))
            }
          },
          updatedAt: { stringValue: new Date().toISOString() }
        }
      };

      const res = await this._authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        console.warn('Failed saving all_banks to Firebase:', res.status);
      }
    } catch (e) {
      console.warn('Error saving all_banks to Firebase:', e);
    }
  }

  async fetchBankAccounts() {
    try {

      const singleDocUrl = `${this.baseUrl}/banks/all_banks?key=${this.apiKey}`;
      const response = await this._authFetch(singleDocUrl);
      if (response.ok) {
        const data = await response.json();
        const rawValues = data.fields?.banksList?.arrayValue?.values || [];
        if (rawValues.length > 0) {
          this._liveBanksFetched = true;
          return rawValues.map(v => this._firestoreValueToBank(v));
        }
      }

      const legacyUrl = `${this.baseUrl}/banks?key=${this.apiKey}`;
      const legRes = await this._authFetch(legacyUrl);
      if (legRes.ok) {
        const data = await legRes.json();
        const docs = (data.documents || []).filter(doc => !doc.name.endsWith('/all_banks'));
        if (docs.length > 0) {
          const legacyBanks = docs.map(doc => {
            const f = doc.fields || {};
            const id = doc.name.split('/').pop();
            const bankName = f.bankName?.stringValue || f.name?.stringValue || 'بنك';
            const accountNumber = f.accountNumber?.stringValue || '';
            const initialBalance = Number(f.initialBalance?.doubleValue ?? f.initialBalance?.integerValue ?? 0);
            const balance = Number(f.balance?.doubleValue ?? f.balance?.integerValue ?? initialBalance);
            const rawDate = f.createdAt?.stringValue || f.createdAt?.timestampValue || doc.createTime;
            const createdAt = rawDate ? this._yemenIso(rawDate).split('T')[0] : '2026-01-01';

            return {
              id,
              bankName,
              accountNumber,
              initialBalance,
              balance,
              status: 'active',
              icon: 'building-columns',
              createdAt
            };
          });

          await this._saveAllBanksToFirestore(legacyBanks);
          return legacyBanks;
        }
      }

      return [];
    } catch (e) {
      console.error('Error fetching bank accounts from Firebase:', e);
      return [];
    }
  }

  async addBankAccount({ bankName, accountHolder = '', accountNumber = '', initialBalance = 0, logoUrl = '', executor = 'المدير العام' }) {
    initialBalance = Number(initialBalance) || 0;
    if (!bankName || !bankName.trim()) {
      throw new Error('يرجى إدخال اسم البنك أو المصرف.');
    }
    const cleanName = bankName.trim();
    const cleanHolder = (accountHolder || '').trim();
    const cleanAccount = (accountNumber || '').trim();
    const cleanLogo = (logoUrl || '').trim();

    const currentBanks = this.engine.getState().accounts.bankAccounts || [];
    const bankId = `bank-${Date.now().toString().slice(-4)}`;

    const newBank = {
      id: bankId,
      bankName: cleanName,
      accountHolder: cleanHolder,
      accountName: cleanHolder,
      accountNumber: cleanAccount,
      initialBalance,
      balance: initialBalance,
      status: 'active',
      icon: 'building-columns',
      logoUrl: cleanLogo,
      createdAt: new Date().toISOString()
    };

    const updatedList = [...currentBanks, newBank];
    await this._saveAllBanksToFirestore(updatedList);

    return this.engine.addBankAccount({
      id: bankId,
      bankName: cleanName,
      accountHolder: cleanHolder,
      accountNumber: cleanAccount,
      initialBalance,
      logoUrl: cleanLogo,
      executor
    });
  }

  async updateBankBalance(bankId, newBalance) {
    if (!bankId) return;
    try {
      const state = this.engine.getState();
      let currentBanks = state.accounts.bankAccounts || [];
      if (currentBanks.length === 0) {
        currentBanks = await this.fetchBankAccounts();
      }
      const updatedList = currentBanks.map(b => {
        if (String(b.id) === String(bankId)) {
          return { ...b, balance: Number(newBalance) || 0 };
        }
        return b;
      });
      state.accounts.bankAccounts = updatedList;
      await this._saveAllBanksToFirestore(updatedList);
    } catch (e) {
      console.warn('Error updating bank balance in Firebase all_banks:', e);
    }
  }

  async updateBankAccount({ id, bankName, accountHolder, accountNumber, logoUrl }) {
    if (!id) throw new Error('معرف الحساب البنكي مفقود.');
    const state = this.engine.getState();
    const currentBanks = state.accounts.bankAccounts || [];
    const target = currentBanks.find(b => String(b.id) === String(id));
    if (!target) throw new Error('الحساب البنكي غير موجود.');

    if (bankName) target.bankName = bankName.trim();
    if (accountHolder !== undefined) {
      target.accountHolder = accountHolder.trim();
      target.accountName = accountHolder.trim();
    }
    if (accountNumber !== undefined) {
      target.accountNumber = accountNumber.trim();
    }
    if (logoUrl !== undefined) {
      target.logoUrl = String(logoUrl || '').trim();
    }

    await this._saveAllBanksToFirestore(currentBanks);
    if (typeof this.engine.updateBankAccount === 'function') {
      this.engine.updateBankAccount({ id, bankName, accountHolder, accountNumber, logoUrl });
    } else {
      this.engine.saveState(state);
    }
    return target;
  }

  async deleteBankAccount(bankId) {
    if (!bankId) throw new Error('معرف الحساب البنكي مفقود.');
    try {
      const currentBanks = this.engine.getState().accounts.bankAccounts || [];
      const updatedList = currentBanks.filter(b => b.id !== bankId);
      await this._saveAllBanksToFirestore(updatedList);
    } catch (e) {
      console.warn('Error deleting bank from Firebase all_banks:', e);
    }
    return this.engine.deleteBankAccount(bankId);
  }

  async fetchBroadcastNotifications() {
    try {
      const url = `${this.baseUrl}/app_notifications/broadcast?key=${this.apiKey}`;
      const res = await this._authFetch(url);
      if (!res.ok) return { current: null, announcements: [] };
      const data = await res.json();
      const f = data.fields || {};

      const current = {
        id: f.id?.stringValue || '',
        title: f.title?.stringValue || '',
        body: f.body?.stringValue || '',
        type: f.type?.stringValue || 'general',
        sender: f.sender?.stringValue || 'إدارة ستار موبايل',
        updatedAt: f.updatedAt?.timestampValue || f.updatedAt?.stringValue || f.createdAt?.timestampValue || ''
      };

      const rawValues = f.announcements?.arrayValue?.values || [];
      const announcements = rawValues.map(v => {
        const item = v.mapValue?.fields || {};
        const createdRaw = item.createdAt?.stringValue || item.createdAt?.timestampValue || '';
        const dateRaw = item.date?.stringValue || '';
        const formattedDate = createdRaw
          ? this._formatYemenDate(createdRaw)
          : (this._parseYemenDate(dateRaw) ? this._formatYemenDate(dateRaw) : dateRaw);
        return {
          id: item.id?.stringValue || '',
          title: item.title?.stringValue || '',
          body: item.body?.stringValue || '',
          date: formattedDate || dateRaw,
          type: item.type?.stringValue || 'general',
          sender: item.sender?.stringValue || 'إدارة ستار موبايل',
          createdAt: createdRaw
        };
      });

      if (announcements.length === 0 && current.title) {
        announcements.push({
          id: current.id || 'ann_latest',
          title: current.title,
          body: current.body,
          date: current.updatedAt ? this._formatYemenDate(current.updatedAt) : 'مؤخراً',
          type: current.type,
          sender: current.sender,
          createdAt: current.updatedAt
        });
      }

      return { current, announcements };
    } catch (e) {
      console.warn('Error fetching broadcast notifications:', e);
      return { current: null, announcements: [] };
    }
  }

  _fcmV1Config = {
    projectId: 'star-mobile-aeaf3'
  };
  _cachedFcmAccessToken = null;
  _cachedFcmTokenExpiry = 0;

  async getGoogleAccessToken(scope = 'https://www.googleapis.com/auth/firebase.messaging') {
    const now = Math.floor(Date.now() / 1000);
    if (!this._cachedAccessTokens) this._cachedAccessTokens = {};
    const cached = this._cachedAccessTokens[scope];
    if (cached && now < (cached.expiry - 300)) {
      return cached.token;
    }

    const sessionToken = window.authManager?.getSessionToken?.() || '';
    const res = await fetch('/api/admin-proxy', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-session': sessionToken
      },
      body: JSON.stringify({
        action: 'get_google_token',
        scope
      })
    });

    const json = await res.json().catch(() => ({}));
    if (res.status === 401) {
      throw new Error(json.message || 'انتهت جلسة الإدارة، يرجى تسجيل الخروج ثم الدخول مجدداً.');
    }
    if (!res.ok || !json.access_token) {
      throw new Error(json.message || `فشل الحصول على تصريح جوجل السحابي (${res.status})`);
    }

    this._cachedAccessTokens[scope] = {
      token: json.access_token,
      expiry: now + (json.expires_in || 3600)
    };
    return json.access_token;
  }

  async getFcmV1AccessToken() {
    return this.getGoogleAccessToken('https://www.googleapis.com/auth/firebase.messaging');
  }

  async _dispatchFcmV1Message(target, { title, body, type = 'general', data = {}, collapseKey = '', tag = '' }) {
    const token = await this.getFcmV1AccessToken();
    const sendUrl = `https://fcm.googleapis.com/v1/projects/${this._fcmV1Config.projectId}/messages:send`;

    const stringData = {
      title: String(title || '').trim(),
      body: String(body || '').trim(),
      type: String(type || 'general'),
      click_action: 'FLUTTER_NOTIFICATION_CLICK'
    };
    if (data && typeof data === 'object') {
      for (const [k, v] of Object.entries(data)) {
        if (v !== undefined && v !== null) {
          stringData[String(k)] = String(v);
        }
      }
    }

    const androidNotif = {
      channel_id: 'starmobile_notifications_channel',
      icon: 'ic_notification',
      sound: 'default',
      notification_priority: 'PRIORITY_MAX',
      default_sound: true,
      default_vibrate_timings: true,
      visibility: 'PUBLIC',
      click_action: 'FLUTTER_NOTIFICATION_CLICK'
    };
    if (tag) androidNotif.tag = String(tag);

    const androidConfig = {
      priority: 'HIGH',
      notification: androidNotif
    };
    if (collapseKey) androidConfig.collapse_key = String(collapseKey);

    const payload = {
      message: {
        ...target,
        notification: {
          title: String(title || '').trim(),
          body: String(body || '').trim()
        },
        android: androidConfig,
        data: stringData
      }
    };

    const res = await this._authFetch(sendUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`FCM V1 dispatch failed (${res.status}): ${errText}`);
    }

    return res.json().catch(() => ({}));
  }

  async sendFcmV1PushNotification({ title, body, type = 'general' }) {
    try {
      const resData = await this._dispatchFcmV1Message(
        { topic: 'all_users' },
        { title, body, type, collapseKey: 'alqahoum_broadcast', tag: 'alqahoum_broadcast' }
      );
      console.log('FCM single broadcast dispatched OK:', resData?.name);
    } catch (e) {
      console.warn('FCM V1 push dispatch error:', e);
      throw e;
    }
  }

  async sendPersonalFcmPush(uid, { title, body, type = 'general', data = {}, fcmToken = '' }) {
    if (!uid) return { skipped: true };
    let targetToken = String(fcmToken || '').trim();

    if (!targetToken) {
      try {
        const userRes = await this._authFetch(`${this.baseUrl}/users/${uid}?key=${this.apiKey}`);
        if (userRes.ok) {
          const userDoc = await userRes.json();
          targetToken = String(userDoc.fields?.fcmToken?.stringValue || '').trim();
        }
      } catch (_) {}
    }

    if (!targetToken) {
      const cust = (this.engine?.getState?.()?.customers || []).find(
        c => String(c.id) === String(uid) || String(c.uid) === String(uid)
      );
      targetToken = String(cust?.fcmToken || '').trim();
    }

    if (!targetToken) {
      return { skipped: true, reason: 'no_fcm_token' };
    }

    return this._dispatchFcmV1Message(
      { token: targetToken },
      { title, body, type, data, tag: `personal_${Date.now()}` }
    );
  }

  async sendBroadcastNotification({ title, body, type = 'general' }) {
    const cleanTitle = (title || '').trim();
    const cleanBody = (body || '').trim();
    if (!cleanTitle || !cleanBody) {
      throw new Error('يرجى كتابة عنوان الإشعار ونص الرسالة.');
    }

    const { announcements } = await this.fetchBroadcastNotifications();
    const notifId = `ann_${Date.now()}`;
    const nowUtcIso = new Date().toISOString();
    const nowYemenIso = this._yemenIso();
    const dateFormatted = this._formatYemenDate(new Date());

    const newAnnouncement = {
      id: notifId,
      title: cleanTitle,
      body: cleanBody,
      date: dateFormatted,
      type: type || 'general',
      sender: 'إدارة ستار موبايل',
      createdAt: nowYemenIso
    };

    const updatedAnnouncements = [newAnnouncement, ...announcements.filter(a => a.id !== notifId)].slice(0, 40);

    const payload = {
      fields: {
        id: { stringValue: notifId },
        title: { stringValue: cleanTitle },
        body: { stringValue: cleanBody },
        sender: { stringValue: 'إدارة ستار موبايل' },
        type: { stringValue: type || 'general' },
        updatedAt: { timestampValue: nowUtcIso },
        createdAt: { timestampValue: nowUtcIso },
        announcements: {
          arrayValue: {
            values: updatedAnnouncements.map(a => ({
              mapValue: {
                fields: {
                  id: { stringValue: String(a.id || '') },
                  title: { stringValue: String(a.title || '') },
                  body: { stringValue: String(a.body || '') },
                  date: { stringValue: String(a.date || '') },
                  type: { stringValue: String(a.type || 'general') },
                  sender: { stringValue: String(a.sender || 'إدارة ستار موبايل') },
                  createdAt: { stringValue: String(a.createdAt || nowYemenIso) }
                }
              }
            }))
          }
        }
      }
    };

    const url = `${this.baseUrl}/app_notifications/broadcast?key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`فشل إرسال الإشعار لفايربيس (كود ${res.status}): ${errText}`);
    }

    await this.sendFcmV1PushNotification({
      title: cleanTitle,
      body: cleanBody,
      type
    }).catch(e => {
      console.warn('Saved broadcast notification, but FCM push failed:', e);
    });

    return newAnnouncement;
  }

  async deleteBroadcastNotification(notificationId) {
    if (!notificationId) return;
    const { announcements } = await this.fetchBroadcastNotifications();
    const updated = announcements.filter(a => a.id !== notificationId);
    const latest = updated[0] || null;

    const nowIso = new Date().toISOString();
    const nowYemenIso = this._yemenIso();
    const payload = {
      fields: {
        id: { stringValue: latest ? latest.id : '' },
        title: { stringValue: latest ? latest.title : '' },
        body: { stringValue: latest ? latest.body : '' },
        sender: { stringValue: latest ? latest.sender : 'إدارة ستار موبايل' },
        type: { stringValue: latest ? latest.type : 'general' },
        updatedAt: { timestampValue: nowIso },
        announcements: {
          arrayValue: {
            values: updated.map(a => ({
              mapValue: {
                fields: {
                  id: { stringValue: String(a.id || '') },
                  title: { stringValue: String(a.title || '') },
                  body: { stringValue: String(a.body || '') },
                  date: { stringValue: String(a.date || '') },
                  type: { stringValue: String(a.type || 'general') },
                  sender: { stringValue: String(a.sender || 'إدارة ستار موبايل') },
                  createdAt: { stringValue: String(a.createdAt || nowYemenIso) }
                }
              }
            }))
          }
        }
      }
    };

    const url = `${this.baseUrl}/app_notifications/broadcast?key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      throw new Error(`فشل تحديث الإشعارات في فايربيس: ${res.status}`);
    }
  }

  async clearAllBroadcastNotifications() {
    const nowIso = new Date().toISOString();
    const payload = {
      fields: {
        id: { stringValue: '' },
        title: { stringValue: '' },
        body: { stringValue: '' },
        sender: { stringValue: 'إدارة ستار موبايل' },
        type: { stringValue: 'general' },
        updatedAt: { timestampValue: nowIso },
        announcements: {
          arrayValue: {
            values: []
          }
        }
      }
    };

    const url = `${this.baseUrl}/app_notifications/broadcast?key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!res.ok) {
      throw new Error(`فشل تفريغ الإشعارات من فايربيس: ${res.status}`);
    }
  }

  async syncAll(forceRefresh = false) {

    await this.fetchFinanceSummary().catch(() => null);

    const customers = await this.fetchCustomers(forceRefresh);
    const banks = await this.fetchBankAccounts();
    const userTransactions = await this.fetchTransactions(customers);

    const state = this.engine.getState();
    state.customers = customers;

    const existingTransactions = state.transactions || [];
    const internalSystemTrx = existingTransactions.filter(
      t => t.type === 'settlement' || t.type === 'customer_recharge' || t.type === 'provider_deposit'
    );
    state.transactions = [...userTransactions, ...internalSystemTrx];

    state.accounts.bankAccounts = banks;
    const totalCustomerBalance = customers.reduce((sum, c) => sum + (Number(c.balance) || 0), 0);
    const totalBanksBalance = banks.reduce((sum, b) => sum + (Number(b.balance) || 0), 0);
    state.accounts.cachedCustomersTotal = totalCustomerBalance;
    state.accounts.cachedBanksTotal = totalBanksBalance;
    state.accounts.useRemoteSummaryCustomers = false;
    state.accounts.useRemoteSummaryBanks = false;
    state.accounts.useRemoteTotalGeneral = false;

    this.engine.saveState(state);
    await this.saveFinanceSummary({
      customersTotal: totalCustomerBalance,
      banksTotal: totalBanksBalance
    }).catch(e => console.warn('Failed updating finance_summary on syncAll:', e));

    return {
      success: true,
      customersCount: customers.length,
      transactionsCount: userTransactions.length,
      banksCount: banks.length,
      totalCustomerBalance
    };
  }

  async _getLiveCustomerBalance(uid) {
    const userRes = await this._authFetch(`${this.baseUrl}/users/${uid}?key=${this.apiKey}`);
    if (!userRes.ok) {
      throw new Error(`تعذر قراءة رصيد العميل من فايربيس (${userRes.status})`);
    }
    const userDoc = await userRes.json();
    const rawBal = this._fromFirestoreValue(userDoc?.fields?.balance);
    return Number(rawBal) || 0;
  }

  async _applyAtomicCustomerBalanceDelta(uid, delta, requireSufficient = false) {
    const currentBalance = await this._getLiveCustomerBalance(uid);
    if (requireSufficient && currentBalance < Math.abs(delta)) {
      throw new Error(`رصيد العميل الحالي (${currentBalance.toLocaleString()} ريال) لا يكفي لسحب مبلغ (${Math.abs(delta).toLocaleString()} ريال).`);
    }

    const commitRes = await this._authFetch(`${this.baseUrl}:commit?key=${this.apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        writes: [{
          transform: {
            document: `projects/${this.projectId}/databases/(default)/documents/users/${uid}`,
            fieldTransforms: [{
              fieldPath: 'balance',
              increment: { doubleValue: Number(delta) }
            }]
          }
        }]
      })
    });

    if (!commitRes.ok) {
      const errData = await commitRes.json().catch(() => ({}));
      throw new Error(errData.error?.message || `فشل تحديث الرصيد في فايربيس (${commitRes.status})`);
    }

    const commitData = await commitRes.json().catch(() => ({}));
    const transformedVal = commitData?.writeResults?.[0]?.transformResults?.[0];
    const parsedNew = transformedVal ? Number(this._fromFirestoreValue(transformedVal)) : NaN;
    const newBalance = Number.isFinite(parsedNew) ? parsedNew : (currentBalance + Number(delta));
    return { currentBalance, newBalance };
  }

  async depositCustomerBalance({ customerId, amount, notes = '', paymentMethod = 'none', bankId = null, receiptNumber = '', executor = 'المدير العام' }) {
    const numAmount = Number(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      throw new Error('يرجى إدخال مبلغ شحن صالح وأكبر من صفر.');
    }

    const state = this.engine.getState();
    const customer = (state.customers || []).find(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    if (!customer) {
      throw new Error('العميل غير موجود في النظام.');
    }

    const uid = customer.uid || customer.id || customerId;
    const { currentBalance, newBalance } = await this._applyAtomicCustomerBalanceDelta(uid, numAmount, false);

    let sourceName = paymentMethod === 'none' ? 'تعديل رصيد (الإدارة)' : 'الكاش';
    let matchedBank = null;
    if (paymentMethod === 'bank' && bankId) {
      matchedBank = (state.accounts.bankAccounts || []).find(b => b.id === bankId);
      if (matchedBank) {
        sourceName = matchedBank.bankName;
      }
    }
    const cleanNote = (notes || '').trim();
    const isNoneDeposit = paymentMethod === 'none';
    const isCashDeposit = paymentMethod === 'cash';
    const formattedNote = isNoneDeposit
      ? (cleanNote ? `شحن رصيد من الإدارة - ${cleanNote}` : 'شحن رصيد من الإدارة')
      : isCashDeposit
        ? (cleanNote ? `مبلغ تأمين بسداد نقداً - ${cleanNote}` : 'مبلغ تأمين بسداد نقداً')
        : (cleanNote ? `إيداع عبر ${sourceName} - ${cleanNote}` : `إيداع عبر ${sourceName}`);

    const trxId = this._generateRandomOpId();
    const nowYemenIso = this._yemenIso();
    const nowFormatted = this._formatYemenDate(new Date());
    await this.appendTransactionToHistory(uid, {
      transactionId: trxId,
      id: trxId,
      transactionType: 'تغذية رصيد (شحن)',
      operationType: 'شحن رصيد عميل',
      network: paymentMethod === 'bank' ? sourceName : (isCashDeposit ? 'مبلغ تأمين بسداد نقداً' : 'شحن رصيد من الإدارة'),
      category: 'شحن',
      cardNumber: '',
      targetPhone: customer.phone || '',
      amount: numAmount,
      previousBalance: currentBalance,
      newBalance: newBalance,
      status: 'completed',
      date: nowYemenIso,
      notes: formattedNote,
      receiptNumber: receiptNumber || trxId,
      accountNumber: customer.accountNumber || '',
      clientNumber: customer.accountNumber || ''
    }).catch(e => console.warn('Could not append to history:', e));

    customer.balance = newBalance;
    customer.totalDeposits = (Number(customer.totalDeposits) || 0) + numAmount;
    customer.totalOperations = (customer.totalOperations || 0) + 1;
    customer.lastOperationName = 'تغذية رصيد (شحن)';
    customer.lastOperationAt = nowFormatted;

    if (paymentMethod === 'cash') {
      state.accounts.cashBalance = (Number(state.accounts.cashBalance) || 0) + numAmount;
    } else if (matchedBank) {
      matchedBank.balance = (Number(matchedBank.balance) || 0) + numAmount;
      this.updateBankBalance(matchedBank.id, matchedBank.balance);
    }

    const newTrx = {
      trxId: trxId,
      id: trxId,
      type: 'customer_deposit',
      typeName: 'شحن رصيد عميل',
      date: nowFormatted,
      rawDate: nowYemenIso,
      amount: numAmount,
      source: paymentMethod === 'cash' ? 'cash' : 'bank',
      sourceName: sourceName,
      customerId: uid,
      accountNumber: customer.accountNumber,
      destination: 'customer',
      destinationName: `العميل: ${customer.name}`,
      executor: executor,
      receiptNumber: receiptNumber || trxId,
      notes: formattedNote,
      description: `شحن رصيد العميل ${customer.name} بمبلغ ${numAmount.toLocaleString()} ريال عبر ${sourceName}`,
      destBalanceBefore: currentBalance,
      destBalanceAfter: newBalance,
      status: 'completed'
    };

    state.transactions = [newTrx, ...(state.transactions || [])];
    state.accounts.useRemoteSummaryCustomers = false;
    state.accounts.useRemoteSummaryBanks = false;
    state.accounts.useRemoteTotalGeneral = false;
    this.engine.saveState(state);

    try {
      localStorage.removeItem('alqahoum_cached_customers_v2');
      localStorage.removeItem('alqahoum_cached_customers_v4');
    } catch (_) {}

    this.saveFinanceSummary().catch(e => console.warn('Could not update finance_summary after deposit:', e));
    await this._syncDirectoryFields(uid, { balance: newBalance }).catch(() => null);
    this._pushRecentTx({ id: trxId, trxId, customerId: uid, customerName: '', t: 'إيداع رصيد', op: paymentMethod === 'bank' ? 'إيداع بنكي' : 'إيداع نقدي', a: numAmount, nb: newBalance, dir: 'credit', s: 'completed', r: 'جاهز', d: new Date().toISOString(), note: notes || 'إيداع من الإدارة' }).catch(() => null);

    this._resolvePanelNotification(
      'admin_deposit',
      { amount: numAmount.toLocaleString(), newBalance: newBalance.toLocaleString() },
      {
        title: 'إيداع رصيد بواسطة الإدارة',
        body: `ستار موبايل | تم إيداع مبلغ ${numAmount.toLocaleString()} ريال يمني إلى حسابكم بواسطة الإدارة، رصيدكم الحالي: ${newBalance.toLocaleString()} ريال.`
      }
    ).then(tpl => {
      if (!tpl.enabled) return;
      return this.sendPersonalNotification(uid, {
        title: tpl.title,
        body: tpl.body,
        type: 'deposit_approved',
        data: { amount: numAmount, newBalance: newBalance, trxId: trxId }
      });
    }).catch(e => console.warn('Could not dispatch deposit notification to client:', e));

    this.sendSmsGateway({
      templateKey: 'admin_credit',
      phone: customer?.phone || customer?.phoneNumber || '',
      vars: { amount: numAmount, balance: newBalance }
    }).catch(() => {});

    return {
      success: true,
      newBalance,
      previousBalance: currentBalance,
      amount: numAmount,
      trxId
    };
  }

  async withdrawCustomerBalance({ customerId, amount, reason, destination = 'none', bankId = null, executor = 'المدير العام' }) {
    const numAmount = Number(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      throw new Error('يرجى إدخال مبلغ سحب صالح وأكبر من صفر.');
    }

    const state = this.engine.getState();
    const customer = (state.customers || []).find(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    if (!customer) {
      throw new Error('العميل غير موجود في النظام.');
    }

    const uid = customer.uid || customer.id || customerId;
    const { currentBalance, newBalance } = await this._applyAtomicCustomerBalanceDelta(uid, -numAmount, true);

    let destName = destination === 'none' ? 'تعديل خصم (الإدارة)' : 'الكاش';
    let matchedBank = null;
    if (destination === 'bank' && bankId) {
      matchedBank = (state.accounts.bankAccounts || []).find(b => b.id === bankId);
      if (matchedBank) {
        destName = matchedBank.bankName;
      }
    } else if (destination === 'direct') {
      destName = 'تسليم نقدي للعميل';
    }
    const cleanReason = (reason || '').trim();
    const formattedReason = destination === 'none'
      ? (cleanReason ? `سحب رصيد من الإدارة - ${cleanReason}` : 'سحب رصيد من الإدارة')
      : (cleanReason ? `سحب عبر ${destName} - ${cleanReason}` : `سحب عبر ${destName}`);

    const trxId = this._generateRandomOpId();
    const nowYemenIso = this._yemenIso();
    const nowFormatted = this._formatYemenDate(new Date());
    await this.appendTransactionToHistory(uid, {
      transactionId: trxId,
      id: trxId,
      transactionType: 'سحب نقدي',
      operationType: 'سحب نقدي',
      network: destination === 'bank' ? destName : (destination === 'cash' ? 'سحب عبر الكاش' : 'سحب رصيد من الإدارة'),
      category: 'سحب',
      cardNumber: '',
      targetPhone: customer.phone || '',
      amount: numAmount,
      previousBalance: currentBalance,
      newBalance: newBalance,
      status: 'completed',
      date: nowYemenIso,
      notes: formattedReason,
      receiptNumber: trxId,
      accountNumber: customer.accountNumber || '',
      clientNumber: customer.accountNumber || ''
    }).catch(e => console.warn('Could not append to history:', e));

    customer.balance = newBalance;
    customer.totalOperations = (customer.totalOperations || 0) + 1;
    customer.lastOperationName = 'سحب نقدي';
    customer.lastOperationAt = nowFormatted;

    if (destination === 'cash') {
      state.accounts.cashBalance = (Number(state.accounts.cashBalance) || 0) + numAmount;
    } else if (matchedBank) {
      matchedBank.balance = (Number(matchedBank.balance) || 0) + numAmount;
      this.updateBankBalance(matchedBank.id, matchedBank.balance);
    }

    const newTrx = {
      trxId: trxId,
      id: trxId,
      type: 'customer_withdraw',
      typeName: 'سحب نقدي',
      date: nowFormatted,
      rawDate: nowYemenIso,
      amount: numAmount,
      source: 'customer',
      sourceName: `العميل: ${customer.name}`,
      customerId: uid,
      accountNumber: customer.accountNumber,
      destination: destination,
      destinationName: destName,
      executor: executor,
      receiptNumber: trxId,
      notes: reason || 'سحب نقدي',
      description: `سحب نقدي بمبلغ ${numAmount.toLocaleString()} ريال من رصيد العميل ${customer.name} وإيداعه في ${destName}`,
      sourceBalanceBefore: currentBalance,
      sourceBalanceAfter: newBalance,
      status: 'completed'
    };

    state.transactions = [newTrx, ...(state.transactions || [])];
    state.accounts.useRemoteSummaryCustomers = false;
    state.accounts.useRemoteSummaryBanks = false;
    state.accounts.useRemoteTotalGeneral = false;
    this.engine.saveState(state);

    try {
      localStorage.removeItem('alqahoum_cached_customers_v2');
      localStorage.removeItem('alqahoum_cached_customers_v4');
    } catch (_) {}

    this.saveFinanceSummary().catch(e => console.warn('Could not update finance_summary after withdraw:', e));
    await this._syncDirectoryFields(uid, { balance: newBalance }).catch(() => null);
    this._pushRecentTx({ id: trxId, trxId, customerId: uid, customerName: '', t: 'سحب رصيد', op: 'سحب من الإدارة', a: numAmount, nb: newBalance, dir: 'debit', s: 'completed', r: 'جاهز', d: new Date().toISOString(), note: reason || 'سحب من الإدارة' }).catch(() => null);

    this._resolvePanelNotification(
      'admin_withdraw',
      { amount: numAmount.toLocaleString(), newBalance: newBalance.toLocaleString() },
      {
        title: 'سحب نقدي من الرصيد',
        body: `تم سحب مبلغ ${numAmount.toLocaleString()} ريال نقداً من رصيدك. رصيدك الحالي: ${newBalance.toLocaleString()} ريال.`
      }
    ).then(tpl => {
      if (!tpl.enabled) return;
      return this.sendPersonalNotification(uid, {
        title: tpl.title,
        body: tpl.body,
        type: 'withdraw_completed',
        data: { amount: numAmount, newBalance: newBalance, trxId: trxId }
      });
    }).catch(e => console.warn('Could not dispatch withdraw notification to client:', e));

    return {
      success: true,
      newBalance,
      previousBalance: currentBalance,
      amount: numAmount,
      trxId
    };
  }

  async _resolvePanelNotification(templateKey, vars = {}, fallback = { title: '', body: '' }) {
    let tpl = null;
    try {
      const cfg = window.app?.appConfigData || (await this.fetchAppConfig?.());
      tpl = cfg?.messages_config?.notification_templates?.[templateKey] || null;
    } catch (_) {}
    if (tpl && tpl.enabled === false) {
      return { enabled: false, title: '', body: '' };
    }
    const interpolate = (str) => {
      let out = String(str || '');
      for (const [k, v] of Object.entries(vars || {})) {
        out = out.split(`{${k}}`).join(v === undefined || v === null ? '' : String(v));
      }
      return out.trim();
    };
    const titleTpl = typeof tpl?.title === 'string' && tpl.title.trim() ? tpl.title : fallback.title;
    const bodyTpl = typeof tpl?.body === 'string' && tpl.body.trim() ? tpl.body : fallback.body;
    return { enabled: true, title: interpolate(titleTpl), body: interpolate(bodyTpl) };
  }

  async sendPersonalNotification(uid, { title, body, type = 'deposit_approved', data = {}, fcmToken = '' }) {
    if (!uid) return;
    try {
      const sessionToken = window.authManager?.getSessionToken?.() || '';
      if (sessionToken) {
        const srvRes = await fetch('/api/admin-proxy', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-admin-session': sessionToken
          },
          body: JSON.stringify({
            action: 'send_personal_notification',
            uid,
            title: String(title || '').trim(),
            body: String(body || '').trim(),
            type,
            data
          })
        });
        if (srvRes.ok) return;
      }
    } catch (e) {
      console.warn('Server send_personal_notification fallback:', e);
    }
    try {
      const url = `${this.baseUrl}/users/${uid}/notifications/${uid}?key=${this.apiKey}`;
      let list = [];
      try {
        const res = await this._authFetch(url);
        if (res.ok) {
          const doc = await res.json();
          const rawItems = doc.fields?.notifications?.arrayValue?.values || [];
          rawItems.forEach(itemVal => {
            const item = this._fromFirestoreValue(itemVal);
            if (item) list.push(item);
          });
        }
      } catch (_) {}

      const notifId = `n_${Date.now()}`;
      list.unshift({
        id: notifId,
        title: title.trim(),
        body: body.trim(),
        type: type,
        isRead: false,
        createdAt: this._yemenIso(),
        data: data
      });

      if (list.length > 35) {
        list = list.slice(0, 35);
      }

      const unreadCount = list.filter(n => !n.isRead).length;

      const saveRes = await this._authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            userId: { stringValue: uid },
            notifications: this._toFirestoreValue(list),
            unreadCount: { integerValue: String(unreadCount) },
            updatedAt: { timestampValue: new Date().toISOString() }
          }
        })
      });

      if (!saveRes.ok) {
        const errText = await saveRes.text();
        throw new Error(`فشل حفظ الإشعار الشخصي في المصفوفة (كود ${saveRes.status}): ${errText}`);
      }

      await this.sendPersonalFcmPush(uid, {
        title,
        body,
        type,
        data,
        fcmToken
      }).catch(e => console.warn('Could not send FCM V1 personal push:', e));
    } catch (e) {
      console.warn('Failed to send personal notification from control panel:', e);
    }
  }

  async rejectCustomerDeposit(uid, { amount, reason }) {
    if (!uid) return;
    const tpl = await this._resolvePanelNotification(
      'deposit_rejected',
      { amount: Number(amount).toLocaleString(), reason: reason || 'بيانات الحوالة غير مطابقة' },
      {
        title: 'رفض طلب الإيداع',
        body: `تم رفض طلب الإيداع بمبلغ ${Number(amount).toLocaleString()} ريال. سبب الرفض: ${reason || 'بيانات الحوالة غير مطابقة'}.`
      }
    );
    if (!tpl.enabled) return;
    return this.sendPersonalNotification(uid, {
      title: tpl.title,
      body: tpl.body,
      type: 'deposit_rejected',
      data: { amount: Number(amount), reason: reason }
    });
  }

  async _deleteFirestoreDocumentRecursive(docName, adminToken) {
    const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` };

    let colPageToken = '';
    do {
      const colBody = colPageToken ? { pageToken: colPageToken } : {};
      const colRes = await this._authFetch(`https://firestore.googleapis.com/v1/${docName}:listCollectionIds`, {
        method: 'POST',
        headers,
        body: JSON.stringify(colBody)
      });
      if (!colRes.ok) break;
      const colData = await colRes.json().catch(() => ({}));
      const collectionIds = colData.collectionIds || [];

      for (const colId of collectionIds) {
        let docPageToken = '';
        do {
          let listUrl = `https://firestore.googleapis.com/v1/${docName}/${encodeURIComponent(colId)}?pageSize=300`;
          if (docPageToken) listUrl += `&pageToken=${encodeURIComponent(docPageToken)}`;
          const listRes = await this._authFetch(listUrl, { headers: { 'Authorization': `Bearer ${adminToken}` } });
          if (!listRes.ok) break;
          const listData = await listRes.json().catch(() => ({}));
          for (const childDoc of (listData.documents || [])) {
            await this._deleteFirestoreDocumentRecursive(childDoc.name, adminToken);
          }
          docPageToken = listData.nextPageToken || '';
        } while (docPageToken);
      }

      colPageToken = colData.nextPageToken || '';
    } while (colPageToken);

    const delRes = await this._authFetch(`https://firestore.googleapis.com/v1/${docName}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${adminToken}` }
    });
    if (!delRes.ok && delRes.status !== 404) {
      const errData = await delRes.json().catch(() => ({}));
      throw new Error(errData.error?.message || `فشل حذف المستند من فايرستور (${delRes.status})`);
    }
  }

  async _resolveAuthLocalIds(uid, customer = {}, adminToken) {
    const cleanStr = (v) => String(v || '').trim();
    const toDigits = (v) => (typeof window !== 'undefined' && typeof window.toEnglishDigits === 'function'
      ? window.toEnglishDigits(cleanStr(v))
      : cleanStr(v)).replace(/[^\d]/g, '');

    const rawEmail = cleanStr(customer.email).toLowerCase();
    const rawPhoneDigits = toDigits(customer.phone);
    const localPhone = rawPhoneDigits.startsWith('967') && rawPhoneDigits.length > 9
      ? rawPhoneDigits.slice(3)
      : (rawPhoneDigits.startsWith('0') && rawPhoneDigits.length === 10 ? rawPhoneDigits.slice(1) : rawPhoneDigits);

    const matchedIds = new Set();

    const candidateEmails = [...new Set([
      rawEmail,
      localPhone ? `${localPhone}@starmobile.com` : '',
      rawPhoneDigits ? `${rawPhoneDigits}@starmobile.com` : ''
    ].filter(Boolean))];

    const candidatePhones = [...new Set([
      localPhone ? `+967${localPhone}` : '',
      rawPhoneDigits ? `+${rawPhoneDigits}` : ''
    ].filter(p => /^\+\d{8,15}$/.test(p)))];

    const lookupPayloads = [];
    if (cleanStr(uid)) lookupPayloads.push({ localId: [cleanStr(uid)] });
    if (candidateEmails.length > 0) lookupPayloads.push({ email: candidateEmails });
    if (candidatePhones.length > 0) lookupPayloads.push({ phoneNumber: candidatePhones });

    for (const payload of lookupPayloads) {
      const lookupRes = await this._authFetch(`https://identitytoolkit.googleapis.com/v1/projects/${this.projectId}/accounts:lookup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
        body: JSON.stringify(payload)
      });
      if (!lookupRes.ok) {
        const errData = await lookupRes.json().catch(() => ({}));
        throw new Error(errData.error?.message || `فشل البحث في Authentication (${lookupRes.status})`);
      }
      const lookupData = await lookupRes.json().catch(() => ({}));
      for (const matched of (lookupData.users || [])) {
        if (matched?.localId) matchedIds.add(cleanStr(matched.localId));
      }
    }

    if (matchedIds.size === 0) {
      let offset = 0;
      const limit = 500;
      while (true) {
        const queryRes = await this._authFetch(`https://identitytoolkit.googleapis.com/v1/projects/${this.projectId}/accounts:query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
          body: JSON.stringify({ returnUserInfo: true, limit: String(limit), offset: String(offset) })
        });
        if (!queryRes.ok) break;
        const queryData = await queryRes.json().catch(() => ({}));
        const users = queryData.userInfo || [];
        if (users.length === 0) break;

        for (const u of users) {
          const uEmail = cleanStr(u.email).toLowerCase();
          const uEmailLocal = uEmail.split('@')[0] || '';
          const uPhoneDigits = toDigits(u.phoneNumber);
          const matchesUid = uid && cleanStr(u.localId) === cleanStr(uid);
          const matchesEmail = rawEmail && uEmail === rawEmail;
          const matchesPhone = localPhone.length >= 7 && (
            uEmailLocal === localPhone ||
            uPhoneDigits.endsWith(localPhone)
          );
          if (matchesUid || matchesEmail || matchesPhone) {
            matchedIds.add(cleanStr(u.localId));
          }
        }

        if (users.length < limit) break;
        offset += users.length;
      }
    }

    return Array.from(matchedIds);
  }

  async deleteAuthUser(uid, customer = {}, adminToken) {
    const deletedIds = new Set();
    const deleteByLocalId = async (targetId) => {
      const id = String(targetId || '').trim();
      if (!id || deletedIds.has(id)) return false;
      const res = await this._authFetch(`https://identitytoolkit.googleapis.com/v1/projects/${this.projectId}/accounts:delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
        body: JSON.stringify({ localId: id })
      });
      if (res.ok) {
        deletedIds.add(id);
        return true;
      }
      const errData = await res.json().catch(() => ({}));
      const msg = errData.error?.message || '';
      if (msg === 'USER_NOT_FOUND') return false;
      throw new Error(msg || `فشل حذف المستخدم من Authentication (${res.status})`);
    };

    const candidateIds = await this._resolveAuthLocalIds(uid, customer, adminToken);
    if (uid && !candidateIds.includes(String(uid).trim())) {
      candidateIds.unshift(String(uid).trim());
    }
    for (const id of candidateIds) {
      await deleteByLocalId(id);
    }

    return {
      deleted: deletedIds.size > 0,
      notFound: deletedIds.size === 0,
      deletedIds: Array.from(deletedIds)
    };
  }

  async ensureFirestoreSuspensionRules(adminToken) {
    if (this._suspensionRulesVerified) return true;
    const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` };
    const releaseName = `projects/${this.projectId}/releases/cloud.firestore`;

    try {
      const relRes = await this._authFetch(`https://firebaserules.googleapis.com/v1/${releaseName}`, { headers: { 'Authorization': `Bearer ${adminToken}` } });
      if (relRes.ok) {
        const relData = await relRes.json().catch(() => ({}));
        if (relData.rulesetName) {
          const rsRes = await this._authFetch(`https://firebaserules.googleapis.com/v1/${relData.rulesetName}`, { headers: { 'Authorization': `Bearer ${adminToken}` } });
          if (rsRes.ok) {
            const rsData = await rsRes.json().catch(() => ({}));
            const currentContent = rsData.source?.files?.[0]?.content || '';
            if (currentContent.includes('isUserSuspended(') && currentContent.includes('rules_v2_read_all_suspend_write')) {
              this._suspensionRulesVerified = true;
              return true;
            }
          }
        }
      }

      const desiredRules = [
        "rules_version = '2';",
        "// rules_v2_read_all_suspend_write",
        "",
        "service cloud.firestore {",
        "  match /databases/{database}/documents {",
        "    function isUserSuspended(uid) {",
        "      return exists(/databases/$(database)/documents/users/$(uid))",
        "        && (",
        "          get(/databases/$(database)/documents/users/$(uid)).data.get('isSuspended', false) == true",
        "          || get(/databases/$(database)/documents/users/$(uid)).data.get('status', 'active') == 'suspended'",
        "        );",
        "    }",
        "",
        "    match /{document=**} {",
        "      allow read: if true;",
        "    }",
        "",
        "    match /users/{userId} {",
        "      allow create: if true;",
        "      allow update, delete: if !isUserSuspended(userId);",
        "",
        "      match /{document=**} {",
        "        allow write: if !isUserSuspended(userId);",
        "      }",
        "    }",
        "",
        "    match /{collection}/{docId} {",
        "      allow write: if collection != 'users';",
        "      match /{sub=**} {",
        "        allow write: if collection != 'users';",
        "      }",
        "    }",
        "  }",
        "}"
      ].join('\n');

      const createRes = await this._authFetch(`https://firebaserules.googleapis.com/v1/projects/${this.projectId}/rulesets`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: { files: [{ name: 'firestore.rules', content: desiredRules }] }
        })
      });
      if (!createRes.ok) {
        const err = await createRes.json().catch(() => ({}));
        throw new Error(err.error?.message || `تعذر إنشاء قواعد فايرستور (${createRes.status})`);
      }
      const created = await createRes.json();

      const patchRelRes = await this._authFetch(`https://firebaserules.googleapis.com/v1/${releaseName}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          release: { name: releaseName, rulesetName: created.name },
          updateMask: 'rulesetName'
        })
      });
      if (!patchRelRes.ok) {
        const err = await patchRelRes.json().catch(() => ({}));
        throw new Error(err.error?.message || `تعذر نشر قواعد فايرستور (${patchRelRes.status})`);
      }

      this._suspensionRulesVerified = true;
      return true;
    } catch (e) {
      console.warn('ensureFirestoreSuspensionRules warning:', e.message);
      throw e;
    }
  }

  async setCustomerSuspension(customerId, suspend = true) {
    const state = this.engine.getState();
    const customer = (state.customers || []).find(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    if (!customer) {
      throw new Error('العميل غير موجود.');
    }

    const uid = customer.uid || customer.id || customerId;
    const isSuspend = Boolean(suspend);
    const adminToken = await this.getGoogleAccessToken('https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase');

    if (isSuspend) {
      await this.ensureFirestoreSuspensionRules(adminToken);
    }

    const authIds = await this._resolveAuthLocalIds(uid, customer, adminToken);
    let authUpdated = 0;
    const nowEpochSec = String(Math.floor(Date.now() / 1000));
    for (const targetId of authIds) {
      const payload = { localId: targetId, disableUser: isSuspend };
      if (isSuspend) payload.validSince = nowEpochSec;
      const updRes = await this._authFetch(`https://identitytoolkit.googleapis.com/v1/projects/${this.projectId}/accounts:update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
        body: JSON.stringify(payload)
      });
      if (!updRes.ok) {
        const errData = await updRes.json().catch(() => ({}));
        throw new Error(errData.error?.message || `فشل تحديث حالة Authentication (${updRes.status})`);
      }
      authUpdated++;
    }

    const patchUrl = `https://firestore.googleapis.com/v1/projects/${this.projectId}/databases/(default)/documents/users/${uid}?updateMask.fieldPaths=status&updateMask.fieldPaths=isSuspended&updateMask.fieldPaths=suspendedAt`;
    const patchRes = await this._authFetch(patchUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${adminToken}` },
      body: JSON.stringify({
        fields: {
          status: { stringValue: isSuspend ? 'suspended' : 'active' },
          isSuspended: { booleanValue: isSuspend },
          suspendedAt: isSuspend ? { timestampValue: new Date().toISOString() } : { nullValue: null }
        }
      })
    });
    if (!patchRes.ok) {
      const errData = await patchRes.json().catch(() => ({}));
      throw new Error(errData.error?.message || `فشل تحديث حالة العميل في فايرستور (${patchRes.status})`);
    }

    customer.status = isSuspend ? 'suspended' : 'active';
    customer.isSuspended = isSuspend;

    try {
      const cached = localStorage.getItem('alqahoum_cached_customers_v2');
      if (cached) {
        const list = JSON.parse(cached).map(c => {
          if (String(c.id) === String(uid) || String(c.uid) === String(uid)) {
            return Object.assign({}, c, { status: customer.status, isSuspended: isSuspend });
          }
          return c;
        });
        localStorage.setItem('alqahoum_cached_customers_v2', JSON.stringify(list));
      }
    } catch (_) {}

    this.engine.logAudit(state, {
      user: 'المدير العام',
      action: isSuspend ? 'customer_suspended' : 'customer_activated',
      actionTitle: isSuspend ? `توقيف حساب العميل ${customer.name}` : `إعادة تفعيل حساب العميل ${customer.name}`,
      details: isSuspend
        ? `تم توقيف حساب ${customer.name} (رقم ${customer.accountNumber || '—'}) في فايرستور وتعطيل دخوله من Authentication.`
        : `تم إعادة تفعيل حساب ${customer.name} (رقم ${customer.accountNumber || '—'}) في فايرستور وAuthentication.`
    });

    this.engine.saveState(state);
    this._syncDirectoryFields(uid, { status: customer.status }).catch(() => null);

    return {
      success: true,
      suspended: isSuspend,
      customerName: customer.name,
      authUpdated: authUpdated > 0
    };
  }

  async deleteCustomerCompletely(customerId) {
    const state = this.engine.getState();
    const customer = (state.customers || []).find(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    if (!customer) {
      throw new Error('العميل غير موجود.');
    }

    const uid = customer.uid || customer.id || customerId;
    const adminToken = await this.getGoogleAccessToken('https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/datastore');

    const authRes = await this.deleteAuthUser(uid, customer, adminToken);

    const userDocPath = `projects/${this.projectId}/databases/(default)/documents/users/${uid}`;
    await this._deleteFirestoreDocumentRecursive(userDocPath, adminToken);

    state.customers = (state.customers || []).filter(c => String(c.id) !== String(customerId) && String(c.uid) !== String(uid) && String(c.id) !== String(uid));
    if (state.customers.length === 0) {
      state.accounts.cachedCustomersTotal = 0;
    }
    state.transactions = (state.transactions || []).filter(t =>
      String(t.customerId) !== String(uid) &&
      String(t.customerId) !== String(customerId) &&
      (!customer.accountNumber || String(t.accountNumber) !== String(customer.accountNumber))
    );

    try {
      const cached = localStorage.getItem('alqahoum_cached_customers_v2');
      if (cached) {
        const list = JSON.parse(cached).filter(c => String(c.id) !== String(customerId) && String(c.uid) !== String(uid));
        localStorage.setItem('alqahoum_cached_customers_v2', JSON.stringify(list));
      }
    } catch (_) {}

    state.accounts.useRemoteSummaryCustomers = false;
    state.accounts.useRemoteTotalGeneral = false;

    this.engine.logAudit(state, {
      user: 'المدير العام',
      action: 'customer_deleted',
      actionTitle: `حذف العميل ${customer.name} نهائياً`,
      details: `تم حذف مستند العميل ${customer.name} (رقم ${customer.accountNumber}) وكافة مجموعاته الفرعية من فايرستور، وحذف حسابه من Authentication.`
    });

    this.engine.saveState(state);
    await this.saveFinanceSummary().catch(e => console.warn('Could not update finance_summary after delete:', e));
    try {
      const delMasks = [`updateMask.fieldPaths=${encodeURIComponent(`items.\`${uid}\``)}`];
      if (customerId && String(customerId) !== String(uid)) {
        delMasks.push(`updateMask.fieldPaths=${encodeURIComponent(`items.\`${customerId}\``)}`);
      }
      delMasks.push('updateMask.fieldPaths=updatedAt');
      const delDirUrl = `${this.baseUrl}/Lineage/customers_directory?${delMasks.join('&')}`;
      const delDirRes = await fetch(delDirUrl, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${adminToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ fields: { updatedAt: this._toFirestoreValue(new Date().toISOString()) } })
      });
      if (!delDirRes.ok) {
        const errTxt = await delDirRes.text().catch(() => '');
        console.warn('Direct directory PATCH delete failed, falling back to full map update:', delDirRes.status, errTxt);
        const dirGet = await fetch(`${this.baseUrl}/Lineage/customers_directory`, {
          headers: { 'Authorization': `Bearer ${adminToken}` }
        });
        if (dirGet.ok) {
          const dirDoc = await dirGet.json();
          const itemsFields = { ...(dirDoc.fields?.items?.mapValue?.fields || {}) };
          let removed = false;
          for (const k of Object.keys(itemsFields)) {
            const itemUid = itemsFields[k]?.mapValue?.fields?.uid?.stringValue || k;
            const itemAcc = itemsFields[k]?.mapValue?.fields?.accountNumber?.stringValue || '';
            if (k === String(uid) || k === String(customerId) || itemUid === String(uid) || (customer.accountNumber && itemAcc === String(customer.accountNumber))) {
              delete itemsFields[k];
              removed = true;
            }
          }
          if (removed) {
            await fetch(`${this.baseUrl}/Lineage/customers_directory?updateMask.fieldPaths=items&updateMask.fieldPaths=updatedAt`, {
              method: 'PATCH',
              headers: {
                'Authorization': `Bearer ${adminToken}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                fields: {
                  items: { mapValue: { fields: itemsFields } },
                  updatedAt: this._toFirestoreValue(new Date().toISOString())
                }
              })
            });
          }
        }
      }
      localStorage.removeItem('alqahoum_cached_customers_v4');
      localStorage.removeItem('alqahoum_cached_customers_time_v4');
    } catch (dirErr) {
      console.warn('Could not remove deleted customer from customers_directory:', dirErr);
    }

    return {
      success: true,
      deletedCustomer: customer.name,
      authDeleted: !!authRes?.deleted
    };
  }

  async fetchAppConfig() {
    try {
      const url = `${this.baseUrl}/Lineage/app_config?key=${this.apiKey}`;
      const res = await this._authFetch(url);
      if (!res.ok) {
        throw new Error(`تعذر جلب إعدادات التطبيق من فايربيس (كود ${res.status})`);
      }
      const data = await res.json();
      const fields = data.fields || {};
      const config = {};
      for (const k of Object.keys(fields)) {
        config[k] = this._fromFirestoreValue(fields[k]);
      }
      return config;
    } catch (e) {
      console.error('Error fetching app_config from Firebase:', e);
      throw e;
    }
  }

  async saveAppConfig(config) {
    try {
      const url = `${this.baseUrl}/Lineage/app_config?key=${this.apiKey}`;
      const fields = {};
      for (const k of Object.keys(config)) {
        fields[k] = this._toFirestoreValue(config[k]);
      }
      const res = await this._authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields })
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`فشل الحفظ في فايربيس (${res.status}): ${text}`);
      }
      this._triggerSilentConfigRefresh();
      return true;
    } catch (e) {
      console.error('Error saving app_config to Firebase:', e);
      throw e;
    }
  }

  async patchAppConfigFields(partialConfig) {
    try {
      const keys = Object.keys(partialConfig || {});
      if (keys.length === 0) return true;
      const maskParams = keys
        .map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
        .join('&');
      const url = `${this.baseUrl}/Lineage/app_config?${maskParams}&key=${this.apiKey}`;
      const fields = {};
      for (const k of keys) {
        fields[k] = this._toFirestoreValue(partialConfig[k]);
      }
      const res = await this._authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields })
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`فشل الحفظ في فايربيس (${res.status}): ${text}`);
      }
      this._triggerSilentConfigRefresh();
      return true;
    } catch (e) {
      console.error('Error patching app_config fields in Firebase:', e);
      throw e;
    }
  }

  _triggerSilentConfigRefresh() {
    try {
      fetch('/api/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-session': window.authManager?.getSessionToken?.() || ''
        },
        body: JSON.stringify({ action: 'refresh_config_push' })
      }).catch(() => {});
    } catch (_) {}
  }

  async sendRatesChangeNotifications({ generalChanges = [], directChanges = [], vipPhones = [] }) {
    if (generalChanges.length === 0 && directChanges.length === 0) return 0;

    const vipSet = new Set(
      (vipPhones || []).map(p => String(p || '').replace(/[^0-9]/g, '')).filter(Boolean)
    );
    let customers = this.engine?.getState?.()?.customers || [];
    if (customers.length === 0) {
      customers = await this.fetchCustomers().catch(() => []);
    }

    const tasks = [];
    for (const c of customers) {
      const uid = c.uid || c.id;
      if (!uid) continue;
      const cleanPhone = String(c.phone || '').replace(/[^0-9]/g, '');
      const isDirectComm = cleanPhone && vipSet.has(cleanPhone);

      if (isDirectComm && directChanges.length > 0) {
        const body = `يوجد تعديلات جديدة في مجموعة التسعيرات الخاصة بك :\n${directChanges.join('\n')}`;
        tasks.push(
          this.sendPersonalNotification(uid, {
            title: 'تحديث التسعيرات',
            body,
            type: 'rates_update',
            fcmToken: c.fcmToken || ''
          })
        );
      } else if (!isDirectComm && generalChanges.length > 0) {
        const body = `يوجد تعديلات جديدة في مجموعة التسعيرات الخاصة بك :\n${generalChanges.join('\n')}`;
        tasks.push(
          this.sendPersonalNotification(uid, {
            title: 'تحديث التسعيرات',
            body,
            type: 'rates_update',
            fcmToken: c.fcmToken || ''
          })
        );
      }
    }

    if (tasks.length === 0) return 0;
    const results = await Promise.allSettled(tasks);
    return results.filter(r => r.status === 'fulfilled').length;
  }

  async fetchAdvancedCommissionsConfig() {
    const defaultRates = [
      { service: 'يمن موبايل - رصيد', rate: 0 },
      { service: 'يمن موبايل - فوري', rate: 0 },
      { service: 'يمن موبايل - باقات', rate: 0 },
      { service: 'يمن موبايل - بوابة الشمال', rate: 0 },
      { service: 'الشبكات', rate: 0 },
      { service: 'شبكات بيتي', rate: 0 },
      { service: 'باقات الربط الموحد', rate: 0 },
      { service: 'يو - رصيد', rate: 0 },
      { service: 'يو - فوري', rate: 0 },
      { service: 'يو - باقات', rate: 0 },
      { service: 'سبأفون - وحدات', rate: 0 },
      { service: 'سبأفون - باقات', rate: 0 },
      { service: 'سبأفون - فوري', rate: 0 },
      { service: 'سبأفون - باقات الجنوب', rate: 0 },
      { service: 'واي - رصيد', rate: 0 },
      { service: 'واي - باقات', rate: 0 },
      { service: 'واي - فوري', rate: 0 },
      { service: 'عدن نت', rate: 0 },
      { service: 'يمن فورجي', rate: 0 },
      { service: 'الهاتف الثابت', rate: 0 },
      { service: 'الإنترنت الأرضي', rate: 0 },
      { service: 'منظومة الوادي', rate: 0 },
      { service: 'الكهرباء', rate: 0 },
      { service: 'الماء', rate: 0 }
    ];
    try {
      const url = `${this.baseUrl}/settings/advanced_commissions?key=${this.apiKey}`;
      const res = await this._authFetch(url);
      if (res.status === 404) {
        await this.saveAdvancedCommissionsConfig(defaultRates).catch(() => {});
        return defaultRates;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const raw = this._fromFirestoreValue(data.fields?.rates);
      if (Array.isArray(raw) && raw.length > 0) {
        const existingMap = new Map();
        raw.forEach(r => {
          const svc = String(r.service || '').trim();
          if (svc && svc !== 'الألعاب' && svc !== 'العاب') existingMap.set(svc, { service: svc, rate: Number(r.rate || 0), ...(Array.isArray(r.history) ? { history: r.history } : {}) });
        });
        const merged = [];
        const seen = new Set();
        for (const def of defaultRates) {
          merged.push(existingMap.get(def.service) || def);
          seen.add(def.service);
        }
        for (const [svc, item] of existingMap) {
          if (!seen.has(svc)) merged.push(item);
        }
        return merged;
      }
      return defaultRates;
    } catch (e) {
      console.warn('Error fetching advanced_commissions:', e);
      return defaultRates;
    }
  }

  async saveAdvancedCommissionsConfig(rates) {
    const url = `${this.baseUrl}/settings/advanced_commissions?key=${this.apiKey}`;
    let existingRates = [];
    try {
      const prevRes = await this._authFetch(url);
      if (prevRes.ok) {
        const prevDoc = await prevRes.json();
        const parsedPrev = this._fromFirestoreValue(prevDoc.fields?.rates);
        if (Array.isArray(parsedPrev)) existingRates = parsedPrev;
      }
    } catch (_) {}

    const nowIso = this._yemenIso();
    const cleanRates = (rates || [])
      .map(r => {
        const service = String(r.service || '').trim();
        const rate = Number(r.rate || 0);
        if (!service || Number.isNaN(rate) || rate < 0) return null;
        const prev = existingRates.find(
          p => String(p?.service || '').trim().toLowerCase() === service.toLowerCase()
        );
        let history = [];
        if (prev) {
          const prevRate = Number(prev.rate || 0);
          history = Array.isArray(prev.history) && prev.history.length > 0
            ? prev.history.map(h => ({ rate: Number(h?.rate || 0), effectiveFrom: String(h?.effectiveFrom || '') })).filter(h => h.effectiveFrom)
            : [{ rate: prevRate, effectiveFrom: '2020-01-01T00:00:00+03:00' }];
          if (prevRate !== rate) {
            history.push({ rate, effectiveFrom: nowIso });
          }
        } else {
          history = [{ rate, effectiveFrom: nowIso }];
        }
        return { service, rate, history };
      })
      .filter(Boolean);

    const fields = {
      rates: this._toFirestoreValue(cleanRates),
      updatedAt: this._toFirestoreValue(nowIso)
    };
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields })
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`فشل حفظ نسب العمولات (${res.status}): ${text}`);
    }
    return cleanRates;
  }

  _parseTxDateMs(raw) {
    const str = String(raw || '').trim();
    if (!str) return NaN;
    const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(str);
    const norm = (!hasTz && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(str)) ? `${str}+03:00` : str;
    return Date.parse(norm);
  }

  _resolveEffectiveCommissionRate(matched, rawTxDate) {
    if (!matched) return 0;
    const history = Array.isArray(matched.history) ? matched.history : [];
    if (history.length === 0) return Number(matched.rate || 0);
    const txMs = this._parseTxDateMs(rawTxDate);
    if (Number.isNaN(txMs)) return Number(matched.rate || 0);
    let chosen = null;
    for (const h of history) {
      const effMs = this._parseTxDateMs(h?.effectiveFrom);
      if (!Number.isNaN(effMs) && effMs <= txMs) {
        chosen = Number(h.rate || 0);
      }
    }
    return chosen === null ? 0 : chosen;
  }

  _matchCommissionRate(tx, rates) {
    const rateServiceKey = String(tx.rateServiceKey || '').trim().toLowerCase();
    const text = `${tx.t || ''} ${tx.transactionType || ''} ${tx.op || ''} ${tx.operationType || ''} ${tx.net || ''} ${tx.network || ''} ${tx.cat || ''} ${tx.category || ''} ${tx.itemType || ''} ${tx.serviceName || ''} ${tx.note || ''} ${tx.notes || ''} ${tx.networkName || ''}`.toLowerCase();
    const findByKeywords = (mustAll) =>
      rates.find(r => {
        const s = String(r.service || '').toLowerCase();
        return mustAll.every(k => s.includes(k));
      }) || null;

    if (
      rateServiceKey === 'you_unified' ||
      text.includes('الربط الموحد') ||
      text.includes('الموحد') ||
      text.includes('موحدة') ||
      text.includes('unified')
    ) {
      const unified = findByKeywords(['الربط الموحد']) || findByKeywords(['الموحد']);
      if (unified) return unified;
    }

    const isGameTx =
      rateServiceKey === 'games' ||
      rateServiceKey.startsWith('games_') ||
      Boolean(tx.gameId) ||
      Boolean(tx.gameType) ||
      Boolean(tx.uniqcode);

    if (isGameTx) {
      const gameNameLower = String(tx.gameName || tx.networkName || '').trim().toLowerCase();
      if (gameNameLower) {
        const exactGameRate = rates.find(r => String(r.service || '').trim().toLowerCase() === gameNameLower);
        if (exactGameRate) return exactGameRate;
      }
      for (const item of rates) {
        const svc = String(item.service || '').trim().toLowerCase();
        if (!svc || svc === 'الألعاب' || svc === 'العاب') continue;
        if (gameNameLower ? gameNameLower.includes(svc) : text.includes(svc)) return item;
      }
      return null;
    }

    for (const item of rates) {
      const svc = String(item.service || '').trim().toLowerCase();
      if (svc && text.includes(svc)) return item;
    }

    if (rateServiceKey === 'baity_networks' || text.includes('بيتي') || text.includes('baity')) {
      const baityMatch = findByKeywords(['شبكات بيتي']) || findByKeywords(['بيتي']);
      if (baityMatch) return baityMatch;
    }

    const hasCard = String(tx.cardNumber || '').trim().length > 0 || String(tx.networkName || '').trim().length > 0;
    if (
      !text.includes('الوادي') &&
      (hasCard || text.includes('كرت') || text.includes('كروت') || text.includes('شبك') || text.includes('وايرلس') || text.includes('واي فاي') || text.includes('wifi'))
    ) {
      const cardMatch = rates.find(r => String(r.service || '').trim() === 'الشبكات') || findByKeywords(['شبك']) || findByKeywords(['كرت']);
      if (cardMatch) return cardMatch;
    }

    if (text.includes('موبايل') || text.includes('yemen') || text.includes('مزايا')) {
      const catText = String(tx.cat || tx.category || tx.itemType || '').trim().toLowerCase();
      if (text.includes('فوري')) return findByKeywords(['موبايل', 'فوري']) || findByKeywords(['فوري']);
      if (
        text.includes('باقة') ||
        text.includes('باقات') ||
        text.includes('من الرصيد') ||
        (catText.length > 0 && !catText.includes('رصيد') && !catText.includes('فوري'))
      ) {
        return findByKeywords(['موبايل', 'باقات']) || findByKeywords(['موبايل']);
      }
      return findByKeywords(['موبايل', 'رصيد']) || findByKeywords(['موبايل']);
    }
    if (text.includes('يمن فورجي') || text.includes('يمن 4g') || text.includes('yem4g') || text.includes('فورجي') || text.includes('4g')) {
      return findByKeywords(['فورجي']) || findByKeywords(['4g']);
    }
    if (text.includes('عدن نت') || text.includes('عدن') || text.includes('aden')) {
      return findByKeywords(['عدن']);
    }
    if (text.includes('منظومة الوادي') || text.includes('الوادي')) {
      return findByKeywords(['الوادي']);
    }
    if (text.includes('كهرباء')) {
      return findByKeywords(['كهرباء']);
    }
    if (text.includes('مياه') || text.includes('ماء')) {
      return findByKeywords(['ماء']) || findByKeywords(['مياه']);
    }
    if (rateServiceKey.startsWith('sabafon') || text.includes('سبأفون') || text.includes('سبافون') || text.includes('sabafon')) {
      if (rateServiceKey === 'sabafon_units' || text.includes('وحدات')) {
        return findByKeywords(['سبأفون', 'وحدات']) || findByKeywords(['سبافون', 'وحدات']) || findByKeywords(['وحدات']);
      }
      if (rateServiceKey === 'sabafon_south' || text.includes('جنوب')) {
        return findByKeywords(['سبأفون', 'جنوب']) || findByKeywords(['سبافون', 'جنوب']) || findByKeywords(['باقات الجنوب']);
      }
      if (text.includes('فوري')) {
        return findByKeywords(['سبأفون', 'فوري']) || findByKeywords(['سبافون', 'فوري']);
      }
      return rates.find(r => r.service.includes('سبأفون') && r.service.includes('باقات') && !r.service.includes('جنوب')) ||
        findByKeywords(['سبأفون']) || findByKeywords(['سبافون']);
    }
    if (
      rateServiceKey === 'y_credit' ||
      rateServiceKey === 'y_packages' ||
      text.includes('تسديد واي') ||
      text.includes('رصيد واي') ||
      text.includes('فوري واي') ||
      text.includes('باقات واي') ||
      text.includes('باقة واي') ||
      text.includes('واي -') ||
      String(tx.net || '').trim() === 'واي' ||
      /\bwhy\b/.test(text)
    ) {
      if (text.includes('فوري')) return findByKeywords(['واي', 'فوري']) || findByKeywords(['واي']);
      if (rateServiceKey === 'y_packages' || text.includes('باقة') || text.includes('باقات')) {
        return findByKeywords(['واي', 'باقات']) || findByKeywords(['واي']);
      }
      return findByKeywords(['واي', 'رصيد']) || findByKeywords(['واي']);
    }
    const isYou =
      String(tx.service || '').toLowerCase() === 'you' ||
      String(tx.service || '').toLowerCase() === 'mtn' ||
      /\b(you|mtn)\b/.test(text) ||
      text.includes('تسديد يو') ||
      text.includes('رصيد يو') ||
      text.includes('فوري يو') ||
      text.includes('باقات يو') ||
      text.includes('باقة يو') ||
      text.includes('يو -');
    if (isYou) {
      if (text.includes('فوري')) return findByKeywords(['يو', 'فوري']) || findByKeywords(['يو']);
      if (text.includes('باقة') || text.includes('باقات')) return findByKeywords(['يو', 'باقات']) || findByKeywords(['يو']);
      return findByKeywords(['يو', 'رصيد']) || findByKeywords(['يو']);
    }
    if (text.includes('انترنت') || text.includes('إنترنت') || text.includes('adsl')) {
      return findByKeywords(['الإنترنت']) || findByKeywords(['انترنت']);
    }
    if (text.includes('ثابت') || text.includes('هاتف')) {
      return findByKeywords(['الثابت']);
    }
    return null;
  }

  _formatCleanNum(val) {
    const rounded = Math.round(Number(val || 0) * 10000) / 10000;
    return Number.isInteger(rounded) ? String(rounded) : String(rounded);
  }

  async _fetchUserHistoryList(uid) {
    const url = `${this.baseUrl}/users/${uid}/transactions/history?key=${this.apiKey}`;
    const res = await this._authFetch(url);
    if (!res.ok) return [];
    const data = await res.json();
    const list = this._fromFirestoreValue(data.fields?.list);
    return Array.isArray(list) ? list : [];
  }

  async _fetchAgentWithChildrenHistoryList(uid) {
    const allCustomers = this.engine?.getState?.()?.customers || [];
    const childUids = allCustomers
      .filter(c => String(c.parentAgentId || '') === String(uid))
      .map(c => c.uid || c.id)
      .filter(Boolean);
    const targetUids = [uid, ...childUids];
    const lists = await Promise.all(targetUids.map(id => this._fetchUserHistoryList(id)));
    return lists.flat();
  }

  async saveAgentPermissions(uid, permissions) {
    const url = `${this.baseUrl}/users/${uid}?updateMask.fieldPaths=agentPermissions&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          agentPermissions: this._toFirestoreValue(permissions || {})
        }
      })
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`فشل حفظ صلاحيات الوكيل (${res.status}): ${txt}`);
    }
    const st = this.engine?.getState?.();
    const cust = (st?.customers || []).find(c => String(c.uid || c.id) === String(uid));
    if (cust) {
      cust.agentPermissions = permissions || {};
      this.engine.saveState(st);
    }
    return permissions;
  }

  _isTxCompletedStrict(tx) {
    const s = String(tx.s || tx.status || '').toLowerCase().trim();
    return s === 'completed' || s === 'success' || s === 'ناجحة' || s === 'مكتملة' || s === 'جاهز' || s === 'جاهزة';
  }

  _isNorthGatewayTx(tx) {
    const text = `${tx.t || ''} ${tx.transactionType || ''} ${tx.op || ''} ${tx.net || ''} ${tx.cat || ''} ${tx.note || ''} ${tx.service || ''}`.toLowerCase();
    return text.includes('بوابة الشمال') || text.includes('الشمال') || text.includes('yemen_north') || text.includes('yemen_mobile_north');
  }

  _parseIsoTimestampMs(raw) {
    const s = String(raw || '').trim();
    if (!s) return NaN;
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
    if (m) {
      return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    }
    return Date.parse(s);
  }

  _isTxAfterActivation(rawDate, agentActivatedAt) {
    if (!agentActivatedAt) return true;
    const txMs = this._parseIsoTimestampMs(rawDate);
    const actMs = this._parseIsoTimestampMs(agentActivatedAt);
    if (Number.isNaN(actMs)) return true;
    if (Number.isNaN(txMs)) return false;
    return txMs >= actMs;
  }

  async fetchCustomerCommissionLedgerEntries(uid) {
    const entries = [];
    try {
      const url = `${this.baseUrl}/users/${uid}/commissions?pageSize=100&key=${this.apiKey}`;
      const res = await this._authFetch(url);
      if (!res.ok) return entries;
      const data = await res.json();
      const docs = Array.isArray(data.documents) ? data.documents : [];
      for (const d of docs) {
        const docId = String(d.name || '').split('/').pop();
        if (!/^\d{2}-\d{4}$/.test(docId)) continue;
        const arr = this._fromFirestoreValue(d.fields?.entries);
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item && typeof item === 'object') entries.push(item);
          }
        }
      }
    } catch (_) {}
    return entries;
  }

  async computeCustomerCommissionForFilter(uid, prefixYmdOrYm, rates, agentActivatedAt = '') {
    const ledgerEntries = await this.fetchCustomerCommissionLedgerEntries(uid);
    const svcMap = {};
    let totalCollection = 0;
    let totalCommission = 0;
    const seenIds = new Set();

    for (const entry of ledgerEntries) {
      const ymd = String(entry.d || entry.ymd || String(entry.date || '').slice(0, 10));
      const rawDate = String(entry.date || ymd);
      if (!ymd.startsWith(prefixYmdOrYm) && !rawDate.startsWith(prefixYmdOrYm)) continue;
      const serviceName = String(entry.s || entry.serviceName || '').trim();
      const effRate = Number(entry.r ?? entry.rate ?? 0);
      const amt = Math.abs(Number(entry.a ?? entry.amount ?? 0));
      const com = Number(entry.c ?? entry.commission ?? (amt * effRate));
      if (!serviceName || !amt) continue;
      const txId = String(entry.id || entry.txId || '').trim();
      if (txId) seenIds.add(txId);
      const svcKey = `${serviceName}|${effRate}`;
      if (!svcMap[svcKey]) {
        svcMap[svcKey] = { service: serviceName, rate: effRate, collection: 0, commission: 0 };
      }
      svcMap[svcKey].collection += amt;
      svcMap[svcKey].commission += com;
      totalCollection += amt;
      totalCommission += com;
    }

    return {
      totalCollection: Math.round(totalCollection * 10000) / 10000,
      totalCommission: Math.round(totalCommission * 10000) / 10000,
      services: Object.values(svcMap).map(s => ({
        service: s.service,
        rate: s.rate,
        collection: Math.round(s.collection * 10000) / 10000,
        commission: Math.round(s.commission * 10000) / 10000
      }))
    };
  }

  async approveCustomerMonthlyCommission(uid, monthYm, summary, fcmToken = '') {
    const userUrl = `${this.baseUrl}/users/${uid}?key=${this.apiKey}`;
    const userRes = await this._authFetch(userUrl);
    if (!userRes.ok) throw new Error('تعذر جلب بيانات العميل');
    const userData = await userRes.json();
    const f = userData.fields || {};
    const curBal = Number(this._fromFirestoreValue(f.balance) ?? 0) || 0;

    const [yrStr, moStr] = String(monthYm || '').split('-');
    const monthDocId = (yrStr && moStr) ? `${moStr.padStart(2, '0')}-${yrStr}` : String(monthYm);
    const approvalDocUrl = `${this.baseUrl}/users/${uid}/commissions/${monthDocId}/monthly_approval/approval?key=${this.apiKey}`;
    const approvalDocRes = await this._authFetch(approvalDocUrl);
    if (approvalDocRes.ok) {
      throw new Error(`تم اعتماد عمولة شهر ${monthYm} لهذا العميل مسبقاً.`);
    }

    const commissionAmt = Number(summary.totalCommission || 0);
    if (commissionAmt <= 0) {
      throw new Error('مبلغ العمولة يساوي صفر.');
    }

    const nowYemen = this._yemenIso();
    const arabicMonths = [
      'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
      'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'
    ];
    const moIdx = parseInt(moStr, 10) - 1;
    const monthName = (moIdx >= 0 && moIdx < 12) ? arabicMonths[moIdx] : monthYm;
    const monthYearLabel = yrStr && monthName !== monthYm ? `${monthName} ${yrStr}` : monthYm;

    const newEntry = {
      month: monthYm,
      monthName,
      totalCollection: summary.totalCollection,
      totalCommission: commissionAmt,
      services: summary.services || [],
      approvedAt: nowYemen
    };
    const newBal = Math.round((curBal + commissionAmt) * 10000) / 10000;

    // حفظ الاعتماد في مجموعة فرعية مستقلة أعلى مستند الشهر: users/{uid}/commissions/{MM-YYYY}/monthly_approval/approval
    const saveMonthRes = await this._authFetch(approvalDocUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          month: this._toFirestoreValue(monthYm),
          monthName: this._toFirestoreValue(monthName),
          totalCollection: this._toFirestoreValue(summary.totalCollection),
          totalCommission: this._toFirestoreValue(commissionAmt),
          services: this._toFirestoreValue(summary.services || []),
          approvedAt: this._toFirestoreValue(nowYemen),
          status: this._toFirestoreValue('approved')
        }
      })
    });
    if (!saveMonthRes.ok) {
      const txt = await saveMonthRes.text();
      throw new Error(`فشل حفظ اعتماد الشهر (${saveMonthRes.status}): ${txt}`);
    }

    const patchUrl = `${this.baseUrl}/users/${uid}?updateMask.fieldPaths=balance&key=${this.apiKey}`;
    const patchRes = await this._authFetch(patchUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          balance: this._toFirestoreValue(newBal)
        }
      })
    });
    if (!patchRes.ok) {
      const txt = await patchRes.text();
      throw new Error(`فشل تحديث الرصيد (${patchRes.status}): ${txt}`);
    }

    const st = this.engine?.getState?.();
    const cust = (st?.customers || []).find(c => String(c.uid || c.id) === String(uid));
    if (cust) {
      cust.balance = newBal;
      this.engine.saveState(st);
    }
    try {
      const CACHE_KEY = 'alqahoum_cached_customers_v2';
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) {
        const listCache = JSON.parse(raw);
        if (Array.isArray(listCache)) {
          const item = listCache.find(c => String(c.uid || c.id) === String(uid));
          if (item) {
            item.balance = newBal;
            localStorage.setItem(CACHE_KEY, JSON.stringify(listCache));
          }
        }
      }
    } catch (_) {}

    const comStr = this._formatCleanNum(commissionAmt);

    // 3) إضافة عملية قبض في سندات القبض (سجل العميل) بالبيان: عمولة شهر (اسم الشهر)
    await this.appendTransactionToHistory(uid, {
      typeName: 'إيداع - سند قبض',
      transactionType: 'إيداع - سند قبض',
      direction: 'credit',
      dir: 'credit',
      amount: commissionAmt,
      sourceBalanceBefore: curBal,
      sourceBalanceAfter: newBal,
      rawDate: nowYemen,
      status: 'completed',
      readiness: 'جاهز',
      category: 'إيداع عمولة شهرية',
      month: monthYm,
      notes: `عمولة شهر ${monthName}`
    }).catch(() => {});

    await this.sendPersonalNotification(uid, {
      title: `لكم عمولة شهر ${monthName}`,
      body: `تم اضافة ${comStr} لشهر ${monthYearLabel}`,
      type: 'monthly_commission_approved',
      fcmToken: fcmToken || String(f.fcmToken?.stringValue || '')
    });

    return { newBalance: newBal, entry: newEntry };
  }

  async sendDailyCommissionNotificationsForDate(dateYmd, rates) {
    const state = this.engine.getState();
    const customers = state.customers || [];
    let sentCount = 0;

    for (const c of customers) {
      const uid = c.uid || c.id;
      if (!uid) continue;
      const summary = await this.computeCustomerCommissionForFilter(uid, dateYmd, rates);
      if (summary.totalCommission <= 0) continue;

      const comStr = this._formatCleanNum(summary.totalCommission);
      const colStr = this._formatCleanNum(summary.totalCollection);
      const arabicDays = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
      const dObj = new Date(`${dateYmd}T12:00:00Z`);
      const dayName = Number.isNaN(dObj.getTime()) ? '' : arabicDays[dObj.getUTCDay()];
      const dayDateFull = dayName ? `${dayName} ${dateYmd}` : dateYmd;
      await this.sendPersonalNotification(uid, {
        title: 'تم اضافة مبلغ عمولة',
        body: `تم اضافة ${comStr} ليوم ${dayDateFull} اجمالي تحصيلاتكم ${colStr} الى قسم العمولات اليومية ،للتفاصيل زور قسم العمولات المتقدم في التطبيق`,
        type: 'daily_commission',
        fcmToken: c.fcmToken || ''
      });
      sentCount++;
    }
    return sentCount;
  }

  async setCustomerAgentEnabled(uid, enabled) {
    const activatedAt = enabled
      ? new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 23)
      : '';
    const url = `${this.baseUrl}/users/${uid}?updateMask.fieldPaths=agentEnabled&updateMask.fieldPaths=agentActivatedAt&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          agentEnabled: this._toFirestoreValue(Boolean(enabled)),
          agentActivatedAt: this._toFirestoreValue(activatedAt)
        }
      })
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`فشل تحديث صلاحية الوكيل (${res.status}): ${txt}`);
    }
    const st = this.engine?.getState?.();
    const cust = (st?.customers || []).find(
      c => String(c.uid || c.id) === String(uid)
    );
    if (cust) {
      cust.agentEnabled = Boolean(enabled);
      cust.agentActivatedAt = activatedAt;
      this.engine.saveState(st);
    }
    try {
      const CACHE_KEY = 'alqahoum_cached_customers_v2';
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) {
        const list = JSON.parse(raw);
        if (Array.isArray(list)) {
          const item = list.find(c => String(c.uid || c.id) === String(uid));
          if (item) {
            item.agentEnabled = Boolean(enabled);
            item.agentActivatedAt = activatedAt;
            localStorage.setItem(CACHE_KEY, JSON.stringify(list));
          }
        }
      }
    } catch (_) {}

    try {
      const tpl = await this._resolvePanelNotification(
        enabled ? 'agent_enabled' : 'agent_disabled',
        {},
        {
          title: enabled ? 'تم تفعيل صلاحية الوكيل' : 'تم إيقاف صلاحية الوكيل',
          body: enabled
            ? 'تم تفعيل صلاحية الوكيل ونظام العمولات المتقدم لحسابك، يمكنك الآن متابعة النسب وعمولاتك اليومية والشهرية من التطبيق'
            : 'تم إلغاء تفعيل صلاحية الوكيل ونظام العمولات المتقدم من حسابك، للمزيد من التفاصيل يرجى التواصل مع الإدارة'
        }
      );
      if (tpl.enabled) {
        await this.sendPersonalNotification(uid, {
          title: tpl.title,
          body: tpl.body,
          type: enabled ? 'agent_enabled' : 'agent_disabled',
          fcmToken: cust?.fcmToken || ''
        });
      }
      this.sendSmsGateway({
        templateKey: enabled ? 'agent_enabled' : 'agent_disabled',
        phone: cust?.phone || cust?.phoneNumber || '',
        vars: {}
      }).catch(() => {});
    } catch (_) {}

    return Boolean(enabled);
  }

  async fetchCustomerFullCommissionDetails(uid, rates) {
    const [userRes, commRes] = await Promise.all([
      this._authFetch(`${this.baseUrl}/users/${uid}?key=${this.apiKey}`),
      this._authFetch(`${this.baseUrl}/users/${uid}/commissions?pageSize=100&key=${this.apiKey}`)
    ]);
    let agentEnabled = false;
    let agentActivatedAt = '';
    const approvedMonthly = [];
    if (userRes.ok) {
      const uJson = await userRes.json();
      const f = uJson.fields || {};
      agentEnabled = Boolean(this._fromFirestoreValue(f.agentEnabled) || this._fromFirestoreValue(f.isAgent));
      agentActivatedAt = String(this._fromFirestoreValue(f.agentActivatedAt) || '').trim();
    }
    if (commRes.ok) {
      const cJson = await commRes.json();
      const docs = Array.isArray(cJson.documents) ? cJson.documents : [];
      const monthIds = docs
        .map(d => String(d.name || '').split('/').pop())
        .filter(id => /^\d{2}-\d{4}$/.test(id));
      const subResults = await Promise.all(
        monthIds.map(id =>
          this._authFetch(`${this.baseUrl}/users/${uid}/commissions/${id}/monthly_approval/approval?key=${this.apiKey}`)
            .then(r => (r.ok ? r.json() : null))
            .catch(() => null)
        )
      );
      for (const sDoc of subResults) {
        if (!sDoc?.fields) continue;
        approvedMonthly.push({
          month: this._fromFirestoreValue(sDoc.fields.month),
          monthName: this._fromFirestoreValue(sDoc.fields.monthName),
          totalCollection: Number(this._fromFirestoreValue(sDoc.fields.totalCollection) || 0),
          totalCommission: Number(this._fromFirestoreValue(sDoc.fields.totalCommission) || 0),
          services: this._fromFirestoreValue(sDoc.fields.services) || [],
          approvedAt: this._fromFirestoreValue(sDoc.fields.approvedAt) || ''
        });
      }
    }

    const ledgerEntries = await this.fetchCustomerCommissionLedgerEntries(uid);
    const dayMap = {};
    const seenIds = new Set();

    for (const entry of ledgerEntries) {
      const dayKey = String(entry.d || entry.ymd || String(entry.date || '').slice(0, 10));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) continue;
      const serviceName = String(entry.s || entry.serviceName || '').trim();
      const effRate = Number(entry.r ?? entry.rate ?? 0);
      const amt = Math.abs(Number(entry.a ?? entry.amount ?? 0));
      const com = Number(entry.c ?? entry.commission ?? (amt * effRate));
      if (!serviceName || !amt) continue;
      const txId = String(entry.id || entry.txId || '').trim();
      if (txId) seenIds.add(txId);
      if (!dayMap[dayKey]) {
        dayMap[dayKey] = { dayKey, totalCollection: 0, totalCommission: 0, svcMap: {} };
      }
      const svcKey = `${serviceName}|${effRate}`;
      if (!dayMap[dayKey].svcMap[svcKey]) {
        dayMap[dayKey].svcMap[svcKey] = {
          service: serviceName,
          rate: effRate,
          collection: 0,
          commission: 0
        };
      }
      dayMap[dayKey].svcMap[svcKey].collection += amt;
      dayMap[dayKey].svcMap[svcKey].commission += com;
      dayMap[dayKey].totalCollection += amt;
      dayMap[dayKey].totalCommission += com;
    }

    const dailyGroups = Object.values(dayMap)
      .sort((a, b) => b.dayKey.localeCompare(a.dayKey))
      .map(d => ({
        dayKey: d.dayKey,
        totalCollection: Math.round(d.totalCollection * 10000) / 10000,
        totalCommission: Math.round(d.totalCommission * 10000) / 10000,
        services: Object.values(d.svcMap).map(s => ({
          service: s.service,
          rate: s.rate,
          collection: Math.round(s.collection * 10000) / 10000,
          commission: Math.round(s.commission * 10000) / 10000
        }))
      }));

    const totalDailyCol = dailyGroups.reduce((s, d) => s + d.totalCollection, 0);
    const totalDailyCom = dailyGroups.reduce((s, d) => s + d.totalCommission, 0);

    return {
      agentEnabled,
      dailyGroups,
      totalDailyCollection: Math.round(totalDailyCol * 10000) / 10000,
      totalDailyCommission: Math.round(totalDailyCom * 10000) / 10000,
      approvedMonthly: approvedMonthly.sort((a, b) => String(b.month || '').localeCompare(String(a.month || '')))
    };
  }

  async deleteCustomerTransaction(uid, opId) {
    return this.deleteCustomerTransactions(uid, [opId]);
  }

  async deleteCustomerTransactions(uid, opIds) {
    const cleanUid = String(uid || '').trim();
    const idSet = new Set((Array.isArray(opIds) ? opIds : [opIds]).map(v => String(v || '').trim()).filter(Boolean));
    if (!cleanUid || idSet.size === 0) throw new Error('معرّف العميل أو العمليات غير صالح.');
    const matchesOp = (it) => {
      if (!it || typeof it !== 'object') return false;
      return [it.id, it.trxId, it.transid, it.operationId, it.rcpt]
        .map(v => String(v || '').trim())
        .some(v => idSet.has(v));
    };
    const hUrl = `${this.baseUrl}/users/${encodeURIComponent(cleanUid)}/transactions/history?key=${this.apiKey}`;
    const hRes = await this._authFetch(hUrl);
    if (hRes.ok) {
      const hDoc = await hRes.json();
      const hList = this._fromFirestoreValue(hDoc.fields?.list);
      if (Array.isArray(hList)) {
        const nextList = hList.filter(it => !matchesOp(it));
        if (nextList.length !== hList.length) {
          const patchRes = await this._authFetch(`${this.baseUrl}/users/${encodeURIComponent(cleanUid)}/transactions/history?updateMask.fieldPaths=list&updateMask.fieldPaths=lastUpdated&key=${this.apiKey}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              fields: {
                list: this._toFirestoreValue(nextList),
                lastUpdated: this._toFirestoreValue(new Date().toISOString())
              }
            })
          });
          if (!patchRes.ok) throw new Error('فشل حذف العمليات من سجل العميل.');
        }
      }
    }
    await Promise.all(
      Array.from(idSet).map(cleanId =>
        this._authFetch(`${this.baseUrl}/users/${encodeURIComponent(cleanUid)}/transactions/${encodeURIComponent(cleanId)}?key=${this.apiKey}`, { method: 'DELETE' }).catch(() => {})
      )
    );
    try {
      const recRes = await this._authFetch(`${this.baseUrl}/Lineage/recent_transactions?key=${this.apiKey}`);
      if (recRes.ok) {
        const recDoc = await recRes.json();
        const recList = this._fromFirestoreValue(recDoc.fields?.list);
        if (Array.isArray(recList)) {
          const nextRec = recList.filter(it => !matchesOp(it));
          if (nextRec.length !== recList.length) {
            await this._authFetch(`${this.baseUrl}/Lineage/recent_transactions?updateMask.fieldPaths=list&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                fields: {
                  list: this._toFirestoreValue(nextRec),
                  updatedAt: this._toFirestoreValue(new Date().toISOString())
                }
              })
            });
          }
        }
      }
    } catch (_) {}
    return { ok: true, count: idSet.size };
  }

  async deleteCommissionServiceItem(uid, { mode = 'daily', dayKey = '', month = '', service = '', rate = 0 } = {}) {
    const cleanUid = String(uid || '').trim();
    const cleanSvc = String(service || '').trim();
    if (!cleanUid || !cleanSvc) throw new Error('بيانات الحذف غير مكتملة.');
    if (mode === 'daily') {
      const m = String(dayKey || '').match(/^(\d{4})-(\d{2})-\d{2}$/);
      if (!m) throw new Error('تاريخ اليوم غير صالح.');
      const monthDocId = `${m[2]}-${m[1]}`;
      const docUrl = `${this.baseUrl}/users/${encodeURIComponent(cleanUid)}/commissions/${monthDocId}?key=${this.apiKey}`;
      const res = await this._authFetch(docUrl);
      if (!res.ok) throw new Error('تعذر قراءة سجل العمولة.');
      const doc = await res.json();
      const entries = this._fromFirestoreValue(doc.fields?.entries);
      if (!Array.isArray(entries)) return { ok: true };
      const targetRate = Number(rate);
      const nextEntries = entries.filter(e => {
        if (!e || typeof e !== 'object') return false;
        const eDay = String(e.d || e.ymd || String(e.date || '').slice(0, 10));
        const eSvc = String(e.s || e.serviceName || '').trim();
        const eRate = Number(e.r ?? e.rate ?? 0);
        return !(eDay === dayKey && eSvc === cleanSvc && (Number.isNaN(targetRate) || Math.abs(eRate - targetRate) < 1e-6));
      });
      if (nextEntries.length !== entries.length) {
        const patchRes = await this._authFetch(`${this.baseUrl}/users/${encodeURIComponent(cleanUid)}/commissions/${monthDocId}?updateMask.fieldPaths=entries&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: {
              entries: this._toFirestoreValue(nextEntries),
              updatedAt: this._toFirestoreValue(new Date().toISOString())
            }
          })
        });
        if (!patchRes.ok) throw new Error('فشل حفظ التعديل في سجل العمولة.');
      }
      return { ok: true };
    }
    const cleanMonth = String(month || '').trim();
    if (!cleanMonth) throw new Error('الشهر غير صالح.');
    const appUrl = `${this.baseUrl}/users/${encodeURIComponent(cleanUid)}/commissions/${encodeURIComponent(cleanMonth)}/monthly_approval/approval?key=${this.apiKey}`;
    const res = await this._authFetch(appUrl);
    if (!res.ok) throw new Error('تعذر قراءة اعتماد الشهر.');
    const doc = await res.json();
    const services = this._fromFirestoreValue(doc.fields?.services);
    if (!Array.isArray(services)) return { ok: true };
    const targetRate = Number(rate);
    const nextServices = services.filter(s => {
      if (!s || typeof s !== 'object') return false;
      const sName = String(s.service || '').trim();
      const sRate = Number(s.rate ?? 0);
      return !(sName === cleanSvc && (Number.isNaN(targetRate) || Math.abs(sRate - targetRate) < 1e-6));
    });
    const nextCol = Math.round(nextServices.reduce((sum, s) => sum + Number(s.collection || 0), 0) * 10000) / 10000;
    const nextCom = Math.round(nextServices.reduce((sum, s) => sum + Number(s.commission || 0), 0) * 10000) / 10000;
    const patchRes = await this._authFetch(`${this.baseUrl}/users/${encodeURIComponent(cleanUid)}/commissions/${encodeURIComponent(cleanMonth)}/monthly_approval/approval?updateMask.fieldPaths=services&updateMask.fieldPaths=totalCollection&updateMask.fieldPaths=totalCommission&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          services: this._toFirestoreValue(nextServices),
          totalCollection: this._toFirestoreValue(nextCol),
          totalCommission: this._toFirestoreValue(nextCom),
          updatedAt: this._toFirestoreValue(new Date().toISOString())
        }
      })
    });
    if (!patchRes.ok) throw new Error('فشل حفظ التعديل في اعتماد الشهر.');
    return { ok: true };
  }

  async fetchFinanceSummary() {
    try {
      const url = `${this.baseUrl}/finance_summary/summary?key=${this.apiKey}`;
      const res = await this._authFetch(url);
      if (res.status === 404) {
        return { exists: false };
      }
      if (!res.ok) {
        throw new Error(`HTTP Error ${res.status}`);
      }
      const data = await res.json();
      const f = data.fields || {};
      const cashBalance = Number(this._fromFirestoreValue(f.cashBalance) ?? 0) || 0;
      const customersTotal = Number(this._fromFirestoreValue(f.customersTotal) ?? 0) || 0;
      const totalGeneral = Number(this._fromFirestoreValue(f.totalGeneral) ?? 0) || 0;
      const providerBalance = Number(this._fromFirestoreValue(f.providerBalance) ?? 0) || 0;
      const banksTotal = Number(this._fromFirestoreValue(f.banksTotal) ?? 0) || 0;
      const rawDebts = this._fromFirestoreValue(f.debts);
      const debts = Array.isArray(rawDebts)
        ? rawDebts.filter(d => d && typeof d === 'object').map(d => ({
            id: String(d.id || `debt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
            name: String(d.name || '').trim(),
            amount: Number(d.amount) || 0,
            note: String(d.note || '').trim(),
            createdAt: String(d.createdAt || '')
          }))
        : [];
      const updatedAt = this._fromFirestoreValue(f.updatedAt) || '';

      const state = this.engine.getState();
      state.accounts.cashBalance = cashBalance;
      state.accounts.debts = debts;
      if (!this._liveCustomersFetched) {
        state.accounts.cachedCustomersTotal = customersTotal;
        state.accounts.useRemoteSummaryCustomers = true;
      }
      if (!this._liveBanksFetched) {
        state.accounts.cachedBanksTotal = banksTotal;
        state.accounts.useRemoteSummaryBanks = true;
      }
      if (!this._liveCustomersFetched || !this._liveBanksFetched) {
        state.accounts.cachedTotalGeneral = totalGeneral;
        state.accounts.useRemoteTotalGeneral = true;
      }
      if (!(Number(state.accounts.providerBalance) > 0) && providerBalance > 0) {
        state.accounts.providerBalance = providerBalance;
      }
      this.engine.saveState(state);
      this._summaryLoaded = true;

      return {
        exists: true,
        cashBalance,
        customersTotal,
        totalGeneral,
        providerBalance,
        banksTotal,
        updatedAt
      };
    } catch (e) {
      console.warn('Error fetching finance_summary/summary from Firebase:', e);
      return { exists: false, error: e.message };
    }
  }

  async saveFinanceSummary(overrides = {}) {
    try {
      const state = this.engine.getState();
      if (Array.isArray(overrides.debts)) {
        state.accounts.debts = overrides.debts;
      }
      const summary = this.engine.getGeneralBalancesSummary();

      const cashBalance = overrides.cashBalance !== undefined ? Number(overrides.cashBalance) || 0 : summary.cash;
      const customersTotal = overrides.customersTotal !== undefined ? Number(overrides.customersTotal) || 0 : summary.customersTotal;
      const providerBalance = overrides.providerBalance !== undefined ? Number(overrides.providerBalance) || 0 : summary.provider;
      const debts = Array.isArray(state.accounts.debts) ? state.accounts.debts : [];
      const banksTotal = overrides.banksTotal !== undefined ? Number(overrides.banksTotal) || 0 : summary.banks;
      const totalGeneral = cashBalance + providerBalance + banksTotal;
      const updatedAt = new Date().toISOString();

      state.accounts.cashBalance = cashBalance;
      state.accounts.debts = debts;
      state.accounts.cachedCustomersTotal = customersTotal;
      state.accounts.cachedBanksTotal = banksTotal;
      state.accounts.cachedTotalGeneral = totalGeneral;
      state.accounts.useRemoteSummaryCustomers = false;
      state.accounts.useRemoteSummaryBanks = false;
      state.accounts.useRemoteTotalGeneral = false;
      this.engine.saveState(state);

      const url = `${this.baseUrl}/finance_summary/summary?key=${this.apiKey}`;
      const payload = {
        fields: {
          cashBalance: this._toFirestoreValue(cashBalance),
          customersTotal: this._toFirestoreValue(customersTotal),
          totalGeneral: this._toFirestoreValue(totalGeneral),
          providerBalance: this._toFirestoreValue(providerBalance),
          banksTotal: this._toFirestoreValue(banksTotal),
          debts: this._toFirestoreValue(debts),
          updatedAt: this._toFirestoreValue(updatedAt)
        }
      };

      const res = await this._authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`فشل تحديث finance_summary/summary (${res.status}): ${text}`);
      }

      this._summaryLoaded = true;
      return {
        success: true,
        cashBalance,
        customersTotal,
        totalGeneral,
        providerBalance,
        banksTotal,
        updatedAt
      };
    } catch (e) {
      console.warn('Error saving finance_summary/summary to Firebase:', e);
      throw e;
    }
  }

  async _syncDepositRequestDoc(uid, opId, newStatus = null) {
    try {
      const reqUrl = `${this.baseUrl}/users/${uid}/deposit_requests/requests?key=${this.apiKey}`;
      const res = await this._authFetch(reqUrl);
      if (!res.ok) return null;
      const doc = await res.json();
      const rawReqs = doc.fields?.requests?.arrayValue?.values || [];
      const requests = rawReqs.map(v => this._fromFirestoreValue(v)).filter(Boolean);
      const reqIdx = requests.findIndex(r =>
        String(r.id || r.operationId || r.transactionId || '') === String(opId)
      );
      if (reqIdx === -1) return null;
      const matchedReq = requests[reqIdx];
      if (newStatus) {
        requests[reqIdx] = {
          ...matchedReq,
          status: newStatus,
          updatedAt: new Date().toISOString()
        };
        await this._authFetch(reqUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: {
              userId: { stringValue: String(uid) },
              lastUpdated: { timestampValue: new Date().toISOString() },
              requests: this._toFirestoreValue(requests)
            }
          })
        }).catch(() => null);
      }
      return matchedReq;
    } catch (_) {
      return null;
    }
  }

  _matchBankForDeposit(banks = [], target = {}, reqEntry = null) {
    if (!Array.isArray(banks) || banks.length === 0) return null;
    const norm = (s) => String(s || '')
      .replace(/[أإآ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();

    const targetBankId = String(reqEntry?.bankId || target.bankId || '').trim();
    if (targetBankId) {
      const byId = banks.find(b => String(b.id) === targetBankId);
      if (byId) return byId;
    }

    const targetAccNum = String(reqEntry?.bankAccountNumber || target.bankAccountNumber || '').trim();
    if (targetAccNum) {
      const byAcc = banks.find(b => String(b.accountNumber || '').trim() === targetAccNum);
      if (byAcc) return byAcc;
    }

    const rawTitle = String(target.t || target.typeName || '').replace(/^تغذية حساب عبر\s*/i, '').trim();
    const candidateNames = [
      reqEntry?.bankName,
      target.bankName,
      target.net,
      target.network,
      rawTitle
    ].map(norm).filter(Boolean);

    for (const cname of candidateNames) {
      const exact = banks.find(b => norm(b.bankName) === cname);
      if (exact) return exact;
      const partial = banks.find(b => {
        const bNorm = norm(b.bankName);
        return bNorm && (bNorm.includes(cname) || cname.includes(bNorm));
      });
      if (partial) return partial;
    }

    const noteNorm = norm(target.note || target.notes || target.description || '');
    if (noteNorm) {
      const inNote = banks.find(b => {
        const bNorm = norm(b.bankName);
        return bNorm && noteNorm.includes(bNorm);
      });
      if (inNote) return inNote;
    }

    return null;
  }

  async approvePendingDeposit(uid, opId) {
    if (!uid || !opId) throw new Error('بيانات الطلب غير مكتملة.');

    const userUrl = `${this.baseUrl}/users/${uid}?key=${this.apiKey}`;
    const userRes = await this._authFetch(userUrl);
    if (!userRes.ok) throw new Error(`تعذر جلب بيانات العميل (${userRes.status})`);
    const userDoc = await userRes.json();
    const uf = userDoc.fields || {};
    const currentBalance = Number(uf.balance?.doubleValue ?? uf.balance?.integerValue ?? uf.balance?.stringValue ?? 0);

    const historyUrl = `${this.baseUrl}/users/${uid}/transactions/history?key=${this.apiKey}`;
    const hRes = await this._authFetch(historyUrl);
    if (!hRes.ok) throw new Error(`تعذر جلب سجل العمليات (${hRes.status})`);
    const hJson = await hRes.json();
    const rawValues = hJson.fields?.list?.arrayValue?.values || [];
    const list = rawValues.map(v => this._fromFirestoreValue(v)).filter(Boolean);

    const idx = list.findIndex(item => String(item.id || item.transactionId || item.transid || item.operationId) === String(opId));
    if (idx === -1) throw new Error('طلب التغذية غير موجود في السجل.');

    const target = list[idx];
    if (this._normalizeTxStatus(target.s || target.status, target.r || target.readiness) !== 'pending') {
      throw new Error('تمت معالجة هذا الطلب مسبقاً.');
    }

    const amount = Math.abs(Number(target.a !== undefined ? target.a : (target.amount || 0)));
    if (isNaN(amount) || amount <= 0) throw new Error('مبلغ الطلب غير صالح.');

    const newBalance = currentBalance + amount;

    const patchUserRes = await this._authFetch(`${this.baseUrl}/users/${uid}?updateMask.fieldPaths=balance&key=${this.apiKey}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { balance: { doubleValue: newBalance } } })
    });
    if (!patchUserRes.ok) throw new Error(`فشل تحديث رصيد العميل (${patchUserRes.status})`);

    list[idx] = {
      ...target,
      s: 'completed',
      r: 'موافق عليه',
      readiness: 'تمت الموافقة',
      pb: currentBalance,
      nb: newBalance
    };
    const currentNote = String(list[idx].note || list[idx].notes || '').trim();
    if (targetStatus === 'failed' && (!currentNote || /تم تسديد|بنجاح|العملية جاهزة/i.test(currentNote))) {
      list[idx].note = 'تم إلغاء العملية واسترجاع المبلغ';
      list[idx].notes = 'تم إلغاء العملية واسترجاع المبلغ';
      list[idx].r = 'فاشلة';
      list[idx].readiness = 'فاشلة';
    } else if (targetStatus === 'completed' && currentNote && /فشل|إلغاء|قيد الانتظار/i.test(currentNote)) {
      list[idx].note = 'تم تنفيذ العملية بنجاح';
      list[idx].notes = 'تم تنفيذ العملية بنجاح';
      list[idx].r = 'ناجحة';
      list[idx].readiness = 'ناجحة';
    }

    const patchHistRes = await this._authFetch(historyUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          totalCount: { integerValue: String(list.length) },
          lastUpdated: { timestampValue: new Date().toISOString() },
          schema: { stringValue: 'compact_v1' },
          list: this._toFirestoreValue(list)
        }
      })
    });
    if (!patchHistRes.ok) throw new Error(`فشل تحديث حالة الطلب في السجل (${patchHistRes.status})`);

    const reqEntry = await this._syncDepositRequestDoc(uid, opId, 'approved');

    const state = this.engine.getState();
    const cust = (state.customers || []).find(c => String(c.id) === String(uid) || String(c.uid) === String(uid));
    if (cust) {
      cust.balance = newBalance;
      cust.totalDeposits = (Number(cust.totalDeposits) || 0) + amount;
    }

    const liveBanks = await this.fetchBankAccounts();
    const banksList = liveBanks.length > 0 ? liveBanks : (state.accounts.bankAccounts || []);
    const matchedBank = this._matchBankForDeposit(banksList, target, reqEntry);

    if (matchedBank) {
      matchedBank.balance = (Number(matchedBank.balance) || 0) + amount;
      state.accounts.bankAccounts = banksList;
      await this._saveAllBanksToFirestore(banksList);
    } else {
      if (liveBanks.length > 0) state.accounts.bankAccounts = liveBanks;
      state.accounts.cashBalance = (Number(state.accounts.cashBalance) || 0) + amount;
    }

    const debtsTotal = (state.accounts.debts || []).reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
    const banksTotal = (state.accounts.bankAccounts || []).reduce((sum, b) => sum + (Number(b.balance) || 0), 0) + debtsTotal;
    state.accounts.cachedBanksTotal = banksTotal;
    state.accounts.useRemoteSummaryCustomers = false;
    state.accounts.useRemoteSummaryBanks = false;
    state.accounts.useRemoteTotalGeneral = false;
    this.engine.saveState(state);

    try {
      const cached = localStorage.getItem('alqahoum_cached_customers_v2');
      if (cached) {
        const cList = JSON.parse(cached);
        const cIdx = cList.findIndex(c => String(c.id) === String(uid) || String(c.uid) === String(uid));
        if (cIdx !== -1) {
          cList[cIdx].balance = newBalance;
          localStorage.setItem('alqahoum_cached_customers_v2', JSON.stringify(cList));
        }
      }
    } catch (_) {}

    await this.saveFinanceSummary({ banksTotal }).catch(() => null);
    this._syncDirectoryFields(uid, { balance: newBalance }).catch(() => null);

    await this.sendPersonalNotification(uid, {
      title: 'قبول طلب الإيداع',
      body: `تمت الموافقة على طلب التغذية بمبلغ ${amount.toLocaleString()} ريال وإضافته إلى رصيدك. رصيدك الحالي: ${newBalance.toLocaleString()} ريال.`,
      type: 'deposit_approved',
      data: { amount, newBalance, trxId: String(opId) },
      fcmToken: (uf.fcmToken?.stringValue || '').trim()
    });

    this.sendSmsGateway({
      templateKey: 'deposit_approved',
      phone: (uf.phoneNumber?.stringValue || uf.phone?.stringValue || '').trim(),
      vars: {
        amount,
        bank: matchedBank ? matchedBank.bankName : 'البنك',
        balance: newBalance
      }
    }).catch(() => {});

    return {
      success: true,
      amount,
      newBalance,
      bankId: matchedBank ? matchedBank.id : null,
      bankName: matchedBank ? matchedBank.bankName : null,
      bankNewBalance: matchedBank ? matchedBank.balance : null
    };
  }

  async fetchAgentsForDeposit() {
    const byId = new Map();
    const stateCusts = this.engine?.getState?.()?.customers || [];
    for (const c of stateCusts) {
      if (c && (c.agentEnabled === true || c.isAgent === true)) {
        const uid = String(c.uid || c.id || '').trim();
        if (uid) {
          byId.set(uid, {
            uid,
            name: String(c.name || c.fullName || 'وكيل').trim(),
            phone: String(c.phone || c.phoneNumber || '').trim(),
            balance: Number(c.balance || 0)
          });
        }
      }
    }
    try {
      const qUrl = `${this.baseUrl}:runQuery?key=${this.apiKey}`;
      for (const field of ['agentEnabled', 'isAgent']) {
        const res = await this._authFetch(qUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            structuredQuery: {
              from: [{ collectionId: 'users' }],
              where: {
                fieldFilter: {
                  field: { fieldPath: field },
                  op: 'EQUAL',
                  value: { booleanValue: true }
                }
              },
              limit: 200
            }
          })
        });
        if (res.ok) {
          const rows = await res.json();
          for (const row of rows) {
            if (!row.document) continue;
            const uid = row.document.name.split('/').pop();
            const f = row.document.fields || {};
            const name = String(f.displayName?.stringValue || f.fullName?.stringValue || f.name?.stringValue || 'وكيل').trim();
            const phone = String(f.phoneNumber?.stringValue || f.phone?.stringValue || '').trim();
            const balance = Number(f.balance?.doubleValue ?? f.balance?.integerValue ?? f.balance?.stringValue ?? 0);
            byId.set(uid, { uid, name, phone, balance });
          }
        }
      }
    } catch (_) {}
    return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  }

  async approvePendingDepositViaAgent(uid, opId, agentUid, agentName, agentPhone = '') {
    if (!uid || !opId || !agentUid) throw new Error('بيانات الاعتماد غير مكتملة.');
    if (String(uid).trim() === String(agentUid).trim()) {
      throw new Error('ممنوع: لا يمكن للوكيل الموافقة على طلب تغذية من رصيده لنفسه.');
    }

    const [userRes, agentRes, hRes] = await Promise.all([
      this._authFetch(`${this.baseUrl}/users/${uid}?key=${this.apiKey}`),
      this._authFetch(`${this.baseUrl}/users/${agentUid}?key=${this.apiKey}`),
      this._authFetch(`${this.baseUrl}/users/${uid}/transactions/history?key=${this.apiKey}`)
    ]);

    if (!userRes.ok) throw new Error(`تعذر جلب بيانات العميل (${userRes.status})`);
    if (!agentRes.ok) throw new Error(`تعذر جلب بيانات الوكيل (${agentRes.status})`);
    if (!hRes.ok) throw new Error(`تعذر جلب سجل العمليات (${hRes.status})`);

    const uf = (await userRes.json()).fields || {};
    const af = (await agentRes.json()).fields || {};
    const hJson = await hRes.json();

    const currentBalance = Number(uf.balance?.doubleValue ?? uf.balance?.integerValue ?? uf.balance?.stringValue ?? 0);
    const customerName = String(uf.displayName?.stringValue || uf.fullName?.stringValue || uf.name?.stringValue || 'عميل').trim();
    const customerPhone = String(uf.phoneNumber?.stringValue || uf.phone?.stringValue || '').trim();
    const agentPrevBalance = Number(af.balance?.doubleValue ?? af.balance?.integerValue ?? af.balance?.stringValue ?? 0);

    const rawValues = hJson.fields?.list?.arrayValue?.values || [];
    const list = rawValues.map(v => this._fromFirestoreValue(v)).filter(Boolean);
    const idx = list.findIndex(item => String(item.id || item.transactionId || item.transid || item.operationId) === String(opId));
    if (idx === -1) throw new Error('طلب التغذية غير موجود في السجل.');

    const target = list[idx];
    if (this._normalizeTxStatus(target.s || target.status, target.r || target.readiness) !== 'pending') {
      throw new Error('تمت معالجة هذا الطلب مسبقاً.');
    }

    const amount = Math.abs(Number(target.a !== undefined ? target.a : (target.amount || 0)));
    if (isNaN(amount) || amount <= 0) throw new Error('مبلغ الطلب غير صالح.');
    if (agentPrevBalance < amount) {
      throw new Error(`رصيد الوكيل (${agentName}) غير كافٍ. المتاح: ${agentPrevBalance.toLocaleString()} ريال`);
    }

    const newCustomerBalance = currentBalance + amount;
    const newAgentBalance = agentPrevBalance - amount;
    const nowIso = new Date().toISOString();

    const [patchUserRes, patchAgentRes] = await Promise.all([
      this._authFetch(`${this.baseUrl}/users/${uid}?updateMask.fieldPaths=balance&key=${this.apiKey}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { balance: { doubleValue: newCustomerBalance } } })
      }),
      this._authFetch(`${this.baseUrl}/users/${agentUid}?updateMask.fieldPaths=balance&key=${this.apiKey}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { balance: { doubleValue: newAgentBalance } } })
      })
    ]);
    if (!patchUserRes.ok) throw new Error(`فشل تحديث رصيد العميل (${patchUserRes.status})`);
    if (!patchAgentRes.ok) throw new Error(`فشل خصم الرصيد من الوكيل (${patchAgentRes.status})`);

    list[idx] = {
      ...target,
      t: `تحويل من وكيل (${agentName})`,
      s: 'completed',
      r: 'موافق عليه',
      readiness: 'تمت الموافقة',
      net: 'تحويل لمشترك',
      cat: 'تحويل لمشترك',
      type: 'transfer',
      pb: currentBalance,
      nb: newCustomerBalance,
      d: nowIso,
      note: `تمت تغذية الحساب عبر الوكيل ${agentName} بمبلغ ${amount} ريال`,
      notes: `تمت تغذية الحساب عبر الوكيل ${agentName} بمبلغ ${amount} ريال`
    };

    const patchCustHistRes = await this._authFetch(`${this.baseUrl}/users/${uid}/transactions/history?key=${this.apiKey}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          totalCount: { integerValue: String(list.length) },
          lastUpdated: { timestampValue: nowIso },
          schema: { stringValue: 'compact_v1' },
          list: this._toFirestoreValue(list)
        }
      })
    });
    if (!patchCustHistRes.ok) throw new Error(`فشل تحديث سجل العميل (${patchCustHistRes.status})`);

    try {
      const agHistUrl = `${this.baseUrl}/users/${agentUid}/transactions/history?key=${this.apiKey}`;
      const agHRes = await this._authFetch(agHistUrl);
      let agList = [];
      if (agHRes.ok) {
        const agHJson = await agHRes.json();
        const agRaw = agHJson.fields?.list?.arrayValue?.values || [];
        agList = agRaw.map(v => this._fromFirestoreValue(v)).filter(Boolean);
      }
      agList.unshift({
        id: `${opId}_ag`,
        t: `تحويل لمشترك (${customerName})`,
        a: amount,
        d: nowIso,
        s: 'completed',
        r: 'جاهز',
        readiness: 'جاهز',
        dir: 'debit',
        net: 'تحويل لمشترك',
        cat: 'تحويل لمشترك',
        type: 'transfer',
        pb: agentPrevBalance,
        nb: newAgentBalance,
        ...(customerPhone ? { ph: customerPhone } : {}),
        note: `تحويل لمشترك إلى ${customerName} بمبلغ ${amount} ريال`,
        notes: `تحويل لمشترك إلى ${customerName} بمبلغ ${amount} ريال`
      });
      await this._authFetch(agHistUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            totalCount: { integerValue: String(agList.length) },
            lastUpdated: { timestampValue: nowIso },
            schema: { stringValue: 'compact_v1' },
            list: this._toFirestoreValue(agList)
          }
        })
      });
    } catch (_) {}

    await this._syncDepositRequestDoc(uid, opId, 'approved');
    this._syncDirectoryFields(uid, { balance: newCustomerBalance }).catch(() => null);
    this._syncDirectoryFields(agentUid, { balance: newAgentBalance }).catch(() => null);

    await Promise.all([
      this.sendPersonalNotification(uid, {
        title: 'تمت تغذية حسابك عبر الوكيل',
        body: `تم إضافة مبلغ ${amount.toLocaleString()} ريال إلى رصيدك عبر الوكيل ${agentName}.`,
        type: 'transfer_received',
        data: { amount, opId },
        fcmToken: (uf.fcmToken?.stringValue || '').trim()
      }),
      this.sendPersonalNotification(agentUid, {
        title: 'تحويل لمشترك',
        body: `تم خصم مبلغ ${amount.toLocaleString()} ريال وتحويله إلى حساب المشترك ${customerName} بنجاح.`,
        type: 'transfer_sent',
        data: { amount, opId },
        fcmToken: (af.fcmToken?.stringValue || '').trim()
      })
    ]);

    return { newBalance: newCustomerBalance, amount, agentName };
  }

  async rejectPendingDeposit(uid, opId, reason = 'تم إلغاء الطلب من الإدارة') {
    if (!uid || !opId) throw new Error('بيانات الطلب غير مكتملة.');

    const historyUrl = `${this.baseUrl}/users/${uid}/transactions/history?key=${this.apiKey}`;
    const hRes = await this._authFetch(historyUrl);
    if (!hRes.ok) throw new Error(`تعذر جلب سجل العمليات (${hRes.status})`);
    const hJson = await hRes.json();
    const rawValues = hJson.fields?.list?.arrayValue?.values || [];
    const list = rawValues.map(v => this._fromFirestoreValue(v)).filter(Boolean);

    const idx = list.findIndex(item => String(item.id || item.transactionId || item.transid || item.operationId) === String(opId));
    if (idx === -1) throw new Error('طلب التغذية غير موجود في السجل.');

    const target = list[idx];
    if (this._normalizeTxStatus(target.s || target.status, target.r || target.readiness) !== 'pending') {
      throw new Error('تمت معالجة هذا الطلب مسبقاً.');
    }

    const amount = Math.abs(Number(target.a !== undefined ? target.a : (target.amount || 0)));

    list[idx] = {
      ...target,
      s: 'cancelled',
      r: 'ملغي',
      readiness: 'ملغي'
    };

    const currentNote = String(list[idx].note || list[idx].notes || '').trim();
    if (targetStatus === 'failed' && (!currentNote || /تم تسديد|بنجاح|العملية جاهزة/i.test(currentNote))) {
      list[idx].note = 'تم إلغاء العملية واسترجاع المبلغ';
      list[idx].notes = 'تم إلغاء العملية واسترجاع المبلغ';
      list[idx].r = 'فاشلة';
      list[idx].readiness = 'فاشلة';
    } else if (targetStatus === 'completed' && currentNote && /فشل|إلغاء|قيد الانتظار/i.test(currentNote)) {
      list[idx].note = 'تم تنفيذ العملية بنجاح';
      list[idx].notes = 'تم تنفيذ العملية بنجاح';
      list[idx].r = 'ناجحة';
      list[idx].readiness = 'ناجحة';
    }

    const patchHistRes = await this._authFetch(historyUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          totalCount: { integerValue: String(list.length) },
          lastUpdated: { timestampValue: new Date().toISOString() },
          schema: { stringValue: 'compact_v1' },
          list: this._toFirestoreValue(list)
        }
      })
    });
    if (!patchHistRes.ok) throw new Error(`فشل تحديث حالة الطلب (${patchHistRes.status})`);

    await this._syncDepositRequestDoc(uid, opId, 'rejected');
    await this.rejectCustomerDeposit(uid, { amount, reason });

    return { success: true, amount };
  }

  async updateCustomerTransactionStatus(uid, opId, targetStatus) {
    if (!uid || !opId) throw new Error('بيانات العملية غير مكتملة.');
    if (targetStatus !== 'completed' && targetStatus !== 'failed') {
      throw new Error('الحالة المستهدفة غير صالحة.');
    }

    const userUrl = `${this.baseUrl}/users/${uid}?key=${this.apiKey}`;
    const historyUrl = `${this.baseUrl}/users/${uid}/transactions/history?key=${this.apiKey}`;

    const [uRes, hRes] = await Promise.all([this._authFetch(userUrl), this._authFetch(historyUrl)]);
    if (!uRes.ok) throw new Error(`تعذر جلب بيانات العميل (${uRes.status})`);
    if (!hRes.ok) throw new Error(`تعذر جلب سجل العمليات (${hRes.status})`);

    const [uJson, hJson] = await Promise.all([uRes.json(), hRes.json()]);
    const uf = uJson.fields || {};
    const fcmToken = uf.fcmToken?.stringValue || '';
    const currentBalance = Number(
      uf.balance?.doubleValue ?? uf.balance?.integerValue ?? uf.balance?.stringValue ?? 0
    );

    const rawValues = hJson.fields?.list?.arrayValue?.values || [];
    const list = rawValues.map(v => this._fromFirestoreValue(v)).filter(Boolean);
    const opStr = String(opId).trim();
    const idx = list.findIndex(item =>
      [item.id, item.transactionId, item.trxId, item.transid, item.operationId]
        .some(v => v !== undefined && v !== null && String(v).trim() === opStr)
    );
    if (idx === -1) throw new Error('العملية غير موجودة في سجل العميل.');

    const target = list[idx];
    const oldStatus = this._normalizeTxStatus(target.s || target.status, target.r || target.readiness);
    const readinessLabel = targetStatus === 'completed' ? 'جاهز' : 'غير جاهز';
    const matchIdSet = new Set(
      [opId, target.id, target.transactionId, target.trxId, target.transid, target.operationId, target.rcpt]
        .map(v => String(v || '').trim())
        .filter(Boolean)
    );
    const syncRecentAndPending = async (nbVal = null) => {
      try {
        const recUrl = `${this.baseUrl}/Lineage/recent_transactions?key=${this.apiKey}`;
        const recRes = await this._authFetch(recUrl);
        if (recRes.ok) {
          const recDoc = await recRes.json();
          const recList = this._fromFirestoreValue(recDoc.fields?.list);
          if (Array.isArray(recList)) {
            let recChanged = false;
            const updatedRecList = recList.map(item => {
              if (!item || typeof item !== 'object') return item;
              const matches = [item.id, item.transactionId, item.trxId, item.transid, item.operationId, item.rcpt]
                .some(v => matchIdSet.has(String(v || '').trim()));
              if (!matches) return item;
              recChanged = true;
              return {
                ...item,
                s: targetStatus,
                status: targetStatus,
                r: readinessLabel,
                readiness: readinessLabel,
                ...(nbVal !== null ? { nb: nbVal, newBalance: nbVal } : {})
              };
            });
            if (recChanged) {
              await this._authFetch(recUrl, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  fields: {
                    list: this._toFirestoreValue(updatedRecList),
                    updatedAt: { stringValue: new Date().toISOString() }
                  }
                })
              }).catch(() => {});
            }
          }
        }
      } catch (_) {}
      try {
        const pendUrl = `${this.baseUrl}/Lineage/pending_transactions?key=${this.apiKey}`;
        const pendRes = await this._authFetch(pendUrl);
        if (pendRes.ok) {
          const pendDoc = await pendRes.json();
          const pendList = this._fromFirestoreValue(pendDoc.fields?.list);
          if (Array.isArray(pendList)) {
            const filteredPend = pendList.filter(item => {
              if (!item || typeof item !== 'object') return false;
              return ![item.id, item.transactionId, item.trxId, item.transid, item.operationId, item.rcpt]
                .some(v => matchIdSet.has(String(v || '').trim()));
            });
            if (filteredPend.length !== pendList.length) {
              await this._authFetch(pendUrl, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  fields: {
                    list: this._toFirestoreValue(filteredPend),
                    updatedAt: { stringValue: new Date().toISOString() }
                  }
                })
              }).catch(() => {});
            }
          }
        }
      } catch (_) {}
    };
    if (oldStatus === targetStatus) {
      await syncRecentAndPending(null);
      return { oldStatus, newStatus: targetStatus, amount: 0, balanceDelta: 0, newBalance: currentBalance };
    }

    const amount = Math.abs(Number(target.a !== undefined ? target.a : (target.amount || 0)));
    const prevBal = Number(target.pb !== undefined ? target.pb : (target.previousBalance || 0));
    const newBal = Number(target.nb !== undefined ? target.nb : (target.newBalance || 0));
    const typeName = this._normalizeOpTypeName(target.t || target.transactionType || target.operationType || '');
    const category = String(target.cat || target.category || '');
    const isCredit = target.type === 'deposit' || category === 'إيداع' || (newBal > prevBal) || typeName.includes('شحن') || typeName.includes('إيداع') || typeName.includes('تغذية');

    let balanceDelta = 0;
    if (isCredit) {
      if (oldStatus === 'completed' && targetStatus === 'failed') {
        balanceDelta = -amount;
      } else if (oldStatus !== 'completed' && targetStatus === 'completed') {
        balanceDelta = amount;
      }
    } else {
      if ((oldStatus === 'completed' || oldStatus === 'pending') && targetStatus === 'failed') {
        balanceDelta = amount;
      } else if ((oldStatus === 'failed' || oldStatus === 'cancelled') && targetStatus === 'completed') {
        balanceDelta = -amount;
      } else if (oldStatus === 'pending' && targetStatus === 'completed') {
        balanceDelta = 0;
      }
    }

    const updatedBalance = Number((currentBalance + balanceDelta).toFixed(2));

    list[idx] = {
      ...target,
      s: targetStatus,
      status: targetStatus,
      r: readinessLabel,
      readiness: readinessLabel,
      ...(balanceDelta !== 0 ? { nb: updatedBalance, newBalance: updatedBalance } : {})
    };

    if (balanceDelta !== 0) {
      const patchUserRes = await this._authFetch(`${this.baseUrl}/users/${uid}?updateMask.fieldPaths=balance&key=${this.apiKey}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            balance: { doubleValue: updatedBalance }
          }
        })
      });
      if (!patchUserRes.ok) throw new Error(`فشل تحديث رصيد العميل (${patchUserRes.status})`);
      const stCust = (this.engine?.getState?.()?.customers || []).find(c => String(c.uid || c.id) === String(uid));
      if (stCust) stCust.balance = updatedBalance;
      const uidPath = encodeURIComponent(`items.\`${uid}\``);
      this._authFetch(`${this.baseUrl}/Lineage/customers_directory?updateMask.fieldPaths=${uidPath}.balance&updateMask.fieldPaths=${uidPath}.updatedAt&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            items: { mapValue: { fields: { [uid]: { mapValue: { fields: { balance: this._toFirestoreValue(updatedBalance), updatedAt: { stringValue: new Date().toISOString() } } } } } } },
            updatedAt: { stringValue: new Date().toISOString() }
          }
        })
      }).catch(() => {});
    }

    const currentNote = String(list[idx].note || list[idx].notes || '').trim();
    if (targetStatus === 'failed' && (!currentNote || /تم تسديد|بنجاح|العملية جاهزة/i.test(currentNote))) {
      list[idx].note = 'تم إلغاء العملية واسترجاع المبلغ';
      list[idx].notes = 'تم إلغاء العملية واسترجاع المبلغ';
      list[idx].r = 'فاشلة';
      list[idx].readiness = 'فاشلة';
    } else if (targetStatus === 'completed' && currentNote && /فشل|إلغاء|قيد الانتظار/i.test(currentNote)) {
      list[idx].note = 'تم تنفيذ العملية بنجاح';
      list[idx].notes = 'تم تنفيذ العملية بنجاح';
      list[idx].r = 'ناجحة';
      list[idx].readiness = 'ناجحة';
    }

    const patchHistRes = await this._authFetch(historyUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          totalCount: { integerValue: String(list.length) },
          lastUpdated: { timestampValue: new Date().toISOString() },
          schema: { stringValue: 'compact_v1' },
          list: this._toFirestoreValue(list)
        }
      })
    });
    if (!patchHistRes.ok) throw new Error(`فشل تحديث حالة العملية (${patchHistRes.status})`);

    await syncRecentAndPending(balanceDelta !== 0 ? updatedBalance : null);
    try {
    } catch (_) {}

    if (targetStatus === 'completed') {
      await fetch('/api/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-session': window.authManager?.getSessionToken?.() || ''
        },
        body: JSON.stringify({
          action: 'admin_record_commission',
          uid,
          tx: list[idx]
        })
      }).catch(() => {});
    }

    try {
      const st = this.engine?.getState?.();
      if (st && Array.isArray(st.customers)) {
        const c = st.customers.find(x => String(x.uid || x.id) === String(uid));
        if (c) {
          c.balance = updatedBalance;
          this.engine.saveState(st);
        }
      }
    } catch (_) {}

    try {
      const serviceLabel = target.net || target.network || target.networkName || target.op || target.serviceName || typeName || 'العملية';
      const statusArabic = targetStatus === 'completed' ? 'ناجحة (جاهز)' : 'فاشلة';
      let balanceNote = '';
      if (balanceDelta > 0) {
        balanceNote = ` وتم إرجاع مبلغ ${amount.toLocaleString()} ريال إلى رصيدك`;
      } else if (balanceDelta < 0) {
        balanceNote = ` وتم خصم مبلغ ${amount.toLocaleString()} ريال من رصيدك`;
      }
      await this.sendPersonalNotification(uid, {
        title: `تحديث حالة عملية (${serviceLabel})`,
        body: `تم تحديث حالة العملية رقم ${opId} بمبلغ ${amount.toLocaleString()} ريال إلى ${statusArabic}${balanceNote}. رصيدك الحالي: ${updatedBalance.toLocaleString()} ريال.`,
        type: 'operation_status',
        fcmToken
      });
    } catch (_) {}

    return {
      oldStatus,
      newStatus: targetStatus,
      amount,
      balanceDelta,
      newBalance: updatedBalance
    };
  }

  async fetchSmsTemplates() {
    const url = `${this.baseUrl}/app_config/sms_templates?key=${this.apiKey}`;
    try {
      const res = await this._authFetch(url);
      if (res.ok) {
        const doc = await res.json();
        const parsed = this._fromFirestoreValue(doc.fields?.templates);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (_) {}
    return null;
  }

  async saveSmsTemplates(templates) {
    const url = `${this.baseUrl}/app_config/sms_templates?key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          templates: this._toFirestoreValue(templates),
          updatedAt: { timestampValue: new Date().toISOString() }
        }
      })
    });
    if (!res.ok) {
      throw new Error(`فشل حفظ قوالب الرسائل (${res.status})`);
    }
    try {
      await this._authFetch('https://star2-admin.vercel.app/api/sms-gateway', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-session': window.authManager?.getSessionToken?.() || ''
        },
        body: JSON.stringify({ action: 'refresh_cache' })
      });
    } catch (_) {}
    return true;
  }

  async fetchTelecomCatalog() {
    const url = `${this.baseUrl}/Lineage/app_config?key=${this.apiKey}`;
    try {
      const res = await this._authFetch(url);
      if (!res.ok) return {};
      const doc = await res.json();
      const parsed = this._fromFirestoreValue(doc.fields?.telecom_catalog);
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  async saveTelecomCatalog(catalog) {
    const url = `${this.baseUrl}/Lineage/app_config?updateMask.fieldPaths=telecom_catalog&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          telecom_catalog: this._toFirestoreValue(catalog || {})
        }
      })
    });
    if (!res.ok) {
      throw new Error(`فشل حفظ الباقات والأيقونات (${res.status})`);
    }
    return true;
  }

  async getCustomerSkipDeviceVerification(uid) {
    if (!uid) return false;
    const url = `${this.baseUrl}/users/${encodeURIComponent(uid)}?key=${this.apiKey}`;
    try {
      const res = await this._authFetch(url);
      if (!res.ok) return false;
      const doc = await res.json();
      return Boolean(this._fromFirestoreValue(doc.fields?.skipDeviceVerification));
    } catch (_) {
      return false;
    }
  }

  async setCustomerSkipDeviceVerification(uid, skip) {
    if (!uid) throw new Error('معرّف العميل مطلوب');
    const url = `${this.baseUrl}/users/${encodeURIComponent(uid)}?updateMask.fieldPaths=skipDeviceVerification&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          skipDeviceVerification: this._toFirestoreValue(Boolean(skip))
        }
      })
    });
    if (!res.ok) {
      throw new Error(`تعذر تحديث إعداد تأكيد الأجهزة (${res.status})`);
    }
    return Boolean(skip);
  }

  async fetchCustomerDevices(uid) {
    if (!uid) return [];
    const url = `${this.baseUrl}/users/${encodeURIComponent(uid)}/user_devices/${encodeURIComponent(uid)}?key=${this.apiKey}`;
    try {
      const res = await this._authFetch(url);
      if (res.status === 404) return [];
      if (!res.ok) return [];
      const doc = await res.json();
      const list = this._fromFirestoreValue(doc.fields?.devices);
      return Array.isArray(list) ? list.filter(Boolean) : [];
    } catch (_) {
      return [];
    }
  }

  async approveOrAddCustomerDevice(uid, { deviceId, status = 'approved', model = 'جهاز معتمد من الإدارة', os = 'Android' }) {
    const cleanId = String(deviceId || '').trim();
    if (!uid || !cleanId) throw new Error('رقم الجهاز مطلوب');

    const devices = await this.fetchCustomerDevices(uid);
    const idx = devices.findIndex(d => String(d.deviceId || '').trim() === cleanId);
    const nowMs = Date.now();

    if (idx !== -1) {
      devices[idx] = {
        ...devices[idx],
        status,
        verifiedVia: status === 'approved' ? 'admin_panel' : (devices[idx].verifiedVia || ''),
        lastActive: nowMs
      };
    } else {
      devices.unshift({
        deviceId: cleanId,
        hardwareId: '',
        model,
        os,
        isPrimary: devices.length === 0,
        status,
        verifiedVia: 'admin_panel',
        lastActive: nowMs,
        requestedAt: this._yemenIso()
      });
    }

    const url = `${this.baseUrl}/users/${encodeURIComponent(uid)}/user_devices/${encodeURIComponent(uid)}?updateMask.fieldPaths=devices&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          devices: this._toFirestoreValue(devices),
          updatedAt: { timestampValue: new Date().toISOString() }
        }
      })
    });
    if (!res.ok) {
      throw new Error(`تعذر تحديث أجهزة العميل (${res.status})`);
    }
    if (status === 'approved') {
      try {
        const userUrl = `${this.baseUrl}/users/${encodeURIComponent(uid)}?updateMask.fieldPaths=mustVerifyAccount&key=${this.apiKey}`;
        await this._authFetch(userUrl, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: { mustVerifyAccount: { booleanValue: false } } })
        });
      } catch (_) {}
      const tpl = await this._resolvePanelNotification(
        'device_approved_admin',
        { deviceId: cleanId },
        {
          title: 'تم اعتماد جهازك بنجاح',
          body: 'تهانينا! تمت الموافقة على جهازك من قبل الإدارة، يمكنك الآن استخدام حسابك بكل أمان.'
        }
      );
      if (tpl.enabled) {
        await this.sendPersonalNotification(uid, {
          title: tpl.title,
          body: tpl.body,
          type: 'device_approved',
          data: { deviceId: cleanId, approvedBy: 'admin' }
        });
      }
    }
    return devices;
  }

  async removeCustomerDevice(uid, deviceId) {
    const cleanId = String(deviceId || '').trim();
    if (!uid || !cleanId) return [];
    const devices = await this.fetchCustomerDevices(uid);
    const filtered = devices.filter(d => String(d.deviceId || '').trim() !== cleanId);
    const url = `${this.baseUrl}/users/${encodeURIComponent(uid)}/user_devices/${encodeURIComponent(uid)}?updateMask.fieldPaths=devices&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          devices: this._toFirestoreValue(filtered),
          updatedAt: { timestampValue: new Date().toISOString() }
        }
      })
    });
    if (!res.ok) {
      throw new Error(`تعذر حذف الجهاز (${res.status})`);
    }
    return filtered;
  }

  async assignCustomerToAgent(customerUid, agentUid, agentName = '') {
    if (!customerUid) throw new Error('معرف العميل مطلوب');
    const cleanAgentUid = String(agentUid || '').trim();
    const cleanAgentName = cleanAgentUid ? String(agentName || '').trim() : '';
    const url = `${this.baseUrl}/users/${encodeURIComponent(customerUid)}?updateMask.fieldPaths=parentAgentId&updateMask.fieldPaths=agentUid&updateMask.fieldPaths=agentName&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          parentAgentId: { stringValue: cleanAgentUid },
          agentUid: { stringValue: cleanAgentUid },
          agentName: { stringValue: cleanAgentName }
        }
      })
    });
    if (!res.ok) {
      throw new Error(`تعذر ربط العميل بالوكيل (${res.status})`);
    }
    await this._syncDirectoryFields(customerUid, {
      parentAgentId: String(agentUid || '').trim(),
      agentName: String(agentName || '').trim()
    });
    return true;
  }

  async createCustomerUnderAgent({ fullName, phoneNumber, password, governorate = '', district = '', agentUid, agentName = '' }) {
    const cleanName = String(fullName || '').trim();
    const cleanPhone = String(phoneNumber || '').trim();
    const cleanPass = String(password || '').trim();
    const cleanAgentUid = String(agentUid || '').trim();
    if (!cleanName || !cleanPhone || cleanPass.length < 6 || !cleanAgentUid) {
      throw new Error('يرجى إدخال الاسم ورقم الجوال وكلمة المرور (6 أحرف على الأقل) واختيار الوكيل');
    }

    const email = `${cleanPhone}@star-tele.com`;
    const signUpRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${this.apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: cleanPass,
        displayName: cleanName,
        returnSecureToken: false
      })
    });
    const signUpJson = await signUpRes.json().catch(() => ({}));
    if (!signUpRes.ok || !signUpJson.localId) {
      const msg = String(signUpJson?.error?.message || '');
      if (msg.includes('EMAIL_EXISTS')) {
        throw new Error('رقم الجوال مسجل مسبقاً، يمكنك ربطه مباشرة من قائمة العملاء الحاليين');
      }
      throw new Error(`تعذر إنشاء حساب العميل: ${msg || signUpRes.status}`);
    }

    const newUid = String(signUpJson.localId);
    const accountNumber = `16${Math.floor(1000000 + Math.random() * 9000000)}`;
    const nowIso = new Date().toISOString();

    const userUrl = `${this.baseUrl}/users/${encodeURIComponent(newUid)}?key=${this.apiKey}`;
    const patchRes = await this._authFetch(userUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          uid: { stringValue: newUid },
          accountNumber: { stringValue: accountNumber },
          clientNumber: { stringValue: accountNumber },
          name: { stringValue: cleanName },
          fullName: { stringValue: cleanName },
          email: { stringValue: email },
          phoneNumber: { stringValue: cleanPhone },
          governorate: { stringValue: String(governorate || '').trim() },
          district: { stringValue: String(district || '').trim() },
          city: { stringValue: String(district || governorate || '').trim() },
          accountType: { stringValue: 'user' },
          balance: { doubleValue: 0 },
          parentAgentId: { stringValue: cleanAgentUid },
          agentUid: { stringValue: cleanAgentUid },
          agentName: { stringValue: String(agentName || '').trim() },
          mustVerifyAccount: { booleanValue: true },
          isDisabled: { booleanValue: false },
          createdAt: { timestampValue: nowIso }
        }
      })
    });
    if (!patchRes.ok) {
      throw new Error(`تم إنشاء الحساب لكن تعذر حفظ بياناته (${patchRes.status})`);
    }
    return {
      id: newUid,
      uid: newUid,
      name: cleanName,
      fullName: cleanName,
      phone: cleanPhone,
      accountNumber,
      balance: 0,
      parentAgentId: cleanAgentUid,
      agentEnabled: false,
      status: 'active',
      isSuspended: false,
      createdAt: nowIso
    };
  }

  async sendSmsGateway({ templateKey, phone, vars = {}, customMessage = '' }) {
    if (!phone || String(phone).trim().length < 8) return false;
    try {
      const res = await this._authFetch('https://star2-admin.vercel.app/api/sms-gateway', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-session': window.authManager?.getSessionToken?.() || ''
        },
        body: JSON.stringify({ templateKey, phone, vars, customMessage })
      });
      return res.ok;
    } catch (_) {
      return false;
    }
  }

  // =========================================================
  // إدارة مالكين الشبكات وطلبات السحب (لوحة التحكم)
  // =========================================================

  async fetchAllLocalNetworks(forceRefresh = false) {
    if (!forceRefresh) {
      try {
        const dirUrl = `${this.baseUrl}/Lineage/networks_directory?key=${this.apiKey}`;
        const dirRes = await this._authFetch(dirUrl);
        if (dirRes.ok) {
          const dirDoc = await dirRes.json();
          const dirList = this._fromFirestoreValue(dirDoc.fields?.list);
          if (Array.isArray(dirList)) {
            return dirList;
          }
        }
      } catch (_) {}
    }

    const queryUrl = `${this.baseUrl}:runQuery?key=${this.apiKey}`;
    const res = await this._authFetch(queryUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'local_networks', allDescendants: true }]
        }
      })
    });
    if (!res.ok) {
      throw new Error(`تعذر جلب الشبكات (${res.status})`);
    }
    const rows = await res.json();
    const list = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const doc = row?.document;
      if (!doc || !doc.fields) continue;
      const parts = String(doc.name || '').split('/');
      const docPath = String(doc.name || '').split('/documents/')[1] || '';
      const netIdx = parts.lastIndexOf('local_networks');
      const networkId = netIdx >= 0 ? parts[netIdx + 1] : '';
      const usersIdx = parts.indexOf('users');
      const f = doc.fields;
      const ownerUid =
        String(this._fromFirestoreValue(f.ownerUid) || '').trim() ||
        (usersIdx >= 0 ? parts[usersIdx + 1] : '') ||
        networkId;
      const categories = this._fromFirestoreValue(f.categories);
      const coverageAreas = this._fromFirestoreValue(f.coverageAreas || f.locations);
      list.push({
        docPath,
        networkId,
        ownerUid,
        name: String(this._fromFirestoreValue(f.networkName) || this._fromFirestoreValue(f.name) || 'شبكة محلية').trim(),
        location: String(this._fromFirestoreValue(f.location) || this._fromFirestoreValue(f.neighborhood) || '').trim(),
        governorate: String(this._fromFirestoreValue(f.governorate) || '').trim(),
        city: String(this._fromFirestoreValue(f.city) || '').trim(),
        ownerName: String(this._fromFirestoreValue(f.ownerName) || '').trim(),
        status: String(this._fromFirestoreValue(f.status) || 'pending').trim().toLowerCase(),
        isSalesPaused: Boolean(this._fromFirestoreValue(f.isSalesPaused)),
        rejectReason: String(this._fromFirestoreValue(f.rejectReason) || '').trim(),
        categories: Array.isArray(categories) ? categories : [],
        coverageAreas: Array.isArray(coverageAreas) ? coverageAreas : [],
        createdAt: this._fromFirestoreValue(f.createdAt) || '',
        updatedAt: this._fromFirestoreValue(f.updatedAt) || ''
      });
    }
    try {
      const dirUrl = `${this.baseUrl}/Lineage/networks_directory?key=${this.apiKey}`;
      await this._authFetch(dirUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            list: this._toFirestoreValue(list),
            updatedAt: { stringValue: new Date().toISOString() }
          }
        })
      });
    } catch (_) {}
    return list;
  }

  async fetchNetworkCards(ownerUid, networkId) {
    const netId = String(networkId || ownerUid || '').trim();
    const url = `${this.baseUrl}/users/${encodeURIComponent(ownerUid)}/local_networks/${encodeURIComponent(netId)}/cards_data/cards?key=${this.apiKey}`;
    const res = await this._authFetch(url);
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`تعذر جلب كروت الشبكة (${res.status})`);
    const doc = await res.json();
    const raw = this._fromFirestoreValue(doc.fields?.cards);
    return Array.isArray(raw) ? raw : [];
  }

  async fetchAllNetworkWithdrawals() {
    const url = `${this.baseUrl}/network_withdrawals?pageSize=200&key=${this.apiKey}`;
    const res = await this._authFetch(url);
    if (!res.ok) throw new Error(`تعذر جلب طلبات السحب (${res.status})`);
    const data = await res.json();
    const docs = Array.isArray(data.documents) ? data.documents : [];
    const items = [];
    for (const doc of docs) {
      const parts = String(doc.name || '').split('/');
      const ownerUid = parts[parts.length - 1] || '';
      const rawList = this._fromFirestoreValue(doc.fields?.list);
      if (!Array.isArray(rawList)) continue;
      for (const entry of rawList) {
        if (!entry || typeof entry !== 'object') continue;
        const rawStatus = String(entry.status || entry.s || 'pending').toLowerCase().trim();
        const readiness = String(entry.readiness || entry.r || '').trim();
        let normStatus = 'pending';
        if (rawStatus === 'approved' || rawStatus === 'completed' || rawStatus === 'موافق' || readiness === 'جاهز') {
          normStatus = 'approved';
        } else if (rawStatus === 'failed' || rawStatus === 'rejected' || rawStatus === 'فاشلة' || readiness === 'غير جاهز') {
          normStatus = 'failed';
        }
        items.push({
          ...entry,
          ownerUid,
          operationId: String(entry.id || entry.operationId || ''),
          amount: Number(entry.amount ?? entry.a ?? 0) || 0,
          status: normStatus,
          readiness: readiness || (normStatus === 'approved' ? 'جاهز' : normStatus === 'failed' ? 'غير جاهز' : 'قيد الانتظار'),
          reason: String(entry.reason || entry.rejectReason || '').trim(),
          createdAt: entry.d || entry.date || entry.createdAt || entry.updatedAt || ''
        });
      }
    }
    return items;
  }

  async bumpNetworksVersion() {
    try {
      await this.fetchAllLocalNetworks(true).catch(() => {});
      const url = `${this.baseUrl}/Lineage/app_config?updateMask.fieldPaths=networks_version&key=${this.apiKey}`;
      await this._authFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            networks_version: { integerValue: String(Date.now()) }
          }
        })
      });
    } catch (_) {}
  }

  async approveLocalNetwork({ ownerUid, networkId, docPath = '', networkName, fcmToken = '' }) {
    const netId = String(networkId || ownerUid).trim();
    const targetPath = docPath || `users/${encodeURIComponent(ownerUid)}/local_networks/${encodeURIComponent(netId)}`;
    const url = `${this.baseUrl}/${targetPath}?updateMask.fieldPaths=status&updateMask.fieldPaths=approvedAt&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          status: { stringValue: 'approved' },
          approvedAt: { timestampValue: new Date().toISOString() }
        }
      })
    });
    if (!res.ok) throw new Error(`تعذر اعتماد الشبكة (${res.status})`);
    await this.bumpNetworksVersion();
    const netAppTpl = await this._resolvePanelNotification(
      'network_approved',
      { networkName },
      {
        title: 'تم اعتماد وتفعيل شبكتك',
        body: `تمت مراجعة واعتماد شبكتك (${networkName}) بنجاح، وأصبحت الآن ظاهرة ومتاحة لجميع العملاء في منطقتك.`
      }
    );
    if (netAppTpl.enabled) {
      await this.sendPersonalNotification(ownerUid, {
        title: netAppTpl.title,
        body: netAppTpl.body,
        type: 'network',
        data: { networkName, networkId: netId },
        fcmToken
      }).catch(() => {});
    }
  }

  async rejectLocalNetwork({ ownerUid, networkId, docPath = '', networkName, reason, fcmToken = '' }) {
    const netId = String(networkId || ownerUid).trim();
    const cleanReason = String(reason || '').trim();
    const targetPath = docPath || `users/${encodeURIComponent(ownerUid)}/local_networks/${encodeURIComponent(netId)}`;
    const url = `${this.baseUrl}/${targetPath}?updateMask.fieldPaths=status&updateMask.fieldPaths=rejectReason&updateMask.fieldPaths=rejectedAt&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          status: { stringValue: 'rejected' },
          rejectReason: { stringValue: cleanReason },
          rejectedAt: { timestampValue: new Date().toISOString() }
        }
      })
    });
    if (!res.ok) throw new Error(`تعذر رفض الشبكة (${res.status})`);
    await this.bumpNetworksVersion();
    const netRejTpl = await this._resolvePanelNotification(
      'network_rejected',
      { networkName, reason: cleanReason },
      {
        title: 'إشعار بخصوص طلب إضافة شبكة',
        body: `نعتذر، لم تتم الموافقة على طلب شبكتك (${networkName}). السبب: ${cleanReason}.`
      }
    );
    if (netRejTpl.enabled) {
      await this.sendPersonalNotification(ownerUid, {
        title: netRejTpl.title,
        body: netRejTpl.body,
        type: 'network',
        data: { networkName, reason: cleanReason },
        fcmToken
      }).catch(() => {});
    }
  }

  async updateLocalNetworkSettings({ ownerUid, networkId, docPath = '', name, location, isSalesPaused }) {
    const netId = String(networkId || ownerUid).trim();
    const cleanName = String(name || '').trim();
    const cleanLoc = String(location || '').trim();
    const targetPath = docPath || `users/${encodeURIComponent(ownerUid)}/local_networks/${encodeURIComponent(netId)}`;
    const url = `${this.baseUrl}/${targetPath}?updateMask.fieldPaths=name&updateMask.fieldPaths=networkName&updateMask.fieldPaths=location&updateMask.fieldPaths=neighborhood&updateMask.fieldPaths=isSalesPaused&updateMask.fieldPaths=updatedAt&key=${this.apiKey}`;
    const res = await this._authFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          name: { stringValue: cleanName },
          networkName: { stringValue: cleanName },
          location: { stringValue: cleanLoc },
          neighborhood: { stringValue: cleanLoc },
          isSalesPaused: { booleanValue: Boolean(isSalesPaused) },
          updatedAt: { timestampValue: new Date().toISOString() }
        }
      })
    });
    if (!res.ok) throw new Error(`تعذر تحديث إعدادات الشبكة (${res.status})`);
    await this.bumpNetworksVersion();
  }

  async deleteLocalNetwork({ ownerUid, networkId, docPath = '', networkName, fcmToken = '' }) {
    const netId = String(networkId || ownerUid).trim();
    const targetPath = docPath || `users/${encodeURIComponent(ownerUid)}/local_networks/${encodeURIComponent(netId)}`;
    const cardsUrl = `${this.baseUrl}/${targetPath}/cards_data/cards?key=${this.apiKey}`;
    const legacyUrl = `${this.baseUrl}/network_cards/${encodeURIComponent(ownerUid)}?key=${this.apiKey}`;
    const netUrl = `${this.baseUrl}/${targetPath}?key=${this.apiKey}`;
    await this._authFetch(cardsUrl, { method: 'DELETE' }).catch(() => {});
    await this._authFetch(legacyUrl, { method: 'DELETE' }).catch(() => {});
    const res = await this._authFetch(netUrl, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) {
      throw new Error(`تعذر حذف الشبكة (${res.status})`);
    }
    await this.bumpNetworksVersion();
    await this.sendPersonalNotification(ownerUid, {
      title: 'تم حذف الشبكة من الإدارة',
      body: `تم حذف شبكة (${networkName}) وكافة كروتها من النظام بواسطة الإدارة.`,
      type: 'network',
      data: { networkName, networkId: netId },
      fcmToken
    }).catch(() => {});
  }

  async updateNetworkWithdrawalStatus({ ownerUid, operationId, newStatus, reason = '', fcmToken = '' }) {
    const docUrl = `${this.baseUrl}/network_withdrawals/${encodeURIComponent(ownerUid)}?key=${this.apiKey}`;
    const getRes = await this._authFetch(docUrl);
    if (!getRes.ok) throw new Error(`تعذر قراءة طلبات السحب (${getRes.status})`);
    const doc = await getRes.json();
    const rawList = this._fromFirestoreValue(doc.fields?.list);
    if (!Array.isArray(rawList)) throw new Error('لا توجد طلبات سحب مسجلة.');

    const opStr = String(operationId);
    const idx = rawList.findIndex(i => String(i?.id ?? i?.operationId ?? '') === opStr);
    if (idx === -1) throw new Error('طلب السحب غير موجود.');

    const item = { ...rawList[idx] };
    const isApproved = newStatus === 'approved' || newStatus === 'موافق';
    const isFailed = newStatus === 'failed' || newStatus === 'فاشلة';
    const readinessText = isApproved ? 'جاهز' : isFailed ? 'غير جاهز' : 'قيد الانتظار';
    const cleanReason = String(reason || '').trim();

    item.status = newStatus;
    item.s = newStatus;
    item.readiness = readinessText;
    item.r = readinessText;
    if (cleanReason) {
      item.reason = cleanReason;
      item.rejectReason = cleanReason;
    }
    item.updatedAt = this._yemenIso();
    rawList[idx] = item;

    const amount = Number(item.amount ?? item.a ?? 0) || 0;
    if (isFailed && amount > 0) {
      const commitUrl = `https://firestore.googleapis.com/v1/projects/${this.projectId}/databases/(default)/documents:commit?key=${this.apiKey}`;
      await this._authFetch(commitUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            transform: {
              document: `projects/${this.projectId}/databases/(default)/documents/users/${ownerUid}`,
              fieldTransforms: [{
                fieldPath: 'balance',
                increment: { doubleValue: amount }
              }]
            }
          }]
        })
      });
    }

    const patchUrl = `${this.baseUrl}/network_withdrawals/${encodeURIComponent(ownerUid)}?updateMask.fieldPaths=list&updateMask.fieldPaths=lastUpdated&key=${this.apiKey}`;
    const patchRes = await this._authFetch(patchUrl, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          list: this._toFirestoreValue(rawList),
          lastUpdated: { timestampValue: new Date().toISOString() }
        }
      })
    });
    if (!patchRes.ok) throw new Error(`تعذر تحديث طلب السحب (${patchRes.status})`);

    const title = isApproved ? 'تمت الموافقة على طلب السحب' : 'طلب سحب الرصيد: فشلت العملية';
    const body = isApproved
      ? `تم تنفيذ وتحويل طلب سحب الرصيد بمبلغ (${amount} ريال) بنجاح.`
      : `تعذر تنفيذ طلب سحب الرصيد بمبلغ (${amount} ريال). السبب: ${cleanReason || 'فشل التحويل وتمت إعادة الرصيد لمحفظتك'}.`;

    await this.sendPersonalNotification(ownerUid, {
      title,
      body,
      type: 'withdrawal',
      data: { operationId: opStr, status: newStatus, readiness: readinessText, amount },
      fcmToken
    }).catch(() => {});
  }
}

window.firebaseService = new FirebaseService(window.accountingEngine);
