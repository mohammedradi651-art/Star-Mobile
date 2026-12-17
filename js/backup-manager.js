(function () {
  class BackupManager {
    constructor() {
      this.metadata = { collections: [], customers: [] };
      this.loadedMeta = false;
      this.importPayload = null;
      this.busy = false;
    }

    _headers() {
      return {
        'Content-Type': 'application/json',
        'x-admin-session': window.authManager?.getSessionToken?.() || ''
      };
    }

    async _api(payload) {
      const res = await fetch('/api/admin-proxy', {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify({ ...payload, action: `backup_${payload.action}` })
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) {
        throw new Error(json.error || `فشل الطلب (${res.status})`);
      }
      return json;
    }

    _esc(v) {
      return String(v || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    _safeFile(name) {
      return String(name || 'ملف')
        .replace(/[\\/:*?"<>|]/g, '-')
        .replace(/\s+/g, ' ')
        .trim();
    }

    _getAppLabel() {
      const t = String(document.title || '');
      if (t.includes('وفاق')) return 'وفاق';
      if (t.includes('القحوم')) return 'القحوم';
      return 'ستار موبايل';
    }

    _getCustomerInfoMap() {
      const map = {};
      const stateCusts = window.accountingEngine?.getState?.()?.customers || [];
      for (const c of stateCusts) {
        const uid = String(c.uid || c.id || '').trim();
        if (!uid) continue;
        map[uid] = {
          uid,
          name: String(c.fullName || c.name || 'بدون اسم').trim(),
          region: [c.governorate, c.district || c.city].filter(Boolean).join(' - ') || 'بدون منطقة',
          phone: String(c.phone || c.phoneNumber || c.accountNumber || uid).trim(),
          accountNumber: String(c.accountNumber || '').trim(),
          balance: Number(c.balance || 0)
        };
      }
      for (const c of (this.metadata.customers || [])) {
        const uid = String(c.uid || '').trim();
        if (!uid || map[uid]) continue;
        map[uid] = {
          uid,
          name: String(c.name || 'بدون اسم').trim(),
          region: 'بدون منطقة',
          phone: String(c.phone || c.accountNumber || uid).trim(),
          accountNumber: String(c.accountNumber || '').trim(),
          balance: 0
        };
      }
      return map;
    }

    _customerFileLabel(info, uid) {
      if (!info) return this._safeFile(uid);
      return this._safeFile(`${info.name} - ${info.region} - ${info.phone}`);
    }

    _fromFs(v) {
      if (!v || typeof v !== 'object') return null;
      if ('stringValue' in v) return v.stringValue;
      if ('integerValue' in v) return Number(v.integerValue);
      if ('doubleValue' in v) return Number(v.doubleValue);
      if ('booleanValue' in v) return v.booleanValue;
      if ('timestampValue' in v) return v.timestampValue;
      if ('nullValue' in v) return null;
      if ('arrayValue' in v) return (v.arrayValue.values || []).map((x) => this._fromFs(x));
      if ('mapValue' in v) {
        const o = {};
        for (const [k, val] of Object.entries(v.mapValue.fields || {})) {
          o[k] = this._fromFs(val);
        }
        return o;
      }
      return null;
    }

    _buildCustomerStatementHtml(info, uid, txList, appLabel) {
      const rows = (txList || []).map((tx, idx) => {
        const dt = String(tx.d || tx.date || tx.createdAt || '').slice(0, 19).replace('T', ' ');
        const type = String(tx.t || tx.transactionType || tx.operationType || 'عملية');
        const svc = String(tx.net || tx.networkName || tx.cat || tx.category || '—');
        const amt = Number(tx.a ?? tx.amount ?? 0);
        const pb = tx.pb !== undefined ? Number(tx.pb) : '—';
        const nb = tx.nb !== undefined ? Number(tx.nb) : '—';
        const st = String(tx.r || tx.readiness || tx.s || tx.status || '—');
        const note = String(tx.note || tx.notes || tx.card || tx.ph || '—');
        return `
          <tr>
            <td>${idx + 1}</td>
            <td>${this._esc(dt)}</td>
            <td>${this._esc(type)}</td>
            <td>${this._esc(svc)}</td>
            <td>${amt.toLocaleString()}</td>
            <td>${pb === '—' ? '—' : pb.toLocaleString()}</td>
            <td>${nb === '—' ? '—' : nb.toLocaleString()}</td>
            <td>${this._esc(st)}</td>
            <td>${this._esc(note)}</td>
            <td>${this._esc(tx.id || tx.trxId || '—')}</td>
          </tr>
        `;
      }).join('');

      return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <title>كشف حساب - ${this._esc(info?.name || uid)}</title>
  <style>
    body { font-family: Arial, Tahoma, sans-serif; margin: 24px; color: #0f172a; background: #fff; }
    .hdr { border: 2px solid #0F4CAF; border-radius: 10px; padding: 14px 18px; margin-bottom: 16px; background: #f8fafc; }
    .hdr h2 { margin: 0 0 8px; color: #0F4CAF; font-size: 18px; }
    .meta { display: flex; flex-wrap: wrap; gap: 16px; font-size: 13px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { border: 1px solid #cbd5e1; padding: 7px 8px; text-align: center; }
    th { background: #0F4CAF; color: #fff; }
    tr:nth-child(even) { background: #f8fafc; }
  </style>
</head>
<body>
  <div class="hdr">
    <h2>${this._esc(appLabel)} — أرشيف كشف حساب العميل</h2>
    <div class="meta">
      <div><strong>الاسم الرباعي:</strong> ${this._esc(info?.name || uid)}</div>
      <div><strong>المنطقة:</strong> ${this._esc(info?.region || '—')}</div>
      <div><strong>رقم الهاتف:</strong> ${this._esc(info?.phone || '—')}</div>
      <div><strong>رقم الحساب:</strong> ${this._esc(info?.accountNumber || '—')}</div>
      <div><strong>الرصيد وقت الأرشفة:</strong> ${Number(info?.balance || 0).toLocaleString()} ريال</div>
      <div><strong>عدد العمليات:</strong> ${(txList || []).length}</div>
    </div>
  </div>
  <table>
    <thead>
      <tr>
        <th>#</th><th>التاريخ</th><th>نوع العملية</th><th>الخدمة</th><th>المبلغ</th>
        <th>الرصيد قبل</th><th>الرصيد بعد</th><th>الحالة</th><th>البيان</th><th>رقم العملية</th>
      </tr>
    </thead>
    <tbody>${rows || '<tr><td colspan="10">لا توجد عمليات مسجلة</td></tr>'}</tbody>
  </table>
</body>
</html>`;
    }

    async _downloadZipOrJson(zip, filenamePrefix, fallbackJson) {
      const d = new Date().toISOString().slice(0, 10);
      if (zip && window.JSZip) {
        const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${this._safeFile(filenamePrefix)} ${d}.zip`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        return;
      }
      const blob = new Blob([JSON.stringify(fallbackJson, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${this._safeFile(filenamePrefix)} ${d}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }

    async render() {
      const pageContent = document.getElementById('pageContentContainer');
      if (!pageContent) return;

      pageContent.innerHTML = `
        <div class="page-header" style="margin-bottom:18px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div>
            <h1 style="margin:0; font-size:20px; font-weight:900;">
              <i class="fa-solid fa-database" style="color:#0F4CAF;"></i> النسخ الاحتياطي والأرشفة
            </h1>
            <p style="margin:4px 0 0; font-size:12.5px; color:var(--text-muted);">
              تصدير واستيراد قاعدة البيانات في مجلد منظم باسم التطبيق، وأرشفة عمليات العملاء كل عميل بملفه الخاص قبل أي حذف.
            </p>
          </div>
          <button class="btn-bank-action" onclick="window.BackupManager.loadMetadata(true)">
            <i class="fa-solid fa-rotate"></i> تحديث المجموعات والعملاء
          </button>
        </div>

        <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap:18px;">
          <!-- 1. تصدير نسخة احتياطية -->
          <div class="finance-card" style="padding:20px; border-top:3px solid #0F4CAF;">
            <h3 style="margin:0 0 12px; font-size:15px; font-weight:900;">
              <i class="fa-solid fa-cloud-arrow-down" style="color:#0F4CAF;"></i> 1. إنشاء نسخة احتياطية (مجلد منظم ZIP)
            </h3>

            <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
              <button type="button" class="btn-bank-action" style="font-size:11.5px; color:#0F4CAF;" onclick="window.BackupManager.selectPreset('all')">تحديد الكل</button>
              <button type="button" class="btn-bank-action" style="font-size:11.5px; color:#059669;" onclick="window.BackupManager.selectPreset('tx_only')">عمليات العملاء فقط</button>
              <button type="button" class="btn-bank-action" style="font-size:11.5px; color:#64748b;" onclick="window.BackupManager.selectPreset('none')">إلغاء التحديد</button>
            </div>

            <div style="font-size:12.5px; font-weight:800; margin-bottom:6px;">المجموعات الرئيسية:</div>
            <div id="backupCollectionsList" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(150px, 1fr)); gap:6px; padding:10px; background:var(--bg-subtle); border-radius:8px; margin-bottom:14px; max-height:170px; overflow-y:auto;">
              <div style="color:var(--text-muted); font-size:12px;">جاري التحميل...</div>
            </div>

            <div style="padding:12px; background:var(--bg-subtle); border-radius:8px; margin-bottom:14px;">
              <label style="display:flex; align-items:center; gap:8px; font-weight:800; font-size:13px; cursor:pointer; margin-bottom:8px;">
                <input type="checkbox" id="bkIncludeUsers" checked onchange="document.getElementById('bkUsersScope').style.display=this.checked?'block':'none'">
                <span>تضمين العملاء وفروعهم (ملف منفصل لكل عميل)</span>
              </label>

              <div id="bkUsersScope">
                <div style="display:flex; gap:10px; flex-wrap:wrap; font-size:12px; margin-bottom:8px;">
                  <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">
                    <input type="checkbox" id="bkIncludeUserRoot" checked> بيانات العميل والرصيد
                  </label>
                  <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">
                    <input type="checkbox" class="bk-subcol" value="transactions" checked> العمليات
                  </label>
                  <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">
                    <input type="checkbox" class="bk-subcol" value="commissions" checked> العمولات
                  </label>
                  <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">
                    <input type="checkbox" class="bk-subcol" value="notifications"> الإشعارات
                  </label>
                  <label style="display:flex; align-items:center; gap:4px; cursor:pointer;">
                    <input type="checkbox" class="bk-subcol" value="networks"> الشبكات
                  </label>
                </div>

                <input type="text" id="bkCustomerFilter" placeholder="بحث لتحديد عملاء معينين (اترك الكل غير محدد لنسخ جميع العملاء)..." oninput="window.BackupManager.filterCustomerCheckboxes()" style="width:100%; padding:7px 10px; border:1px solid var(--border-light); border-radius:6px; font-size:12px; margin-bottom:6px;">
                <div id="backupCustomersList" style="max-height:130px; overflow-y:auto; background:#fff; border:1px solid var(--border-light); border-radius:6px; padding:6px;">
                  <div style="color:var(--text-muted); font-size:12px;">جاري تحميل قائمة العملاء...</div>
                </div>
              </div>
            </div>

            <button type="button" class="btn-primary" style="width:100%; justify-content:center;" onclick="window.BackupManager.runExport()">
              <i class="fa-solid fa-file-zipper"></i> تنزيل مجلد النسخة الاحتياطية (ZIP)
            </button>
          </div>

          <!-- 2. استيراد نسخة احتياطية -->
          <div class="finance-card" style="padding:20px; border-top:3px solid #10b981;">
            <h3 style="margin:0 0 12px; font-size:15px; font-weight:900;">
              <i class="fa-solid fa-cloud-arrow-up" style="color:#10b981;"></i> 2. استيراد / استرجاع نسخة
            </h3>

            <div style="margin-bottom:12px;">
              <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:6px;">اختر ملف النسخة الاحتياطية (.zip أو .json):</label>
              <input type="file" id="bkImportFile" accept=".zip,.json,application/zip,application/json" onchange="window.BackupManager.handleFileSelect(event)" style="width:100%; padding:8px; border:1px dashed #10b981; border-radius:8px; background:rgba(16,185,129,0.04);">
            </div>

            <div id="bkImportPreview" style="display:none; padding:12px; background:var(--bg-subtle); border-radius:8px; margin-bottom:12px; font-size:12.5px;"></div>

            <div id="bkImportOptions" style="display:none;">
              <div style="margin-bottom:10px;">
                <label style="font-size:12.5px; font-weight:800; display:block; margin-bottom:5px;">نطاق الاستيراد:</label>
                <select id="bkImportScope" onchange="window.BackupManager.onImportScopeChange()" style="width:100%; padding:8px; border:1px solid var(--border-light); border-radius:6px; font-size:12.5px;">
                  <option value="all">استيراد جميع المستندات في الملف</option>
                  <option value="collection">استيراد مجموعة محددة فقط</option>
                  <option value="single_user_tx">استيراد عمليات عميل محدد فقط</option>
                </select>
              </div>

              <div id="bkImportColWrap" style="display:none; margin-bottom:10px;">
                <select id="bkImportColSelect" style="width:100%; padding:8px; border:1px solid var(--border-light); border-radius:6px; font-size:12.5px;"></select>
              </div>

              <div id="bkImportUserWrap" style="display:none; margin-bottom:10px;">
                <select id="bkImportUserSelect" style="width:100%; padding:8px; border:1px solid var(--border-light); border-radius:6px; font-size:12.5px;"></select>
                <label style="display:flex; align-items:center; gap:6px; font-size:12px; margin-top:6px; cursor:pointer;">
                  <input type="checkbox" id="bkMergeTx" checked> دمج مع عمليات العميل الحالية (بدلاً من استبدالها)
                </label>
              </div>

              <label style="display:flex; align-items:center; gap:6px; font-size:12px; font-weight:700; color:#059669; margin-bottom:14px; cursor:pointer;">
                <input type="checkbox" id="bkPreserveBalance" checked> حفظ الأرصدة الحالية وعدم تعديلها أثناء الاستيراد
              </label>

              <button type="button" class="btn-primary" style="width:100%; justify-content:center; background:#10b981; border-color:#10b981;" onclick="window.BackupManager.runImport()">
                <i class="fa-solid fa-upload"></i> تنفيذ الاستيراد الآن
              </button>
            </div>
          </div>

          <!-- 3. أرشفة نهاية السنة (مرحلتين منفصلتين) -->
          <div class="finance-card" style="padding:20px; border-top:3px solid #f59e0b;">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:900;">
              <i class="fa-solid fa-box-archive" style="color:#f59e0b;"></i> 3. أرشفة وتصفية السنة الجديدة
            </h3>
            <p style="font-size:12px; color:var(--text-muted); line-height:1.6; margin:0 0 12px;">
              <strong>المرحلة 1:</strong> تنزيل أرشيف منظم لكل عميل في ملف خاص باسمه الرباعي ومنطقته ورقمه (كشف حساب كامل + JSON) <strong>دون حذف أي عملية</strong>.<br>
              <strong>المرحلة 2:</strong> بعد مراجعتك، اختر حذف عمليات كل العملاء أو عملاء محددين <strong>دون المساس بالأرصدة نهائياً</strong>.
            </p>

            <button type="button" class="btn-primary" style="width:100%; justify-content:center; background:#0284c7; border-color:#0284c7; margin-bottom:14px;" onclick="window.BackupManager.runArchiveDownloadOnly()">
              <i class="fa-solid fa-folder-open"></i> 1. تنزيل أرشيف العملاء (ملف لكل عميل بدون حذف)
            </button>

            <div style="padding:12px; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; margin-bottom:12px; font-size:12px;">
              <div style="font-weight:800; color:#92400e; margin-bottom:8px;">2. حذف العمليات بعد الأرشفة (الأرصدة تبقى كما هي 100%):</div>
              <label style="display:flex; align-items:center; gap:6px; margin-bottom:6px; cursor:pointer;">
                <input type="checkbox" id="bkArchRecent" checked> تصفية جدول «آخر 30 عملية» الموحد
              </label>
              <label style="display:flex; align-items:center; gap:6px; margin-bottom:6px; cursor:pointer;">
                <input type="checkbox" id="bkArchComms"> تصفية سجلات العمولات أيضاً (اختياري)
              </label>
              <label style="display:flex; align-items:center; gap:6px; margin-bottom:8px; cursor:pointer;">
                <input type="checkbox" id="bkArchNotifs"> تصفية إشعارات العملاء أيضاً (اختياري)
              </label>

              <input type="text" id="bkArchCustomerFilter" placeholder="اختياري: ابحث لتحديد عملاء معينين للحذف فقط..." oninput="window.BackupManager.filterArchiveCustomerCheckboxes()" style="width:100%; padding:6px 9px; border:1px solid #fcd34d; border-radius:6px; font-size:12px; margin-bottom:6px; background:#fff;">
              <div id="bkArchCustomersList" style="max-height:110px; overflow-y:auto; background:#fff; border:1px solid #fde68a; border-radius:6px; padding:5px;">
                <div style="color:var(--text-muted); font-size:11.5px;">اترك الكل غير محدد لحذف جميع العملاء، أو حدد عملاء معينين.</div>
              </div>
            </div>

            <button type="button" class="btn-primary" style="width:100%; justify-content:center; background:#dc2626; border-color:#dc2626;" onclick="window.BackupManager.runArchiveDeleteOnly()">
              <i class="fa-solid fa-trash-can"></i> 2. حذف عمليات العملاء المحددين (أو الكل)
            </button>
          </div>
        </div>
      `;

      await this.loadMetadata(!this.loadedMeta);
    }

    async loadMetadata(force = false) {
      if (this.loadedMeta && !force) {
        this._renderMetaLists();
        return;
      }
      try {
        const res = await this._api({ action: 'metadata' });
        this.metadata = {
          collections: res.collections || [],
          customers: res.customers || []
        };
        this.loadedMeta = true;
        this._renderMetaLists();
      } catch (e) {
        window.showToast(e.message || 'تعذر جلب قائمة المجموعات', 'error');
      }
    }

    _renderMetaLists() {
      const colBox = document.getElementById('backupCollectionsList');
      if (colBox) {
        const cols = (this.metadata.collections || []).filter((c) => c !== 'users');
        colBox.innerHTML = cols.length
          ? cols.map((c) => `
              <label style="display:flex; align-items:center; gap:6px; font-size:12px; cursor:pointer;">
                <input type="checkbox" class="bk-root-col" value="${this._esc(c)}" checked>
                <span>${this._esc(c)}</span>
              </label>
            `).join('')
          : '<div style="font-size:12px; color:var(--text-muted);">لا توجد مجموعات.</div>';
      }
      this.filterCustomerCheckboxes();
      this.filterArchiveCustomerCheckboxes();
    }

    filterCustomerCheckboxes() {
      const box = document.getElementById('backupCustomersList');
      if (!box) return;
      const q = (document.getElementById('bkCustomerFilter')?.value || '').trim().toLowerCase();
      const infoMap = this._getCustomerInfoMap();
      const list = Object.values(infoMap).filter((c) => {
        if (!q) return true;
        return `${c.name} ${c.region} ${c.accountNumber} ${c.phone}`.toLowerCase().includes(q);
      });
      box.innerHTML = list.length
        ? list.map((c) => `
            <label style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 6px; font-size:12px; border-bottom:1px solid #f1f5f9; cursor:pointer;">
              <span style="display:flex; align-items:center; gap:6px;">
                <input type="checkbox" class="bk-user-id" value="${this._esc(c.uid)}">
                <span>${this._esc(c.name)}</span>
              </span>
              <span style="color:var(--text-muted); font-size:11px;">${this._esc(c.region)} | ${this._esc(c.phone)}</span>
            </label>
          `).join('')
        : '<div style="font-size:12px; color:var(--text-muted); padding:6px;">لا يوجد عملاء مطابقون.</div>';
    }

    filterArchiveCustomerCheckboxes() {
      const box = document.getElementById('bkArchCustomersList');
      if (!box) return;
      const q = (document.getElementById('bkArchCustomerFilter')?.value || '').trim().toLowerCase();
      const infoMap = this._getCustomerInfoMap();
      const list = Object.values(infoMap).filter((c) => {
        if (!q) return true;
        return `${c.name} ${c.region} ${c.accountNumber} ${c.phone}`.toLowerCase().includes(q);
      });
      box.innerHTML = list.length
        ? list.map((c) => `
            <label style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:3px 6px; font-size:11.5px; border-bottom:1px solid #fef3c7; cursor:pointer;">
              <span style="display:flex; align-items:center; gap:6px;">
                <input type="checkbox" class="bk-arch-user-id" value="${this._esc(c.uid)}">
                <span>${this._esc(c.name)}</span>
              </span>
              <span style="color:#92400e; font-size:10.5px;">${this._esc(c.phone)}</span>
            </label>
          `).join('')
        : '<div style="font-size:11.5px; color:var(--text-muted); padding:5px;">لا يوجد عملاء مطابقون.</div>';
    }

    selectPreset(mode) {
      const rootChecks = document.querySelectorAll('.bk-root-col');
      const incUsers = document.getElementById('bkIncludeUsers');
      const incRoot = document.getElementById('bkIncludeUserRoot');
      const subChecks = document.querySelectorAll('.bk-subcol');

      if (mode === 'all') {
        rootChecks.forEach((el) => { el.checked = true; });
        if (incUsers) incUsers.checked = true;
        if (incRoot) incRoot.checked = true;
        subChecks.forEach((el) => { el.checked = true; });
      } else if (mode === 'tx_only') {
        rootChecks.forEach((el) => { el.checked = false; });
        if (incUsers) incUsers.checked = true;
        if (incRoot) incRoot.checked = false;
        subChecks.forEach((el) => { el.checked = el.value === 'transactions'; });
      } else {
        rootChecks.forEach((el) => { el.checked = false; });
        if (incUsers) incUsers.checked = false;
        if (incRoot) incRoot.checked = false;
        subChecks.forEach((el) => { el.checked = false; });
      }
      const scopeEl = document.getElementById('bkUsersScope');
      if (scopeEl && incUsers) scopeEl.style.display = incUsers.checked ? 'block' : 'none';
    }

    _packageOrganizedZip(res, appLabel, { includeHtmlStatements = false } = {}) {
      if (!window.JSZip) return null;
      const zip = new window.JSZip();
      const rootFolder = zip.folder(this._safeFile(`${appLabel} - نسخة احتياطية`));
      const infoMap = this._getCustomerInfoMap();

      const byRootCol = {};
      const byUser = {};

      for (const doc of (res.documents || [])) {
        const parts = String(doc.path || '').split('/');
        if (parts[0] === 'users' && parts[1]) {
          const uid = parts[1];
          if (!byUser[uid]) byUser[uid] = [];
          byUser[uid].push(doc);
        } else if (parts[0]) {
          if (!byRootCol[parts[0]]) byRootCol[parts[0]] = [];
          byRootCol[parts[0]].push(doc);
        }
      }

      if (Object.keys(byRootCol).length > 0) {
        const colsFolder = rootFolder.folder('المجموعات_الرئيسية');
        for (const [col, docs] of Object.entries(byRootCol)) {
          colsFolder.file(`${this._safeFile(col)}.json`, JSON.stringify({ exportedAt: res.exportedAt, collection: col, documents: docs }, null, 2));
        }
      }

      if (Object.keys(byUser).length > 0) {
        const custFolder = rootFolder.folder('العملاء');
        for (const [uid, docs] of Object.entries(byUser)) {
          const info = infoMap[uid];
          const label = this._customerFileLabel(info, uid);
          custFolder.file(`${label}.json`, JSON.stringify({ exportedAt: res.exportedAt, customer: info || { uid }, documents: docs }, null, 2));

          if (includeHtmlStatements) {
            const histDoc = docs.find((d) => String(d.path || '').endsWith('/transactions/history'));
            const txList = histDoc ? (this._fromFs(histDoc.fields?.list) || []) : [];
            const html = this._buildCustomerStatementHtml(info, uid, Array.isArray(txList) ? txList : [], appLabel);
            rootFolder.folder('كشوفات_العملاء').file(`${label}.html`, html);
          }
        }
      }

      rootFolder.file('نسخة_الاستيراد_الموحدة.json', JSON.stringify(res, null, 2));
      return zip;
    }

    async runExport() {
      if (this.busy) return;
      const collections = [...document.querySelectorAll('.bk-root-col:checked')].map((el) => el.value);
      const includeUsers = Boolean(document.getElementById('bkIncludeUsers')?.checked);
      const skipUserRootDoc = !document.getElementById('bkIncludeUserRoot')?.checked;
      const userSubcollections = [...document.querySelectorAll('.bk-subcol:checked')].map((el) => el.value);
      const userIds = [...document.querySelectorAll('.bk-user-id:checked')].map((el) => el.value);

      if (collections.length === 0 && !includeUsers) {
        window.showToast('يرجى تحديد مجموعة أو عملاء للتصدير.', 'warning');
        return;
      }

      this.busy = true;
      window.showToast('جاري تجهيز مجلد النسخة الاحتياطية...', 'info');
      try {
        const res = await this._api({
          action: 'export',
          collections,
          includeUsers,
          skipUserRootDoc,
          userIds,
          userSubcollections
        });
        const appLabel = this._getAppLabel();
        const zip = this._packageOrganizedZip(res, appLabel);
        await this._downloadZipOrJson(zip, `${appLabel} - نسخة احتياطية`, res);
        window.showToast(`تم تنزيل النسخة الاحتياطية (${res.docCount} مستند) بنجاح!`, 'success');
      } catch (e) {
        window.showToast(e.message || 'فشل تصدير النسخة الاحتياطية', 'error');
      } finally {
        this.busy = false;
      }
    }

    async handleFileSelect(event) {
      const file = event.target?.files?.[0];
      if (!file) return;
      try {
        let parsed = null;
        if (file.name.toLowerCase().endsWith('.zip') && window.JSZip) {
          const zip = await window.JSZip.loadAsync(file);
          const unifiedEntry = Object.values(zip.files).find((f) => !f.dir && f.name.endsWith('نسخة_الاستيراد_الموحدة.json'));
          if (unifiedEntry) {
            parsed = JSON.parse(await unifiedEntry.async('string'));
          } else {
            const allDocs = [];
            for (const f of Object.values(zip.files)) {
              if (f.dir || !f.name.toLowerCase().endsWith('.json')) continue;
              const j = JSON.parse(await f.async('string'));
              if (Array.isArray(j.documents)) allDocs.push(...j.documents);
            }
            parsed = { exportedAt: new Date().toISOString(), documents: allDocs };
          }
        } else {
          const text = await file.text();
          parsed = JSON.parse(text || '{}');
        }
        if (!parsed || !Array.isArray(parsed.documents)) {
          throw new Error('صيغة الملف غير صالحة.');
        }
        this.importPayload = parsed;
        this._renderImportPreview();
      } catch (err) {
        this.importPayload = null;
        window.showToast(err.message || 'تعذر قراءة ملف النسخة الاحتياطية', 'error');
      }
    }

    _renderImportPreview() {
      const prev = document.getElementById('bkImportPreview');
      const opts = document.getElementById('bkImportOptions');
      const colSel = document.getElementById('bkImportColSelect');
      const userSel = document.getElementById('bkImportUserSelect');
      if (!prev || !opts || !this.importPayload) return;

      const docs = this.importPayload.documents || [];
      const colCounts = {};
      const userTxIds = new Set();
      for (const d of docs) {
        const parts = String(d.path || '').split('/');
        const root = parts[0] || '';
        if (root) colCounts[root] = (colCounts[root] || 0) + 1;
        if (root === 'users' && parts[2] === 'transactions' && parts[3] === 'history' && parts[1]) {
          userTxIds.add(parts[1]);
        }
      }

      prev.style.display = 'block';
      prev.innerHTML = `
        <div><strong>إجمالي المستندات:</strong> ${docs.length}</div>
        <div><strong>تاريخ النسخة:</strong> ${this._esc(String(this.importPayload.exportedAt || '—').slice(0, 19).replace('T', ' '))}</div>
        <div style="margin-top:4px; color:var(--text-muted); font-size:11.5px;">
          ${Object.entries(colCounts).map(([k, v]) => `${this._esc(k)}: ${v}`).join(' | ')}
        </div>
      `;

      if (colSel) {
        colSel.innerHTML = Object.keys(colCounts)
          .map((k) => `<option value="${this._esc(k)}">${this._esc(k)} (${colCounts[k]} مستند)</option>`)
          .join('');
      }
      if (userSel) {
        const infoMap = this._getCustomerInfoMap();
        userSel.innerHTML = [...userTxIds]
          .map((uid) => {
            const info = infoMap[uid];
            const label = info ? `${info.name} - ${info.region} - ${info.phone}` : uid;
            return `<option value="${this._esc(uid)}">${this._esc(label)}</option>`;
          })
          .join('');
      }

      opts.style.display = 'block';
      this.onImportScopeChange();
    }

    onImportScopeChange() {
      const scope = document.getElementById('bkImportScope')?.value || 'all';
      const colWrap = document.getElementById('bkImportColWrap');
      const userWrap = document.getElementById('bkImportUserWrap');
      if (colWrap) colWrap.style.display = scope === 'collection' ? 'block' : 'none';
      if (userWrap) userWrap.style.display = scope === 'single_user_tx' ? 'block' : 'none';
    }

    async runImport() {
      if (this.busy || !this.importPayload) return;
      const scope = document.getElementById('bkImportScope')?.value || 'all';
      const preserveBalances = Boolean(document.getElementById('bkPreserveBalance')?.checked);
      const mergeTx = Boolean(document.getElementById('bkMergeTx')?.checked);
      let docs = this.importPayload.documents || [];
      let mode = 'overwrite';

      if (scope === 'collection') {
        const col = document.getElementById('bkImportColSelect')?.value || '';
        docs = docs.filter((d) => String(d.path || '').split('/')[0] === col);
      } else if (scope === 'single_user_tx') {
        const uid = document.getElementById('bkImportUserSelect')?.value || '';
        docs = docs.filter((d) => String(d.path || '').startsWith(`users/${uid}/transactions/`));
        if (mergeTx) mode = 'merge_transactions';
      }

      if (docs.length === 0) {
        window.showToast('لا توجد مستندات مطابقة للنطاق المحدد.', 'warning');
        return;
      }

      const ok = await window.showAppConfirm(`هل تريد استيراد ${docs.length} مستند إلى قاعدة البيانات؟`, 'تأكيد الاستيراد', 'danger');
      if (!ok) return;

      this.busy = true;
      window.showToast('جاري استيراد البيانات...', 'info');
      try {
        const res = await this._api({ action: 'import', documents: docs, mode, preserveBalances });
        window.showToast(`تم استيراد ${res.importedCount} مستند بنجاح${res.failedCount ? ` (فشل ${res.failedCount})` : ''}.`, 'success');
      } catch (e) {
        window.showToast(e.message || 'فشل الاستيراد', 'error');
      } finally {
        this.busy = false;
      }
    }

    async runArchiveDownloadOnly() {
      if (this.busy) return;
      this.busy = true;
      window.showToast('جاري تجهيز أرشيف كشوفات العملاء (بدون حذف)...', 'info');
      try {
        const res = await this._api({
          action: 'export',
          collections: ['Lineage'],
          includeUsers: true,
          skipUserRootDoc: true,
          userSubcollections: ['transactions', 'commissions', 'notifications']
        });
        const appLabel = this._getAppLabel();
        const zip = this._packageOrganizedZip(res, `${appLabel} - أرشيف السنة`, { includeHtmlStatements: true });
        await this._downloadZipOrJson(zip, `${appLabel} - أرشيف السنة`, res);
        window.showToast('تم تنزيل أرشيف العملاء بالكامل (كشف حساب لكل عميل) بدون حذف أي عملية!', 'success');
      } catch (e) {
        window.showToast(e.message || 'تعذر تجهيز الأرشيف', 'error');
      } finally {
        this.busy = false;
      }
    }

    async runArchiveDeleteOnly() {
      if (this.busy) return;
      const clearRecentTransactions = Boolean(document.getElementById('bkArchRecent')?.checked);
      const clearCommissions = Boolean(document.getElementById('bkArchComms')?.checked);
      const clearNotifications = Boolean(document.getElementById('bkArchNotifs')?.checked);
      const userIds = [...document.querySelectorAll('.bk-arch-user-id:checked')].map((el) => el.value);

      const targetLabel = userIds.length > 0
        ? `${userIds.length} عميل محدد`
        : 'جميع العملاء بالكامل';

      const ok = await window.showAppConfirm(
        `هل قمت بتنزيل الأرشيف أولاً؟\nسيتم الآن حذف عمليات (${targetLabel}) فقط.\n\nلن تتأثر أرصدة العملاء أو البنوك أو الكاش نهائياً.`,
        'تأكيد حذف العمليات',
        'danger'
      );
      if (!ok) return;

      this.busy = true;
      window.showToast('جاري تصفية العمليات المحددة...', 'info');
      try {
        const archRes = await this._api({
          action: 'archive_year_end',
          userIds,
          clearRecentTransactions,
          clearCommissions,
          clearNotifications
        });
        window.showToast(`تمت تصفية عمليات ${archRes.archivedUsers} عميل بنجاح مع حفظ جميع الأرصدة 100%!`, 'success');
      } catch (e) {
        window.showToast(e.message || 'تعذر حذف العمليات', 'error');
      } finally {
        this.busy = false;
      }
    }
  }

  window.BackupManager = new BackupManager();
})();
