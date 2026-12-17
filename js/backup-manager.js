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

    _downloadJson(data, prefix = 'backup') {
      const d = new Date().toISOString().slice(0, 10);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${prefix}-${d}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }

    async render(app) {
      const pageContent = document.getElementById('pageContentContainer');
      if (!pageContent) return;

      pageContent.innerHTML = `
        <div class="page-header" style="margin-bottom:18px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div>
            <h1 style="margin:0; font-size:20px; font-weight:900;">
              <i class="fa-solid fa-database" style="color:#0F4CAF;"></i> النسخ الاحتياطي والأرشفة
            </h1>
            <p style="margin:4px 0 0; font-size:12.5px; color:var(--text-muted);">
              تصدير واستيراد قاعدة البيانات بالكامل أو انتقائياً، وأرشفة عمليات نهاية السنة دون المساس بأرصدة العملاء.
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
              <i class="fa-solid fa-cloud-arrow-down" style="color:#0F4CAF;"></i> 1. إنشاء نسخة احتياطية (تصدير)
            </h3>

            <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
              <button type="button" class="btn-bank-action" style="font-size:11.5px; color:#0F4CAF;" onclick="window.BackupManager.selectPreset('all')">
                تحديد الكل
              </button>
              <button type="button" class="btn-bank-action" style="font-size:11.5px; color:#059669;" onclick="window.BackupManager.selectPreset('tx_only')">
                عمليات العملاء فقط
              </button>
              <button type="button" class="btn-bank-action" style="font-size:11.5px; color:#64748b;" onclick="window.BackupManager.selectPreset('none')">
                إلغاء التحديد
              </button>
            </div>

            <div style="font-size:12.5px; font-weight:800; margin-bottom:6px;">المجموعات الرئيسية:</div>
            <div id="backupCollectionsList" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(150px, 1fr)); gap:6px; padding:10px; background:var(--bg-subtle); border-radius:8px; margin-bottom:14px; max-height:170px; overflow-y:auto;">
              <div style="color:var(--text-muted); font-size:12px;">جاري التحميل...</div>
            </div>

            <div style="padding:12px; background:var(--bg-subtle); border-radius:8px; margin-bottom:14px;">
              <label style="display:flex; align-items:center; gap:8px; font-weight:800; font-size:13px; cursor:pointer; margin-bottom:8px;">
                <input type="checkbox" id="bkIncludeUsers" checked onchange="document.getElementById('bkUsersScope').style.display=this.checked?'block':'none'">
                <span>تضمين العملاء وفروعهم (users)</span>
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
              <i class="fa-solid fa-download"></i> تنزيل النسخة الاحتياطية (JSON)
            </button>
          </div>

          <!-- 2. استيراد نسخة احتياطية -->
          <div class="finance-card" style="padding:20px; border-top:3px solid #10b981;">
            <h3 style="margin:0 0 12px; font-size:15px; font-weight:900;">
              <i class="fa-solid fa-cloud-arrow-up" style="color:#10b981;"></i> 2. استيراد / استرجاع نسخة
            </h3>

            <div style="margin-bottom:12px;">
              <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:6px;">اختر ملف النسخة الاحتياطية (.json):</label>
              <input type="file" id="bkImportFile" accept=".json,application/json" onchange="window.BackupManager.handleFileSelect(event)" style="width:100%; padding:8px; border:1px dashed #10b981; border-radius:8px; background:rgba(16,185,129,0.04);">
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

          <!-- 3. أرشفة نهاية السنة -->
          <div class="finance-card" style="padding:20px; border-top:3px solid #f59e0b;">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:900;">
              <i class="fa-solid fa-box-archive" style="color:#f59e0b;"></i> 3. أرشفة وتصفية السنة الجديدة
            </h3>
            <p style="font-size:12.5px; color:var(--text-muted); line-height:1.65; margin:0 0 12px;">
              يقوم النظام تلقائياً بتنزيل <strong>نسخة احتياطية كاملة</strong> لجميع عمليات العملاء على جهازك أولاً، ثم يقوم بتصفية سجل العمليات لتبدأ سنة جديدة نظيفة <strong>مع بقاء جميع أرصدة العملاء والبنوك والكاش كما هي 100% دون أي تغيير</strong>.
            </p>

            <div style="padding:10px; background:#fffbeb; border:1px solid #fde68a; border-radius:8px; margin-bottom:14px; font-size:12.5px;">
              <label style="display:flex; align-items:center; gap:6px; margin-bottom:6px; cursor:pointer;">
                <input type="checkbox" id="bkArchRecent" checked> تصفية جدول «آخر 30 عملية» الموحد
              </label>
              <label style="display:flex; align-items:center; gap:6px; margin-bottom:6px; cursor:pointer;">
                <input type="checkbox" id="bkArchComms"> تصفية سجلات العمولات أيضاً (اختياري)
              </label>
              <label style="display:flex; align-items:center; gap:6px; cursor:pointer;">
                <input type="checkbox" id="bkArchNotifs"> تصفية إشعارات العملاء أيضاً (اختياري)
              </label>
            </div>

            <button type="button" class="btn-primary" style="width:100%; justify-content:center; background:#d97706; border-color:#d97706;" onclick="window.BackupManager.runYearEndArchive()">
              <i class="fa-solid fa-broom"></i> تنزيل نسخة + تصفية عمليات السنة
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
    }

    filterCustomerCheckboxes() {
      const box = document.getElementById('backupCustomersList');
      if (!box) return;
      const q = (document.getElementById('bkCustomerFilter')?.value || '').trim().toLowerCase();
      const list = (this.metadata.customers || []).filter((c) => {
        if (!q) return true;
        return `${c.name} ${c.accountNumber} ${c.phone}`.toLowerCase().includes(q);
      });
      box.innerHTML = list.length
        ? list.map((c) => `
            <label style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:4px 6px; font-size:12px; border-bottom:1px solid #f1f5f9; cursor:pointer;">
              <span style="display:flex; align-items:center; gap:6px;">
                <input type="checkbox" class="bk-user-id" value="${this._esc(c.uid)}">
                <span>${this._esc(c.name)}</span>
              </span>
              <span style="color:var(--text-muted); font-size:11px;">${this._esc(c.accountNumber || c.phone)}</span>
            </label>
          `).join('')
        : '<div style="font-size:12px; color:var(--text-muted); padding:6px;">لا يوجد عملاء مطابقون.</div>';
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
      window.showToast('جاري تجهيز النسخة الاحتياطية...', 'info');
      try {
        const res = await this._api({
          action: 'export',
          collections,
          includeUsers,
          skipUserRootDoc,
          userIds,
          userSubcollections
        });
        this._downloadJson(res, 'firestore-backup');
        window.showToast(`تم تنزيل النسخة الاحتياطية (${res.docCount} مستند) بنجاح!`, 'success');
      } catch (e) {
        window.showToast(e.message || 'فشل تصدير النسخة الاحتياطية', 'error');
      } finally {
        this.busy = false;
      }
    }

    handleFileSelect(event) {
      const file = event.target?.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result || '{}'));
          if (!Array.isArray(parsed.documents)) {
            throw new Error('صيغة الملف غير صالحة.');
          }
          this.importPayload = parsed;
          this._renderImportPreview();
        } catch (err) {
          this.importPayload = null;
          window.showToast(err.message || 'تعذر قراءة ملف النسخة الاحتياطية', 'error');
        }
      };
      reader.readAsText(file, 'utf-8');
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
        const nameMap = {};
        (this.metadata.customers || []).forEach((c) => { nameMap[c.uid] = `${c.name} (${c.accountNumber || c.phone || ''})`; });
        userSel.innerHTML = [...userTxIds]
          .map((uid) => `<option value="${this._esc(uid)}">${this._esc(nameMap[uid] || uid)}</option>`)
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

    async runYearEndArchive() {
      if (this.busy) return;
      const clearRecentTransactions = Boolean(document.getElementById('bkArchRecent')?.checked);
      const clearCommissions = Boolean(document.getElementById('bkArchComms')?.checked);
      const clearNotifications = Boolean(document.getElementById('bkArchNotifs')?.checked);

      const ok = await window.showAppConfirm(
        'سيتم أولاً تنزيل نسخة احتياطية كاملة لعمليات العملاء على جهازك، ثم تصفية سجلات العمليات لبدء سنة جديدة.\n\nلن تتأثر أرصدة العملاء أو البنوك أو الكاش نهائياً. هل تريد المتابعة؟',
        'تأكيد أرشفة السنة الجديدة',
        'danger'
      );
      if (!ok) return;

      this.busy = true;
      window.showToast('جاري أخذ نسخة احتياطية قبل التصفية...', 'info');
      try {
        const subCols = ['transactions'];
        if (clearCommissions) subCols.push('commissions');
        if (clearNotifications) subCols.push('notifications');

        const backupRes = await this._api({
          action: 'export',
          collections: clearRecentTransactions ? ['Lineage'] : [],
          includeUsers: true,
          skipUserRootDoc: true,
          userSubcollections: subCols
        });
        this._downloadJson(backupRes, 'year-end-archive-backup');

        const archRes = await this._api({
          action: 'archive_year_end',
          clearRecentTransactions,
          clearCommissions,
          clearNotifications
        });
        window.showToast(`تم حفظ النسخة وتصفية عمليات ${archRes.archivedUsers} عميل مع حفظ الأرصدة 100%!`, 'success');
      } catch (e) {
        window.showToast(e.message || 'تعذر إكمال الأرشفة', 'error');
      } finally {
        this.busy = false;
      }
    }
  }

  window.BackupManager = new BackupManager();
})();
