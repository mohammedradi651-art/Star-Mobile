class AppController {
  constructor() {
    this.engine = window.accountingEngine;
    this.auth = window.authManager;
    this.provider = window.providerService;
    this.firebase = window.firebaseService;
    this.currentView = 'dashboard';
    this.chartInstance = null;
    this.liveRecentTransactions = [];
    this._recentTrxLoadedOnce = false;
    this._recentTrxPromise = null;
    this._customersSubTab = 'regular';
    this._networkOwnersFilter = 'all';
    this._networkWithdrawFilter = 'all';
    this._networkOwnersData = { loaded: false, loading: false, networks: [], withdrawals: [] };
    this._networkModalState = null;
    this.init();
  }

  init() {
    this.bindGlobalEvents();
    this.checkAuthRoute();
    this.initTheme();
    this.autoSyncLiveServices();
  }

  async autoSyncLiveServices() {
    try {

      const p1 = this.provider ? this.provider.queryBalance().catch(() => null) : Promise.resolve(null);
      const p2 = this.firebase ? this.firebase.fetchFinanceSummary().catch(() => null) : Promise.resolve(null);
      const p3 = this.firebase ? this.firebase.fetchCustomersSummary().catch(() => null) : Promise.resolve(null);
      const p4 = this.firebase ? this.firebase.fetchBankAccounts().catch(() => null) : Promise.resolve(null);

      const [provRes, summaryRes, custSummary, liveBanks] = await Promise.all([p1, p2, p3, p4]);

      if (this.firebase) {
        if (!summaryRes || !summaryRes.exists) {
          // Do not auto-scan all transactions on startup; wait for manual sync if needed
        } else {
          const st = this.engine.getState();
          let needsSummaryHeal = false;

          if (custSummary && custSummary.totalBalance !== null && custSummary.totalBalance !== undefined) {
            const liveCustTotal = Number(custSummary.totalBalance) || 0;
            this._liveAggCustomersTotal = liveCustTotal;
            st.accounts.cachedCustomersTotal = liveCustTotal;
            st.accounts.useRemoteSummaryCustomers = false;
            this.firebase._customersMeta = {
              ...(this.firebase._customersMeta || {}),
              totalCount: custSummary.totalCount ?? this.firebase._customersMeta?.totalCount,
              totalBalance: liveCustTotal
            };
            if (Math.abs(liveCustTotal - Number(summaryRes.customersTotal || 0)) > 0.001) {
              needsSummaryHeal = true;
            }
            if (custSummary.totalCount > (st.customers?.length || 0)) {
              this.loadCustomersLiveStats(true).catch(() => null);
            }
          }

          if (Array.isArray(liveBanks)) {
            st.accounts.bankAccounts = liveBanks;
            const liveBanksTotal = liveBanks.reduce((sum, b) => sum + (Number(b.balance) || 0), 0);
            st.accounts.cachedBanksTotal = liveBanksTotal;
            st.accounts.useRemoteSummaryBanks = false;
            this._banksSyncedInSession = true;
            if (Math.abs(liveBanksTotal - Number(summaryRes.banksTotal || 0)) > 0.001) {
              needsSummaryHeal = true;
            }
          }

          if ((custSummary && custSummary.totalBalance !== null) || Array.isArray(liveBanks)) {
            st.accounts.useRemoteTotalGeneral = false;
            this.engine.saveState(st);
          }

          if (provRes && provRes.success && Math.abs(Number(provRes.balance) - Number(summaryRes.providerBalance || 0)) > 0.001) {
            needsSummaryHeal = true;
          }

          if (needsSummaryHeal) {
            const overrides = {};
            if (provRes && provRes.success) overrides.providerBalance = provRes.balance;
            if (custSummary && custSummary.totalBalance !== null && custSummary.totalBalance !== undefined) {
              overrides.customersTotal = Number(custSummary.totalBalance) || 0;
            }
            await this.firebase.saveFinanceSummary(overrides).catch(() => null);
          }
        }
      }

      if (this.currentView === 'customers' || this.currentView === 'customer-balances') {
        const pageContent = document.getElementById('pageContentContainer');
        if (pageContent) pageContent.innerHTML = this.renderCustomersView();
      } else {
        this.navigate(this.currentView);
      }
    } catch (e) {
      console.warn('Auto sync live services failed:', e);
    }
  }

  async syncFirebaseData(silent = false) {
    const btn = document.getElementById('firebaseSyncBtn');
    if (btn) btn.innerHTML = '<i class="fa-solid fa-arrows-rotate fa-spin"></i> جاري الجلب...';
    try {
      const res = await this.firebase.syncAll(true);
      if (!silent) {
        alert(`تم جلب بيانات فايربيس الحية بنجاح!\nعدد العملاء: ${res.customersCount}\nإجمالي رصيد العملاء: ${Number(res.totalCustomerBalance).toLocaleString()} ريال\nعدد عمليات المستخدمين: ${res.transactionsCount}`);
      }
      this.navigate(this.currentView);
    } catch (e) {
      if (!silent) alert(`تعذر الاتصال بفايربيس: ${e.message}`);
    } finally {
      if (btn) btn.innerHTML = '<i class="fa-solid fa-fire"></i> مزامنة فايربيس';
    }
  }

  formatNumber(val) {
    if (val === null || val === undefined || isNaN(val)) return '0';
    return Number(val).toLocaleString('en-US');
  }

  formatTime(date = new Date()) {
    if (window.yemenTime) {
      return window.yemenTime.formatTime(date);
    }
    const d = (date instanceof Date) ? date : new Date(date);
    const y = new Date(d.getTime() + 3 * 3600000);
    const pad = (n) => String(n).padStart(2, '0');
    let hours = y.getUTCHours();
    const minutes = pad(y.getUTCMinutes());
    const seconds = pad(y.getUTCSeconds());
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12 || 12;
    return `${pad(hours)}:${minutes}:${seconds} ${ampm}`;
  }

  initTheme() {
    const state = this.engine.getState();
    const savedTheme = state.settings.theme || 'light';
    const isDark = savedTheme === 'dark';
    if (isDark) {
      document.body.classList.add('dark-mode');
    } else {
      document.body.classList.remove('dark-mode');
    }
    const icon = document.getElementById('themeToggleBtn');
    if (icon) {
      icon.innerHTML = isDark ? '<i class="fa-solid fa-sun"></i>' : '<i class="fa-solid fa-moon"></i>';
    }
  }

  toggleTheme() {
    const isDark = document.body.classList.toggle('dark-mode');
    const state = this.engine.getState();
    state.settings.theme = isDark ? 'dark' : 'light';
    this.engine.saveState(state);
    const icon = document.getElementById('themeToggleBtn');
    if (icon) {
      icon.innerHTML = isDark ? '<i class="fa-solid fa-sun"></i>' : '<i class="fa-solid fa-moon"></i>';
    }
    if (this.currentView === 'dashboard') {
      this.initChart();
    }
  }

  checkAuthRoute() {
    const loginWrapper = document.getElementById('loginWrapper');
    const appContainer = document.getElementById('appContainer');

    if (!this.auth.isAuthenticated()) {
      if (loginWrapper) loginWrapper.style.display = 'flex';
      if (appContainer) appContainer.style.display = 'none';
    } else {
      if (loginWrapper) loginWrapper.style.display = 'none';
      if (appContainer) appContainer.style.display = 'flex';
      this.updateUserProfileUI();
      this.navigate(this.currentView);
    }
  }

  updateUserProfileUI() {
    const user = this.auth.getCurrentUser();
    if (!user) return;
    const nameEl = document.getElementById('sidebarUserName');
    const roleEl = document.getElementById('sidebarUserRole');
    const avatarEl = document.getElementById('sidebarUserAvatar');
    if (nameEl) nameEl.textContent = user.name;
    if (roleEl) roleEl.textContent = user.roleTitle || user.role;
    if (avatarEl) avatarEl.textContent = user.name.charAt(0);
  }

  bindGlobalEvents() {

    const loginForm = document.getElementById('loginForm');
    if (loginForm) {
      loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const phone = document.getElementById('loginPhone').value;
        const pass = document.getElementById('loginPassword').value;
        const btn = document.getElementById('loginSubmitBtn');
        const errEl = document.getElementById('loginErrorMsg');

        try {
          btn.disabled = true;
          btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> جاري التحقق...';
          errEl.style.display = 'none';

          await this.auth.login(phone, pass);
          this.checkAuthRoute();
        } catch (err) {
          errEl.textContent = err.message;
          errEl.style.display = 'block';
        } finally {
          btn.disabled = false;
          btn.innerHTML = 'تسجيل الدخول <i class="fa-solid fa-arrow-left"></i>';
        }
      });
    }

    const togglePassBtn = document.getElementById('togglePasswordBtn');
    if (togglePassBtn) {
      togglePassBtn.addEventListener('click', () => {
        const passInput = document.getElementById('loginPassword');
        const isPass = passInput.type === 'password';
        passInput.type = isPass ? 'text' : 'password';
        togglePassBtn.innerHTML = isPass
          ? '<i class="fa-solid fa-eye-slash"></i>'
          : '<i class="fa-solid fa-eye"></i>';
      });
    }

    const logoutBtn = document.getElementById('logoutBtn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        const ok = await window.showAppConfirm('هل أنت متأكد من رغبتك في تسجيل الخروج من لوحة التحكم؟', 'تسجيل الخروج');
        if (ok) {
          this.auth.logout();
          this.checkAuthRoute();
        }
      });
    }

    const searchInput = document.getElementById('globalSearchInput');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        const term = e.target.value.trim().toLowerCase();
        if (term.length >= 2) {
          this.performGlobalSearch(term);
        }
      });
    }

    const mobileToggle = document.getElementById('sidebarToggleBtn');
    const sidebar = document.getElementById('mainSidebar');
    if (window.innerWidth > 900 && localStorage.getItem('cp_sidebar_collapsed') === '1') {
      document.body.classList.add('sidebar-collapsed');
    }
    if (mobileToggle && sidebar) {
      mobileToggle.addEventListener('click', () => {
        if (window.innerWidth <= 900) {
          sidebar.classList.toggle('mobile-open');
        } else {
          const collapsed = document.body.classList.toggle('sidebar-collapsed');
          localStorage.setItem('cp_sidebar_collapsed', collapsed ? '1' : '0');
        }
      });
    }
  }

  navigate(viewId) {
    this.currentView = viewId;

    document.querySelectorAll('.nav-item').forEach((item) => {
      item.classList.toggle('active', item.dataset.view === viewId);
    });

    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;

    const sidebar = document.getElementById('mainSidebar');
    if (sidebar) sidebar.classList.remove('mobile-open');

    switch (viewId) {
      case 'dashboard':
        pageContent.innerHTML = this.renderDashboardView();
        this.initDashboardCharts();
        this.loadDashboardRecentTransactions();
        break;
      case 'customers':
      case 'customer-balances':
        pageContent.innerHTML = this.renderCustomersView();
        this.loadCustomersLiveStats();
        break;
      case 'banks':
        pageContent.innerHTML = this.renderBanksView();
        if (this.firebase && !this._banksSyncedInSession) {
          this._banksSyncedInSession = true;
          this.firebase.fetchBankAccounts().then(banks => {
            if (Array.isArray(banks)) {
              const st = this.engine.getState();
              st.accounts.bankAccounts = banks;
              st.accounts.cachedBanksTotal = banks.reduce((sum, b) => sum + (Number(b.balance) || 0), 0);
              st.accounts.useRemoteSummaryBanks = false;
              this.engine.saveState(st);
              if (this.currentView === 'banks') {
                pageContent.innerHTML = this.renderBanksView();
              }
            }
          }).catch(() => {});
        }
        break;
      case 'bank-deposits':
        this.renderBankDepositsMonitorView();
        break;
      case 'cash':
        pageContent.innerHTML = this.renderCashView();
        break;
      case 'provider':
        pageContent.innerHTML = this.renderProviderView();
        break;
      case 'transactions':
        this.navigate('customers');
        return;
      case 'reports':
        pageContent.innerHTML = this.renderReportsView();
        break;
      case 'alerts':
        pageContent.innerHTML = this.renderAlertsView();
        break;
      case 'audit-logs':
        pageContent.innerHTML = this.renderAuditLogsView();
        break;
      case 'settlements':
        pageContent.innerHTML = this.renderSettlementsView();
        break;
      case 'settings':
        pageContent.innerHTML = this.renderSettingsView();
        break;
      case 'notifications':
        this.renderNotificationsView();
        break;
      case 'whatsapp-api':
        this.renderWhatsAppWebView();
        break;
      case 'pending-transactions':
        this.renderPendingTransactionsView();
        break;
      case 'rates-and-update':
      case 'rates':
      case 'app-config':
        this.renderRatesAndUpdateView();
        break;
      case 'advanced-commissions':
        this.renderAdvancedCommissionsView();
        break;
      case 'sms-templates':
        this.renderSmsTemplatesView();
        break;
      case 'packages':
        this.renderPackagesCatalogView();
        break;
      case 'service-control':
        this.renderServiceControlView();
        break;
      case 'ai-support':
        this.renderAiSupportView();
        break;
      case 'backup':
        if (window.BackupManager) window.BackupManager.render(this);
        break;
      default:
        pageContent.innerHTML = this.renderDashboardView();
        this.initDashboardCharts();
        this.loadDashboardRecentTransactions();
    }
  }

  renderCurrentView() {
    this.navigate(this.currentView || 'dashboard');
  }

  renderReconciliationNotice(summary) {
    const customersTotal = Number(summary.customersTotal) || 0;
    const totalGeneral = Number(summary.totalGeneral) || 0;
    const diff = customersTotal - totalGeneral;

    if (diff > 0.01) {
      return `
        <div class="accounting-notice-banner warning">
          <div class="notice-main-content">
            <div class="notice-icon-box warning-icon">
              <i class="fa-solid fa-triangle-exclamation"></i>
            </div>
            <div>
              <div class="notice-title warning-title">
                تنبيه: رصيد العملاء يفوق الأرصدة العامة
              </div>
              <div class="notice-desc">
                مبلغ رصيد العملاء (<strong style="color:var(--text-main);">${customersTotal.toLocaleString()} ريال</strong>) يتجاوز الأرصدة العامة المتوفرة (<strong style="color:var(--text-main);">${totalGeneral.toLocaleString()} ريال</strong>).
              </div>
            </div>
          </div>
          <div class="notice-diff-box">
            <span class="diff-label">فارق العجز:</span>
            <strong class="diff-amount">-${diff.toLocaleString()} ريال</strong>
          </div>
        </div>

      `;
    }

    if (diff < -0.01) {
      const surplus = totalGeneral - customersTotal;
      return `
        <div class="accounting-notice-banner surplus">
          <div class="notice-main-content">
            <div class="notice-icon-box surplus-icon">
              <i class="fa-solid fa-circle-check"></i>
            </div>
            <div>
              <div class="notice-title surplus-title">
                المحاسبة مطابقة: الأرصدة العامة تفوق رصيد العملاء
              </div>
              <div class="notice-desc">
                الأرصدة العامة المتوفرة (<strong style="color:var(--text-main);">${totalGeneral.toLocaleString()} ريال</strong>) تغطي التزامات العملاء (<strong style="color:var(--text-main);">${customersTotal.toLocaleString()} ريال</strong>) وتزيد عنها بفائض مالي.
              </div>
            </div>
          </div>
          <div class="surplus-diff-box">
            <span class="surplus-diff-label">فائض الأرصدة:</span>
            <strong class="surplus-diff-amount">+${surplus.toLocaleString()} ريال</strong>
          </div>
        </div>
      `;
    }

    return `
      <div class="accounting-notice-banner matched">
        <div class="notice-main-content">
          <div class="notice-icon-box matched-icon">
            <i class="fa-solid fa-shield-check"></i>
          </div>
          <div>
            <div class="notice-title matched-title">
              المحاسبة مطابقة 100%
            </div>
            <div class="notice-desc">
              الأرصدة العامة المتوفرة متطابقة بالكامل مع إجمالي التزامات أرصدة العملاء (${customersTotal.toLocaleString()} ريال).
            </div>
          </div>
        </div>
        <div class="notice-badge">
          <i class="fa-solid fa-check-double"></i> متطابقة تماماً (الفارق: 0 ريال)
        </div>
      </div>
    `;
  }

  renderDashboardView() {
    const summary = this.engine.getGeneralBalancesSummary();
    const audit = this.engine.getCustomersBalanceAudit();
    const state = this.engine.getState();
    const config = this.provider.getConfig();

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>لوحة الإدارة والتحكم المالي</h1>
        </div>
      </div>

      <!-- شريط ملاحظة: المحاسبة مطابقة (أخضر) / تنبيه بالفارق إذا فاق رصيد العملاء الأرصدة -->
      ${this.renderReconciliationNotice(summary)}

      <!-- 1. البطاقتان الرئيسيتان الكبيرتان في الأعلى (الأهم والأكبر) -->
      <div class="dashboard-hero-cards">
        <!-- بطاقة 1: رصيد العملاء -->
        <div class="hero-finance-card">
          <div class="card-header">
            <span>رصيد العملاء</span>
            <div class="card-icon-wrap customers-icon"><i class="fa-solid fa-users"></i></div>
          </div>
          <div class="card-body">
            <div class="card-value customers-val">
              ${summary.customersTotal.toLocaleString()} <span class="currency">ريال</span>
            </div>
          </div>
        </div>

        <!-- بطاقة 2: إجمالي الأرصدة (الأرصدة العامة: كاش + بنوك + مزود) -->
        <div class="hero-finance-card total-general-card">
          <div class="card-header">
            <span>إجمالي الأرصدة</span>
            <div class="card-icon-wrap total-icon"><i class="fa-solid fa-scale-balanced"></i></div>
          </div>
          <div class="card-body">
            <div class="card-value total-val">
              ${summary.totalGeneral.toLocaleString()} <span class="currency">ريال</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 2. البطاقات الثلاث الأصغر في الأسفل -->
      <div class="dashboard-sub-cards">
        <!-- بطاقة 1: رصيد المزود (الجنوب + الشمال + شبكات بيتي + الإجمالي) -->
        ${(() => {
          const disabledServices = Array.isArray(this.appConfigData?.disabled_services)
            ? this.appConfigData.disabled_services
            : [];
          const baityEnabled = !disabledServices.includes('baity_networks');
          const alwadiEnabled = !disabledServices.includes('alwadi');
          const hasSplit = state.accounts.providerSouthBalance !== undefined || state.accounts.providerNorthBalance !== undefined || state.accounts.providerBaityBalance !== undefined || state.accounts.providerAlwadiBalance !== undefined;
          const southVal = Number(state.accounts.providerSouthBalance ?? summary.provider ?? 0);
          const northVal = Number(state.accounts.providerNorthBalance ?? 0);
          const baityVal = Number(state.accounts.providerBaityBalance ?? 0);
          const alwadiVal = Number(state.accounts.providerAlwadiBalance ?? 0);
          const totalProviders = hasSplit
            ? (southVal + northVal + (baityEnabled ? baityVal : 0) + (alwadiEnabled ? alwadiVal : 0))
            : Number(summary.provider || 0);
          return `
        <div class="sub-finance-card provider-card" style="cursor:pointer;" onclick="app.toggleDashboardProviderDropdown(event)" title="انقر لعرض تفاصيل أرصدة المزودين">
          <div class="card-header" style="display:flex; justify-content:space-between; align-items:center;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span>رصيد المزود</span>
              <button type="button" class="box-action-link" style="font-size:11px; color:var(--primary); background:none; border:none; padding:0; cursor:pointer;" onclick="event.stopPropagation(); app.refreshProviderBalance()"><i class="fa-solid fa-arrows-rotate"></i> فحص حي</button>
            </div>
            <div class="card-icon-wrap provider-icon"><i class="fa-solid fa-tower-broadcast"></i></div>
          </div>
          <div class="card-body">
            <div class="card-value provider-val" id="dashboardProviderBalance">
              ${totalProviders.toLocaleString()} <span class="currency">ريال</span>
            </div>
            <button type="button" class="bank-dropdown-toggle-btn" id="providerDropdownToggleBtn">
              <span>تفاصيل المزودين</span>
              <i class="fa-solid fa-chevron-down" id="providerDropdownChevron"></i>
            </button>
            <div class="dashboard-bank-dropdown" id="dashboardProviderDropdown" style="display:none;" onclick="event.stopPropagation();">
              <div class="bank-mini-row">
                <span>رصيد المزود الجنوب</span>
                <strong>${southVal.toLocaleString()} ريال</strong>
              </div>
              <div class="bank-mini-row">
                <span>رصيد المزود الشمال</span>
                <strong>${northVal.toLocaleString()} ريال</strong>
              </div>
              ${baityEnabled ? `
              <div class="bank-mini-row">
                <span>رصيد المزود - شبكات</span>
                <strong>${baityVal.toLocaleString()} ريال</strong>
              </div>
              ` : ''}
              ${alwadiEnabled ? `
              <div class="bank-mini-row">
                <span>رصيد المزود - منظومة الوادي</span>
                <strong>${alwadiVal.toLocaleString()} ريال</strong>
              </div>
              ` : ''}
            </div>
          </div>
        </div>
          `;
        })()}

        <!-- بطاقة 2: رصيد الكاش -->
        <div class="sub-finance-card cash-card">
          <div class="card-header">
            <span>رصيد الكاش</span>
            <div class="card-icon-wrap cash-icon"><i class="fa-solid fa-money-bill-wave"></i></div>
          </div>
          <div class="card-body">
            <div class="card-value cash-val">
              ${summary.cash.toLocaleString()} <span class="currency">ريال</span>
            </div>
          </div>
        </div>

        <!-- بطاقة 3: رصيد الحسابات (مع زر القائمة المنسدلة لإظهار كل حساب ورصيده) -->
        <div class="sub-finance-card banks-card" style="cursor:pointer;" onclick="app.toggleDashboardBankDropdown(event)">
          <div class="card-header">
            <span>رصيد الحسابات</span>
            <div class="card-icon-wrap banks-icon"><i class="fa-solid fa-building-columns"></i></div>
          </div>
          <div class="card-body">
            <div class="card-value banks-val">
              ${summary.banks.toLocaleString()} <span class="currency">ريال</span>
            </div>
            <button type="button" class="bank-dropdown-toggle-btn" id="bankDropdownToggleBtn">
              <span>قائمة الحسابات</span>
              <i class="fa-solid fa-chevron-down" id="bankDropdownChevron"></i>
            </button>
            <div class="dashboard-bank-dropdown" id="dashboardBankDropdown" style="display:none;" onclick="event.stopPropagation();">
              ${(state.accounts.bankAccounts || []).map(b => `
                <div class="bank-mini-row">
                  <span>${b.bankName}</span>
                  <strong>${Number(b.balance).toLocaleString()} ريال</strong>
                </div>
              `).join('')}
              <div class="bank-mini-row" style="border-top:1px dashed #e2e8f0; padding-top:6px; margin-top:4px;">
                <span style="color:#d97706; font-weight:700;">الديون (${(state.accounts.debts || []).length})</span>
                <strong style="color:#d97706;">${((state.accounts.debts || []).reduce((s, d) => s + (Number(d.amount) || 0), 0)).toLocaleString()} ريال</strong>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- قسم الرسم البياني للحركات المالية وتوزيع السيولة -->
      <div class="content-box" style="margin-bottom: 20px;">
        <div class="box-title-row">
          <h3><i class="fa-solid fa-chart-line" style="color:var(--primary); margin-left:8px;"></i> نظرة عامة على التدفقات المالية وتوزيع السيولة</h3>
        </div>
        <div style="height: 280px; position: relative;">
          <canvas id="financeOverviewChart"></canvas>
        </div>
      </div>

      <!-- جدول آخر 30 عملية للعملاء (تصميم مطابق لكشف حساب العميل مباشرة من فايرستور) -->
      <div class="content-box">
        <div class="box-title-row">
          <h3><i class="fa-solid fa-receipt" style="color:var(--primary); margin-left:8px;"></i> آخر 30 عملية للعملاء</h3>
          <a class="box-action-link" onclick="app.navigate('transactions')">عرض سجل كل العمليات <i class="fa-solid fa-arrow-left"></i></a>
        </div>
        <div class="table-responsive" style="border:1px solid var(--border-light); border-radius:var(--radius-sm);">
          <table class="finance-table" style="margin:0; font-size:12.5px; width:100%;">
            <thead>
              <tr>
                <th>التاريخ والوقت</th>
                <th>العميل</th>
                <th>نوع العملية</th>
                <th>الخدمة</th>
                <th>المبلغ</th>
                <th>الرصيد الحالي</th>
                <th>الحالة</th>
                <th>البيان / الوجهة</th>
                <th>رقم العملية</th>
                <th>رقم الجوال</th>
                <th>تحديث الحالة</th>
              </tr>
            </thead>
            <tbody id="dashboardRecentTrxBody">
              ${this._recentTrxLoadedOnce
                ? this.renderStatementTableRows(this.liveRecentTransactions, { showCustomer: true, emptyText: 'لا توجد عمليات مسجلة في فايرستور حالياً' })
                : '<tr><td colspan="11" style="text-align:center; color:var(--text-muted); padding:24px;"><i class="fa-solid fa-spinner fa-spin" style="margin-left:6px;"></i> جاري جلب آخر 30 عملية من فايرستور...</td></tr>'}
            </tbody>
          </table>
        </div>

      </div>
    `;
  }

  getOperationStatusKey(op) {
    const s = String(op?.status || '').toLowerCase().trim();
    if (s === 'pending') return 'pending';
    if (s === 'failed' || s === 'error') return 'failed';
    if (s === 'cancelled' || s === 'canceled' || s === 'rejected') return 'cancelled';
    return 'completed';
  }

  escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  renderStatementTableRows(ops = [], { showCustomer = false, customerUid = '', emptyText = 'لا توجد أي حركات مسجلة' } = {}) {
    const colCount = 11;
    if (!ops || ops.length === 0) {
      return `<tr><td colspan="${colCount}" style="text-align:center; color:var(--text-muted); padding:28px;">${this.escapeHtml(emptyText)}</td></tr>`;
    }
    return ops.map(op => {
      const statusKey = this.getOperationStatusKey(op);
      const isDebit = op.direction === 'debit' || op.type === 'customer_withdraw' || /سحب/i.test(String(op.typeName || op.category || op.network || ''));
      const opId = String(op.id || op.trxId || '').replace(/'/g, "\\'");
      const opUid = String(op.customerId || customerUid || '').replace(/'/g, "\\'");
      const serviceLabel = String(op.network || op.category || op.typeName || '—').trim() || '—';

      let amountColor = 'var(--text-muted)';
      let amountPrefix = '';
      if (statusKey === 'completed') {
        amountColor = isDebit ? 'var(--danger-text)' : 'var(--success-text)';
        amountPrefix = isDebit ? '-' : '+';
      } else if (statusKey === 'pending') {
        amountColor = '#f59e0b';
        amountPrefix = isDebit ? '-' : '+';
      }

      let statusHtml = '<span style="color:#10b981; font-weight:700;">ناجحة</span>';
      if (statusKey === 'failed') {
        statusHtml = '<span style="color:#ef4444; font-weight:700;">فاشلة</span>';
      } else if (statusKey === 'cancelled') {
        statusHtml = '<span style="color:var(--text-muted); font-weight:700;">ملغاة</span>';
      } else if (statusKey === 'pending') {
        statusHtml = '<span style="color:#f59e0b; font-weight:700;">قيد الانتظار</span>';
      }

      const isPendingDeposit = statusKey === 'pending' && op.type === 'customer_deposit';
      let actionHtml = '—';
      if (opId && opUid) {
        if (isPendingDeposit) {
          actionHtml = `
            <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
              <button class="btn-bank-action" style="color:#10b981; border-color:rgba(16,185,129,0.4); background:rgba(16,185,129,0.08); padding:3px 8px; font-size:11px;" onclick="app.approvePendingDeposit('${opUid}', '${opId}')">
                موافق
              </button>
              <button class="btn-bank-action" style="color:#ef4444; border-color:rgba(239,68,68,0.4); background:rgba(239,68,68,0.08); padding:3px 8px; font-size:11px;" onclick="app.rejectPendingDeposit('${opUid}', '${opId}')">
                إلغاء
              </button>
            </div>
          `;
        } else if (statusKey === 'pending') {
          actionHtml = `
            <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
              <button class="btn-bank-action" style="color:#10b981; border-color:rgba(16,185,129,0.4); background:rgba(16,185,129,0.08); padding:3px 8px; font-size:11px;" onclick="app.updateTransactionStatusFromUI('${opUid}', '${opId}', 'completed')">
                ناجحة
              </button>
              <button class="btn-bank-action" style="color:#ef4444; border-color:rgba(239,68,68,0.4); background:rgba(239,68,68,0.08); padding:3px 8px; font-size:11px;" onclick="app.updateTransactionStatusFromUI('${opUid}', '${opId}', 'failed')">
                فاشلة
              </button>
            </div>
          `;
        } else if (statusKey === 'completed') {
          actionHtml = `
            <button class="btn-bank-action" style="color:#ef4444; border-color:rgba(239,68,68,0.4); background:rgba(239,68,68,0.08); padding:3px 8px; font-size:11px;" onclick="app.updateTransactionStatusFromUI('${opUid}', '${opId}', 'failed')">
              تحويل لفاشلة
            </button>
          `;
        } else {
          actionHtml = `
            <button class="btn-bank-action" style="color:#10b981; border-color:rgba(16,185,129,0.4); background:rgba(16,185,129,0.08); padding:3px 8px; font-size:11px;" onclick="app.updateTransactionStatusFromUI('${opUid}', '${opId}', 'completed')">
              تحويل لناجحة
            </button>
          `;
        }
        if (!showCustomer) {
          const delBtn = `<button class="btn-bank-action" style="color:#dc2626; border-color:rgba(220,38,38,0.4); background:rgba(220,38,38,0.08); padding:3px 7px; font-size:11px;" title="حذف العملية من الكشف والموحد" onclick="app.deleteCustomerTransactionFromStatement('${opUid}', '${opId}')"><i class="fa-solid fa-trash-can"></i></button>`;
          actionHtml = `<div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">${actionHtml}${delBtn}</div>`;
        }
      }

      const currentBalVal = Number(op.sourceBalanceAfter !== undefined ? op.sourceBalanceAfter : (op.sourceBalanceBefore || 0));
      const cleanCustName = String(op.customerName || op.sourceName || '—').replace(/^العميل:\s*/, '').trim() || '—';
      const cleanDest = this.escapeHtml(op.destinationName || op.notes || '—');

      return `
        <tr>
          ${!showCustomer ? `<td style="text-align:center; width:34px;"><input type="checkbox" class="stmt-op-cb" value="${this.escapeHtml(opId)}" onchange="app.updateStatementBulkDeleteBtn()" ${opId ? '' : 'disabled'} style="cursor:pointer; width:15px; height:15px;" /></td>` : ''}
          <td style="font-size:11px; white-space:nowrap;">${this.escapeHtml(op.date || '—')}</td>
          ${showCustomer ? `<td style="white-space:nowrap; font-weight:700; color:var(--text-main);">${this.escapeHtml(cleanCustName)}</td>` : ''}
          <td style="white-space:normal; font-weight:700; color:var(--text-main);">${this.escapeHtml(op.typeName || '—')}</td>
          <td style="white-space:nowrap; font-weight:700; color:#0284c7;">
            <span style="background:rgba(2,132,199,0.1); padding:3px 8px; border-radius:8px; font-size:11.5px;">${this.escapeHtml(serviceLabel)}</span>
          </td>
          <td style="font-weight:800; white-space:nowrap; color:${amountColor};">
            ${amountPrefix}${Number(op.amount || 0).toLocaleString()} ريال
          </td>
          <td style="font-size:11.5px; font-weight:700; white-space:nowrap;">${currentBalVal.toLocaleString()}</td>
          <td style="font-size:11.5px; white-space:nowrap;">${statusHtml}</td>
          <td style="font-size:11.5px; white-space:normal; word-break:break-word; min-width:200px;">${cleanDest}</td>
          <td style="font-family:monospace; font-size:11px; color:var(--text-muted); white-space:nowrap;">${this.escapeHtml(op.trxId || op.id || '—')}</td>
          <td style="font-family:monospace; font-size:11px; color:var(--text-main); white-space:nowrap;">${this.escapeHtml(op.targetPhone || '—')}</td>
          <td style="white-space:nowrap;">${actionHtml}</td>
        </tr>
      `;
    }).join('');
  }

  async loadDashboardRecentTransactions() {
    if (!this.firebase) return;
    if (!this._recentTrxPromise) {
      this._recentTrxPromise = this.firebase.fetchLiveRecentTransactions(30)
        .finally(() => {
          this._recentTrxPromise = null;
        });
    }
    try {
      const recent = await this._recentTrxPromise;
      this.liveRecentTransactions = Array.isArray(recent) ? recent : [];
      this._recentTrxLoadedOnce = true;
      const tbody = document.getElementById('dashboardRecentTrxBody');
      if (tbody && this.currentView === 'dashboard') {
        tbody.innerHTML = this.renderStatementTableRows(this.liveRecentTransactions, {
          showCustomer: true,
          emptyText: 'لا توجد عمليات مسجلة في فايرستور حالياً'
        });
      }
    } catch (e) {
      console.warn('Could not load recent transactions from Firestore:', e);
      const tbody = document.getElementById('dashboardRecentTrxBody');
      if (tbody && this.currentView === 'dashboard' && !this._recentTrxLoadedOnce) {
        tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; color:var(--danger-text); padding:24px;">تعذر جلب آخر العمليات من فايرستور</td></tr>';
      }
    }
  }

  initDashboardCharts() {
    const ctx = document.getElementById('financeOverviewChart');
    if (!ctx) return;

    if (this.chartInstance) {
      this.chartInstance.destroy();
    }

    const summary = this.engine.getGeneralBalancesSummary();
    const isDark = document.body.classList.contains('dark-mode');

    this.chartInstance = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: [
          'أرصدة العملاء',
          'رصيد المزود',
          'الكاش',
          'الحسابات البنكية'
        ],
        datasets: [
          {
            label: 'المبلغ (ريال يمني)',
            data: [
              summary.customersTotal,
              summary.provider,
              summary.cash,
              summary.banks
            ],
            backgroundColor: [
              '#0F4CAF', // أرصدة العملاء
              '#0284C7', // المزود
              '#10B981', // الكاش
              '#8B5CF6'  // البنوك
            ],
            borderRadius: 8,
            borderSkipped: false
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            rtl: true,
            callbacks: {
              label: (item) => `${item.raw.toLocaleString()} ريال يمني`
            }
          }
        },
        scales: {
          x: {
            ticks: {
              color: isDark ? '#CBD5E1' : '#475569',
              font: { family: 'Almarai', size: 12, weight: '700' }
            },
            grid: { display: false }
          },
          y: {
            beginAtZero: true,
            ticks: {
              color: isDark ? '#94A3B8' : '#64748B',
              font: { family: 'Almarai', size: 11 },
              callback: (val) => `${(val / 1000).toLocaleString('en-US')} ألف`
            },
            grid: {
              color: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.05)'
            }
          }
        }
      }
    });
  }

  async loadCustomersLiveStats(forceRefresh = false) {
    if (!this.firebase) return;
    if (!this._customersStatsPromise) {
      this._customersStatsPromise = (async () => {
        const customers = await this.firebase.fetchCustomers(forceRefresh);
        if (!Array.isArray(customers)) return null;
        const st = this.engine.getState();
        st.customers = customers;
        let metaTotal = this.firebase._customersMeta?.totalBalance;
        if (metaTotal !== null && metaTotal !== undefined) {
          if (
            this._liveAggCustomersTotal !== undefined &&
            Math.abs(this._liveAggCustomersTotal - Number(metaTotal)) > 0.01 &&
            !this._reconciledDirectoryInSession
          ) {
            this._reconciledDirectoryInSession = true;
            const healedTotal = await this.firebase.reconcileCustomersDirectoryBalances(customers).catch(() => null);
            if (healedTotal !== null && healedTotal !== undefined) {
              metaTotal = healedTotal;
            }
          }
          const prevTotal = Number(st.accounts.cachedCustomersTotal || 0);
          const newTotal = Number(metaTotal) || 0;
          st.accounts.cachedCustomersTotal = newTotal;
          st.accounts.useRemoteSummaryCustomers = false;
          if (this.firebase._summaryLoaded && Math.abs(newTotal - prevTotal) > 0.001) {
            this.firebase.saveFinanceSummary({ customersTotal: newTotal }).catch(() => null);
          }
        }
        this.engine.saveState(st);
        return customers;
      })().finally(() => {
        this._customersStatsPromise = null;
      });
    }
    try {
      const customers = await this._customersStatsPromise;
      if (customers && (this.currentView === 'customers' || this.currentView === 'customer-balances')) {
        const pageContent = document.getElementById('pageContentContainer');
        if (pageContent) pageContent.innerHTML = this.renderCustomersView();
      }
    } catch (e) {
      console.warn('Could not load live customer stats:', e);
    }
  }

  // ========================================================
  // 2. صفحة العملاء وتفاصيل كشف الحساب
  // ========================================================
  renderCustomersView() {
    const state = this.engine.getState();
    const allCustomers = state.customers || [];
    this.ensureNetworkOwnersLoaded();

    const noData = this._networkOwnersData || { networks: [], withdrawals: [] };
    const ownerUidSet = new Set();
    (noData.networks || []).forEach(n => { if (n.ownerUid) ownerUidSet.add(n.ownerUid); });
    (noData.withdrawals || []).forEach(w => { if (w.ownerUid) ownerUidSet.add(w.ownerUid); });

    const custFilter = this._customersFilter || 'all';
    let regularCustomers = [...allCustomers];
    if (custFilter === 'has_balance') {
      regularCustomers = regularCustomers.filter(c => (Number(c.balance) || 0) > 0);
    } else if (custFilter === 'under_5k') {
      regularCustomers = regularCustomers.filter(c => (Number(c.balance) || 0) < 5000);
    }
    regularCustomers.sort((a, b) => {
      const ba = Number(a.balance) || 0;
      const bb = Number(b.balance) || 0;
      if (custFilter === 'balance_desc') return bb - ba;
      if (custFilter === 'balance_asc') return ba - bb;
      if (custFilter === 'under_5k') {
        const aHas = ba > 0 ? 1 : 0;
        const bHas = bb > 0 ? 1 : 0;
        if (aHas !== bHas) return bHas - aHas;
        if (bb !== ba) return bb - ba;
      }
      const ca = Date.parse(String(a.createdAt || '')) || 0;
      const cb = Date.parse(String(b.createdAt || '')) || 0;
      if (cb !== ca) return cb - ca;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
    const meta = this.firebase?._customersMeta || {};
    const totalCustCount = meta.totalCount ?? regularCustomers.length;
    const regularBalanceSum = meta.totalBalance ?? regularCustomers.reduce((s, c) => s + (Number(c.balance) || 0), 0);
    const hasMoreCustomers = Boolean(meta.nextPageToken);
    const pendingNetsCount = (noData.networks || []).filter(n => n.status === 'pending').length;
    const pendingWdCount = (noData.withdrawals || []).filter(w => w.status === 'pending').length;
    const isNetworkTab = this._customersSubTab === 'network_owners';

    return `
      <div class="page-header" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
        <div class="page-title-box">
          <h1>حسابات وأرصدة العملاء ومالكين الشبكات</h1>
        </div>
        <button class="btn-primary" onclick="app.refreshCustomersFromCloud(this)" style="padding:9px 16px; border-radius:10px; font-weight:700; font-size:13px;">
          <i class="fa-solid fa-arrows-rotate" style="margin-left:6px;"></i> تحديث العملاء
        </button>
      </div>

      <!-- تبويبات عزل العملاء العاديين عن مالكين الشبكات -->
      <div style="display:flex; gap:10px; flex-wrap:wrap; margin-bottom:18px;">
        <button class="btn-bank-action" onclick="app.switchCustomersSubTab('regular')"
          style="padding:10px 18px; border-radius:12px; font-size:13.5px; font-weight:800; ${!isNetworkTab ? 'background:var(--primary); color:#fff; border-color:var(--primary);' : 'background:#fff; color:var(--text-main);'}">
          <i class="fa-solid fa-users"></i> العملاء العاديين (${totalCustCount})
        </button>
        <button class="btn-bank-action" onclick="app.switchCustomersSubTab('network_owners')"
          style="padding:10px 18px; border-radius:12px; font-size:13.5px; font-weight:800; ${isNetworkTab ? 'background:var(--primary); color:#fff; border-color:var(--primary);' : 'background:#fff; color:var(--text-main);'}">
          <i class="fa-solid fa-wifi"></i> مالكين الشبكات (${(noData.networks || []).length})
          ${(pendingNetsCount + pendingWdCount) > 0
            ? `<span style="background:${isNetworkTab ? '#fff' : '#dc2626'}; color:${isNetworkTab ? 'var(--primary)' : '#fff'}; padding:2px 7px; border-radius:10px; font-size:11px; margin-right:6px;">${pendingNetsCount + pendingWdCount} معلق</span>`
            : ''}
        </button>
      </div>

      ${isNetworkTab ? this.renderNetworkOwnersTab(allCustomers) : `
      <!-- شريط المطابقة السريع -->
      <div class="audit-reconciliation-banner" style="margin-bottom:18px;">
        <div class="reconcile-info">
          <div class="reconcile-icon"><i class="fa-solid fa-users"></i></div>
          <div class="reconcile-text">
            <h4>إجمالي أرصدة العملاء العاديين: ${regularBalanceSum.toLocaleString()} ريال</h4>
          </div>
        </div>
      </div>

      <div class="content-box">
        <div class="box-title-row" style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <div style="position:relative; width: 290px;">
              <input type="text" id="customerSearchInput" placeholder="بحث بالاسم أو الهاتف أو الحساب..."
                oninput="app.filterCustomersTable(this.value)"
                class="form-control" style="padding-right:38px; border-radius:20px; font-size:13px;" />
              <i class="fa-solid fa-magnifying-glass" style="position:absolute; right:14px; top:50%; transform:translateY(-50%); color:var(--text-muted);"></i>
            </div>
            <select id="customerFilterSelect" onchange="app.setCustomersFilter(this.value)" class="form-control" style="width:auto; min-width:200px; border-radius:20px; font-size:12.5px; font-weight:700; padding:6px 14px;">
              <option value="all" ${custFilter === 'all' ? 'selected' : ''}>الكل (الأحدث أولاً)</option>
              <option value="has_balance" ${custFilter === 'has_balance' ? 'selected' : ''}>الذين معهم رصيد فقط</option>
              <option value="under_5k" ${custFilter === 'under_5k' ? 'selected' : ''}>الرصيد أقل من 5000</option>
              <option value="balance_desc" ${custFilter === 'balance_desc' ? 'selected' : ''}>الرصيد: من الأكبر إلى الأصغر</option>
              <option value="balance_asc" ${custFilter === 'balance_asc' ? 'selected' : ''}>الرصيد: من الأصغر إلى الأكبر</option>
            </select>
          </div>
          <span style="font-size:13px; color:var(--text-muted);">${totalCustCount} عميل عادي (المعروض ${regularCustomers.length})</span>
        </div>

        <div class="table-responsive">
          <table class="finance-table" id="customersMainTable">
            <thead>
              <tr>
                <th>العميل</th>
                <th>رقم الهاتف</th>
                <th>رقم الحساب</th>
                <th>الرصيد الحالي</th>
                <th>إجمالي الإيداعات</th>
                <th>إجمالي العمليات</th>
                <th>آخر حركة</th>
                <th>الحالة</th>
                <th>إجراءات</th>
              </tr>
            </thead>
            <tbody>
              ${regularCustomers.map(c => {
                const isAgent = Boolean(c.agentEnabled);
                const subs = isAgent
                  ? regularCustomers.filter(sub => String(sub.parentAgentId || '') === String(c.id))
                  : [];
                const subCount = Math.max(Number(c.subordinatesCount || 0), subs.length);
                const isExpanded = isAgent && this._expandedAgentIds && this._expandedAgentIds.has(c.id);
                const parentAgent = c.parentAgentId
                  ? allCustomers.find(a => String(a.id) === String(c.parentAgentId))
                  : null;
                return `
                <tr id="cust-row-${c.id}" class="customer-main-row" style="cursor:pointer;" onclick="app.showCustomerDetails('${c.id}')" title="اضغط لعرض كشف حساب وعمليات العميل مباشرة من فايربيس">
                  <td>
                    <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                      <span style="font-weight:800; color:var(--text-main);">${c.name}</span>
                      ${isAgent ? `
                        <span style="display:inline-flex; align-items:center; gap:4px; background:rgba(16,185,129,0.14); color:#059669; border:1px solid rgba(16,185,129,0.35); padding:2px 8px; border-radius:999px; font-size:11px; font-weight:800;">
                          <i class="fa-solid fa-user-tie"></i> وكيل
                        </span>
                        <button type="button" class="btn-bank-action" style="padding:2px 8px; font-size:11px; border-radius:8px; color:#059669; border-color:rgba(16,185,129,0.35); background:#ecfdf5;" onclick="event.stopPropagation(); app.toggleAgentSubordinates('${c.id}')" title="عرض العملاء التابعين للوكيل (${subCount})">
                          <i class="fa-solid ${isExpanded ? 'fa-chevron-up' : 'fa-chevron-down'}"></i> ${subCount}
                        </button>
                      ` : ''}
                    </div>
                    ${parentAgent ? `<div style="font-size:11px; color:#059669; margin-top:2px; font-weight:700;"><i class="fa-solid fa-diagram-project"></i> تابع للوكيل: ${this.escapeHtml(parentAgent.name)}</div>` : ''}
                  </td>
                  <td style="font-family:monospace; font-weight:700;">${c.phone}</td>
                  <td><span class="tag-pill">${c.accountNumber}</span></td>
                  <td class="trx-amount-cell positive">${Number(c.balance).toLocaleString()} ريال</td>
                  <td>${Number(c.totalDeposits || 0).toLocaleString()} ريال</td>
                  <td><span class="tag-pill">${c.totalOperations || 0} عملية</span></td>
                  <td style="font-size:11.5px; color:var(--text-muted);">
                    ${c.lastOperationName
                      ? `<div style="font-weight:700; color:var(--text-main);">${c.lastOperationName}</div>${c.lastOperationAt ? `<div style="font-size:10.5px; color:var(--text-muted); margin-top:2px;">${c.lastOperationAt}</div>` : ''}`
                      : (c.lastOperationAt || '—')}
                  </td>
                  <td>
                    ${(c.status === 'suspended' || c.isSuspended)
                      ? `<span class="status-pill" style="background:rgba(239,68,68,0.12); color:#dc2626; border:1px solid rgba(239,68,68,0.3);">موقوف</span>`
                      : `<span class="status-pill active">نشط</span>`}
                  </td>
                  <td onclick="event.stopPropagation();">
                    <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                      <button class="btn-bank-action" onclick="event.stopPropagation(); app.showCustomerDetails('${c.id}')" title="كشف الحساب والعمليات">
                        <i class="fa-solid fa-file-invoice"></i> كشف
                      </button>
                      <button class="btn-bank-action" style="color:var(--primary);" onclick="event.stopPropagation(); app.openRechargeForCustomer('${c.id}')" title="شحن رصيد العميل">
                        <i class="fa-solid fa-bolt"></i> شحن
                      </button>
                      <button class="btn-bank-action" style="color:#d97706; border-color:rgba(217,119,6,0.35); background:rgba(217,119,6,0.08);" onclick="event.stopPropagation(); app.openWithdrawForCustomer('${c.id}')" title="سحب من رصيد العميل">
                        <i class="fa-solid fa-hand-holding-dollar"></i> سحب
                      </button>
                      ${(c.status === 'suspended' || c.isSuspended)
                        ? `<button class="btn-bank-action" style="color:#059669; border-color:rgba(5,150,105,0.35); background:rgba(5,150,105,0.08);" onclick="event.stopPropagation(); app.toggleCustomerSuspendConfirm('${c.id}', false)" title="إعادة تفعيل الحساب داخل التطبيق">
                            <i class="fa-solid fa-circle-check"></i> تفعيل
                          </button>`
                        : `<button class="btn-bank-action" style="color:#ea580c; border-color:rgba(234,88,12,0.35); background:rgba(234,88,12,0.08);" onclick="event.stopPropagation(); app.toggleCustomerSuspendConfirm('${c.id}', true)" title="توقيف الحساب ومنعه من تنفيذ أي عملية داخل التطبيق">
                            <i class="fa-solid fa-ban"></i> توقيف
                          </button>`}
                      <button class="btn-bank-action" style="color:#ef4444; border-color:rgba(239,68,68,0.35); background:rgba(239,68,68,0.08);" onclick="event.stopPropagation(); app.deleteCustomerConfirm('${c.id}')" title="حذف العميل وعملياته نهائياً من قاعدة البيانات">
                        <i class="fa-solid fa-trash-can"></i> حذف
                      </button>
                    </div>
                  </td>
                </tr>
                ${isExpanded ? `
                <tr class="agent-sub-row" style="background:#f0fdf4;">
                  <td colspan="9" style="padding:14px 18px; border-bottom:2px solid #bbf7d0;">
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:10px;">
                      <div style="font-weight:800; color:#065f46; font-size:13.5px;">
                        <i class="fa-solid fa-users-between-lines"></i> العملاء التابعين للوكيل ${this.escapeHtml(c.name)} (${subs.length})
                      </div>
                      <button type="button" class="btn-primary" style="padding:6px 14px; font-size:12.5px; background:#059669;" onclick="app.openLinkAgentCustomerModal('${c.id}')">
                        <i class="fa-solid fa-user-plus"></i> إضافة عميل تابع للوكيل
                      </button>
                    </div>
                    ${subs.length === 0 ? `
                      <div style="color:#6b7280; font-size:12.5px; padding:8px 0;">لا يوجد عملاء تابعين لهذا الوكيل حالياً. يمكنك إضافة أو ربط عميل من الزر أعلاه.</div>
                    ` : `
                      <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(260px, 1fr)); gap:10px;">
                        ${subs.map(sub => `
                          <div style="background:#fff; border:1px solid #d1fae5; border-radius:10px; padding:10px 12px; display:flex; justify-content:space-between; align-items:center; gap:8px;">
                            <div style="cursor:pointer;" onclick="app.showCustomerDetails('${sub.id}')">
                              <div style="font-weight:800; font-size:13px; color:var(--text-main);">${this.escapeHtml(sub.name)}</div>
                              <div style="font-size:11.5px; color:var(--text-muted); font-family:monospace;">${this.escapeHtml(sub.phone)} • ${this.escapeHtml(sub.accountNumber)}</div>
                              <div style="font-size:12px; font-weight:700; color:#059669; margin-top:2px;">الرصيد: ${Number(sub.balance || 0).toLocaleString()} ريال</div>
                            </div>
                            <div style="display:flex; flex-direction:column; gap:4px;">
                              <button type="button" class="btn-bank-action" style="padding:3px 8px; font-size:11px;" onclick="app.showCustomerDetails('${sub.id}')">كشف</button>
                              <button type="button" class="btn-bank-action" style="padding:3px 8px; font-size:11px; color:#dc2626;" onclick="app.unlinkCustomerFromAgent('${sub.id}', '${c.id}')">فك الربط</button>
                            </div>
                          </div>
                        `).join('')}
                      </div>
                    `}
                  </td>
                </tr>
                ` : ''}
              `;
              }).join('')}
            </tbody>
          </table>
        </div>
        ${hasMoreCustomers ? `
          <div style="text-align:center; padding:14px 0 4px;">
            <button type="button" class="btn-secondary" onclick="app.loadMoreCustomersFromCloud(this)" style="padding:9px 22px; border-radius:10px; font-weight:700; font-size:13px;">
              <i class="fa-solid fa-angles-down" style="margin-left:6px;"></i> تحميل المزيد (20 عميل)
            </button>
          </div>
        ` : ''}
      </div>
      `}
    `;
  }

  async toggleAgentSubordinates(agentUid) {
    if (!this._expandedAgentIds) this._expandedAgentIds = new Set();
    if (!this._fetchedAgentSubs) this._fetchedAgentSubs = new Set();
    if (this._expandedAgentIds.has(agentUid)) {
      this._expandedAgentIds.delete(agentUid);
    } else {
      this._expandedAgentIds.add(agentUid);
      if (!this._fetchedAgentSubs.has(agentUid) && this.firebase?.fetchAgentSubordinates) {
        this._fetchedAgentSubs.add(agentUid);
        this.firebase.fetchAgentSubordinates(agentUid).then(subs => {
          if (!Array.isArray(subs) || subs.length === 0) return;
          const st = this.engine.getState();
          const seen = new Set((st.customers || []).map(c => String(c.uid || c.id)));
          let changed = false;
          subs.forEach(s => {
            const id = String(s.uid || s.id);
            if (id && !seen.has(id)) {
              seen.add(id);
              st.customers.push(s);
              changed = true;
            }
          });
          if (changed) {
            this.engine.saveState(st);
            const pc = document.getElementById('pageContentContainer');
            if (pc && (this.currentView === 'customers' || this.currentView === 'customer-balances')) {
              pc.innerHTML = this.renderCustomersView();
            }
          }
        }).catch(() => {});
      }
    }
    const pageContent = document.getElementById('pageContentContainer');
    if (pageContent && (this.currentView === 'customers' || this.currentView === 'customer-balances')) {
      pageContent.innerHTML = this.renderCustomersView();
    }
  }

  async unlinkCustomerFromAgent(customerUid, agentUid) {
    try {
      await window.firebaseService.assignCustomerToAgent(customerUid, '', '');
      const cust = (this.engine.getState().customers || []).find(c => c.id === customerUid);
      if (cust) cust.parentAgentId = '';
      if (window.showToast) window.showToast('تم فك ارتباط العميل بالوكيل', 'success');
      const pageContent = document.getElementById('pageContentContainer');
      if (pageContent && (this.currentView === 'customers' || this.currentView === 'customer-balances')) {
        pageContent.innerHTML = this.renderCustomersView();
      }
    } catch (e) {
      if (window.showToast) window.showToast(e.message || 'تعذر فك الربط', 'error');
    }
  }

  openLinkAgentCustomerModal(agentUid) {
    const allCustomers = this.engine.getState().customers || [];
    const agent = allCustomers.find(c => c.id === agentUid);
    if (!agent) return;

    const eligible = allCustomers.filter(c =>
      c.id !== agentUid &&
      !c.agentEnabled &&
      String(c.parentAgentId || '') !== String(agentUid)
    );

    let overlay = document.getElementById('linkAgentCustomerModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'linkAgentCustomerModal';
      overlay.className = 'modal-overlay active';
      overlay.innerHTML = `
        <div class="modal-dialog" style="max-width:560px; width:95%;">
          <div class="modal-header">
            <h3 id="linkAgentCustomerTitle"><i class="fa-solid fa-user-plus"></i> إضافة عميل تابع للوكيل</h3>
            <button class="modal-close" onclick="app.closeModal('linkAgentCustomerModal')">&times;</button>
          </div>
          <div id="linkAgentCustomerBody" class="modal-body" style="max-height:78vh; overflow-y:auto;"></div>
        </div>
      `;
      document.body.appendChild(overlay);
    } else {
      overlay.classList.add('active');
    }

    const titleEl = document.getElementById('linkAgentCustomerTitle');
    const bodyEl = document.getElementById('linkAgentCustomerBody');
    if (titleEl) {
      titleEl.innerHTML = `<i class="fa-solid fa-user-plus"></i> إضافة عميل للوكيل: ${this.escapeHtml(agent.name)}`;
    }
    if (bodyEl) {
      bodyEl.innerHTML = `
        <div style="background:#f8fafc; border:1px solid var(--border-light); border-radius:12px; padding:14px; margin-bottom:16px;">
          <h4 style="margin:0 0 10px 0; font-size:14px; font-weight:800;">1) ربط عميل مسجل حالياً</h4>
          <select id="existingCustomerToLinkSelect" class="form-control" style="margin-bottom:10px;">
            <option value="">-- اختر العميل --</option>
            ${eligible.map(c => `<option value="${c.id}">${this.escapeHtml(c.name)} (${this.escapeHtml(c.phone)})${c.parentAgentId ? ' — مرتبط بوكيل آخر' : ''}</option>`).join('')}
          </select>
          <button type="button" class="btn-primary" style="width:100%;" onclick="app.submitLinkExistingCustomer('${agentUid}')">
            <i class="fa-solid fa-link"></i> ربط العميل بالوكيل
          </button>
        </div>

        <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:12px; padding:14px;">
          <h4 style="margin:0 0 10px 0; font-size:14px; font-weight:800; color:#065f46;">2) أو إنشاء عميل جديد تابع للوكيل</h4>
          <div style="display:flex; flex-direction:column; gap:10px;">
            <input type="text" id="newAgentCustName" name="agent_cust_fullname" autocomplete="off" class="form-control" placeholder="الاسم الرباعي للعميل" />
            <input type="text" id="newAgentCustPhone" name="agent_cust_phone" autocomplete="off" class="form-control" placeholder="رقم الجوال (9 أرقام يبدأ بـ 7)" />
            <input type="password" id="newAgentCustPass" name="agent_cust_pass" autocomplete="new-password" class="form-control" placeholder="كلمة المرور (6 أحرف/أرقام على الأقل)" />
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
              <input type="text" id="newAgentCustGov" name="agent_cust_gov" autocomplete="off" class="form-control" placeholder="المحافظة (اختياري)" />
              <input type="text" id="newAgentCustDist" name="agent_cust_dist" autocomplete="off" class="form-control" placeholder="المديرية (اختياري)" />
            </div>
            <button type="button" class="btn-primary" style="width:100%; background:#059669;" onclick="app.submitCreateCustomerUnderAgent('${agentUid}')">
              <i class="fa-solid fa-user-check"></i> إنشاء وربط العميل بالوكيل
            </button>
          </div>
        </div>
      `;
    }
  }

  async submitLinkExistingCustomer(agentUid) {
    const sel = document.getElementById('existingCustomerToLinkSelect');
    const customerUid = String(sel?.value || '').trim();
    if (!customerUid) {
      if (window.showToast) window.showToast('يرجى اختيار عميل أولاً', 'warning');
      return;
    }
    const allCustomers = this.engine.getState().customers || [];
    const agent = allCustomers.find(c => c.id === agentUid);
    try {
      await window.firebaseService.assignCustomerToAgent(customerUid, agentUid, agent?.name || '');
      const cust = allCustomers.find(c => c.id === customerUid);
      if (cust) cust.parentAgentId = agentUid;
      if (!this._expandedAgentIds) this._expandedAgentIds = new Set();
      this._expandedAgentIds.add(agentUid);
      this.closeModal('linkAgentCustomerModal');
      if (window.showToast) window.showToast('تم ربط العميل بالوكيل بنجاح وستحتسب له عمولته تلقائياً', 'success');
      const pageContent = document.getElementById('pageContentContainer');
      if (pageContent && (this.currentView === 'customers' || this.currentView === 'customer-balances')) {
        pageContent.innerHTML = this.renderCustomersView();
      }
    } catch (e) {
      if (window.showToast) window.showToast(e.message || 'فشل ربط العميل', 'error');
    }
  }

  async submitCreateCustomerUnderAgent(agentUid) {
    const fullName = String(document.getElementById('newAgentCustName')?.value || '').trim();
    const phoneNumber = String(document.getElementById('newAgentCustPhone')?.value || '').trim();
    const password = String(document.getElementById('newAgentCustPass')?.value || '').trim();
    const governorate = String(document.getElementById('newAgentCustGov')?.value || '').trim();
    const district = String(document.getElementById('newAgentCustDist')?.value || '').trim();
    const allCustomers = this.engine.getState().customers || [];
    const agent = allCustomers.find(c => c.id === agentUid);
    try {
      const created = await window.firebaseService.createCustomerUnderAgent({
        fullName,
        phoneNumber,
        password,
        governorate,
        district,
        agentUid,
        agentName: agent?.name || ''
      });
      allCustomers.unshift(created);
      if (!this._expandedAgentIds) this._expandedAgentIds = new Set();
      this._expandedAgentIds.add(agentUid);
      this.closeModal('linkAgentCustomerModal');
      if (window.showToast) window.showToast('تم إنشاء العميل وربطه بالوكيل بنجاح', 'success');
      const pageContent = document.getElementById('pageContentContainer');
      if (pageContent && (this.currentView === 'customers' || this.currentView === 'customer-balances')) {
        pageContent.innerHTML = this.renderCustomersView();
      }
    } catch (e) {
      if (window.showToast) window.showToast(e.message || 'تعذر إنشاء العميل', 'error');
    }
  }

  async loadMoreCustomersFromCloud(btn) {
    if (!this.firebase) return;
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري التحميل...'; }
    try {
      const more = await this.firebase.loadMoreCustomers();
      if (Array.isArray(more) && more.length > 0) {
        const st = this.engine.getState();
        const seen = new Set((st.customers || []).map(c => String(c.uid || c.id)));
        more.forEach(c => {
          const id = String(c.uid || c.id);
          if (id && !seen.has(id)) {
            seen.add(id);
            st.customers.push(c);
          }
        });
        this.engine.saveState(st);
      }
      const pageContent = document.getElementById('pageContentContainer');
      if (pageContent) pageContent.innerHTML = this.renderCustomersView();
    } catch (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = 'تحميل المزيد'; }
    }
  }

  setCustomersFilter(val) {
    this._customersFilter = val || 'all';
    const prevQ = document.getElementById('customerSearchInput')?.value || '';
    const pageContent = document.getElementById('pageContentContainer');
    if (pageContent) {
      pageContent.innerHTML = this.renderCustomersView();
      if (prevQ) {
        const inp = document.getElementById('customerSearchInput');
        if (inp) inp.value = prevQ;
        this.filterCustomersTable(prevQ);
      }
    }
  }

  filterCustomersTable(term) {
    const clean = term.toLowerCase().trim();
    const rows = document.querySelectorAll('#customersMainTable tbody tr.customer-main-row');
    rows.forEach(r => {
      const text = r.innerText.toLowerCase();
      r.style.display = text.includes(clean) ? '' : 'none';
    });
    if (clean) {
      document.querySelectorAll('#customersMainTable tbody tr.agent-sub-row').forEach(r => {
        r.style.display = 'none';
      });
    }
    clearTimeout(this._custRemoteSearchTimer);
    if (clean.length >= 2 && this.firebase) {
      this._custRemoteSearchTimer = setTimeout(async () => {
        try {
          const found = await this.firebase.searchCustomersRemote(term.trim());
          if (!Array.isArray(found) || found.length === 0) return;
          const st = this.engine.getState();
          const seen = new Set((st.customers || []).map(c => String(c.uid || c.id)));
          let added = 0;
          found.forEach(c => {
            const id = String(c.uid || c.id);
            if (id && !seen.has(id)) {
              seen.add(id);
              st.customers.push(c);
              added++;
            }
          });
          if (added > 0) {
            this.engine.saveState(st);
            const pageContent = document.getElementById('pageContentContainer');
            if (pageContent) {
              pageContent.innerHTML = this.renderCustomersView();
              const inp = document.getElementById('customerSearchInput');
              if (inp) { inp.value = term; inp.focus(); inp.setSelectionRange(term.length, term.length); }
              this.filterCustomersTable(term);
            }
          }
        } catch (_) {}
      }, 450);
    }
  }

  async openCustomerDevicesModal(uid, customerName = '', feedback = null) {
    let overlay = document.getElementById('customerDevicesModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'customerDevicesModal';
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal-dialog" style="max-width:680px; width:95%;">
          <div class="modal-header">
            <h3 id="customerDevicesModalTitle"><i class="fa-solid fa-mobile-screen-button"></i> إدارة وتأكيد أجهزة العميل</h3>
            <button class="modal-close" onclick="app.closeModal('customerDevicesModal')">&times;</button>
          </div>
          <div id="customerDevicesModalBody" class="modal-body" style="max-height:75vh; overflow-y:auto;"></div>
        </div>
      `;
      document.body.appendChild(overlay);
    }

    const titleEl = document.getElementById('customerDevicesModalTitle');
    const bodyEl = document.getElementById('customerDevicesModalBody');
    if (titleEl) {
      titleEl.innerHTML = `<i class="fa-solid fa-mobile-screen-button"></i> أجهزة العميل: ${this.escapeHtml(customerName || uid)}`;
    }
    if (bodyEl && !feedback) {
      bodyEl.innerHTML = `<div style="text-align:center; padding:24px; color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> جاري تحميل الأجهزة...</div>`;
    }
    overlay.classList.add('active');

    const [devices, skipVerification] = await Promise.all([
      window.firebaseService.fetchCustomerDevices(uid),
      window.firebaseService.getCustomerSkipDeviceVerification(uid)
    ]);

    const renderDevicesHtml = (list) => {
      const feedbackHtml = feedback
        ? `<div style="margin-bottom:14px; padding:11px 14px; border-radius:var(--radius-sm); font-size:13px; font-weight:700; display:flex; align-items:center; gap:8px; ${
            feedback.ok
              ? 'background:#ecfdf5; color:#065f46; border:1px solid #6ee7b7;'
              : 'background:#fef2f2; color:#991b1b; border:1px solid #fca5a5;'
          }">
            <i class="fa-solid ${feedback.ok ? 'fa-circle-check' : 'fa-circle-xmark'}"></i>
            <span>${this.escapeHtml(feedback.text)}</span>
          </div>`
        : '';

      const skipBoxHtml = `
        <div style="margin-bottom:14px; padding:12px 14px; border-radius:var(--radius-sm); border:1px solid ${skipVerification ? '#fcd34d' : 'var(--border-light)'}; background:${skipVerification ? '#fffbeb' : 'var(--bg-subtle)'}; display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
          <div>
            <div style="font-size:13px; font-weight:800; color:var(--text-main);">
              ${skipVerification ? 'تم إلغاء تأكيد الأجهزة لهذا الحساب (وضع Google Play / المراجعة)' : 'تأكيد الأجهزة مفعّل لهذا الحساب'}
            </div>
            <div style="font-size:11.5px; color:var(--text-muted); margin-top:2px;">
              ${skipVerification ? 'يمكن الدخول لهذا الحساب من أي جهاز بدون طلب رمز تحقق.' : 'يمكنك تعطيل تأكيد الأجهزة لحساب المراجعة في Google Play.'}
            </div>
          </div>
          <button class="btn-bank-action" style="background:${skipVerification ? '#059669' : '#d97706'}; color:#fff; padding:8px 14px; border-radius:8px; font-weight:700;" onclick="app.toggleSkipDeviceVerification('${uid}', ${!skipVerification}, '${this.escapeHtml(customerName)}')">
            <i class="fa-solid ${skipVerification ? 'fa-shield-halved' : 'fa-unlock'}"></i>
            ${skipVerification ? 'إعادة تفعيل تأكيد الأجهزة' : 'إلغاء تأكيد الأجهزة'}
          </button>
        </div>
      `;

      const visibleDevices = list || [];
      const rows = visibleDevices.map((d) => {
        const devId = this.escapeHtml(d.deviceId || '—');
        const model = this.escapeHtml(d.model || 'جهاز غير معروف');
        const os = this.escapeHtml(d.os || '');
        const status = d.status || 'approved';
        const badge = status === 'approved'
          ? `<span class="badge badge-success">معتمد</span>`
          : (status === 'blocked'
              ? `<span class="badge badge-danger">محظور</span>`
              : `<span class="badge badge-warning">بانتظار التأكيد</span>`);
        const primaryTag = d.isPrimary ? ` <span class="badge" style="background:#e0f2fe;color:#0369a1;">رئيسي</span>` : '';

        return `
          <tr>
            <td style="font-family:monospace; font-weight:700; direction:ltr;">${devId}</td>
            <td>${model}<div style="font-size:11px;color:var(--text-muted);">${os}</div></td>
            <td>${badge}${primaryTag}</td>
            <td style="white-space:nowrap;">
              ${status !== 'approved' ? `<button class="btn-bank-action" style="color:#059669;" onclick="app.setCustomerDeviceStatus('${uid}', '${devId}', 'approved', '${this.escapeHtml(customerName)}')"><i class="fa-solid fa-check"></i> اعتماد</button>` : ''}
              ${status !== 'blocked' ? `<button class="btn-bank-action" style="color:#d97706;" onclick="app.setCustomerDeviceStatus('${uid}', '${devId}', 'blocked', '${this.escapeHtml(customerName)}')"><i class="fa-solid fa-ban"></i> حظر</button>` : ''}
              <button class="btn-bank-action" style="color:#dc2626;" onclick="app.deleteCustomerDevice('${uid}', '${devId}', '${this.escapeHtml(customerName)}')"><i class="fa-solid fa-trash"></i></button>
            </td>
          </tr>
        `;
      }).join('');

      return `
        ${feedbackHtml}
        ${skipBoxHtml}
        <div style="background:var(--bg-subtle); padding:14px; border-radius:var(--radius-sm); margin-bottom:16px; border:1px solid var(--border-light);">
          <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:8px;">
            إضافة وتأكيد جهاز يدوياً (عند تواصل العميل عبر الواتساب)
          </label>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <input type="text" id="manualApproveDeviceId" placeholder=" أدخل رقم الجهاز" style="flex:1; min-width:210px; padding:9px 12px; border:1px solid var(--border-light); border-radius:var(--radius-sm); font-family:monospace; direction:ltr;">
            <button class="btn-primary" onclick="app.manualApproveCustomerDevice('${uid}', '${this.escapeHtml(customerName)}')" style="padding:9px 16px;">
              <i class="fa-solid fa-shield-check"></i> تأكيد وإضافة الجهاز
            </button>
          </div>
        </div>
        <div class="table-responsive" style="border:1px solid var(--border-light); border-radius:var(--radius-sm);">
          <table class="finance-table" style="margin:0; font-size:12.5px; width:100%;">
            <thead>
              <tr>
                <th>رقم الجهاز</th>
                <th>الموديل / النظام</th>
                <th>الحالة</th>
                <th>إجراء</th>
              </tr>
            </thead>
            <tbody>
              ${rows || '<tr><td colspan="4" style="text-align:center; padding:18px; color:var(--text-muted);">لا توجد أجهزة مسجلة لهذا العميل حالياً</td></tr>'}
            </tbody>
          </table>
        </div>
      `;
    };

    if (bodyEl) bodyEl.innerHTML = renderDevicesHtml(devices);
  }

  async toggleSkipDeviceVerification(uid, skip, customerName = '') {
    try {
      await window.firebaseService.setCustomerSkipDeviceVerification(uid, skip);
      const msg = skip
        ? 'تم إلغاء تأكيد الأجهزة لهذا الحساب بنجاح (يدخل من أي جهاز)'
        : 'تم إعادة تفعيل تأكيد الأجهزة لهذا الحساب بنجاح';
      if (window.showToast) window.showToast(msg, 'success');
      await this.openCustomerDevicesModal(uid, customerName, { ok: true, text: msg });
    } catch (e) {
      const errMsg = e.message || 'فشل تحديث إعداد تأكيد الأجهزة';
      if (window.showToast) window.showToast(errMsg, 'error');
      await this.openCustomerDevicesModal(uid, customerName, { ok: false, text: errMsg });
    }
  }

  async manualApproveCustomerDevice(uid, customerName = '') {
    const input = document.getElementById('manualApproveDeviceId');
    const deviceId = (input?.value || '').trim();
    if (!deviceId) {
      if (window.showToast) window.showToast('يرجى إدخال رقم الجهاز أولاً', 'warning');
      await this.openCustomerDevicesModal(uid, customerName, { ok: false, text: 'يرجى إدخال رقم الجهاز أولاً' });
      return;
    }
    try {
      await window.firebaseService.approveOrAddCustomerDevice(uid, { deviceId, status: 'approved' });
    } catch (e) {
      const errMsg = e.message || 'فشل تأكيد الجهاز';
      if (window.showToast) window.showToast(errMsg, 'error');
      await this.openCustomerDevicesModal(uid, customerName, { ok: false, text: errMsg });
      return;
    }

    if (window.showToast) window.showToast('تم التأكيد وإضافة الجهاز بنجاح', 'success');
    try {
      await this.openCustomerDevicesModal(uid, customerName, { ok: true, text: `تم تأكيد الجهاز (${deviceId}) بنجاح` });
    } catch (e) {
      console.error('Device saved but customer devices modal refresh failed:', e);
      if (window.showToast) {
        window.showToast('تم حفظ الجهاز، لكن تعذر تحديث قائمة الأجهزة. أغلق النافذة وافتحها مجدداً.', 'warning');
      }
    }
  }

  async setCustomerDeviceStatus(uid, deviceId, status, customerName = '') {
    try {
      await window.firebaseService.approveOrAddCustomerDevice(uid, { deviceId, status });
      const msg = status === 'approved' ? `تم اعتماد الجهاز (${deviceId}) بنجاح` : `تم حظر الجهاز (${deviceId})`;
      if (window.showToast) window.showToast(msg, 'success');
      await this.openCustomerDevicesModal(uid, customerName, { ok: true, text: msg });
    } catch (e) {
      const errMsg = e.message || 'فشل تحديث حالة الجهاز';
      if (window.showToast) window.showToast(errMsg, 'error');
      await this.openCustomerDevicesModal(uid, customerName, { ok: false, text: errMsg });
    }
  }

  async deleteCustomerDevice(uid, deviceId, customerName = '') {
    try {
      await window.firebaseService.removeCustomerDevice(uid, deviceId);
      const msg = `تم حذف الجهاز (${deviceId}) بنجاح`;
      if (window.showToast) window.showToast(msg, 'success');
      await this.openCustomerDevicesModal(uid, customerName, { ok: true, text: msg });
    } catch (e) {
      const errMsg = e.message || 'فشل حذف الجهاز';
      if (window.showToast) window.showToast(errMsg, 'error');
      await this.openCustomerDevicesModal(uid, customerName, { ok: false, text: errMsg });
    }
  }

  async refreshCustomersFromCloud(btn) {
    const oldHtml = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin" style="margin-left:6px;"></i> جاري التحديث...';
    }
    try {
      const liveCustomers = await this.firebase.fetchCustomers(true);
      if (Array.isArray(liveCustomers)) {
        const st = this.engine.getState();
        st.customers = liveCustomers;
        this.engine.saveState(st);
      }
      const pageContent = document.getElementById('pageContentContainer');
      if (pageContent) pageContent.innerHTML = this.renderCustomersView();
      window.showToast(`تم تحديث قائمة العملاء (${Array.isArray(liveCustomers) ? liveCustomers.length : 0} عميل)`, 'success');
    } catch (e) {
      window.showToast(e?.message || 'تعذر تحديث قائمة العملاء', 'error');
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = oldHtml;
      }
    }
  }

  async resetCustomerPasswordFromPanel(uid, customerName = '', customerPhone = '') {
    if (!uid) return;
    if (!confirm(`هل تريد تعيين كلمة مرور جديدة عشوائية للعميل (${customerName || customerPhone || uid})؟`)) return;
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
    let newPassword = '';
    for (let i = 0; i < 9; i++) {
      newPassword += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    try {
      const res = await fetch('/api/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-session': window.authManager?.getSessionToken?.() || ''
        },
        body: JSON.stringify({
          action: 'admin_reset_password',
          uid,
          phone: customerPhone,
          newPassword
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.message || `HTTP ${res.status}`);
      }
      const box = document.getElementById('customerResetPassBox');
      const codeEl = document.getElementById('customerResetPassValue');
      if (box && codeEl) {
        codeEl.textContent = newPassword;
        box.style.display = 'flex';
      } else {
        await navigator.clipboard?.writeText(newPassword).catch(() => {});
      }
      window.showToast('تم تغيير كلمة المرور بنجاح، يمكنك نسخها الآن', 'success');
    } catch (err) {
      window.showToast(err?.message || 'تعذر تغيير كلمة المرور', 'error');
    }
  }

  formatArabicRegistrationDate(raw) {
    if (!raw) return 'غير مسجل';
    const ms = Date.parse(String(raw));
    if (Number.isNaN(ms)) return 'غير مسجل';
    const d = new Date(ms + 3 * 3600 * 1000);
    const days = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
    const dayName = days[d.getUTCDay()];
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    let h = d.getUTCHours();
    const m = String(d.getUTCMinutes()).padStart(2, '0');
    const s = String(d.getUTCSeconds()).padStart(2, '0');
    const ampm = h >= 12 ? 'م' : 'ص';
    h = h % 12 || 12;
    return `${dayName} ${yyyy}/${mm}/${dd} - ${String(h).padStart(2, '0')}:${m}:${s} ${ampm}`;
  }

  async showCustomerDetails(customerId) {
    const state = this.engine.getState();
    let customer = (state.customers || []).find(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    const targetUid = customer?.uid || customer?.id || customerId;
    const initialName = customer?.name || 'العميل';

    document.getElementById('customerDetailModalBody').innerHTML = `
      <div style="text-align:center; padding:48px 20px;">
        <i class="fa-solid fa-circle-notch fa-spin" style="font-size:36px; color:var(--primary); margin-bottom:16px;"></i>
        <div style="font-size:16px; font-weight:800; color:var(--text-main);">جاري جلب كشف الحساب والعمليات لـ (${initialName})</div>
        <div style="font-size:12px; color:var(--text-muted); margin-top:8px;">
          <span style="display:inline-block; width:8px; height:8px; background:#10b981; border-radius:50%; margin-left:6px;"></span>
         جاري التحميل
        </div>
      </div>
    `;
    this.openModal('customerDetailModal');

    let liveResult = { customer: customer, transactions: [] };
    try {
      liveResult = await this.firebase.fetchCustomerTransactionsDirect(targetUid, customer?.accountNumber);
    } catch (e) {
      console.error('Error in showCustomerDetails live fetch:', e);
    }

    if (liveResult.customer) {
      customer = liveResult.customer;

      const cIndex = (state.customers || []).findIndex(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
      if (cIndex !== -1) {
        state.customers[cIndex].balance = customer.balance;
        if (Array.isArray(liveResult.transactions)) {
          const cleanOps = liveResult.transactions.filter(o => String(o.id) !== 'history' && String(o.trxId) !== 'history');
          state.customers[cIndex].totalOperations = cleanOps.length;
          state.customers[cIndex].totalDeposits = cleanOps
            .filter(o => this.getOperationStatusKey(o) === 'completed' && (o.direction === 'credit' || o.type === 'customer_deposit'))
            .reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
          state.customers[cIndex].lastOperationName = cleanOps[0]?.typeName || '';
          state.customers[cIndex].lastOperationAt = cleanOps[0]?.date || '';
        }
        this.engine.saveState(state);
      }
    }

    if (!customer) {
      document.getElementById('customerDetailModalBody').innerHTML = `
        <div style="text-align:center; padding:35px 20px; color:var(--danger-text);">
          <i class="fa-solid fa-triangle-exclamation" style="font-size:34px; margin-bottom:12px;"></i>
          <div style="font-weight:700;">تعذر العثور على بيانات هذا العميل في فايربيس.</div>
        </div>
      `;
      return;
    }

    const ops = (liveResult.transactions || []).filter(o => String(o.id) !== 'history' && String(o.trxId) !== 'history');
    const totalOps = ops.length;
    const totalDeposits = ops
      .filter(o => this.getOperationStatusKey(o) === 'completed' && (o.direction === 'credit' || o.type === 'customer_deposit'))
      .reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
    const totalWithdrawals = ops
      .filter(o => this.getOperationStatusKey(o) === 'completed' && (o.direction === 'debit' || o.type === 'customer_withdraw'))
      .reduce((sum, o) => sum + (Number(o.amount) || 0), 0);

    const modalContent = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:18px; padding-bottom:14px; border-bottom:1px solid var(--border-light); flex-wrap:wrap; gap:12px;">
        <div>
          <div style="display:flex; align-items:center; gap:8px;">
            <h2 style="font-size:18px; font-weight:800; color:var(--text-main); margin:0;">${this.escapeHtml(customer.name)}</h2>
          </div>
          <span style="font-size:12px; color:var(--text-muted); margin-top:4px; display:inline-block;">
            رقم الجوال: <strong>${this.escapeHtml(customer.phone || '—')}</strong> |
            حساب رقم: <strong>${this.escapeHtml(customer.accountNumber || '—')}</strong> |
            المنطقة: <strong>${this.escapeHtml([customer.governorate, customer.district || customer.city].filter(Boolean).join(' - ') || '—')}</strong> |
            تاريخ التسجيل: <strong>${this.escapeHtml(this.formatArabicRegistrationDate(customer.createdAt))}</strong>
          </span>
        </div>
        <div style="text-align:left;">
          <div style="font-size:11px; color:var(--text-muted);">الرصيد الحالي</div>
          <div style="font-size:22px; font-weight:900; color:var(--primary);">${Number(customer.balance || 0).toLocaleString()} ريال</div>
        </div>
      </div>

      <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap:12px; margin-bottom:20px;">
        <div style="background:var(--bg-subtle); padding:12px; border-radius:var(--radius-sm); text-align:center;">
          <span style="font-size:11px; color:var(--text-muted);">إجمالي الحركات</span>
          <div style="font-size:15px; font-weight:800; color:var(--text-main);">${totalOps} حركة</div>
        </div>
        <div style="background:var(--bg-subtle); padding:12px; border-radius:var(--radius-sm); text-align:center;">
          <span style="font-size:11px; color:var(--text-muted);">إجمالي الإيداعات</span>
          <div style="font-size:15px; font-weight:800; color:var(--success-text);">${totalDeposits.toLocaleString()} ريال</div>
        </div>
        <div style="background:var(--bg-subtle); padding:12px; border-radius:var(--radius-sm); text-align:center;">
          <span style="font-size:11px; color:var(--text-muted);">إجمالي السحوبات</span>
          <div style="font-size:15px; font-weight:800; color:var(--danger-text);">${totalWithdrawals.toLocaleString()} ريال</div>
        </div>
      </div>

      <div id="customerResetPassBox" style="display:none; align-items:center; justify-content:space-between; gap:10px; background:#f5f3ff; border:1px solid #ddd6fe; border-radius:10px; padding:10px 14px; margin-bottom:14px; flex-wrap:wrap;">
        <div style="font-size:13px; font-weight:700; color:#4c1d95;">
          كلمة المرور الجديدة: <strong id="customerResetPassValue" style="font-family:monospace; font-size:16px; letter-spacing:1px; background:#fff; padding:3px 10px; border-radius:6px; border:1px solid #c4b5fd; user-select:all;"></strong>
        </div>
        <button type="button" class="btn-bank-action" style="background:#7c3aed; color:#fff; border-color:#7c3aed; padding:6px 14px;" onclick="navigator.clipboard.writeText(document.getElementById('customerResetPassValue').textContent).then(()=>window.showToast('تم نسخ كلمة المرور','success'))">
          <i class="fa-solid fa-copy"></i> نسخ
        </button>
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; flex-wrap:wrap; gap:8px;">
        <h3 style="font-size:14px; font-weight:800; margin:0;">
          سجل كشف الحساب (${ops.length})
        </h3>
        <div style="display:flex; gap:8px;">
          <button class="btn-bank-action" style="color:var(--text-muted);" onclick="app.showCustomerDetails('${customer.id || targetUid}')" title="تحديث العمليات">
            <i class="fa-solid fa-rotate"></i> تحديث
          </button>
          <button class="btn-bank-action" style="color:var(--primary);" onclick="app.closeModal('customerDetailModal'); app.openRechargeForCustomer('${customer.id || targetUid}')">
            <i class="fa-solid fa-bolt"></i> شحن رصيد
          </button>
          <button class="btn-bank-action" style="color:#7c3aed;" onclick="app.resetCustomerPasswordFromPanel('${customer.uid || customer.id || targetUid}', '${this.escapeHtml(customer.name || '')}', '${this.escapeHtml(customer.phone || '')}')">
            <i class="fa-solid fa-key"></i> كلمة مرور جديدة
          </button>
          <button class="btn-bank-action" style="color:#d97706;" onclick="app.closeModal('customerDetailModal'); app.openWithdrawForCustomer('${customer.id || targetUid}')">
            <i class="fa-solid fa-hand-holding-dollar"></i> سحب
          </button>
          <button class="btn-bank-action" style="color:#0f766e;" onclick="app.openCustomerDevicesModal('${targetUid}', '${this.escapeHtml(customer.name || '')}')">
            <i class="fa-solid fa-mobile-screen-button"></i> تأكيد الأجهزة
          </button>
          <button id="stmtBulkDeleteBtn" class="btn-bank-action" style="display:none; color:#dc2626; border-color:rgba(220,38,38,0.45); background:rgba(220,38,38,0.1); font-weight:800;" onclick="app.deleteSelectedCustomerTransactionsFromStatement('${targetUid}')">
            <i class="fa-solid fa-trash-can"></i> حذف المحدد (0)
          </button>
        </div>
      </div>

      <div class="table-responsive" style="max-height:440px; overflow-y:auto; border:1px solid var(--border-light); border-radius:var(--radius-sm);">
        <table class="finance-table" style="margin:0; font-size:12.5px; width:100%;">
          <thead style="position:sticky; top:0; background:var(--bg-card); z-index:2;">
            <tr>
              <th style="width:34px; text-align:center;"><input type="checkbox" id="stmtSelectAllCb" onchange="app.toggleAllStatementSelect(this.checked)" title="تحديد الكل" style="cursor:pointer; width:15px; height:15px;" /></th>
              <th>التاريخ والوقت</th>
              <th>نوع العملية</th>
              <th>الخدمة</th>
              <th>المبلغ</th>
              <th>الرصيد الحالي</th>
              <th>الحالة</th>
              <th>البيان / الوجهة</th>
              <th>رقم العملية</th>
              <th>رقم الجوال</th>
              <th>تحديث الحالة</th>
            </tr>
          </thead>
          <tbody>
            ${this.renderStatementTableRows(ops, { showCustomer: false, customerUid: targetUid, emptyText: 'لا توجد أي حركات مسجلة لهذا العميل' })}
          </tbody>
        </table>
      </div>
    `;

    document.getElementById('customerDetailModalBody').innerHTML = modalContent;
  }

  toggleAllStatementSelect(checked) {
    document.querySelectorAll('#customerDetailModalBody .stmt-op-cb:not(:disabled)').forEach(cb => {
      cb.checked = !!checked;
    });
    this.updateStatementBulkDeleteBtn();
  }

  updateStatementBulkDeleteBtn() {
    const all = Array.from(document.querySelectorAll('#customerDetailModalBody .stmt-op-cb:not(:disabled)'));
    const checked = all.filter(cb => cb.checked);
    const btn = document.getElementById('stmtBulkDeleteBtn');
    const selectAll = document.getElementById('stmtSelectAllCb');
    if (selectAll) {
      selectAll.checked = all.length > 0 && checked.length === all.length;
    }
    if (btn) {
      if (checked.length > 0) {
        btn.style.display = 'inline-flex';
        btn.innerHTML = `<i class="fa-solid fa-trash-can"></i> حذف المحدد (${checked.length})`;
      } else {
        btn.style.display = 'none';
      }
    }
  }

  async deleteSelectedCustomerTransactionsFromStatement(uid) {
    const ids = Array.from(document.querySelectorAll('#customerDetailModalBody .stmt-op-cb:checked'))
      .map(cb => String(cb.value || '').trim())
      .filter(Boolean);
    if (ids.length === 0) return;
    const ok = await window.showAppConfirm(`هل تريد حذف ${ids.length} عملية محددة نهائياً من كشف حساب العميل ومن آخر العمليات (الموحد)؟`, 'حذف العمليات المحددة', 'danger');
    if (!ok) return;
    try {
      await this.firebase.deleteCustomerTransactions(uid, ids);
      this.liveRecentTransactions = [];
      this._recentTrxLoadedOnce = false;
      window.showToast(`تم حذف ${ids.length} عملية من كشف العميل والموحد بنجاح.`, 'success');
      if (document.getElementById('customerDetailModal')?.classList.contains('active')) {
        await this.showCustomerDetails(uid);
      }
      if (this.currentView === 'dashboard') {
        this.navigate('dashboard');
      }
    } catch (err) {
      window.showToast(err.message || 'تعذر حذف العمليات المحددة', 'error');
    }
  }

  async deleteCustomerTransactionFromStatement(uid, opId) {
    const ok = await window.showAppConfirm('هل تريد حذف هذه العملية نهائياً من كشف حساب العميل ومن آخر العمليات (الموحد)؟', 'حذف العملية', 'danger');
    if (!ok) return;
    try {
      await this.firebase.deleteCustomerTransaction(uid, opId);
      this.liveRecentTransactions = [];
      this._recentTrxLoadedOnce = false;
      window.showToast('تم حذف العملية من كشف العميل والموحد بنجاح.', 'success');
      if (document.getElementById('customerDetailModal')?.classList.contains('active')) {
        await this.showCustomerDetails(uid);
      }
      if (this.currentView === 'dashboard') {
        this.navigate('dashboard');
      }
    } catch (err) {
      window.showToast(err.message || 'تعذر حذف العملية', 'error');
    }
  }

  async approvePendingDeposit(uid, opId) {
    const oldModal = document.getElementById('depositApprovalModeModal');
    if (oldModal) oldModal.remove();

    const modal = document.createElement('div');
    modal.id = 'depositApprovalModeModal';
    modal.className = 'modal-overlay active';
    modal.style.zIndex = '10050';
    modal.innerHTML = `
      <div class="modal-card" style="max-width:460px; width:92%; border-radius:18px; padding:22px; background:#ffffff; box-shadow:0 20px 50px rgba(15,23,42,0.22);">
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:14px;">
          <h3 style="margin:0; font-size:16px; font-weight:800; color:var(--text-main);">
            <i class="fa-solid fa-money-bill-transfer" style="color:#10b981; margin-left:6px;"></i>
            اعتماد طلب الإيداع (${this.escapeHtml(opId)})
          </h3>
          <button type="button" onclick="document.getElementById('depositApprovalModeModal')?.remove()" style="background:none; border:none; font-size:18px; cursor:pointer; color:var(--text-muted);">&times;</button>
        </div>
        <p style="font-size:13px; color:var(--text-muted); margin-bottom:16px;">اختر طريقة اعتماد التغذية:</p>

        <div style="display:flex; flex-direction:column; gap:10px;">
          <button type="button" id="depModeBankBtn" class="btn-primary" style="background:#059669; border-color:#059669; justify-content:center; padding:12px; border-radius:12px; font-weight:800;">
            <i class="fa-solid fa-building-columns" style="margin-left:8px;"></i> تغذية وإضافة للحساب البنكي
          </button>
          <button type="button" id="depModeAgentToggleBtn" class="btn-primary" style="background:#7c1d3d; border-color:#7c1d3d; justify-content:center; padding:12px; border-radius:12px; font-weight:800;">
            <i class="fa-solid fa-user-tie" style="margin-left:8px;"></i> خصم من حساب وكيل (تحويل لمشترك)
          </button>
        </div>

        <div id="depAgentPickerBox" style="display:none; margin-top:16px; border-top:1px solid var(--border-light); padding-top:14px;">
          <input type="text" id="depAgentSearchInp" class="form-control" placeholder="ابحث باسم الوكيل أو رقمه..." style="margin-bottom:10px;" />
          <div id="depAgentListWrap" style="max-height:220px; overflow-y:auto; display:flex; flex-direction:column; gap:6px;">
            <div style="text-align:center; padding:16px; color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> جاري جلب الوكلاء...</div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    const finishRefresh = async () => {
      this.liveRecentTransactions = [];
      this._recentTrxLoadedOnce = false;
      if (typeof populateModalSelects === 'function') populateModalSelects();
      const modalOpen = document.getElementById('customerDetailModal')?.classList.contains('active');
      if (modalOpen) await this.showCustomerDetails(uid);
      if (this.currentView === 'pending-transactions') {
        await this.loadPendingTransactions();
      } else if (this.currentView === 'customers' || this.currentView === 'dashboard' || this.currentView === 'banks') {
        this.navigate(this.currentView);
      }
    };

    document.getElementById('depModeBankBtn').onclick = async () => {
      modal.remove();
      try {
        const res = await this.firebase.approvePendingDeposit(uid, opId);
        const bankNote = res.bankName ? ` وإضافته لرصيد ${res.bankName}` : '';
        window.showToast(`تمت الموافقة وإضافة ${Number(res.amount).toLocaleString()} ريال لرصيد العميل${bankNote}.`, 'success');
        await finishRefresh();
      } catch (err) {
        window.showToast(err.message || 'تعذر تنفيذ الموافقة', 'error');
      }
    };

    document.getElementById('depModeAgentToggleBtn').onclick = async () => {
      const box = document.getElementById('depAgentPickerBox');
      const wrap = document.getElementById('depAgentListWrap');
      box.style.display = 'block';
      try {
        const agents = await this.firebase.fetchAgentsForDeposit();
        const renderAgents = (q = '') => {
          const filtered = agents.filter(a => !q || a.name.toLowerCase().includes(q) || a.phone.toLowerCase().includes(q));
          if (filtered.length === 0) {
            wrap.innerHTML = '<div style="text-align:center; padding:16px; color:var(--text-muted);">لا يوجد وكلاء مطابقون</div>';
            return;
          }
          wrap.innerHTML = filtered.map(a => `
            <button type="button" class="dep-agent-pick-btn" data-uid="${this.escapeHtml(a.uid)}" data-name="${this.escapeHtml(a.name)}" data-phone="${this.escapeHtml(a.phone)}"
              style="display:flex; justify-content:space-between; align-items:center; width:100%; padding:10px 12px; border-radius:10px; border:1px solid #e2e8f0; background:#f8fafc; cursor:pointer; text-align:right;">
              <div>
                <div style="font-weight:800; font-size:13px; color:#0f172a;">${this.escapeHtml(a.name)}</div>
                <div style="font-size:11.5px; color:#64748b;" dir="ltr">${this.escapeHtml(a.phone)}</div>
              </div>
              <span style="font-weight:800; font-size:12.5px; color:#059669;">${Number(a.balance || 0).toLocaleString()} ر.ي</span>
            </button>
          `).join('');
          wrap.querySelectorAll('.dep-agent-pick-btn').forEach(btn => {
            btn.onclick = async () => {
              const agUid = btn.dataset.uid;
              const agName = btn.dataset.name;
              const agPhone = btn.dataset.phone;
              modal.remove();
              try {
                const res = await this.firebase.approvePendingDepositViaAgent(uid, opId, agUid, agName, agPhone);
                window.showToast(`تم خصم ${Number(res.amount).toLocaleString()} ريال من الوكيل ${agName} وتحويلها للعميل بنجاح.`, 'success');
                await finishRefresh();
              } catch (err) {
                window.showToast(err.message || 'تعذر تنفيذ التحويل من الوكيل', 'error');
              }
            };
          });
        };
        renderAgents();
        document.getElementById('depAgentSearchInp').oninput = (e) => renderAgents((e.target.value || '').trim().toLowerCase());
      } catch (err) {
        wrap.innerHTML = `<div style="text-align:center; padding:16px; color:#dc2626;">${this.escapeHtml(err.message || 'تعذر جلب الوكلاء')}</div>`;
      }
    };
  }

  async rejectPendingDeposit(uid, opId) {
    const ok = await window.showAppConfirm('هل أنت متأكد من إلغاء طلب التغذية هذا دون إضافة أي رصيد؟', 'تأكيد الإلغاء', 'danger');
    if (!ok) return;
    try {
      await this.firebase.rejectPendingDeposit(uid, opId);
      this.liveRecentTransactions = [];
      this._recentTrxLoadedOnce = false;
      window.showToast('تم إلغاء طلب التغذية.', 'warning');
      const modalOpen = document.getElementById('customerDetailModal')?.classList.contains('active');
      if (modalOpen) {
        await this.showCustomerDetails(uid);
      }
      if (this.currentView === 'customers' || this.currentView === 'dashboard' || this.currentView === 'banks') {
        this.navigate(this.currentView);
      }
    } catch (err) {
      window.showToast(err.message || 'تعذر إلغاء الطلب', 'error');
    }
  }

  async updateTransactionStatusFromUI(uid, opId, targetStatus) {
    const isCompleted = targetStatus === 'completed';
    const confirmTitle = isCompleted ? 'تحويل العملية إلى ناجحة' : 'تحويل العملية إلى فاشلة';
    const confirmMsg = isCompleted
      ? 'هل تريد تحديث حالة هذه العملية إلى ناجحة؟ سيتم خصم/تسوية المبلغ تلقائياً من رصيد العميل حسب الحالة السابقة.'
      : 'هل تريد تحديث حالة هذه العملية إلى فاشلة؟ سيتم إرجاع/تسوية المبلغ تلقائياً إلى رصيد العميل.';
    const ok = await window.showAppConfirm(confirmMsg, confirmTitle, isCompleted ? 'primary' : 'danger');
    if (!ok) return;

    try {
      const res = await this.firebase.updateCustomerTransactionStatus(uid, opId, targetStatus);
      this.liveRecentTransactions = [];
      this._recentTrxLoadedOnce = false;

      let deltaMsg = '';
      if (res.balanceDelta > 0) {
        deltaMsg = ` (تم إرجاع ${Number(res.balanceDelta).toLocaleString()} ريال لرصيد العميل)`;
      } else if (res.balanceDelta < 0) {
        deltaMsg = ` (تم خصم ${Math.abs(Number(res.balanceDelta)).toLocaleString()} ريال من رصيد العميل)`;
      }
      window.showToast(`تم تحديث الحالة إلى ${isCompleted ? 'ناجحة' : 'فاشلة'}${deltaMsg}.`, 'success');
      this._callPendingWalletApi({
        action: 'notify_status_change_admin',
        uid,
        opId,
        status: targetStatus,
        balanceDelta: res.balanceDelta || 0,
      }).catch(() => {});

      const modalOpen = document.getElementById('customerDetailModal')?.classList.contains('active');
      if (modalOpen) {
        await this.showCustomerDetails(uid);
      }
      if (this.currentView === 'customers' || this.currentView === 'dashboard') {
        this.navigate(this.currentView);
      }
    } catch (err) {
      window.showToast(err.message || 'تعذر تحديث حالة العملية', 'error');
    }
  }

  openWithdrawForCustomer(customerId) {
    const state = this.engine.getState();
    const customer = (state.customers || []).find(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    if (!customer) {
      alert('العميل غير موجود!');
      return;
    }
    if (customer.isSuspended || customer.status === 'suspended') {
      window.showToast('هذا الحساب موقوف حالياً. قم بالضغط على "تفعيل" أولاً قبل إجراء أي عملية سحب.', 'warning');
      return;
    }

    const idInput = document.getElementById('withdrawCustomerIdHidden');
    const nameDisplay = document.getElementById('withdrawCustomerNameDisplay');
    const balanceDisplay = document.getElementById('withdrawCustomerBalanceDisplay');
    const amountInput = document.getElementById('withdrawAmount');
    const notesInput = document.getElementById('withdrawNotes');

    if (idInput) idInput.value = customer.id || customer.uid;
    if (nameDisplay) nameDisplay.textContent = `${customer.name} (حساب: ${customer.accountNumber || '—'} | هاتف: ${customer.phone || '—'})`;
    if (balanceDisplay) balanceDisplay.textContent = `${Number(customer.balance || 0).toLocaleString()} ريال`;
    if (amountInput) {
      amountInput.value = '';
      amountInput.removeAttribute('max');
    }
    if (window.firebaseService && typeof window.firebaseService._getLiveCustomerBalance === 'function') {
      const liveUid = customer.uid || customer.id;
      window.firebaseService._getLiveCustomerBalance(liveUid).then(liveBal => {
        customer.balance = liveBal;
        if (balanceDisplay) balanceDisplay.textContent = `${Number(liveBal).toLocaleString()} ريال`;
      }).catch(() => {});
    }
    if (notesInput) notesInput.value = '';

    const noneRadio = document.querySelector('input[name="withdrawDest"][value="none"]');
    if (noneRadio) noneRadio.checked = true;
    if (typeof toggleWithdrawBankSelect === 'function') toggleWithdrawBankSelect('none');

    this.openModal('withdrawModal');
  }

  openRechargeForCustomer(customerId) {
    const state = this.engine.getState();
    const customer = (state.customers || []).find(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    if (customer && (customer.isSuspended || customer.status === 'suspended')) {
      window.showToast('هذا الحساب موقوف حالياً. قم بالضغط على "تفعيل" أولاً قبل شحن رصيده.', 'warning');
      return;
    }
    if (typeof populateModalSelects === 'function') populateModalSelects();
    const select = document.getElementById('rechargeCustomerSelect');
    if (select && customerId) {
      select.value = customerId;
    }
    const amtInput = document.getElementById('rechargeAmount');
    if (amtInput) amtInput.value = '';
    const noneRadio = document.querySelector('input[name="rechargePayMethod"][value="none"]');
    if (noneRadio) noneRadio.checked = true;
    if (typeof toggleRechargeBankSelect === 'function') toggleRechargeBankSelect('none');

    this.openModal('rechargeModal');
  }

  async toggleCustomerSuspendConfirm(customerId, suspend = true) {
    const state = this.engine.getState();
    const customer = (state.customers || []).find(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    if (!customer) {
      alert('العميل غير موجود!');
      return;
    }

    const isSuspend = Boolean(suspend);
    const title = isSuspend ? 'توقيف حساب العميل' : 'إعادة تفعيل حساب العميل';
    const confirmMsg = isSuspend
      ? `هل أنت متأكد من توقيف حساب العميل "${customer.name}"؟\n\nرقم الحساب: ${customer.accountNumber || '—'}\n\nسيتم منعه فوراً من تنفيذ أي عملية سداد أو شحن أو تحويل أو سحب داخل التطبيق، وتعطيل تسجيل دخوله، دون حذف بياناته أو رصيده.`
      : `هل تريد إعادة تفعيل حساب العميل "${customer.name}"؟\n\nسيتمكن العميل مجدداً من تسجيل الدخول وتنفيذ كافة العمليات داخل التطبيق.`;

    const ok = await window.showAppConfirm(confirmMsg, title, isSuspend ? 'danger' : 'primary');
    if (!ok) return;

    try {
      const res = await this.firebase.setCustomerSuspension(customer.id || customer.uid, isSuspend);
      const authMsg = res.authUpdated ? ' وAuthentication' : '';
      window.showToast(
        isSuspend
          ? `تم توقيف حساب "${res.customerName}" فوراً في فايرستور${authMsg}!`
          : `تم إعادة تفعيل حساب "${res.customerName}" في فايرستور${authMsg} بنجاح!`,
        isSuspend ? 'warning' : 'success'
      );
      this.navigate(this.currentView);
    } catch (err) {
      window.showToast(`تعذر تحديث حالة الحساب: ${err.message}`, 'error');
    }
  }

  async deleteCustomerConfirm(customerId) {
    const state = this.engine.getState();
    const customer = (state.customers || []).find(c => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    if (!customer) {
      alert('العميل غير موجود!');
      return;
    }

    const confirmMsg = `هل أنت متأكد من حذف العميل "${customer.name}" نهائياً؟\n\nرقم الحساب: ${customer.accountNumber || '—'}\nالرصيد الحالي: ${Number(customer.balance || 0).toLocaleString()} ريال\n\nسيتم حذف مستنده بالكامل وجميع بياناته ومجموعاته الفرعية من فايرستور وحذفه نهائياً من Authentication. لا يمكن التراجع عن هذا الإجراء!`;

    const ok = await window.showAppConfirm(confirmMsg, 'حذف العميل نهائياً', 'danger');
    if (!ok) return;

    try {
      const res = await this.firebase.deleteCustomerCompletely(customer.id || customer.uid);
      this.liveRecentTransactions = [];
      this._recentTrxLoadedOnce = false;
      if (res.authDeleted) {
        window.showToast(`تم حذف العميل "${res.deletedCustomer || customer.name}" وكامل بياناته من فايرستور ومن Authentication بنجاح!`, 'success');
      } else {
        window.showToast(`تم حذف مستند "${res.deletedCustomer || customer.name}" من فايرستور، لكن لم يُعثر على حساب مطابق له في Authentication.`, 'warning');
      }
      this.navigate(this.currentView);
    } catch (err) {
      window.showToast(`حدث خطأ أثناء محاولة الحذف: ${err.message}`, 'error');
    }
  }

  renderBanksView() {
    const state = this.engine.getState();
    const banks = state.accounts.bankAccounts || [];
    const debts = state.accounts.debts || [];
    const debtsTotal = debts.reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
    const realBanksBalance = banks.reduce((sum, b) => sum + (Number(b.balance) || 0), 0);
    const totalBanksBalance = realBanksBalance + debtsTotal;
    const cashBalance = Number(state.accounts.cashBalance) || 0;
    const totalLiquidity = totalBanksBalance + cashBalance;

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>الحسابات البنكية</h1>
          <span style="font-size:12px; color:var(--text-muted);">مربوطة مباشرة ومزامنة بقاعدة بيانات فايربيس (شاملة الكاش والديون والتحويل بين الحسابات)</span>
        </div>
        <div class="page-actions-group">
          <button class="btn-primary-action" onclick="app.openModal('addBankModal')">
            <i class="fa-solid fa-plus"></i> إضافة حساب بنكي
          </button>
        </div>
      </div>

      <div class="finance-card" style="margin-bottom:20px; border-top-color:var(--color-banks);">
        <div class="card-header">
          <span>إجمالي رصيد الحسابات (البنوك + الديون)</span>
          <i class="fa-solid fa-building-columns" style="color:var(--color-banks);"></i>
        </div>
        <div class="card-value" style="color:var(--color-banks);">${totalBanksBalance.toLocaleString()} <span class="currency">ريال يمني</span></div>
        <div style="display:flex; gap:18px; flex-wrap:wrap; margin-top:8px; font-size:12px; color:var(--text-muted);">
          <span><i class="fa-solid fa-landmark" style="color:var(--color-banks); margin-left:4px;"></i> البنوك فقط: <strong style="color:var(--text-main);">${realBanksBalance.toLocaleString()} ريال</strong></span>
          <span><i class="fa-solid fa-file-invoice-dollar" style="color:#d97706; margin-left:4px;"></i> الديون: <strong style="color:#d97706;">${debtsTotal.toLocaleString()} ريال</strong></span>
          <span><i class="fa-solid fa-sack-dollar" style="color:var(--success-text, #10b981); margin-left:4px;"></i> رصيد الكاش: <strong style="color:var(--success-text, #10b981);">${cashBalance.toLocaleString()} ريال</strong></span>
          <span><i class="fa-solid fa-coins" style="color:var(--primary); margin-left:4px;"></i> الإجمالي (الحسابات + الكاش): <strong style="color:var(--text-main);">${totalLiquidity.toLocaleString()} ريال</strong></span>
        </div>
      </div>

      <div class="banks-cards-grid">
        <div class="bank-account-card" style="border-top:3px solid var(--success-text, #10b981);">
          <div class="bank-card-top">
            <div class="bank-logo-badge" style="background:var(--success-bg, rgba(16,185,129,0.12)); color:var(--success-text, #10b981);">
              <i class="fa-solid fa-sack-dollar"></i>
            </div>
            <div class="bank-card-details">
              <h4>الكاش (الصندوق النقدي)</h4>
              <div style="font-size:12px; color:var(--text-dark, #0f172a); font-weight:700; margin:2px 0;">
                <i class="fa-solid fa-vault" style="font-size:11px; color:var(--success-text, #10b981); margin-left:4px;"></i>
                : <span style="color:#0f172a;">خزينة الكاش الرئيسية</span>
              </div>
              <span style="font-size:12px; color:var(--text-muted);">مرتبطة تلقائياً بخزينة الكاش في اللوحة</span>
            </div>
          </div>

          <div class="bank-balance-row">
            <span>الرصيد المتوفر</span>
            <strong style="color:var(--success-text, #10b981); font-size:18px;">${cashBalance.toLocaleString()} ريال</strong>
          </div>

          <div class="bank-actions-row">
            <button class="btn-bank-action" onclick="app.openBankDepositModal('cash')">
              <i class="fa-solid fa-circle-arrow-down" style="color:var(--success-text);"></i> إيداع
            </button>
            <button class="btn-bank-action" onclick="app.openBankWithdrawModal('cash')">
              <i class="fa-solid fa-circle-arrow-up" style="color:var(--danger-text);"></i> سحب
            </button>
            <button class="btn-bank-action" onclick="app.openAccountTransferModal('cash')">
              <i class="fa-solid fa-right-left" style="color:var(--primary, #0F4CAF);"></i> تحويل
            </button>
          </div>
        </div>

        <div class="bank-account-card" style="border-top:3px solid #d97706;">
          <div class="bank-card-top">
            <div class="bank-logo-badge" style="background:rgba(217,119,6,0.12); color:#d97706;">
              <i class="fa-solid fa-file-invoice-dollar"></i>
            </div>
            <div class="bank-card-details">
              <h4>الديون</h4>
              <div style="font-size:12px; color:var(--text-dark, #0f172a); font-weight:700; margin:2px 0;">
                <i class="fa-solid fa-users" style="font-size:11px; color:#d97706; margin-left:4px;"></i>
                : <span style="color:#0f172a;">${debts.length} أشخاص مسجلين</span>
              </div>
              <span style="font-size:12px; color:var(--text-muted);">تُحتسب ضمن رصيد الحسابات (0 قراءات إضافية)</span>
            </div>
          </div>

          <div class="bank-balance-row">
            <span>إجمالي الديون</span>
            <strong style="color:#d97706; font-size:18px;">${debtsTotal.toLocaleString()} ريال</strong>
          </div>

          <div class="bank-actions-row">
            <button class="btn-bank-action" style="color:#d97706; border-color:rgba(217,119,6,0.28);" onclick="app.openDebtsModal(true)">
              <i class="fa-solid fa-plus"></i> إضافة دين
            </button>
            <button class="btn-bank-action" onclick="app.openDebtsModal(false)">
              <i class="fa-solid fa-list-check" style="color:var(--primary, #0F4CAF);"></i> إدارة الديون (${debts.length})
            </button>
          </div>
        </div>

        ${banks.map(b => `
          <div class="bank-account-card">
            <div class="bank-card-top">
              <div class="bank-logo-badge"><i class="fa-solid fa-landmark"></i></div>
              <div class="bank-card-details">
                <h4>${b.bankName}</h4>
                <div style="font-size:12px; color:var(--text-dark, #0f172a); font-weight:700; margin:2px 0;">
                  <i class="fa-solid fa-user-check" style="font-size:11px; color:var(--primary, #0F4CAF); margin-left:4px;"></i>
                  : <span style="color:#0f172a;">${(b.accountHolder || b.accountName || 'غير محدد')}</span>
                </div>
                <div style="font-size:12px; font-weight:700; color:var(--primary, #0F4CAF); margin:2px 0;">
                  <i class="fa-solid fa-hashtag" style="font-size:11px; margin-left:4px;"></i>
                  : <span style="font-family:monospace; font-size:13px;">${b.accountNumber || 'غير محدد'}</span>
                </div>
                <span style="font-size:12px; color:var(--text-muted);">رصيد ابتدائي: ${Number(b.initialBalance || 0).toLocaleString()} ريال</span>
              </div>
              <div style="display:flex; gap:6px; margin-right:auto;">
                <button onclick="app.openEditBankModal('${b.id}')" title="تعديل بيانات الحساب" style="background:rgba(2,132,199,0.08); border:1px solid rgba(2,132,199,0.2); color:#0284c7; width:32px; height:32px; border-radius:8px; cursor:pointer; display:flex; align-items:center; justify-content:center; transition:0.2s;" onmouseover="this.style.background='#0284c7';this.style.color='#fff';" onmouseout="this.style.background='rgba(2,132,199,0.08)';this.style.color='#0284c7';">
                  <i class="fa-solid fa-pen-to-square" style="font-size:12px;"></i>
                </button>
                <button onclick="app.deleteBank('${b.id}', '${b.bankName}')" title="حذف الحساب من قاعدة البيانات" style="background:rgba(239,68,68,0.08); border:1px solid rgba(239,68,68,0.2); color:#ef4444; width:32px; height:32px; border-radius:8px; cursor:pointer; display:flex; align-items:center; justify-content:center; transition:0.2s;" onmouseover="this.style.background='#ef4444';this.style.color='#fff';" onmouseout="this.style.background='rgba(239,68,68,0.08)';this.style.color='#ef4444';">
                  <i class="fa-solid fa-trash-can" style="font-size:12px;"></i>
                </button>
              </div>
            </div>

            <div class="bank-balance-row">
              <span>الرصيد المتوفر</span>
              <strong style="color:var(--color-banks); font-size:18px;">${Number(b.balance || 0).toLocaleString()} ريال</strong>
            </div>

            <div class="bank-actions-row">
              <button class="btn-bank-action" onclick="app.openBankDepositModal('${b.id}')">
                <i class="fa-solid fa-circle-arrow-down" style="color:var(--success-text);"></i> إيداع
              </button>
              <button class="btn-bank-action" onclick="app.openBankWithdrawModal('${b.id}')">
                <i class="fa-solid fa-circle-arrow-up" style="color:var(--danger-text);"></i> سحب
              </button>
              <button class="btn-bank-action" onclick="app.openAccountTransferModal('${b.id}')">
                <i class="fa-solid fa-right-left" style="color:var(--primary, #0F4CAF);"></i> تحويل
              </button>
            </div>
          </div>
        `).join('')}
      </div>
    `;
  }

  renderCashView() {
    const state = this.engine.getState();
    const cashBalance = Number(state.accounts.cashBalance) || 0;
    const cashTrx = (state.transactions || []).filter(t => t.source === 'cash' || t.destination === 'cash');

    const totalCashIn = cashTrx
      .filter(t => t.destination === 'cash' || (t.type === 'customer_recharge' && t.source === 'cash'))
      .reduce((sum, t) => sum + Number(t.amount), 0);

    const totalCashOut = cashTrx
      .filter(t => t.source === 'cash' && t.type !== 'customer_recharge')
      .reduce((sum, t) => sum + Number(t.amount), 0);

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>خزينة الكاش</h1>
        </div>
      </div>

      <div class="finance-cards-grid">
        <div class="finance-card">
          <div class="card-header">
            <span>الرصيد الفعلي في الكاش</span>
            <div class="card-icon-wrap"><i class="fa-solid fa-sack-dollar"></i></div>
          </div>
          <div class="card-body">
            <div class="card-value" style="color:var(--success-text);">
              ${cashBalance.toLocaleString()} <span class="currency">ريال</span>
            </div>
          </div>
        </div>

        <div class="finance-card">
          <div class="card-header">
            <span>إجمالي المقبوضات</span>
            <i class="fa-solid fa-arrow-trend-up" style="color:var(--success-text);"></i>
          </div>
          <div class="card-body">
            <div class="card-value" style="color:var(--success-text); font-size:24px;">
              ${totalCashIn.toLocaleString()} <span class="currency">ريال</span>
            </div>
          </div>
        </div>

        <div class="finance-card">
          <div class="card-header">
            <span>إجمالي المصروفات</span>
            <i class="fa-solid fa-arrow-trend-down" style="color:var(--danger-text);"></i>
          </div>
          <div class="card-body">
            <div class="card-value" style="color:var(--danger-text); font-size:24px;">
              ${totalCashOut.toLocaleString()} <span class="currency">ريال</span>
            </div>
          </div>
        </div>
      </div>

      <div class="content-box">
        <div class="box-title-row">
          <h3>دفتر قيود الكاش</h3>
          <span style="font-size:12px; color:var(--text-muted);">${cashTrx.length} حركة كاش</span>
        </div>
        <div class="table-responsive">
          <table class="finance-table">
            <thead>
              <tr>
                <th>رقم العملية</th>
                <th>التاريخ</th>
                <th>نوع الحركة</th>
                <th>المبلغ</th>
                <th>البيان والتفاصيل</th>
                <th>الرصيد قبل</th>
                <th>الرصيد بعد</th>
                <th>المنفذ</th>
              </tr>
            </thead>
            <tbody>
              ${cashTrx.map(t => `
                <tr>
                  <td><strong>${t.trxId}</strong></td>
                  <td style="font-size:12px;">${t.date}</td>
                  <td><span class="trx-badge recharge">${t.typeName}</span></td>
                  <td class="trx-amount-cell positive">${Number(t.amount).toLocaleString()} ريال</td>
                  <td>${t.description}</td>
                  <td>${Number(t.sourceBalanceBefore || 0).toLocaleString()}</td>
                  <td><strong>${Number(t.sourceBalanceAfter || 0).toLocaleString()}</strong></td>
                  <td style="font-size:12px;">${t.executor}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

      </div>
    `;
  }

  renderProviderView() {
    const state = this.engine.getState();
    const config = this.provider.getConfig();
    const providerBalance = Number(state.accounts.providerBalance) || 0;
    const providerTrx = (state.transactions || []).filter(t => t.destination === 'provider');

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>مزود الخدمات (Star Mobile)</h1>
        </div>
        <div class="page-actions-group">
          <button class="btn-primary-action" onclick="app.refreshProviderBalance()">
            <i class="fa-solid fa-arrows-rotate"></i> تحديث الرصيد
          </button>
        </div>
      </div>

      <div class="finance-cards-grid">
        <div class="finance-card">
          <div class="card-header">
            <span>الرصيد الحالي لدى المزود</span>
            <div class="card-icon-wrap provider-icon"><i class="fa-solid fa-tower-broadcast"></i></div>
          </div>
          <div class="card-body">
            <div class="card-value" style="color:var(--color-provider);">${providerBalance.toLocaleString()} <span class="currency">ريال يمني</span></div>
          </div>
        </div>

        <div class="finance-card">
          <div class="card-header">
            <span>حالة واجهة البرمجة</span>
            <div class="card-icon-wrap"><i class="fa-solid fa-server"></i></div>
          </div>
          <div class="card-body">
            <div class="card-value" style="font-size:18px; color:${config.connectionStatus === 'error' ? 'var(--color-danger)' : 'var(--success-text)'};">
              ${config.connectionStatus === 'error' ? 'خطأ في الاتصال' : 'متصل ونشط'} ${config.lastPingMs ? `(${config.lastPingMs} ms)` : ''}
            </div>
            ${config.userName ? `<div style="font-size:12px; color:var(--text-muted); margin-top:4px;">${config.userName}</div>` : ''}
          </div>
        </div>

        <div class="finance-card">
          <div class="card-header">
            <span>آخر استعلام</span>
            <div class="card-icon-wrap"><i class="fa-solid fa-clock"></i></div>
          </div>
          <div class="card-body">
            <div class="card-value" style="font-size:18px;">
              ${config.lastBalanceSync ? this.formatTime(config.lastBalanceSync) : this.formatTime()}
            </div>
          </div>
        </div>
      </div>

      <div class="content-box">
        <div class="box-title-row">
          <h3>سجل إيداعات وتغذية المزود</h3>
        </div>
        <div class="table-responsive">
          <table class="finance-table">
            <thead>
              <tr>
                <th>رقم العملية</th>
                <th>التاريخ</th>
                <th>المبلغ المودع</th>
                <th>الوجهة المحاسبية</th>
                <th>مصدر التمويل</th>
                <th>رقم الإيصال</th>
                <th>المنفذ</th>
              </tr>
            </thead>
            <tbody>
              ${providerTrx.map(t => `
                <tr>
                  <td><strong>${t.trxId}</strong></td>
                  <td style="font-size:12px;">${t.date}</td>
                  <td class="trx-amount-cell positive">+${Number(t.amount).toLocaleString()} ريال</td>
                  <td><span class="tag-pill">أرصدة العملاء</span></td>
                  <td>${t.sourceName}</td>
                  <td>${t.receiptNumber}</td>
                  <td>${t.executor}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

      </div>
    `;
  }

  // ========================================================
  // 7. سجل كل العمليات (Transactions)
  // ========================================================
  renderTransactionsView() {
    const state = this.engine.getState();
    const transactions = state.transactions || [];

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>سجل العمليات المالية (Ledger)</h1>
        </div>
        <div class="page-actions-group">
          <button class="btn-primary-action" style="background:#ea580c;" onclick="app.syncFirebaseData()">
            <i class="fa-solid fa-fire"></i> جلب عمليات فايربيس
          </button>
          <button class="btn-primary-action" style="background:#475569;" onclick="app.exportTransactionsToCSV()">
            <i class="fa-solid fa-download"></i> تصدير CSV
          </button>
        </div>
      </div>

      <div class="content-box">
        <div class="box-title-row">
          <div style="position:relative; width: 320px;">
            <input type="text" placeholder="بحث برقم العملية أو العميل أو الإيصال..."
              oninput="app.filterTransactionsTable(this.value)"
              class="form-control" style="padding-right:38px; border-radius:20px; font-size:13px;" />
            <i class="fa-solid fa-magnifying-glass" style="position:absolute; right:14px; top:50%; transform:translateY(-50%); color:var(--text-muted);"></i>
          </div>
          <span style="font-size:12px; color:var(--text-muted);">${transactions.length} عملية مسجلة</span>
        </div>

        <div class="table-responsive">
          <table class="finance-table" id="transactionsMasterTable">
            <thead>
              <tr>
                <th>رقم العملية</th>
                <th>النوع</th>
                <th>التاريخ والوقت</th>
                <th>المبلغ</th>
                <th>المصدر</th>
                <th>الوجهة</th>
                <th>الرصيد قبل</th>
                <th>الرصيد بعد</th>
                <th>المنفذ</th>
                <th>رقم الإيصال</th>
                <th>الإجراء</th>
              </tr>
            </thead>
            <tbody>
              ${transactions.map(t => `
                <tr style="${t.isReversed ? 'opacity:0.6; text-decoration:line-through;' : ''}">
                  <td><strong>${t.trxId}</strong></td>
                  <td><span class="trx-badge ${t.type.includes('recharge') ? 'recharge' : 'deposit'}">${t.typeName}</span></td>
                  <td style="font-size:11.5px; color:var(--text-muted);">${t.date}</td>
                  <td class="trx-amount-cell positive">${Number(t.amount).toLocaleString()} ريال</td>
                  <td>${t.sourceName}</td>
                  <td><strong>${t.destinationName}</strong></td>
                  <td>${Number(t.sourceBalanceBefore || 0).toLocaleString()}</td>
                  <td><strong>${Number(t.sourceBalanceAfter || 0).toLocaleString()}</strong></td>
                  <td style="font-size:12px;">${t.executor}</td>
                  <td><span class="tag-pill">${t.receiptNumber}</span></td>
                  <td>
                    <div style="display:flex; gap:4px;">
                      <button class="btn-bank-action" style="padding:4px 8px;" onclick="app.showTransactionReceipt('${t.trxId}')" title="عرض السند">
                        <i class="fa-solid fa-eye"></i>
                      </button>
                      ${!t.isReversed ? `
                        <button class="btn-bank-action" style="padding:4px 8px; color:var(--danger-text);" onclick="app.promptReverseTransaction('${t.trxId}')" title="قيد عكسي">
                          <i class="fa-solid fa-rotate-left"></i>
                        </button>
                      ` : '<span style="font-size:11px; color:var(--danger-text); font-weight:700;">معكوسة</span>'}
                    </div>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

      </div>
    `;
  }

  filterTransactionsTable(term) {
    const clean = term.toLowerCase().trim();
    const rows = document.querySelectorAll('#transactionsMasterTable tbody tr');
    rows.forEach(r => {
      const text = r.innerText.toLowerCase();
      r.style.display = text.includes(clean) ? '' : 'none';
    });
  }

  // ========================================================
  // 8. التقارير المالية الشاملة
  // ========================================================
  renderReportsView() {
    const summary = this.engine.getGeneralBalancesSummary();
    const audit = this.engine.getCustomersBalanceAudit();

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>التقارير المالية</h1>
        </div>
        <div class="page-actions-group">
          <button class="btn-primary-action" onclick="window.print()">
            <i class="fa-solid fa-print"></i> طباعة التقرير
          </button>
        </div>
      </div>

      <div class="content-box" style="margin-bottom:24px;">
        <h3 style="margin-bottom:14px;"><i class="fa-solid fa-file-invoice" style="color:var(--primary); margin-left:8px;"></i> الميزانية والسيولة المجمعة</h3>
        <table class="finance-table">
          <thead>
            <tr>
              <th>البند المحاسبي</th>
              <th>التصنيف</th>
              <th>الرصيد الحالي</th>
              <th>الحالة</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>إجمالي أرصدة العملاء</strong></td>
              <td>أموال عملاء</td>
              <td class="trx-amount-cell positive">${summary.customersTotal.toLocaleString()} ريال</td>
              <td>${audit.statusText} (${audit.customerCount} حساب)</td>
            </tr>
            <tr>
              <td><strong>رصيد المزود (Star Mobile)</strong></td>
              <td>أرصدة خدمات</td>
              <td class="trx-amount-cell" style="color:var(--color-provider);">${summary.provider.toLocaleString()} ريال</td>
              <td>مربوط عبر API</td>
            </tr>
            <tr>
              <td><strong>إجمالي الكاش</strong></td>
              <td>نقد سائل</td>
              <td class="trx-amount-cell positive">${summary.cash.toLocaleString()} ريال</td>
              <td>خزينة الصندوق</td>
            </tr>
            <tr>
              <td><strong>مجموع الحسابات البنكية</strong></td>
              <td>أرصدة مصرفية</td>
              <td class="trx-amount-cell" style="color:var(--color-banks);">${summary.banks.toLocaleString()} ريال</td>
              <td>حسابات معتمدة</td>
            </tr>
            <tr style="background:var(--primary-light); font-size:14px; font-weight:800;">
              <td><strong>إجمالي الأموال العامة</strong></td>
              <td>كاش + بنوك + مزود</td>
              <td style="color:var(--primary); font-size:16px;">${summary.totalGeneral.toLocaleString()} ريال</td>
              <td>السيولة الكلية</td>
            </tr>
          </tbody>
        </table>
      </div>
    `;
  }

  // ========================================================
  // 9. التنبيهات الذكية
  // ========================================================
  renderAlertsView() {
    const state = this.engine.getState();
    const alerts = state.alerts || [];

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>التنبيهات والمراقبة</h1>
        </div>
      </div>

      <div class="content-box">
        ${alerts.length === 0 ? '<p style="text-align:center; color:var(--text-muted);">لا توجد تنبيهات جديدة حالياً.</p>' : ''}
        ${alerts.map(a => `
          <div class="alert-item-card ${a.type}">
            <div style="font-size:18px; color:var(--${a.type === 'warning' ? 'warning-text' : a.type === 'danger' ? 'danger-text' : 'info-text'});">
              <i class="fa-solid fa-circle-exclamation"></i>
            </div>
            <div style="flex:1;">
              <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
                <strong style="font-size:13.5px;">${a.title}</strong>
                <span style="font-size:11px; color:var(--text-muted);">${a.date}</span>
              </div>
              <p style="font-size:12.5px; color:var(--text-muted);">${a.message}</p>
            </div>
          </div>
        `).join('')}
      </div>
    `;
  }

  // ========================================================
  // 10. سجل التدقيق الأمني (Audit Log)
  // ========================================================
  renderAuditLogsView() {
    const state = this.engine.getState();
    const logs = state.auditLogs || [];

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>سجل التدقيق والنشاط (Audit Log)</h1>
        </div>
      </div>

      <div class="content-box">
        <div class="table-responsive">
          <table class="finance-table">
            <thead>
              <tr>
                <th>المعرف</th>
                <th>المستخدم</th>
                <th>الدور</th>
                <th>العملية</th>
                <th>التاريخ والوقت</th>
                <th>IP الجهاز</th>
                <th>التفاصيل والملاحظات</th>
              </tr>
            </thead>
            <tbody>
              ${logs.map(l => `
                <tr>
                  <td><span class="tag-pill">${l.id}</span></td>
                  <td><strong>${l.user}</strong></td>
                  <td><span class="status-pill active">${l.role}</span></td>
                  <td>${l.actionTitle || l.action}</td>
                  <td style="font-size:12px; color:var(--text-muted);">${l.timestamp}</td>
                  <td style="font-family:monospace; font-size:12px;">${l.ip || '127.0.0.1'}</td>
                  <td>${l.details}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

      </div>
    `;
  }

  // ========================================================
  // 11. قسم التسويات المالية (Settlements)
  // ========================================================
  renderSettlementsView() {
    const state = this.engine.getState();
    const settlements = state.settlements || [];
    const isSuperAdmin = this.auth.getCurrentUser()?.role === 'super_admin';

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>التسويات المحاسبية</h1>
        </div>
        ${isSuperAdmin ? `
          <div class="page-actions-group">
            <button class="btn-primary-action" onclick="app.openModal('settlementModal')">
              <i class="fa-solid fa-scale-balanced"></i> + إنشاء تسوية مالية
            </button>
          </div>
        ` : ''}
      </div>

      <div class="content-box">
        <div class="table-responsive">
          <table class="finance-table">
            <thead>
              <tr>
                <th>رقم التسوية</th>
                <th>الحساب</th>
                <th>الرصيد المتوقع</th>
                <th>الرصيد الفعلي</th>
                <th>الفارق</th>
                <th>السبب والمبرر</th>
                <th>المسؤول</th>
                <th>التاريخ</th>
                <th>الحالة</th>
              </tr>
            </thead>
            <tbody>
              ${settlements.map(s => `
                <tr>
                  <td><strong>${s.id}</strong></td>
                  <td><strong>${s.accountName}</strong></td>
                  <td>${Number(s.expectedBalance).toLocaleString()} ريال</td>
                  <td><strong>${Number(s.actualBalance).toLocaleString()} ريال</strong></td>
                  <td class="trx-amount-cell ${s.difference >= 0 ? 'positive' : 'negative'}">
                    ${s.difference >= 0 ? `+${Number(s.difference).toLocaleString()}` : Number(s.difference).toLocaleString()} ريال
                  </td>
                  <td>${s.reason}</td>
                  <td>${s.executor}</td>
                  <td style="font-size:12px;">${s.date}</td>
                  <td><span class="status-pill active">${s.status}</span></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

      </div>
    `;
  }

  // ========================================================
  // 12. الإعدادات والصلاحيات (Settings)
  // ========================================================
  renderSettingsView() {
    const state = this.engine.getState();
    const config = this.provider.getConfig();
    const users = state.users || [];

    return `
      <div class="page-header">
        <div class="page-title-box">
          <h1>إعدادات النظام</h1>
        </div>
      </div>

      <div class="dashboard-sections-grid">
        <div class="content-box">
          <h3 style="margin-bottom:16px;"><i class="fa-solid fa-server" style="color:var(--primary); margin-left:8px;"></i> إعدادات واجهة المزود (Star Mobile API)</h3>
          <form onsubmit="app.saveProviderSettings(event)">
            <div class="login-field">
              <label>رابط خادم المزود (API Base URL)</label>
              <input type="text" id="settingApiUrl" class="form-control" value="${config.apiUrl}" required />
            </div>
            <div class="login-field">
              <label>مفتاح التوثيق (API Key)</label>
              <input type="password" id="settingApiKey" class="form-control" value="${config.apiKey}" required />
            </div>
            <div style="display:flex; justify-content:flex-end;">
              <button type="submit" class="btn-primary">حفظ إعدادات المزود</button>
            </div>
          </form>
        </div>

        <div class="content-box">
          <h3 style="margin-bottom:16px;"><i class="fa-solid fa-shield-halved" style="color:var(--primary); margin-left:8px;"></i> المستخدمون والأدوار</h3>
          <div style="display:flex; flex-direction:column; gap:10px;">
            ${users.map(u => `
              <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 14px; background:var(--bg-subtle); border-radius:var(--radius-sm);">
                <div>
                  <div style="font-weight:700;">${u.name}</div>
                  <div style="font-size:11px; color:var(--text-muted); font-family:monospace;">${u.phone}</div>
                </div>
                <span class="status-pill active">${u.roleTitle || u.role}</span>
              </div>
            `).join('')}
          </div>
        </div>
      </div>

      </div>
    `;
  }

  saveProviderSettings(e) {
    e.preventDefault();
    const apiUrl = document.getElementById('settingApiUrl').value.trim();
    const apiKey = document.getElementById('settingApiKey').value.trim();
    this.provider.updateConfig({ apiUrl, apiKey });
    alert('تم حفظ إعدادات المزود بنجاح!');
  }

  toggleDashboardProviderDropdown(e) {
    if (e) e.stopPropagation();
    const dropdown = document.getElementById('dashboardProviderDropdown');
    const chevron = document.getElementById('providerDropdownChevron');
    if (!dropdown) return;
    const isHidden = dropdown.style.display === 'none' || dropdown.style.display === '';
    dropdown.style.display = isHidden ? 'flex' : 'none';
    if (chevron) {
      chevron.className = isHidden ? 'fa-solid fa-chevron-up' : 'fa-solid fa-chevron-down';
    }
  }

  toggleDashboardBankDropdown(e) {
    if (e) e.stopPropagation();
    const dropdown = document.getElementById('dashboardBankDropdown');
    const chevron = document.getElementById('bankDropdownChevron');
    if (!dropdown) return;
    const isHidden = dropdown.style.display === 'none' || dropdown.style.display === '';
    dropdown.style.display = isHidden ? 'flex' : 'none';
    if (chevron) {
      chevron.className = isHidden ? 'fa-solid fa-chevron-up' : 'fa-solid fa-chevron-down';
    }
  }

  // ========================================================
  // النوافذ المنبثقة التفاعلية (Modals)
  // ========================================================
  openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) {
      modal.classList.add('active');
    }
  }

  closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) {
      modal.classList.remove('active');
    }
  }

  _getBankOrCashAccount(accountId) {
    const state = this.engine.getState();
    if (String(accountId) === 'cash') {
      return {
        id: 'cash',
        isCash: true,
        bankName: 'الكاش (الصندوق النقدي)',
        balance: Number(state.accounts.cashBalance) || 0
      };
    }
    const bank = (state.accounts.bankAccounts || []).find(b => String(b.id) === String(accountId));
    if (!bank) return null;
    return {
      id: bank.id,
      isCash: false,
      bankName: bank.bankName,
      balance: Number(bank.balance) || 0
    };
  }

  openDebtsModal(focusAdd = false) {
    let overlay = document.getElementById('debtsModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'debtsModal';
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal-dialog" style="max-width:560px; width:94%;">
          <div class="modal-header">
            <h3><i class="fa-solid fa-file-invoice-dollar" style="color:#d97706; margin-left:8px;"></i> إدارة الديون</h3>
            <button type="button" class="modal-close-btn" onclick="app.closeModal('debtsModal')">&times;</button>
          </div>
          <div class="modal-body" id="debtsModalBody"></div>
        </div>
      `;
      document.body.appendChild(overlay);
    }
    this._renderDebtsModalBody();
    this.openModal('debtsModal');
    if (focusAdd) {
      setTimeout(() => document.getElementById('debtNameInput')?.focus(), 80);
    }
  }

  _renderDebtsModalBody() {
    const body = document.getElementById('debtsModalBody');
    if (!body) return;
    const state = this.engine.getState();
    const debts = Array.isArray(state.accounts.debts) ? state.accounts.debts : [];
    const total = debts.reduce((s, d) => s + (Number(d.amount) || 0), 0);

    body.innerHTML = `
      <form onsubmit="app.handleAddDebtSubmit(event)" style="background:var(--bg-scaffold); padding:12px; border-radius:10px; border:1px solid var(--border-light); margin-bottom:14px;">
        <div style="display:grid; grid-template-columns:1fr 130px; gap:8px; margin-bottom:8px;">
          <input type="text" id="debtNameInput" class="form-control" placeholder="اسم الشخص" required />
          <input type="number" id="debtAmountInput" class="form-control" placeholder="المبلغ" min="1" step="any" required />
        </div>
        <div style="display:flex; gap:8px;">
          <input type="text" id="debtNoteInput" class="form-control" placeholder="ملاحظة (اختياري)" />
          <button type="submit" id="debtAddBtn" class="btn-primary-action" style="white-space:nowrap; background:#d97706;">
            <i class="fa-solid fa-plus"></i> إضافة
          </button>
        </div>
      </form>

      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; font-size:13px;">
        <span style="color:var(--text-muted);">عدد الديون: <strong>${debts.length}</strong></span>
        <span style="color:#d97706; font-weight:800;">الإجمالي: ${total.toLocaleString()} ريال</span>
      </div>

      <div style="max-height:300px; overflow-y:auto; display:flex; flex-direction:column; gap:8px;">
        ${debts.length === 0 ? '<div style="text-align:center; padding:24px; color:var(--text-muted);">لا توجد ديون مسجلة حالياً</div>' : debts.map(d => `
          <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 12px; background:#fff; border:1px solid var(--border-light); border-radius:10px;">
            <div style="min-width:0;">
              <div style="font-weight:800; color:var(--text-main);">${this.escapeHtml(d.name)}</div>
              ${d.note ? `<div style="font-size:11.5px; color:var(--text-muted);">${this.escapeHtml(d.note)}</div>` : ''}
            </div>
            <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
              <strong style="color:#d97706; font-size:14px; margin-left:6px;">${Number(d.amount || 0).toLocaleString()} ريال</strong>
              <button type="button" class="btn-bank-action" style="padding:5px 8px;" onclick="app.editDebtAmount('${d.id}')" title="تعديل المبلغ">
                <i class="fa-solid fa-pen"></i>
              </button>
              <button type="button" class="btn-bank-action" style="padding:5px 8px; color:var(--danger-text);" onclick="app.deleteDebtItem('${d.id}')" title="حذف">
                <i class="fa-solid fa-trash"></i>
              </button>
            </div>
          </div>
        `).join('')}
      </div>
    `;
  }

  async _persistDebts(nextDebts) {
    const state = this.engine.getState();
    state.accounts.debts = nextDebts;
    state.accounts.useRemoteSummaryBanks = false;
    state.accounts.useRemoteTotalGeneral = false;
    this.engine.saveState(state);
    if (this.firebase) {
      await this.firebase.saveFinanceSummary({ debts: nextDebts });
    }
    this._renderDebtsModalBody();
    this.navigate(this.currentView);
  }

  async handleAddDebtSubmit(e) {
    e.preventDefault();
    const name = (document.getElementById('debtNameInput')?.value || '').trim();
    const amount = Number(document.getElementById('debtAmountInput')?.value);
    const note = (document.getElementById('debtNoteInput')?.value || '').trim();
    if (!name || !Number.isFinite(amount) || amount <= 0) return;

    const btn = document.getElementById('debtAddBtn');
    if (btn) btn.disabled = true;
    try {
      const state = this.engine.getState();
      const current = Array.isArray(state.accounts.debts) ? state.accounts.debts : [];
      const next = [{
        id: `debt_${Date.now()}`,
        name,
        amount,
        note,
        createdAt: new Date().toISOString()
      }, ...current];
      await this._persistDebts(next);
      window.showToast?.('تمت إضافة الدين بنجاح', 'success');
    } catch (err) {
      alert(err.message || 'تعذر حفظ الدين');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async editDebtAmount(id) {
    const state = this.engine.getState();
    const current = Array.isArray(state.accounts.debts) ? state.accounts.debts : [];
    const target = current.find(d => String(d.id) === String(id));
    if (!target) return;
    const input = prompt(`تعديل مبلغ الدين لـ "${target.name}" (ريال):`, String(target.amount || 0));
    if (input === null) return;
    const nextAmount = Number(input);
    if (!Number.isFinite(nextAmount) || nextAmount < 0) {
      alert('يرجى إدخال مبلغ صحيح');
      return;
    }
    const next = nextAmount === 0
      ? current.filter(d => String(d.id) !== String(id))
      : current.map(d => String(d.id) === String(id) ? { ...d, amount: nextAmount } : d);
    await this._persistDebts(next);
    window.showToast?.('تم تحديث الدين بنجاح', 'success');
  }

  async deleteDebtItem(id) {
    const state = this.engine.getState();
    const current = Array.isArray(state.accounts.debts) ? state.accounts.debts : [];
    const target = current.find(d => String(d.id) === String(id));
    if (!target) return;
    if (!confirm(`هل تريد حذف دين "${target.name}" (${Number(target.amount || 0).toLocaleString()} ريال)؟`)) return;
    const next = current.filter(d => String(d.id) !== String(id));
    await this._persistDebts(next);
    window.showToast?.('تم حذف الدين بنجاح', 'success');
  }

  _populateBankOrCashOperationModal(accountId, mode) {
    const acc = this._getBankOrCashAccount(accountId);
    if (!acc) {
      window.showToast('تعذر العثور على الحساب المحدد', 'error');
      return;
    }

    const isDeposit = mode === 'deposit';
    const idInput = document.getElementById('bankOpBankId');
    const typeInput = document.getElementById('bankOpType');
    const nameEl = document.getElementById('bankOpBankName');
    const balEl = document.getElementById('bankOpBankCurrentBal');
    const titleText = document.getElementById('bankOpModalTitleText');
    const iconEl = document.getElementById('bankOpModalIcon');
    const labelEl = document.getElementById('bankOpAmountLabel');
    const btnText = document.getElementById('bankOpBtnText');
    const submitBtn = document.getElementById('bankOpSubmitBtn');
    const amountInput = document.getElementById('bankOpAmount');

    if (idInput) idInput.value = acc.id;
    if (typeInput) typeInput.value = mode;
    if (nameEl) nameEl.textContent = acc.bankName;
    if (balEl) balEl.textContent = `${acc.balance.toLocaleString()} ريال`;
    if (titleText) titleText.textContent = `${isDeposit ? 'إيداع في' : 'سحب من'} ${acc.isCash ? acc.bankName : 'حساب ' + acc.bankName}`;
    if (iconEl) {
      iconEl.className = isDeposit ? 'fa-solid fa-circle-arrow-down' : 'fa-solid fa-circle-arrow-up';
      iconEl.style.color = isDeposit ? 'var(--success-text, #10b981)' : 'var(--danger-text, #ef4444)';
    }
    if (labelEl) labelEl.textContent = isDeposit ? 'مبلغ الإيداع (ريال)' : 'مبلغ السحب (ريال)';
    if (btnText) btnText.textContent = isDeposit ? (acc.isCash ? 'تأكيد الإيداع في الكاش' : 'تأكيد الإيداع البنكي') : (acc.isCash ? 'تأكيد السحب من الكاش' : 'تأكيد السحب البنكي');
    if (submitBtn) {
      submitBtn.style.background = isDeposit ? '#059669' : '#dc2626';
      submitBtn.style.borderColor = isDeposit ? '#059669' : '#dc2626';
    }
    if (amountInput) amountInput.value = '';

    this.openModal('bankOperationModal');
  }

  openBankDepositModal(bankId) {
    this._populateBankOrCashOperationModal(bankId, 'deposit');
  }

  openBankWithdrawModal(bankId) {
    this._populateBankOrCashOperationModal(bankId, 'withdraw');
  }

  openAccountTransferModal(fromAccountId = 'cash') {
    const state = this.engine.getState();
    const banks = state.accounts.bankAccounts || [];
    const allAccounts = [
      { id: 'cash', name: 'الكاش (الصندوق النقدي)', balance: Number(state.accounts.cashBalance) || 0 },
      ...banks.map(b => ({
        id: b.id,
        name: `${b.bankName}${b.accountNumber ? ` (${b.accountNumber})` : ''}`,
        balance: Number(b.balance) || 0
      }))
    ];

    if (allAccounts.length < 2) {
      window.showToast('يرجى إضافة حساب بنكي واحد على الأقل لتنفيذ التحويل من وإلى الكاش أو بين البنوك', 'warning');
      return;
    }

    const fromSelect = document.getElementById('transferFromSelect');
    const toSelect = document.getElementById('transferToSelect');
    const amountInput = document.getElementById('transferAmount');

    const optionsHtml = allAccounts.map(a =>
      `<option value="${a.id}">${a.name} — الرصيد: ${a.balance.toLocaleString()} ريال</option>`
    ).join('');

    if (fromSelect) {
      fromSelect.innerHTML = optionsHtml;
      fromSelect.value = allAccounts.some(a => String(a.id) === String(fromAccountId)) ? String(fromAccountId) : 'cash';
    }
    if (toSelect) {
      toSelect.innerHTML = optionsHtml;
      const firstOther = allAccounts.find(a => String(a.id) !== String(fromSelect ? fromSelect.value : fromAccountId));
      if (firstOther) toSelect.value = String(firstOther.id);
    }

    if (amountInput) amountInput.value = '';

    if (typeof window.updateTransferAccountPreview === 'function') {
      window.updateTransferAccountPreview();
    }

    this.openModal('accountTransferModal');
  }

  openEditBankModal(bankId) {
    const bank = (this.engine.getState().accounts.bankAccounts || []).find(b => String(b.id) === String(bankId));
    if (!bank) {
      window.showToast('الحساب البنكي غير موجود', 'error');
      return;
    }
    const idInput = document.getElementById('editBankId');
    const nameInput = document.getElementById('editBankName');
    const holderInput = document.getElementById('editBankAccountHolder');
    const numberInput = document.getElementById('editBankAccountNumber');
    const logoInput = document.getElementById('editBankLogoUrl');

    if (idInput) idInput.value = bank.id;
    if (nameInput) nameInput.value = bank.bankName || '';
    if (holderInput) holderInput.value = bank.accountHolder || bank.accountName || '';
    if (numberInput) numberInput.value = bank.accountNumber || '';
    if (logoInput) logoInput.value = bank.logoUrl || '';

    this.openModal('editBankModal');
  }

  async deleteBank(bankId, bankName) {
    const ok = await window.showAppConfirm(`هل أنت متأكد من رغبتك في حذف حساب "${bankName}" نهائياً من قاعدة البيانات؟`, 'حذف حساب بنكي', 'danger');
    if (!ok) return;

    try {
      if (window.firebaseService && typeof window.firebaseService.deleteBankAccount === 'function') {
        await window.firebaseService.deleteBankAccount(bankId);
      } else {
        this.engine.deleteBankAccount(bankId);
      }
      window.showToast(`تم حذف حساب "${bankName}" بنجاح.`, 'success');
      this.renderCurrentView();
    } catch (e) {
      window.showToast(e.message || 'حدث خطأ أثناء حذف الحساب البنكي', 'error');
    }
  }

  async refreshProviderBalance() {
    const btns = document.querySelectorAll('[onclick*="app.refreshProviderBalance()"]');
    btns.forEach(b => {
      b.disabled = true;
      b.innerHTML = '<i class="fa-solid fa-arrows-rotate fa-spin"></i> جاري الاستعلام...';
    });
    try {
      const res = await this.provider.queryBalance();
      if (res.success) {
        const curr = res.currency === 'YER' ? 'ريال يمني' : (res.currency || 'ريال');
        const southLine = res.southBalance !== null && res.southBalance !== undefined
          ? `\nرصيد المزود الجنوب: ${Number(res.southBalance).toLocaleString()} ${curr}`
          : '';
        const northLine = res.northBalance !== null && res.northBalance !== undefined
          ? `\nرصيد المزود الشمال: ${Number(res.northBalance).toLocaleString()} ${curr}`
          : '';
        const baityLine = res.baityBalance !== null && res.baityBalance !== undefined
          ? `\nرصيد المزود - شبكات: ${Number(res.baityBalance).toLocaleString()} ${curr}`
          : '';
        const alwadiLine = res.alwadiBalance !== null && res.alwadiBalance !== undefined
          ? `\nرصيد المزود - منظومة الوادي: ${Number(res.alwadiBalance).toLocaleString()} ${curr}`
          : '';
        alert(`تم جلب رصيد المزودين بنجاح!\nالإجمالي: ${Number(res.balance).toLocaleString()} ${curr}${southLine}${northLine}${baityLine}${alwadiLine}\nزمن الاستجابة: ${res.ping || 0} ms`);
        this.navigate(this.currentView);
      } else {
        alert(`تعذر الاستعلام من المزود:\n${res.error || 'خطأ غير معروف'}`);
      }
    } catch (e) {
      alert(`تعذر الاستعلام: ${e.message}`);
    } finally {
      btns.forEach(b => {
        b.disabled = false;
        b.innerHTML = '<i class="fa-solid fa-arrows-rotate"></i> فحص حي';
      });
    }
  }

  showTransactionReceipt(trxId) {
    const trx = (this.liveRecentTransactions || []).find(t => String(t.trxId) === String(trxId) || String(t.id) === String(trxId))
      || (this.engine.getState().transactions || []).find(t => String(t.trxId) === String(trxId) || String(t.id) === String(trxId));
    if (!trx) return;

    const receiptHtml = `
      <div style="text-align:center; padding-bottom:16px; border-bottom:2px dashed var(--border-color); margin-bottom:16px;">
        <img src="assets/images/logo.jpg" style="width:60px; height:60px; border-radius:14px; object-fit:cover; margin-bottom:8px;" onerror="this.src='assets/images/log.png'" />
        <h2 style="font-size:18px; color:var(--primary); font-weight:800;">ستار موبايل للسداد الإلكتروني</h2>
        <span style="font-size:12px; color:var(--text-muted);">سند قيد مالي إلكتروني معتمد</span>
      </div>

      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">رقم العملية (Transaction ID):</span>
        <strong style="color:var(--primary); font-family:monospace;">${trx.trxId}</strong>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">نوع الحركة:</span>
        <strong>${trx.typeName}</strong>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">التاريخ والوقت:</span>
        <strong style="font-size:12px;">${trx.date}</strong>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">المبلغ:</span>
        <strong style="font-size:18px; color:var(--color-success);">${Number(trx.amount).toLocaleString()} ريال يمني</strong>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">الطرف المصدر:</span>
        <strong>${trx.sourceName}</strong>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">الطرف الوجهة:</span>
        <strong>${trx.destinationName}</strong>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">الرصيد قبل العملية:</span>
        <strong>${Number(trx.sourceBalanceBefore || 0).toLocaleString()} ريال</strong>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">الرصيد بعد العملية:</span>
        <strong>${Number(trx.sourceBalanceAfter || 0).toLocaleString()} ريال</strong>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">المستخدم المنفذ:</span>
        <strong>${trx.executor || '—'}</strong>
      </div>
      <div style="display:flex; justify-content:space-between; margin-bottom:10px;">
        <span style="font-size:12px; color:var(--text-muted);">رقم الإيصال/المرجع:</span>
        <strong>${trx.receiptNumber || trx.trxId || '—'}</strong>
      </div>
      <div style="background:var(--bg-scaffold); padding:10px; border-radius:var(--radius-sm); margin-top:14px; font-size:12px;">
        <strong>البيان:</strong> ${trx.description}
      </div>
    `;

    document.getElementById('receiptModalBody').innerHTML = receiptHtml;
    this.openModal('receiptModal');
  }

  promptReverseTransaction(trxId) {
    const state = this.engine.getState();
    const trx = (state.transactions || []).find(t => t.trxId === trxId);
    const input = document.getElementById('reverseTrxIdInput');
    const reasonInput = document.getElementById('reverseTrxReason');
    const detailsEl = document.getElementById('reverseTrxDetailsText');

    if (input) input.value = trxId;
    if (reasonInput) reasonInput.value = '';
    if (detailsEl && trx) {
      detailsEl.textContent = `العملية: ${trx.typeName} | المبلغ: ${Number(trx.amount).toLocaleString()} ريال | الطرف: ${trx.destinationName || trx.sourceName}`;
    }
    this.openModal('reverseTrxModal');
  }

  performGlobalSearch(query) {
    const q = query.toLowerCase().trim();
    const state = this.engine.getState();

    const foundCustomers = (state.customers || []).filter(c =>
      c.name.toLowerCase().includes(q) || c.phone.includes(q) || c.accountNumber.includes(q)
    );

    const foundTrx = (state.transactions || []).filter(t =>
      t.trxId.toLowerCase().includes(q) || t.receiptNumber.toLowerCase().includes(q) || t.destinationName.toLowerCase().includes(q)
    );

    if (foundCustomers.length > 0) {
      this.navigate('customers');
      setTimeout(() => this.filterCustomersTable(q), 100);
    } else if (foundTrx.length > 0) {
      this.navigate('transactions');
      setTimeout(() => this.filterTransactionsTable(q), 100);
    }
  }

  exportCustomersToCSV() {
    const customers = this.engine.getState().customers || [];
    let csv = '\uFEFFالاسم,الهاتف,الحساب,الرصيد,العمليات\n';
    customers.forEach(c => {
      csv += `"${c.name}","${c.phone}","${c.accountNumber}",${c.balance},${c.totalOperations}\n`;
    });
    this.downloadFile(csv, 'alqahoum_customers.csv', 'text/csv;charset=utf-8;');
  }

  exportTransactionsToCSV() {
    const trx = this.engine.getState().transactions || [];
    let csv = '\uFEFFرقم العملية,النوع,التاريخ,المبلغ,المصدر,الوجهة,المنفذ,الإيصال\n';
    trx.forEach(t => {
      csv += `"${t.trxId}","${t.typeName}","${t.date}",${t.amount},"${t.sourceName}","${t.destinationName}","${t.executor}","${t.receiptNumber}"\n`;
    });
    this.downloadFile(csv, 'alqahoum_transactions.csv', 'text/csv;charset=utf-8;');
  }

  downloadFile(content, fileName, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  async renderNotificationsView() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;

    pageContent.innerHTML = `
      <div style="padding:50px 20px; text-align:center;">
        <i class="fa-solid fa-spinner fa-spin" style="font-size:36px; color:var(--primary);"></i>
        <p style="margin-top:14px; color:var(--text-muted); font-size:14px; font-weight:600;">جاري تحميل سجل الإعلانات العامة من السحابة...</p>
      </div>
    `;

    try {
      const data = await this.firebase.fetchBroadcastNotifications();
      const announcements = data.announcements || [];

      pageContent.innerHTML = `
        <div class="page-header">
          <div class="page-title-box">
            <h1><i class="fa-solid fa-bullhorn" style="color:var(--primary); margin-left:8px;"></i> إرسال إشعارات للعملاء</h1>
            <span style="font-size:12px; color:var(--text-muted);">بث فوري لجميع مستخدمي تطبيق ستار موبايل (يظهر كإشعار في شريط الجوال وفي شاشة الإعلانات بالتطبيق)</span>
          </div>
          <div class="page-actions-group">
            <span class="badge" style="background:rgba(16,185,129,0.1); color:#10b981; border:1px solid rgba(16,185,129,0.2); padding:8px 14px; border-radius:20px; font-weight:700; font-size:12px; display:inline-flex; align-items:center; gap:6px;">
              <i class="fa-solid fa-signal" style="font-size:11px;"></i>  متصل
            </span>
          </div>
        </div>

        <div style="display:grid; grid-template-columns: 1fr; gap:24px;">
          <!-- بطاقة إنشاء وبث الإشعار -->
          <div class="finance-card" style="border-top-color:var(--primary); padding:24px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
              <h3 style="font-size:16px; font-weight:700; margin:0; display:flex; align-items:center; gap:8px;">
                <i class="fa-solid fa-paper-plane" style="color:var(--primary);"></i> إنشاء إشعار عام جديد
              </h3>
              <span style="font-size:12px; color:var(--text-muted);">سيصل فوراً لجميع العملاء في شريط الجوال</span>
            </div>

            <form onsubmit="app.handleSendBroadcastNotification(event)">
              <div class="login-field" style="margin-bottom:14px;">
                <label style="font-size:13px; font-weight:600; margin-bottom:6px; display:block;">عنوان الإشعار *</label>
                <input type="text" id="broadcastNotifTitle" class="form-control" placeholder="اكتب عنوان الإشعار هنا..." required />
              </div>

              <div class="login-field" style="margin-bottom:16px;">
                <label style="font-size:13px; font-weight:600; margin-bottom:6px; display:block;">نص الإشعار / الرسالة للعملاء *</label>
                <textarea id="broadcastNotifBody" class="form-control" rows="3" placeholder="اكتب نص الإشعار هنا بالتفصيل ليظهر للعميل..." required style="resize:vertical;"></textarea>
              </div>

              <div style="display:flex; justify-content:flex-end;">
                <button type="submit" id="broadcastSubmitBtn" class="btn-primary" style="background:#0F4CAF; border-color:#0F4CAF; padding:10px 28px; font-weight:700;">
                  <i class="fa-solid fa-paper-plane" style="margin-left:6px;"></i> إرسال الإشعار لجميع العملاء الآن
                </button>
              </div>
            </form>
          </div>

          <!-- بطاقة سجل الإعلانات العامة السابقة -->
          <div class="finance-card" style="border-top-color:#0284c7; padding:20px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; flex-wrap:wrap; gap:10px;">
              <h3 style="font-size:16px; font-weight:700; margin:0; display:flex; align-items:center; gap:8px;">
                <i class="fa-solid fa-clock-rotate-left" style="color:#0284c7;"></i> سجل الإعلانات العامة المنشورة (${announcements.length})
              </h3>
              <div style="display:flex; gap:8px;">
                ${announcements.length > 0 ? `
                  <button class="tag-pill" style="cursor:pointer; background:rgba(239,68,68,0.1); color:#ef4444; border:1px solid rgba(239,68,68,0.3); font-weight:700; padding:6px 14px; transition:0.2s;" onclick="app.clearAllBroadcastNotifications()" title="حذف جميع الإشعارات وتفريغ شاشة التطبيق">
                    <i class="fa-solid fa-trash-can" style="margin-left:4px;"></i> حذف جميع الإشعارات
                  </button>
                ` : ''}
                <button class="tag-pill" style="cursor:pointer; background:#f0f9ff; color:#0284c7; border:1px solid #bae6fd; font-weight:600; padding:6px 14px;" onclick="app.renderNotificationsView()">
                  <i class="fa-solid fa-arrows-rotate" style="margin-left:4px;"></i> تحديث السجل
                </button>
              </div>
            </div>

            ${announcements.length === 0 ? `
              <div style="padding:40px 20px; text-align:center; color:var(--text-muted);">
                <i class="fa-regular fa-bell-slash" style="font-size:36px; color:#cbd5e1; margin-bottom:10px;"></i>
                <p style="margin:0; font-size:13px;">لا توجد إعلانات عامة منشورة حالياً. استخدم النموذج بالأعلى لإرسال إشعار للعملاء.</p>
              </div>
            ` : `
              <div class="table-responsive">
                <table class="finance-table">
                  <thead>
                    <tr>
                      <th style="width:170px;">التاريخ والوقت</th>
                      <th style="width:240px;">العنوان</th>
                      <th>نص الإشعار</th>
                      <th style="width:120px;">المرسل</th>
                      <th style="width:80px; text-align:center;">إجراء</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${announcements.map(a => `
                      <tr>
                        <td style="font-size:12px; color:var(--text-muted); font-family:monospace;">${a.date || (a.createdAt ? (window.yemenTime ? window.yemenTime.formatDateTime(a.createdAt) : a.createdAt.split('T')[0]) : '-')}</td>
                        <td style="font-weight:700; color:var(--text-main); font-size:13px;">${a.title}</td>
                        <td style="font-size:13px; color:var(--text-muted); line-height:1.5;">${a.body}</td>
                        <td style="font-size:12px;"><span class="tag-pill">${a.sender || 'إدارة ستار موبايل'}</span></td>
                        <td style="text-align:center;">
                          <button onclick="app.deleteBroadcastNotification('${a.id}', '${a.title.replace(/'/g, "\\'")}')" title="حذف هذا الإشعار من التطبيق" style="background:rgba(239,68,68,0.08); border:1px solid rgba(239,68,68,0.2); color:#ef4444; width:30px; height:30px; border-radius:6px; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; transition:0.2s;" onmouseover="this.style.background='#ef4444';this.style.color='#fff';" onmouseout="this.style.background='rgba(239,68,68,0.08)';this.style.color='#ef4444';">
                            <i class="fa-solid fa-trash-can" style="font-size:12px;"></i>
                          </button>
                        </td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            `}
          </div>
        </div>
      `;
    } catch (err) {
      pageContent.innerHTML = `
        <div style="padding:40px; text-align:center; color:var(--color-danger);">
          <i class="fa-solid fa-triangle-exclamation" style="font-size:32px;"></i>
          <p style="margin-top:12px; font-weight:700;">فشل تحميل صفحة الإشعارات: ${err.message}</p>
          <button class="btn-primary" onclick="app.renderNotificationsView()" style="margin-top:10px;">إعادة المحاولة</button>
        </div>
      `;
    }
  }

  async handleSendBroadcastNotification(e) {
    e.preventDefault();
    const title = (document.getElementById('broadcastNotifTitle')?.value || '').trim();
    const body = (document.getElementById('broadcastNotifBody')?.value || '').trim();
    const type = 'general';

    if (!title || !body) {
      window.showToast('يرجى كتابة عنوان الإشعار ومحتوى الرسالة.', 'warning');
      return;
    }

    const btn = document.getElementById('broadcastSubmitBtn');
    const origHtml = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري البث لجميع العملاء...';
    }

    try {
      await this.firebase.sendBroadcastNotification({ title, body, type });
      window.showToast('تم بث الإشعار العام لجميع مستخدمي التطبيق بنجاح!', 'success');
      this.renderNotificationsView();
    } catch (err) {
      window.showToast(err.message || 'حدث خطأ أثناء إرسال الإشعار', 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }
    }
  }

  async deleteBroadcastNotification(notificationId, title) {
    const ok = await window.showAppConfirm(`هل تريد حذف الإعلان "${title}" نهائياً من شاشة إعلانات التطبيق؟`, 'حذف الإعلان العام', 'danger');
    if (!ok) return;

    try {
      await this.firebase.deleteBroadcastNotification(notificationId);
      window.showToast('تم حذف الإعلان من التطبيق بنجاح.', 'success');
      this.renderNotificationsView();
    } catch (err) {
      window.showToast(err.message || 'حدث خطأ أثناء حذف الإعلان', 'error');
    }
  }

  async clearAllBroadcastNotifications() {
    const ok = await window.showAppConfirm('هل أنت متأكد من رغبتك في حذف جميع الإعلانات العامة نهائياً؟\nسيتم تفريغ شاشة إعلانات التطبيق لدى جميع العملاء فوراً.', 'حذف جميع الإشعارات', 'danger');
    if (!ok) return;

    try {
      await this.firebase.clearAllBroadcastNotifications();
      window.showToast('تم مسح وحذف جميع الإعلانات العامة بنجاح.', 'success');
      this.renderNotificationsView();
    } catch (err) {
      window.showToast(err.message || 'حدث خطأ أثناء تفريغ الإشعارات', 'error');
    }
  }

  getServicesCatalog() {
    const services = [

      { key: 'yemen_mobile', label: 'يمن موبايل', sub: 'تسديد رصيد وباقات فورجي وثريدجي', image: 'assets/images/mobel.png', category: 'telecom', unit: '%' },
      { key: 'yemen_mobile_north', label: 'يمن موبايل (بوابة الشمال)', sub: 'تسديد رصيد وباقات وفوري عبر بوابة الشمال', image: 'assets/images/mobel.png', category: 'telecom', unit: '%' },
      { key: 'yemen_4g', label: 'يمن فورجي (4G)', sub: 'سداد فواتير وباقات مودم 4G', image: 'assets/images/g4.png', category: 'telecom', unit: '%' },
      { key: 'you_general', label: 'يو (YOU)', sub: 'شحن فوري وباقات إنترنت', image: 'assets/images/you.png', category: 'telecom', unit: '%' },
      { key: 'you_unified', label: 'يو - رصيد موحد', sub: 'سداد الرصيد الموحد', image: 'assets/images/you.png', category: 'telecom', unit: '%' },
      { key: 'sabafon_general', label: 'سبأفون - باقات وشحن', sub: 'شحن فوري وباقات سبأفون شمال', image: 'assets/images/spfoon.png', category: 'telecom', unit: '%' },
      { key: 'sabafon_units', label: 'سبأفون - وحدات', sub: 'سداد وشحن كروت الوحدات', image: 'assets/images/spfoon.png', category: 'telecom', unit: 'ريال' },
      { key: 'sabafon_south', label: 'سبأفون - جنوب', sub: 'شحن رصيد وباقات سبأفون جنوب', image: 'assets/images/spfoon.png', category: 'telecom', unit: '%' },
      { key: 'y_credit', label: 'واي - رصيد فوري', sub: 'سداد وشحن رصيد شبكة واي', image: 'assets/images/Wahi.png', category: 'telecom', unit: '%' },
      { key: 'y_packages', label: 'واي - باقات إنترنت', sub: 'تفعيل باقات شبكة واي', image: 'assets/images/Wahi.png', category: 'telecom', unit: '%' },

      { key: 'aden_net', label: 'عدن نت', sub: 'سداد وتجديد باقات عدن نت 4G', image: 'assets/images/aden.png', category: 'internet', unit: '%' },
      { key: 'internet_telephone', label: 'الهاتف الثابت والإنترنت', sub: 'سداد فواتير ADSL والخط الثابت', image: 'assets/images/net.png', category: 'internet', unit: '%' },

      { key: 'alwadi', label: 'منظومة الوادي', sub: 'سداد اشتراكات وباقات منظومة الوادي', image: 'assets/images/wadi.jpg', category: 'utilities', unit: '%' },
      { key: 'wifi', label: 'شبكات الواي فاي', sub: 'كروت واشتراكات شبكات الإنترنت المحلية', image: 'assets/images/service_shbkat.png', category: 'utilities', unit: '%' },
      { key: 'baity_networks', label: 'شبكات بيتي', sub: 'كروت واشتراكات شبكات بيتي (BaityNet)', image: 'assets/images/service_shbkat.png', category: 'utilities', unit: '%' },
      { key: 'electricity', label: 'فواتير الكهرباء', sub: 'سداد فواتير الكهرباء العامة', image: 'assets/images/khrba.jpg', category: 'utilities', unit: 'ريال' },
      { key: 'water', label: 'فواتير المياه', sub: 'سداد فواتير المؤسسة العامة للمياه', image: 'assets/images/maa.jpg', category: 'utilities', unit: 'ريال' },
    ];
    const catalogGames = this.appConfigData?.telecom_catalog?.games?.games;
    if (Array.isArray(catalogGames)) {
      for (const game of catalogGames) {
        if (!game || typeof game !== 'object') continue;
        const gameId = String(game.id || game.type || '').trim();
        if (!gameId) continue;
        const gameName = String(game.name || game.title || game.type || gameId).trim();
        services.push({
          key: `games_${gameId}`,
          label: gameName,
          sub: `نسبة مخصصة للعبة ${gameName}`,
          image: String(game.imageUrl || 'assets/images/logo.jpg').trim() || 'assets/images/logo.jpg',
          category: 'games',
          unit: '%'
        });
      }
    }
    return services;
  }

  getCommissionServiceMapping(key) {
    if (key && key.startsWith('games_')) {
      const gameId = key.slice(6).trim();
      const catalogGames = this.appConfigData?.telecom_catalog?.games?.games;
      if (Array.isArray(catalogGames)) {
        const matchedGame = catalogGames.find(
          g => g && typeof g === 'object' && String(g.id || g.type || '').trim() === gameId
        );
        if (matchedGame) {
          const gameName = String(matchedGame.name || matchedGame.title || matchedGame.type || gameId).trim();
          if (gameName) return [gameName];
        }
      }
      return gameId ? [gameId] : [];
    }
    const map = {
      yemen_mobile: ['يمن موبايل - رصيد', 'يمن موبايل - فوري', 'يمن موبايل - باقات'],
      yemen_mobile_north: ['يمن موبايل - بوابة الشمال'],
      yemen_4g: ['يمن فورجي'],
      you_general: ['يو - رصيد', 'يو - فوري', 'يو - باقات'],
      you_unified: ['باقات الربط الموحد'],
      sabafon_general: ['سبأفون - باقات', 'سبأفون - فوري'],
      sabafon_units: ['سبأفون - وحدات'],
      sabafon_south: ['سبأفون - باقات الجنوب'],
      y_credit: ['واي - رصيد', 'واي - فوري'],
      y_packages: ['واي - باقات'],
      aden_net: ['عدن نت'],
      internet_telephone: ['الهاتف الثابت', 'الإنترنت الأرضي'],
      alwadi: ['منظومة الوادي'],
      wifi: ['الشبكات'],
      baity_networks: ['شبكات بيتي'],
      electricity: ['الكهرباء'],
      water: ['الماء']
    };
    return map[key] || [];
  }

  computeAutoCommissionRate(key, generalRate, providerRate) {
    const p = parseFloat(providerRate);
    if (isNaN(p) || p <= 0) return null;
    const gRaw = parseFloat(generalRate);
    const gEff = (isNaN(gRaw) || gRaw <= 0) ? 1 : gRaw;
    const diff = Math.max(0, gEff - p);
    if (gEff > 1) {
      return Math.round((diff / gEff) * 100000) / 100000;
    }
    return Math.round(diff * 100000) / 100000;
  }

  formatCommissionPreview(key, generalRate, providerRate, fallbackCommRate = 0) {
    const autoRate = this.computeAutoCommissionRate(key, generalRate, providerRate);
    if (autoRate === null) {
      return `<span style="color:#64748b;">أدخل نسبة المزود لحساب العمولة تلقائياً (الحالية بالنظام: <b>${fallbackCommRate || 0}</b>)</span>`;
    }
    const per1000 = Math.round((1000 * autoRate) * 100) / 100;
    const pct = Math.round(autoRate * 10000) / 100;
    return `نسبة العمولة التلقائية: <b>${autoRate}</b> (${pct}%) | الربح من كل 1000 ر.ي: <b>${per1000}</b> ر.ي`;
  }

  updateRateCommissionPreview(key) {
    const previewEl = document.getElementById(`commPreview_${key}`);
    if (!previewEl) return;
    const genVal = document.getElementById(`rate_${key}`)?.value ?? 0;
    const provVal = document.getElementById(`provider_${key}`)?.value ?? '';
    const fallbackComm = previewEl.dataset.fallbackComm ?? 0;
    previewEl.innerHTML = this.formatCommissionPreview(key, genVal, provVal, fallbackComm);
  }

  async renderRatesAndUpdateView(forceRefresh = false) {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;

    if (!this.appConfigData || !this.advancedCommissionRates || forceRefresh) {
      pageContent.innerHTML = `
        <div style="padding:60px 20px; text-align:center;">
          <i class="fa-solid fa-spinner fa-spin" style="font-size:38px; color:var(--primary);"></i>
          <p style="margin-top:16px; color:var(--text-muted); font-size:14px; font-weight:700;">جاري جلب إعدادات النسب والتحديث..</p>
        </div>
      `;

      try {
        const [appCfg, advRates] = await Promise.all([
          (!this.appConfigData || forceRefresh) ? this.firebase.fetchAppConfig() : Promise.resolve(this.appConfigData),
          (!this.advancedCommissionRates || forceRefresh) ? this.firebase.fetchAdvancedCommissionsConfig() : Promise.resolve(this.advancedCommissionRates)
        ]);
        this.appConfigData = appCfg;
        this.advancedCommissionRates = advRates;
      } catch (err) {
        pageContent.innerHTML = `
          <div class="finance-card danger" style="padding:30px; text-align:center; max-width:600px; margin:40px auto;">
            <i class="fa-solid fa-triangle-exclamation" style="font-size:40px; color:#ef4444; margin-bottom:14px;"></i>
            <h3 style="margin-bottom:10px; color:#ef4444;">تعذر الاتصال </h3>
            <p style="color:var(--text-muted); font-size:13px; margin-bottom:20px;">${err.message || 'تأكد من اتصال الإنترنت وصلاحيات السحابة'}</p>
            <button class="btn-primary" onclick="app.renderRatesAndUpdateView(true)"><i class="fa-solid fa-arrows-rotate"></i> إعادة المحاولة</button>
          </div>
        `;
        return;
      }
    }

    const config = this.appConfigData || {};
    const rates = config.rates || {};
    const vipRates = config.vip_rates || {};
    const catalogGames = config.telecom_catalog?.games?.games;
    const legacyGameRate = (source) => {
      if (source.games !== undefined) return source.games;
      if (!Array.isArray(catalogGames)) return 0;
      for (const game of catalogGames) {
        if (!game || typeof game !== 'object') continue;
        for (const key of [game.id, game.type]) {
          if (key && source[key] !== undefined) return source[key];
        }
      }
      return 0;
    };
    const vipNumbers = config.vip_numbers || [];
    const appUpdate = config.app_update || {
      latest_version: '1.0.0',
      force_update: false,
      title: 'تحديث جديد !',
      message: 'يرجى تحديث التطبيق إلى أحدث إصدار لمتابعة استخدامه والتمتع بأحدث الميزات والخدمات.',
      play_store_url: 'https://play.google.com/store/apps/details?id=com.alqahoum.app'
    };
    const homeBanners = Array.isArray(config.home_banners)
      ? config.home_banners.filter(url => typeof url === 'string' && /^https?:\/\//i.test(url.trim()))
      : [];

    if (!this.currentRatesTab) this.currentRatesTab = 'rates';
    const activeTab = this.currentRatesTab;
    const services = this.getServicesCatalog();

    pageContent.innerHTML = `
      <div class="page-header" style="flex-wrap:wrap; gap:16px;">
        <div class="page-title-box">
          <h1 style="display:flex; align-items:center; gap:10px;">
            <i class="fa-solid fa-sliders" style="color:var(--primary);"></i> تعديل النسب وتحديث التطبيق
          </h1>
          <span style="font-size:12px; color:var(--text-muted);">تحكم فوري ومباشر في نسب جميع الخدمات، عملاء العمولة المباشرة، وشاشة التحديث الإلزامي بالتطبيق .</span>
        </div>

        <div class="page-actions-group" style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
          <button class="btn-primary" id="saveAllConfigBtn" onclick="app.saveAppConfigToFirebase(this)" style="background:#0F4CAF; border-color:#0F4CAF; padding:10px 24px; font-weight:700; border-radius:8px; box-shadow:0 4px 14px rgba(15,76,175,0.3); font-size:13px;">
            <i class="fa-solid fa-floppy-disk" style="margin-left:6px;"></i> حفظ
          </button>
        </div>
      </div>

      <!-- تبويبات التنقل -->
      <div class="rates-tabs-nav">
        <button class="rates-tab-btn ${activeTab === 'rates' ? 'active' : ''}" onclick="app.switchRatesTab('rates')">
          <i class="fa-solid fa-percent"></i> نسب الخدمات (${services.length} خدمة)
        </button>
        <button class="rates-tab-btn ${activeTab === 'vip' ? 'active' : ''}" onclick="app.switchRatesTab('vip')">
          <i class="fa-solid fa-hand-holding-dollar" style="color:#10b981;"></i> العمولة المباشرة (${vipNumbers.length})
        </button>
        <button class="rates-tab-btn ${activeTab === 'update' ? 'active' : ''}" onclick="app.switchRatesTab('update')">
          <i class="fa-solid fa-mobile-screen-button"></i> إعدادات وتحديث التطبيق
        </button>
        <button class="rates-tab-btn ${activeTab === 'banners' ? 'active' : ''}" onclick="app.switchRatesTab('banners')">
          <i class="fa-solid fa-images"></i> بانرات الشاشة الرئيسية
        </button>
        <button class="rates-tab-btn ${activeTab === 'messages' ? 'active' : ''}" onclick="app.switchRatesTab('messages')">
          <i class="fa-solid fa-comment-dots" style="color:#0284c7;"></i> النصوص والأخطاء والإشعارات
        </button>
      </div>

      <!-- محتوى التبويب 1: نسب الخدمات -->
      <div id="ratesTabContent_rates" style="display: ${activeTab === 'rates' ? 'block' : 'none'};">
        <div class="finance-card" style="padding:16px 20px; margin-bottom:20px; border-top-color:var(--primary); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:14px;">
          <div style="display:flex; align-items:center; gap:12px; flex:1; min-width:240px; max-width:420px;">
            <div class="input-with-icon" style="flex:1;">
              <i class="fa-solid fa-magnifying-glass icon-prefix"></i>
              <input type="text" id="serviceSearchInput" class="form-control" placeholder="ابحث عن خدمة (يمن موبايل، يو، عدن نت، الألعاب)..." oninput="app.filterRatesCards(this.value)" style="padding-right:34px;" />
            </div>
          </div>
          <div style="display:flex; align-items:center; gap:10px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:8px 12px;">
            <i class="fa-solid fa-wifi" style="color:var(--primary);"></i>
            <span style="font-size:12.5px; font-weight:700; white-space:nowrap;">أرباح الشبكات (خصم %)</span>
            <input type="number" step="0.1" min="0" max="100" id="networkOwnerFeeInput" class="form-control" value="${config.network_owner_fee_percent !== undefined ? Number(config.network_owner_fee_percent) : 10}" style="width:76px; direction:ltr; text-align:center; padding:6px 8px; background:#fff;" />
          </div>
        </div>

        <div class="rates-grid" id="servicesRatesGrid">
          ${(() => {
            const providerRates = config.provider_rates || {};
            const commRateMap = {};
            (this.advancedCommissionRates || []).forEach(item => {
              const name = String(item?.service || '').trim();
              if (name) commRateMap[name] = Number(item.rate || 0);
            });
            return services.map(svc => {
              const rawGameId = svc.key.startsWith('games_') ? svc.key.slice(6) : '';
              const generalVal = svc.key.startsWith('games_')
                ? (rates[svc.key] !== undefined ? rates[svc.key] : (rates[rawGameId] !== undefined ? rates[rawGameId] : 0))
                : (rates[svc.key] !== undefined ? rates[svc.key] : 0);
              const vipVal = svc.key.startsWith('games_')
                ? (vipRates[svc.key] !== undefined ? vipRates[svc.key] : (vipRates[rawGameId] !== undefined ? vipRates[rawGameId] : 0))
                : (vipRates[svc.key] !== undefined ? vipRates[svc.key] : 0);
              const mappedCommNames = this.getCommissionServiceMapping(svc.key);
              const hasComm = mappedCommNames.length > 0;
              let commVal = 0;
              if (hasComm) {
                for (const sName of mappedCommNames) {
                  if (commRateMap[sName] !== undefined) {
                    commVal = commRateMap[sName];
                    break;
                  }
                }
              }
              const providerVal = providerRates[svc.key] !== undefined && providerRates[svc.key] !== null ? providerRates[svc.key] : '';
              return `
                <div class="service-rate-card" data-service-key="${svc.key}" data-service-name="${svc.label}">
                  <div class="service-logo-box">
                    <img src="${svc.image}" alt="${svc.label}" class="service-logo-img" onerror="this.src='assets/images/logo.jpg'" />
                  </div>
                  <div class="service-rate-info">
                    <div class="service-rate-title">
                      <span>${svc.label}</span>
                      <span class="badge" style="font-size:10px; background:rgba(0,0,0,0.04); color:var(--text-muted); padding:2px 6px;">${svc.unit}</span>
                    </div>
                    <div class="service-rate-sub" title="${svc.sub}">${svc.sub}</div>
                    <div class="service-rate-inputs">
                      <div class="rate-input-group">
                        <label class="rate-input-label">النسبة العامة</label>
                        <div class="rate-input-wrapper">
                          <input type="text" inputmode="decimal" lang="en" dir="ltr" class="rate-input-field rate-field-general" id="rate_${svc.key}" value="${generalVal}" data-key="${svc.key}" oninput="app.updateRateCommissionPreview('${svc.key}')" />
                          <span class="rate-unit-suffix">${svc.unit}</span>
                        </div>
                      </div>

                      <div class="rate-input-group">
                        <label class="rate-input-label">العمولة المباشرة</label>
                        <div class="rate-input-wrapper">
                          <input type="text" inputmode="decimal" lang="en" dir="ltr" class="rate-input-field rate-field-vip" id="vip_${svc.key}" value="${vipVal}" data-key="${svc.key}" style="border-color:#a7f3d0; background:rgba(209,250,229,0.22);" />
                          <span class="rate-unit-suffix" style="color:#059669;">${svc.unit}</span>
                        </div>
                      </div>

                      ${hasComm ? `
                      <div class="rate-input-group">
                        <label class="rate-input-label" style="color:#b45309;">نسبة المزود (التكلفة)</label>
                        <div class="rate-input-wrapper">
                          <input type="text" inputmode="decimal" lang="en" dir="ltr" class="rate-input-field rate-field-provider" id="provider_${svc.key}" value="${providerVal}" placeholder="مثلاً 0.971" data-key="${svc.key}" oninput="app.updateRateCommissionPreview('${svc.key}')" style="border-color:#fde68a; background:rgba(254,243,199,0.28);" />
                          <span class="rate-unit-suffix" style="color:#b45309;">مزود</span>
                        </div>
                      </div>
                      ` : ''}
                    </div>
                    ${hasComm ? `
                    <div class="rate-comm-preview" id="commPreview_${svc.key}" data-fallback-comm="${commVal}" style="margin-top:8px; padding:6px 10px; border-radius:8px; background:#fffbeb; border:1px solid #fde68a; font-size:11px; color:#92400e;">
                      ${this.formatCommissionPreview(svc.key, generalVal, providerVal, commVal)}
                    </div>
                    ` : ''}
                  </div>
                </div>
              `;
            }).join('');
          })()}
        </div>
      </div>

      <!-- محتوى التبويب 2: عملاء العمولة المباشرة -->
      <div id="ratesTabContent_vip" style="display: ${activeTab === 'vip' ? 'block' : 'none'};">
        <div style="display:grid; grid-template-columns: 1fr; gap:20px;">
          <div class="finance-card" style="border-top-color:#10b981; padding:24px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
              <div>
                <h3 style="margin:0 0 4px 0; font-size:16px; font-weight:700; display:flex; align-items:center; gap:8px;">
                  <i class="fa-solid fa-users-check" style="color:#10b981;"></i> عملاء العمولة المباشرة المعتمدين
                </h3>
                <span style="font-size:12px; color:var(--text-muted);">
                  أي عميل مضاف في هذه القائمة سيتم تطبيق نسب العمولة المباشرة عليه تلقائياً في تطبيقه لحظة بلحظة.
                </span>
              </div>
              <div style="display:flex; gap:10px; align-items:center;">
                <span class="badge" style="background:#dcfce7; color:#15803d; font-weight:800; padding:6px 12px; border-radius:20px;">
                  ${vipNumbers.length} عملاء مضافين
                </span>
                <button class="btn-secondary" onclick="app.toggleDirectCommCustomerSearch()" style="padding:8px 14px; border-radius:8px; font-weight:700;">
                  <i class="fa-solid fa-user-plus" style="margin-left:5px; color:#10b981;"></i> إضافة عميل
                </button>
              </div>
            </div>

            <!-- لوحة البحث لإضافة عميل للعمولة المباشرة (نفس طريقة نظام العمولات المتقدم) -->
            <div id="directCommSearchBox" style="display:none; background:#f8fafc; border:1px solid #cbd5e1; border-radius:12px; padding:14px; margin-bottom:16px;">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px; flex-wrap:wrap;">
                <input type="text" id="directCommSearchInput" class="form-control" placeholder="ابحث باسم العميل أو رقم الجوال لإضافته..." oninput="app.filterDirectCommCustomers(this.value)" style="max-width:380px;" />
                <button type="button" onclick="document.getElementById('directCommSearchBox').style.display='none'" style="background:#e2e8f0; border:none; border-radius:8px; padding:7px 14px; font-weight:700; cursor:pointer;">إغلاق</button>
              </div>
              <div id="directCommSearchResults" style="max-height:240px; overflow-y:auto;"></div>
            </div>

            <!-- عرض العملاء المضافين -->
            <div class="vip-numbers-container" id="vipNumbersContainer">
              ${vipNumbers.length === 0 ? `
                <div style="padding:20px; color:var(--text-muted); font-size:13px;">لا يوجد عملاء مضافين للعمولة المباشرة حالياً. اضغط على "إضافة عميل" للبحث وإضافة عميل.</div>
              ` : vipNumbers.map((phone) => {
                const matchedCust = (this.engine.getState().customers || []).find(c => String(c.phone || '').replace(/[^0-9]/g, '') === String(phone).replace(/[^0-9]/g, ''));
                const custLabel = matchedCust ? `${matchedCust.name || matchedCust.fullName || ''} (${phone})` : phone;
                return `
                <div class="vip-number-pill" style="background:#ecfdf5; border-color:#a7f3d0;">
                  <i class="fa-solid fa-user-check" style="color:#10b981; font-size:12px;"></i>
                  <span style="font-size:13px; font-weight:700; color:#0f172a;">${custLabel}</span>
                  <button class="vip-number-remove-btn" onclick="app.removeVipNumber('${phone}')" title="إزالة العميل">
                    <i class="fa-solid fa-xmark"></i>
                  </button>
                </div>
              `;
              }).join('')}
            </div>
          </div>
        </div>
      </div>

      <!-- محتوى التبويب 3: إعدادات وتحديث التطبيق -->
      <div id="ratesTabContent_update" style="display: ${activeTab === 'update' ? 'block' : 'none'};">
        <div style="display:grid; grid-template-columns: 1.2fr 0.8fr; gap:24px;">
          <!-- نموذج إعدادات التحديث -->
          <div class="finance-card" style="border-top-color:#8b5cf6; padding:24px;">
            <div style="margin-bottom:20px;">
              <h3 style="margin:0 0 4px 0; font-size:16px; font-weight:700; display:flex; align-items:center; gap:8px;">
                <i class="fa-solid fa-mobile-screen-button" style="color:#8b5cf6;"></i> إعدادات الإصدار والتحديث السحابي
              </h3>
              <span style="font-size:12px; color:var(--text-muted);">
                تتحكم هذه الإعدادات مباشرة في ظهور شاشة التحديث الإجباري أو التنبيه على هواتف جميع العملاء في الوقت الفعلي.
              </span>
            </div>

            <div style="display:grid; grid-template-columns: 1fr 1fr; gap:16px; margin-bottom:18px;">
              <div class="login-field" style="margin:0;">
                <label style="font-size:13px; font-weight:700; margin-bottom:6px; display:block;">
                  رقم أحدث إصدار (Latest Version) *
                </label>
                <input type="text" id="updateLatestVersion" class="form-control" value="${appUpdate.latest_version || '1.0.0'}" placeholder="مثلاً: 1.0.0 أو 1.1.0" style="direction:ltr; text-align:left; font-weight:700;" oninput="app.updatePreviewFromInputs()" />
                <span style="font-size:11px; color:var(--text-muted); margin-top:4px; display:block;">إذا كان رقم الإصدار هنا أكبر من إصدار جهاز العميل فسيطلب منه التحديث.</span>
              </div>

              <div class="login-field" style="margin:0;">
                <label style="font-size:13px; font-weight:700; margin-bottom:6px; display:block;">
                  التحديث الإلزامي (Force Update)
                </label>
                <div style="display:flex; align-items:center; gap:12px; margin-top:8px;">
                  <label class="switch-toggle-label">
                    <input type="checkbox" id="updateForceToggle" ${appUpdate.force_update ? 'checked' : ''} onchange="app.updatePreviewFromInputs()" />
                    <span class="switch-slider"></span>
                  </label>
                  <span id="forceUpdateStatusLabel" style="font-size:13px; font-weight:700; color:${appUpdate.force_update ? '#ef4444' : '#10b981'};">
                    ${appUpdate.force_update ? 'إلزامي (قفل التطبيق)' : 'اختياري (تنبيه فقط)'}
                  </span>
                </div>
                <span style="font-size:11px; color:var(--text-muted); margin-top:4px; display:block;">عند تفعيله، لن يتمكن أي مستخدم من الدخول للتطبيق حتى يقوم بتحديثه.</span>
              </div>

              <div class="login-field" style="margin:0; grid-column: 1 / -1; background:#faf5ff; border:1px solid #e9d5ff; padding:12px 14px; border-radius:12px;">
                <label style="font-size:13px; font-weight:800; color:#6b21a8; margin-bottom:6px; display:block;">
                  <i class="fa-solid fa-bolt" style="margin-left:6px;"></i> رقم الباتش الفوري (Shorebird Patch Trigger)
                </label>
                <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                  <input type="number" min="0" step="1" id="updatePatchVersion" class="form-control" value="${Number(config.patch_version || 0)}" style="max-width:140px; direction:ltr; text-align:center; font-weight:800; background:#fff;" />
                  <button type="button" class="btn-primary" style="background:#7e22ce; border-color:#7e22ce; padding:8px 14px; border-radius:10px; font-size:12.5px; font-weight:800;" onclick="const el=document.getElementById('updatePatchVersion'); if(el){ el.value=(parseInt(el.value||'0',10)||0)+1; }">
                    <i class="fa-solid fa-plus" style="margin-left:5px;"></i> زيادة الباتش (+1)
                  </button>
                  <span style="font-size:11.5px; color:#6b21a8; font-weight:600;">بعد رفع باتش Shorebird، زِد هذا الرقم ثم اضغط حفظ ليصل للعملاء فوراً وهم داخل التطبيق.</span>
                </div>
              </div>
            </div>

            <div class="login-field" style="margin-bottom:16px;">
              <label style="font-size:13px; font-weight:700; margin-bottom:6px; display:block;">عنوان نافذة التحديث (Title) *</label>
              <input type="text" id="updateTitle" class="form-control" value="${appUpdate.title || 'تحديث جديد !'}" placeholder="مثلاً: تحديث جديد متوفر !" oninput="app.updatePreviewFromInputs()" />
            </div>

            <div class="login-field" style="margin-bottom:16px;">
              <label style="font-size:13px; font-weight:700; margin-bottom:6px; display:block;">رسالة التحديث للعميل (Message) *</label>
              <textarea id="updateMessage" class="form-control" rows="3" placeholder="اكتب رسالة التحديث التي ستظهر للعميل في هاتفه..." style="resize:vertical;" oninput="app.updatePreviewFromInputs()">${appUpdate.message || ''}</textarea>
            </div>

            <div class="login-field" style="margin-bottom:20px;">
              <label style="font-size:13px; font-weight:700; margin-bottom:6px; display:block;">رابط المتجر أو صفحة التحميل (Play Store URL) *</label>
              <input type="text" id="updatePlayStoreUrl" class="form-control" value="${appUpdate.play_store_url || appUpdate.playStoreUrl || 'https://play.google.com/store/apps/details?id=com.alqahoum.app'}" placeholder="رابط التحميل المباشر..." style="direction:ltr; text-align:left;" oninput="app.updatePreviewFromInputs()" />
            </div>

            <div class="login-field" style="margin-bottom:20px; padding:12px; border-radius:10px; background:#f8fafc; border:1px solid #e2e8f0;">
              <label style="font-size:13px; font-weight:700; margin-bottom:6px; display:block;">
                <i class="fa-solid fa-dollar-sign" style="color:#059669; margin-left:4px;"></i> سعر صرف الدولار لفئات الألعاب (ريال لكل 1 دولار)
              </label>
              <input type="number" step="0.01" min="1" id="gamesUsdRateInput" class="form-control" value="${Number(config.games_usd_rate) > 0 ? Number(config.games_usd_rate) : 550}" placeholder="550" style="direction:ltr; text-align:left; background:#fff;" />
              <span style="font-size:11px; color:var(--text-muted); margin-top:4px; display:block;">يحسب التطبيق سعر الدولار تلقائياً بقسمة سعر الفئة بالريال على هذا الرقم (0 قراءات إضافية).</span>
            </div>

            <div class="login-field" style="margin-bottom:20px; padding:14px; border-radius:10px; background:#f8fafc; border:1px solid #e2e8f0;">
              <label style="font-size:13px; font-weight:800; margin-bottom:10px; display:block; color:#0f172a;">
                <i class="fa-solid fa-phone-volume" style="color:#0F4CAF; margin-left:6px;"></i> أرقام التواصل وبوابة الرسائل النصية
              </label>
              <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap:10px;">
                <div>
                  <label style="font-size:11.5px; font-weight:700; margin-bottom:4px; display:block; color:#475569;">رقم الدعم الفني</label>
                  <input type="text" inputmode="numeric" dir="ltr" id="contactSupportPhoneInput" class="form-control" value="${config.contact_phones?.support_phone || '781032368'}" placeholder="781032368" style="background:#fff; text-align:left;" />
                </div>
                <div>
                  <label style="font-size:11.5px; font-weight:700; margin-bottom:4px; display:block; color:#475569;">رقم بوابة الرسائل (SMS)</label>
                  <input type="text" inputmode="numeric" dir="ltr" id="contactSmsGatewayPhoneInput" class="form-control" value="${config.contact_phones?.sms_gateway_phone || '781032368'}" placeholder="781032368" style="background:#fff; text-align:left;" />
                </div>
                <div>
                  <label style="font-size:11.5px; font-weight:700; margin-bottom:4px; display:block; color:#475569;">رقم تفعيل توثيق الجهاز</label>
                  <input type="text" inputmode="numeric" dir="ltr" id="contactDeviceVerifyPhoneInput" class="form-control" value="${config.contact_phones?.device_verify_phone || '781032368'}" placeholder="781032368" style="background:#fff; text-align:left;" />
                </div>
              </div>
              <span style="font-size:11px; color:var(--text-muted); margin-top:6px; display:block;">يُحفظ في كاش التطبيق ليعمل حتى بدون إنترنت.</span>
            </div>

            <div style="display:flex; justify-content:flex-end;">
              <button class="btn-primary" onclick="app.saveAppConfigToFirebase(this)" style="background:#0F4CAF; border-color:#0F4CAF; padding:10px 24px; font-weight:700;">
                <i class="fa-solid fa-floppy-disk" style="margin-left:6px;"></i> حفظ إعدادات التحديث في فايربيس
              </button>
            </div>
          </div>

          <!-- معاينة شاشة الهاتف المباشرة (Live Mockup Preview) -->
          <div class="finance-card" style="border-top-color:#0284c7; padding:20px; display:flex; flex-direction:column; align-items:center;">
            <div style="width:100%; margin-bottom:14px; text-align:right;">
              <h4 style="margin:0 0 2px 0; font-size:14px; font-weight:700;">
                <i class="fa-solid fa-eye" style="color:#0284c7; margin-left:6px;"></i> معاينة مباشرة لشاشة العميل
              </h4>
              <span style="font-size:11px; color:var(--text-muted);">هكذا ستظهر شاشة التحديث على تطبيق هواتف المستخدمين:</span>
            </div>

            <!-- إطار الجوال Mockup -->
            <div style="width:280px; border-radius:32px; border:8px solid #1e293b; background:#ffffff; box-shadow:0 12px 35px rgba(0,0,0,0.18); overflow:hidden; padding:28px 18px; text-align:center; position:relative;">
              <div style="width:50px; height:4px; background:#e2e8f0; border-radius:4px; margin:0 auto 20px auto;"></div>

              <div style="width:68px; height:68px; margin:0 auto 14px auto; border-radius:20px; background:linear-gradient(135deg, #0F4CAF, #0F4386); display:flex; align-items:center; justify-content:center; box-shadow:0 6px 18px rgba(15,76,175,0.3);">
                <i class="fa-solid fa-cloud-arrow-down" style="font-size:32px; color:#ffffff;"></i>
              </div>

              <h3 id="previewTitle" style="font-size:17px; font-weight:800; color:#0f172a; margin:0 0 6px 0;">${appUpdate.title || 'تحديث جديد !'}</h3>
              <div style="display:inline-block; background:rgba(15,76,175,0.1); color:#0F4CAF; padding:2px 10px; border-radius:12px; font-size:11px; font-weight:800; margin-bottom:12px;" id="previewVersionBadge">
                الإصدار الجديد: ${appUpdate.latest_version || '1.0.0'}
              </div>

              <p id="previewMessage" style="font-size:12px; color:#64748b; line-height:1.6; margin:0 0 20px 0; min-height:50px; text-align:center;">
                ${appUpdate.message || 'يرجى تحديث التطبيق إلى أحدث إصدار...'}
              </p>

              <button style="width:100%; background:#0F4CAF; color:#ffffff; border:none; padding:11px; border-radius:12px; font-weight:700; font-size:13px; margin-bottom:8px; cursor:pointer;">
                <i class="fa-brands fa-google-play" style="margin-left:4px;"></i> تحديث التطبيق الآن
              </button>

              <div id="previewForceNotice" style="font-size:11px; font-weight:700; color:${appUpdate.force_update ? '#ef4444' : '#10b981'};">
                ${appUpdate.force_update ? 'تحديث إجباري لمتابعة الاستخدام' : 'تحديث اختياري متوفر'}
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- محتوى التبويب 4: بانرات الشاشة الرئيسية -->
      <div id="ratesTabContent_banners" style="display: ${activeTab === 'banners' ? 'block' : 'none'};">
        <div class="finance-card" style="padding:24px; border-top-color:#b91c1c;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:16px;">
            <div>
              <h3 style="margin:0 0 4px 0; font-size:16px; font-weight:800;">
                <i class="fa-solid fa-images" style="color:#b91c1c; margin-left:8px;"></i> بانرات الشاشة الرئيسية
              </h3>
              <span style="font-size:12px; color:var(--text-muted);">
                ضع رابط صورة مباشرة لكل إعلان. يدعم أكثر من صورتين، ويحفظ التطبيق الصور على الجهاز بعد أول تحميل.
              </span>
            </div>
            <button type="button" class="btn-secondary" onclick="app.addHomeBannerInput()" style="font-weight:700;">
              <i class="fa-solid fa-plus" style="margin-left:6px;"></i> إضافة بانر
            </button>
          </div>

          <div id="homeBannerInputs" style="display:flex; flex-direction:column; gap:12px;">
            ${(homeBanners.length === 0 ? [''] : homeBanners).map((url) => this._renderHomeBannerRowHtml(url)).join('')}
          </div>

          <div style="display:flex; justify-content:flex-end; margin-top:18px;">
            <button class="btn-primary" onclick="app.saveAppConfigToFirebase(this)" style="background:#0F4CAF; border-color:#0F4CAF; padding:10px 24px; font-weight:700;">
              <i class="fa-solid fa-floppy-disk" style="margin-left:6px;"></i> حفظ البانرات في فايربيس
            </button>
          </div>
        </div>
      </div>

      <!-- محتوى التبويب 5: النصوص والأخطاء والإشعارات -->
      <div id="ratesTabContent_messages" style="display: ${activeTab === 'messages' ? 'block' : 'none'};">
        ${this._renderMessagesConfigTabHtml(config, services)}
      </div>
    `;
  }

  switchRatesTab(tabId) {
    this.currentRatesTab = tabId;
    ['rates', 'vip', 'update', 'banners', 'messages'].forEach(t => {
      const el = document.getElementById(`ratesTabContent_${t}`);
      if (el) el.style.display = (t === tabId) ? 'block' : 'none';
    });
    document.querySelectorAll('.rates-tab-btn').forEach(btn => {
      const clickAttr = btn.getAttribute('onclick') || '';
      btn.classList.toggle('active', clickAttr.includes(`'${tabId}'`));
    });
  }

  _renderHomeBannerRowHtml(url = '') {
    const safeUrl = String(url || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    const hasUrl = Boolean(String(url || '').trim());
    return `
      <div class="login-field home-banner-row" style="margin:0; padding:12px; border:1px solid #e2e8f0; border-radius:14px; background:#f8fafc;">
        <div style="display:flex; gap:12px; align-items:center; flex-wrap:wrap;">
          <div style="width:150px; height:64px; flex:none; border-radius:10px; overflow:hidden; border:1px solid #cbd5e1; background:#fff; display:flex; align-items:center; justify-content:center; position:relative;">
            <img src="${safeUrl}" alt="معاينة البانر" style="width:100%; height:100%; object-fit:cover; display:${hasUrl ? 'block' : 'none'};" onload="this.style.display='block'; if(this.nextElementSibling) this.nextElementSibling.style.display='none';" onerror="this.style.display='none'; if(this.nextElementSibling) { this.nextElementSibling.style.display='flex'; this.nextElementSibling.textContent = this.getAttribute('src') ? 'تعذر تحميل الصورة' : 'لا توجد صورة'; }" />
            <div style="display:${hasUrl ? 'none' : 'flex'}; align-items:center; justify-content:center; text-align:center; font-size:11px; font-weight:700; color:#dc2626; padding:4px;">${hasUrl ? 'جاري التحميل...' : 'لا توجد صورة'}</div>
          </div>
          <input type="url" class="form-control home-banner-url-input" dir="ltr" value="${safeUrl}" placeholder="https://example.com/banner.jpg" oninput="app.updateHomeBannerPreview(this)" style="flex:1; min-width:220px; direction:ltr; text-align:left; background:#fff;" />
          <button type="button" onclick="this.closest('.home-banner-row').remove()" title="حذف البانر" style="width:42px; height:42px; flex:none; border:none; border-radius:10px; background:#fef2f2; color:#dc2626; cursor:pointer;">
            <i class="fa-solid fa-trash"></i>
          </button>
        </div>
      </div>
    `;
  }

  updateHomeBannerPreview(inputEl) {
    const row = inputEl?.closest('.home-banner-row');
    if (!row) return;
    const img = row.querySelector('img');
    const msg = img?.nextElementSibling;
    const val = (inputEl.value || '').trim();
    if (!img) return;
    if (!val) {
      img.style.display = 'none';
      img.removeAttribute('src');
      if (msg) {
        msg.style.display = 'flex';
        msg.textContent = 'لا توجد صورة';
      }
      return;
    }
    if (msg) msg.style.display = 'none';
    img.style.display = 'block';
    img.src = val;
  }

  addHomeBannerInput() {
    const container = document.getElementById('homeBannerInputs');
    if (!container) return;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = this._renderHomeBannerRowHtml('');
    const row = wrapper.firstElementChild;
    if (row) container.appendChild(row);
  }

  _getDefaultMessagesConfig() {
    return {
      provider_error_rules: [],
      service_notifications: [],
      notification_templates: {
        operation_success: {
          enabled: true,
          title: 'اكتمال عملية سداد',
          body: 'تم اكتمال وتنفيذ عمليتك المعلقة بنجاح (الخدمة: {serviceName} - رقم: {transid}).'
        },
        operation_failed: {
          enabled: true,
          title: 'تعذر تنفيذ العملية واسترجاع الرصيد',
          body: 'تعذر تنفيذ عمليتك رقم {transid} ({serviceName}) - السبب: {reason}. تم استرجاع مبلغ {amount} ريال وإضافته إلى رصيدك.'
        },
        deposit_approved: {
          enabled: true,
          title: 'تم قبول طلب الإيداع',
          body: 'تم إضافة {amount} ريال يمني إلى رصيدك عبر {bankName} تلقائياً'
        },
        daily_commission: {
          enabled: true,
          title: 'تم اضافة مبلغ عمولة',
          body: 'تم اضافة {commission} ليوم {dayDate} اجمالي تحصيلاتكم {totalCollections} الى قسم العمولات اليومية ،للتفاصيل زور قسم العمولات المتقدم في التطبيق'
        },
        security_login_alert: {
          enabled: true,
          title: 'تنبيه دخول للحساب',
          body: 'دخول للحساب الخاص بك بواسطة: {deviceLabel}\nإذا لم يكن أنت، قم بتغيير كلمة المرور الخاصة بالحساب، أو تواصل مع الإدارة.'
        },
        device_approved_admin: {
          enabled: true,
          title: 'تم اعتماد جهازك بنجاح',
          body: 'تهانينا! تمت الموافقة على جهازك من قبل الإدارة، يمكنك الآن استخدام حسابك بكل أمان.'
        },
        device_approved_agent: {
          enabled: true,
          title: 'تم اعتماد جهازك بنجاح',
          body: 'تهانينا! تمت الموافقة على جهازك من قبل الوكيل، يمكنك الآن الدخول إلى حسابك ومتابعة خدماتك.'
        },
        device_approved_sms: {
          enabled: true,
          title: 'تم تفعيل جهازك بنجاح',
          body: 'تم تأكيد جهازك عبر رمز التحقق النصي بنجاح، يمكنك الآن استخدام حسابك بأمان.'
        },
        admin_deposit: {
          enabled: true,
          title: 'إيداع رصيد بواسطة الإدارة',
          body: 'ستار موبايل | تم إيداع مبلغ {amount} ريال يمني إلى حسابكم بواسطة الإدارة، رصيدكم الحالي: {newBalance} ريال.'
        },
        admin_withdraw: {
          enabled: true,
          title: 'سحب نقدي من الرصيد',
          body: 'تم سحب مبلغ {amount} ريال نقداً من رصيدك. رصيدك الحالي: {newBalance} ريال.'
        },
        deposit_rejected: {
          enabled: true,
          title: 'رفض طلب الإيداع',
          body: 'تم رفض طلب الإيداع بمبلغ {amount} ريال. سبب الرفض: {reason}.'
        },
        agent_enabled: {
          enabled: true,
          title: 'تم تفعيل صلاحية الوكيل',
          body: 'تم تفعيل صلاحية الوكيل ونظام العمولات المتقدم لحسابك، يمكنك الآن متابعة النسب وعمولاتك اليومية والشهرية من التطبيق'
        },
        agent_disabled: {
          enabled: true,
          title: 'تم إيقاف صلاحية الوكيل',
          body: 'تم إلغاء تفعيل صلاحية الوكيل ونظام العمولات المتقدم من حسابك، للمزيد من التفاصيل يرجى التواصل مع الإدارة'
        },
        network_approved: {
          enabled: true,
          title: 'تم اعتماد وتفعيل شبكتك',
          body: 'تمت مراجعة واعتماد شبكتك ({networkName}) بنجاح، وأصبحت الآن ظاهرة ومتاحة لجميع العملاء في منطقتك.'
        },
        network_rejected: {
          enabled: true,
          title: 'إشعار بخصوص طلب إضافة شبكة',
          body: 'نعتذر، لم تتم الموافقة على طلب شبكتك ({networkName}). السبب: {reason}.'
        }
      },
      app_texts: {
        network_error: 'تعذر الاتصال بالخادم. تحقق من اتصال الإنترنت وحاول مجدداً.',
        timeout_error: 'انتهت مهلة الاتصال. حاول مرة أخرى.',
        unauthorized_error: 'ليست لديك صلاحية لتنفيذ هذه العملية.',
        not_found_error: 'لم يتم العثور على البيانات. تحقق من الرقم وحاول مرة أخرى.',
        insufficient_balance_error: 'رصيدك الحالي لا يكفي لإتمام العملية.',
        invalid_input_error: 'البيانات المدخلة غير صحيحة. يرجى التحقق والمحاولة مجدداً.',
        too_many_requests_error: 'تجاوزت عدد المحاولات المسموح بها. حاول لاحقاً.',
        pending_operation_message: 'تم إرسال العملية إلى المزود وهي قيد المعالجة',
        maintenance_message: 'النظام تحت الصيانة حالياً، يرجى المحاولة لاحقاً.'
      }
    };
  }

  _getNormalizedMessagesConfig(config = {}) {
    const defaults = this._getDefaultMessagesConfig();
    const raw = (config && typeof config.messages_config === 'object' && config.messages_config) || {};
    const templates = {};
    for (const [k, defVal] of Object.entries(defaults.notification_templates)) {
      const cur = (raw.notification_templates && raw.notification_templates[k]) || {};
      templates[k] = {
        enabled: cur.enabled !== false,
        title: typeof cur.title === 'string' && cur.title.trim() ? cur.title : defVal.title,
        body: typeof cur.body === 'string' && cur.body.trim() ? cur.body : defVal.body
      };
    }
    const appTexts = {};
    for (const [k, defVal] of Object.entries(defaults.app_texts)) {
      const curVal = raw.app_texts ? raw.app_texts[k] : undefined;
      appTexts[k] = typeof curVal === 'string' && curVal.trim() ? curVal : defVal;
    }
    return {
      version: raw.version || 1,
      provider_error_rules: Array.isArray(raw.provider_error_rules) ? raw.provider_error_rules : [],
      service_notifications: Array.isArray(raw.service_notifications) ? raw.service_notifications : [],
      notification_templates: templates,
      app_texts: appTexts
    };
  }

  _renderProviderErrorRuleRowHtml(rule = {}) {
    const pattern = this.escapeHtml(rule.pattern || '');
    const replacement = this.escapeHtml(rule.replacement || '');
    const matchType = rule.matchType || 'contains';
    const enabled = rule.enabled !== false;
    return `
      <div class="provider-error-rule-row" style="padding:12px; border:1px solid #e2e8f0; border-radius:12px; background:#f8fafc; display:grid; grid-template-columns:140px 1fr 1fr auto auto; gap:10px; align-items:center;">
        <select class="form-control per-match-type" style="background:#fff; font-size:12px;">
          <option value="contains" ${matchType === 'contains' ? 'selected' : ''}>يحتوي على</option>
          <option value="exact" ${matchType === 'exact' ? 'selected' : ''}>مطابق تماماً</option>
          <option value="regex" ${matchType === 'regex' ? 'selected' : ''}>Regex (نمط)</option>
        </select>
        <input type="text" class="form-control per-pattern" value="${pattern}" placeholder="نص الخطأ من المزود (مثلاً: insufficient أو رقم غير صحيح)" style="background:#fff; font-size:12.5px;" />
        <input type="text" class="form-control per-replacement" value="${replacement}" placeholder="الرسالة البديلة التي تظهر للعميل..." style="background:#fff; font-size:12.5px;" />
        <label style="display:flex; align-items:center; gap:6px; font-size:12px; font-weight:700; color:#334155; white-space:nowrap; cursor:pointer;">
          <input type="checkbox" class="per-enabled" ${enabled ? 'checked' : ''} /> مفعّل
        </label>
        <button type="button" onclick="this.closest('.provider-error-rule-row').remove()" title="حذف القاعدة" style="width:36px; height:36px; border:none; border-radius:8px; background:#fef2f2; color:#dc2626; cursor:pointer;">
          <i class="fa-solid fa-trash"></i>
        </button>
      </div>
    `;
  }

  _getServiceNotificationTargetOptions(services = []) {
    const base = [
      { key: 'all', label: 'جميع الخدمات' },
      ...services.map(s => ({ key: s.key, label: s.label })),
      { key: 'deposit', label: 'الإيداع البنكي' },
      { key: 'transfer', label: 'تحويل لمشترك' }
    ];
    const seen = new Set();
    return base.filter(item => {
      if (!item.key || seen.has(item.key)) return false;
      seen.add(item.key);
      return true;
    });
  }

  _renderServiceNotificationRuleRowHtml(rule = {}, services = []) {
    const opts = this._getServiceNotificationTargetOptions(services);
    const serviceKey = rule.serviceKey || 'all';
    const trigger = rule.trigger || 'on_success';
    const title = this.escapeHtml(rule.title || '');
    const body = this.escapeHtml(rule.body || '');
    const storeInApp = rule.storeInApp !== false;
    const enabled = rule.enabled !== false;
    return `
      <div class="service-notif-rule-row" style="padding:14px; border:1px solid #e2e8f0; border-radius:12px; background:#f8fafc; display:flex; flex-direction:column; gap:10px;">
        <div style="display:grid; grid-template-columns:1fr 1fr auto auto auto; gap:10px; align-items:center;">
          <select class="form-control snr-service" style="background:#fff; font-size:12.5px;">
            ${opts.map(o => `<option value="${this.escapeHtml(o.key)}" ${serviceKey === o.key ? 'selected' : ''}>${this.escapeHtml(o.label)}</option>`).join('')}
          </select>
          <select class="form-control snr-trigger" style="background:#fff; font-size:12.5px;">
            <option value="on_success" ${trigger === 'on_success' ? 'selected' : ''}>عند نجاح العملية</option>
            <option value="on_pending" ${trigger === 'on_pending' ? 'selected' : ''}>عند استلام العملية (قيد المعالجة)</option>
            <option value="on_failed" ${trigger === 'on_failed' ? 'selected' : ''}>عند فشل العملية</option>
          </select>
          <label style="display:flex; align-items:center; gap:5px; font-size:12px; font-weight:700; color:#334155; white-space:nowrap; cursor:pointer;" title="حفظ في سجل إشعارات التطبيق داخل Firestore">
            <input type="checkbox" class="snr-store" ${storeInApp ? 'checked' : ''} /> حفظ بالسجل
          </label>
          <label style="display:flex; align-items:center; gap:5px; font-size:12px; font-weight:700; color:#334155; white-space:nowrap; cursor:pointer;">
            <input type="checkbox" class="snr-enabled" ${enabled ? 'checked' : ''} /> مفعّل
          </label>
          <button type="button" onclick="this.closest('.service-notif-rule-row').remove()" title="حذف الإشعار" style="width:36px; height:36px; border:none; border-radius:8px; background:#fef2f2; color:#dc2626; cursor:pointer;">
            <i class="fa-solid fa-trash"></i>
          </button>
        </div>
        <div style="display:grid; grid-template-columns:260px 1fr; gap:10px;">
          <input type="text" class="form-control snr-title" value="${title}" placeholder="عنوان الإشعار السحابي..." style="background:#fff; font-size:12.5px;" />
          <input type="text" class="form-control snr-body" value="${body}" placeholder="نص الإشعار — يدعم: {serviceName}, {amount}, {mobile}, {transid}, {reason}" style="background:#fff; font-size:12.5px;" />
        </div>
      </div>
    `;
  }

  addProviderErrorRuleRow() {
    const container = document.getElementById('providerErrorRulesList');
    if (!container) return;
    const emptyHint = container.querySelector('.empty-rules-hint');
    if (emptyHint) emptyHint.remove();
    const wrapper = document.createElement('div');
    wrapper.innerHTML = this._renderProviderErrorRuleRowHtml({ matchType: 'contains', enabled: true });
    if (wrapper.firstElementChild) container.appendChild(wrapper.firstElementChild);
  }

  addServiceNotificationRuleRow() {
    const container = document.getElementById('serviceNotifRulesList');
    if (!container) return;
    const emptyHint = container.querySelector('.empty-rules-hint');
    if (emptyHint) emptyHint.remove();
    const wrapper = document.createElement('div');
    wrapper.innerHTML = this._renderServiceNotificationRuleRowHtml({ serviceKey: 'all', trigger: 'on_success', storeInApp: true, enabled: true }, this.getServicesCatalog());
    if (wrapper.firstElementChild) container.appendChild(wrapper.firstElementChild);
  }

  _renderMessagesConfigTabHtml(config, services = []) {
    const msgCfg = this._getNormalizedMessagesConfig(config);
    const tplMeta = [
      { key: 'operation_success', label: 'اكتمال عملية معلقة (Webhook)', vars: '{serviceName}, {transid}, {mobile}, {amount}' },
      { key: 'operation_failed', label: 'فشل عملية واسترجاع الرصيد (Webhook)', vars: '{serviceName}, {transid}, {mobile}, {amount}, {reason}' },
      { key: 'deposit_approved', label: 'اعتماد الإيداع البنكي التلقائي', vars: '{amount}, {bankName}, {newBalance}, {reference}' },
      { key: 'daily_commission', label: 'إشعار إضافة العمولات اليومية', vars: '{commission}, {totalCollections}, {dayDate}' },
      { key: 'security_login_alert', label: 'تنبيه دخول من جهاز جديد', vars: '{deviceLabel}' },
      { key: 'device_approved_admin', label: 'اعتماد الجهاز (من الإدارة)', vars: '{deviceId}' },
      { key: 'device_approved_agent', label: 'اعتماد الجهاز (من الوكيل)', vars: 'بدون متغيرات' },
      { key: 'device_approved_sms', label: 'تفعيل الجهاز (عبر SMS)', vars: '{deviceId}' },
      { key: 'admin_deposit', label: 'إيداع رصيد بواسطة الإدارة', vars: '{amount}, {newBalance}' },
      { key: 'admin_withdraw', label: 'سحب نقدي بواسطة الإدارة', vars: '{amount}, {newBalance}' },
      { key: 'deposit_rejected', label: 'رفض طلب الإيداع', vars: '{amount}, {reason}' },
      { key: 'agent_enabled', label: 'تفعيل صلاحية الوكيل', vars: 'بدون متغيرات' },
      { key: 'agent_disabled', label: 'إيقاف صلاحية الوكيل', vars: 'بدون متغيرات' },
      { key: 'network_approved', label: 'اعتماد وتفعيل شبكة', vars: '{networkName}' },
      { key: 'network_rejected', label: 'رفض طلب إضافة شبكة', vars: '{networkName}, {reason}' }
    ];
    const appTextMeta = [
      { key: 'network_error', label: 'رسالة انقطاع الإنترنت / تعذر الاتصال' },
      { key: 'timeout_error', label: 'رسالة انتهاء مهلة الاتصال' },
      { key: 'unauthorized_error', label: 'رسالة عدم وجود صلاحية' },
      { key: 'not_found_error', label: 'رسالة عدم العثور على البيانات' },
      { key: 'insufficient_balance_error', label: 'رسالة عدم كفاية الرصيد' },
      { key: 'invalid_input_error', label: 'رسالة البيانات المدخلة غير صحيحة' },
      { key: 'too_many_requests_error', label: 'رسالة تجاوز عدد المحاولات' },
      { key: 'pending_operation_message', label: 'رسالة استلام العملية قيد المعالجة' },
      { key: 'maintenance_message', label: 'رسالة الصيانة العامة عند إيقاف الخدمات' }
    ];

    return `
      <div style="display:flex; flex-direction:column; gap:20px;">
        <div class="finance-card" style="padding:14px 18px; border-top-color:#0284c7; background:#f0f9ff; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;">
          <div style="font-size:12.5px; color:#0369a1; font-weight:700;">
            <i class="fa-solid fa-bolt" style="margin-left:6px;"></i>
            كل التعديلات هنا تُحفظ داخل مستند <span dir="ltr">Lineage/app_config</span> وتُخزّن محلياً في التطبيق (<strong>0 قراءات إضافية</strong> في Firestore).
          </div>
          <button type="button" class="btn-primary" onclick="app.saveAppConfigToFirebase(this)" style="background:#0F4CAF; border-color:#0F4CAF; padding:8px 20px; font-weight:700;">
            <i class="fa-solid fa-floppy-disk" style="margin-left:6px;"></i> حفظ ونشر النصوص والإشعارات
          </button>
        </div>

        <!-- 1. قواعد ترجمة وتعديل أخطاء المزود -->
        <div class="finance-card" style="padding:20px; border-top-color:#f59e0b;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:14px;">
            <div>
              <h3 style="margin:0 0 4px 0; font-size:15.5px; font-weight:800;">
                <i class="fa-solid fa-triangle-exclamation" style="color:#f59e0b; margin-left:8px;"></i> قواعد ترجمة وتعديل أخطاء المزود
              </h3>
              <span style="font-size:12px; color:var(--text-muted);">أي رسالة خطأ ترجع من المزود وتطابق إحدى القواعد هنا سيتم استبدالها بالرسالة البديلة تلقائياً في السيرفر والتطبيق.</span>
            </div>
            <button type="button" class="btn-secondary" onclick="app.addProviderErrorRuleRow()" style="font-weight:700;">
              <i class="fa-solid fa-plus" style="margin-left:6px;"></i> إضافة قاعدة خطأ
            </button>
          </div>
          <div id="providerErrorRulesList" style="display:flex; flex-direction:column; gap:10px;">
            ${msgCfg.provider_error_rules.length === 0
              ? '<div class="empty-rules-hint" style="padding:18px; text-align:center; color:#64748b; background:#f8fafc; border-radius:10px; font-size:12.5px;">لا توجد قواعد مخصصة حالياً. اضغط «إضافة قاعدة خطأ» لتخصيص أي رد قادم من المزود.</div>'
              : msgCfg.provider_error_rules.map(r => this._renderProviderErrorRuleRowHtml(r)).join('')}
          </div>
        </div>

        <!-- 2. إشعارات سحابية مخصصة حسب الخدمة -->
        <div class="finance-card" style="padding:20px; border-top-color:#8b5cf6;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; margin-bottom:14px;">
            <div>
              <h3 style="margin:0 0 4px 0; font-size:15.5px; font-weight:800;">
                <i class="fa-solid fa-bell" style="color:#8b5cf6; margin-left:8px;"></i> إشعارات سحابية مخصصة حسب الخدمة
              </h3>
              <span style="font-size:12px; color:var(--text-muted);">أضف إشعاراً سحابياً يُرسل تلقائياً للعميل عند نجاح أو تعليق أو فشل خدمة معينة (يدعم: {serviceName}, {amount}, {mobile}, {transid}, {reason}).</span>
            </div>
            <button type="button" class="btn-secondary" onclick="app.addServiceNotificationRuleRow()" style="font-weight:700;">
              <i class="fa-solid fa-plus" style="margin-left:6px;"></i> إضافة إشعار لخدمة
            </button>
          </div>
          <div id="serviceNotifRulesList" style="display:flex; flex-direction:column; gap:10px;">
            ${msgCfg.service_notifications.length === 0
              ? '<div class="empty-rules-hint" style="padding:18px; text-align:center; color:#64748b; background:#f8fafc; border-radius:10px; font-size:12.5px;">لا توجد إشعارات مخصصة للخدمات بعد. اضغط «إضافة إشعار لخدمة» لإنشاء إشعار سحابي بعد التسديد أو الشحن.</div>'
              : msgCfg.service_notifications.map(r => this._renderServiceNotificationRuleRowHtml(r, services)).join('')}
          </div>
        </div>

        <!-- 3. قوالب الإشعارات السحابية التلقائية -->
        <div class="finance-card" style="padding:20px; border-top-color:#10b981;">
          <h3 style="margin:0 0 4px 0; font-size:15.5px; font-weight:800;">
            <i class="fa-solid fa-paper-plane" style="color:#10b981; margin-left:8px;"></i> قوالب الإشعارات السحابية التلقائية في النظام
          </h3>
          <span style="font-size:12px; color:var(--text-muted); display:block; margin-bottom:14px;">عدّل صيغة أي إشعار سحابي يرسله السيرفر تلقائياً للعملاء في أي وقت.</span>
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(320px, 1fr)); gap:14px;">
            ${tplMeta.map(meta => {
              const tpl = msgCfg.notification_templates[meta.key] || {};
              return `
                <div class="notif-template-card" data-tpl-key="${meta.key}" style="padding:14px; border:1px solid #e2e8f0; border-radius:12px; background:#f8fafc;">
                  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                    <strong style="font-size:13px; color:#0f172a;">${meta.label}</strong>
                    <label style="display:flex; align-items:center; gap:5px; font-size:12px; font-weight:700; cursor:pointer;">
                      <input type="checkbox" class="tpl-enabled" ${tpl.enabled !== false ? 'checked' : ''} /> مفعّل
                    </label>
                  </div>
                  <div style="font-size:11px; color:#64748b; margin-bottom:8px;" dir="ltr">المتغيرات: ${meta.vars}</div>
                  <input type="text" class="form-control tpl-title" value="${this.escapeHtml(tpl.title || '')}" placeholder="عنوان الإشعار" style="background:#fff; margin-bottom:8px; font-size:12.5px;" />
                  <textarea class="form-control tpl-body" rows="2" placeholder="نص الإشعار" style="background:#fff; font-size:12.5px; resize:vertical;">${this.escapeHtml(tpl.body || '')}</textarea>
                </div>
              `;
            }).join('')}
          </div>
        </div>

        <!-- 4. نصوص ورسائل التطبيق العامة -->
        <div class="finance-card" style="padding:20px; border-top-color:#0284c7;">
          <h3 style="margin:0 0 4px 0; font-size:15.5px; font-weight:800;">
            <i class="fa-solid fa-font" style="color:#0284c7; margin-left:8px;"></i> رسائل الأخطاء والنصوص داخل التطبيق
          </h3>
          <span style="font-size:12px; color:var(--text-muted); display:block; margin-bottom:14px;">نصوص موحدة تظهر داخل التطبيق عند حدوث أخطاء اتصال أو صيانة أو عدم كفاية الرصيد.</span>
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(300px, 1fr)); gap:12px;">
            ${appTextMeta.map(item => `
              <div style="padding:10px 12px; border:1px solid #e2e8f0; border-radius:10px; background:#f8fafc;">
                <label style="display:block; font-size:12px; font-weight:700; color:#334155; margin-bottom:6px;">${item.label}</label>
                <input type="text" class="form-control app-text-input" data-text-key="${item.key}" value="${this.escapeHtml(msgCfg.app_texts[item.key] || '')}" style="background:#fff; font-size:12.5px;" />
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  }

  filterRatesCards(query) {
    const q = (query || '').toLowerCase().trim();
    document.querySelectorAll('.service-rate-card').forEach(card => {
      const name = (card.dataset.serviceName || '').toLowerCase();
      const key = (card.dataset.serviceKey || '').toLowerCase();
      const match = !q || name.includes(q) || key.includes(q);
      card.style.display = match ? 'flex' : 'none';
    });
  }

  quickSetAllRates(targetType, value) {
    const selector = targetType === 'rates' ? '.rate-field-general' : '.rate-field-vip';
    document.querySelectorAll(selector).forEach(inp => {
      inp.value = value;
    });
    window.showToast(`تم ضبط جميع النسب ${targetType === 'rates' ? 'العامة' : 'VIP'} على ${value}% - اضغط حفظ لتطبيقها في فايربيس`, 'info');
  }

  toggleDirectCommCustomerSearch() {
    const box = document.getElementById('directCommSearchBox');
    if (!box) return;
    const next = box.style.display === 'none';
    box.style.display = next ? 'block' : 'none';
    if (next) {
      const inp = document.getElementById('directCommSearchInput');
      if (inp) inp.value = '';
      this.filterDirectCommCustomers('');
    }
  }

  filterDirectCommCustomers(query) {
    const container = document.getElementById('directCommSearchResults');
    if (!container) return;
    const q = String(query || '').trim().toLowerCase();
    const customers = this.engine.getState().customers || [];
    const addedList = (this.appConfigData?.vip_numbers || []).map(p => String(p).replace(/[^0-9]/g, ''));

    const matches = customers.filter(c => {
      const name = String(c.name || c.fullName || '').toLowerCase();
      const phone = String(c.phone || '').toLowerCase();
      return (!q || name.includes(q) || phone.includes(q)) && String(c.phone || '').replace(/[^0-9]/g, '').length >= 8;
    }).slice(0, 25);

    if (matches.length === 0) {
      container.innerHTML = '<div style="text-align:center; padding:12px; color:#64748b;">لا توجد نتائج مطابقة</div>';
      return;
    }

    container.innerHTML = matches.map(c => {
      const cleanPhone = String(c.phone || '').replace(/[^0-9]/g, '');
      const isAdded = addedList.includes(cleanPhone);
      return `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 10px; background:#fff; border:1px solid #e2e8f0; border-radius:8px; margin-bottom:6px;">
          <div>
            <strong>${c.name || c.fullName || 'عميل'}</strong>
            <span style="color:#64748b; font-size:12px; margin-right:8px;">${c.phone || ''}</span>
          </div>
          <button type="button" onclick="app.toggleDirectCommCustomerPhone('${cleanPhone}')" style="background:${isAdded ? '#fef2f2' : '#10b981'}; color:${isAdded ? '#dc2626' : '#fff'}; border:none; border-radius:8px; padding:6px 12px; font-size:12px; font-weight:700; cursor:pointer;">
            ${isAdded ? 'إزالة' : 'إضافة للعمولة المباشرة'}
          </button>
        </div>
      `;
    }).join('');
  }

  toggleDirectCommCustomerPhone(cleanPhone) {
    if (!this.appConfigData) this.appConfigData = {};
    if (!Array.isArray(this.appConfigData.vip_numbers)) this.appConfigData.vip_numbers = [];
    const exists = this.appConfigData.vip_numbers.some(p => String(p).replace(/[^0-9]/g, '') === cleanPhone);
    if (exists) {
      this.appConfigData.vip_numbers = this.appConfigData.vip_numbers.filter(p => String(p).replace(/[^0-9]/g, '') !== cleanPhone);
      window.showToast('تمت إزالة العميل من العمولة المباشرة - اضغط حفظ للتأكيد', 'info');
    } else {
      this.appConfigData.vip_numbers.push(cleanPhone);
      window.showToast('تمت إضافة العميل للعمولة المباشرة - اضغط حفظ للتأكيد', 'success');
    }
    this.renderRatesAndUpdateView();
  }

  addVipNumber() {
    const inp = document.getElementById('newVipNumberInput');
    if (!inp) return;
    const raw = inp.value.trim();
    const clean = raw.replace(/[^0-9]/g, '');
    if (!clean || clean.length < 8) {
      window.showToast('يرجى إدخال رقم هاتف صحيح ومكتمل', 'warning');
      return;
    }
    if (!this.appConfigData) this.appConfigData = {};
    if (!Array.isArray(this.appConfigData.vip_numbers)) this.appConfigData.vip_numbers = [];

    if (this.appConfigData.vip_numbers.includes(clean)) {
      window.showToast('هذا الرقم مضاف مسبقاً في قائمة كبار العملاء', 'info');
      return;
    }

    this.appConfigData.vip_numbers.push(clean);
    inp.value = '';
    window.showToast(`تمت إضافة الرقم ${clean} لقائمة VIP - اضغط زر الحفظ لتثبيته في فايربيس`, 'success');
    this.renderRatesAndUpdateView();
  }

  removeVipNumber(phone) {
    if (!this.appConfigData || !Array.isArray(this.appConfigData.vip_numbers)) return;
    this.appConfigData.vip_numbers = this.appConfigData.vip_numbers.filter(p => String(p) !== String(phone));
    window.showToast(`تمت إزالة العميل (${phone}) من العمولة المباشرة - اضغط حفظ للتأكيد في فايربيس`, 'info');
    this.renderRatesAndUpdateView();
  }

  updatePreviewFromInputs() {
    const ver = document.getElementById('updateLatestVersion')?.value || '1.0.0';
    const isForce = document.getElementById('updateForceToggle')?.checked || false;
    const title = document.getElementById('updateTitle')?.value || 'تحديث جديد !';
    const msg = document.getElementById('updateMessage')?.value || 'يرجى تحديث التطبيق إلى أحدث إصدار...';

    const lbl = document.getElementById('forceUpdateStatusLabel');
    if (lbl) {
      lbl.innerText = isForce ? 'إلزامي (قفل التطبيق)' : 'اختياري (تنبيه فقط)';
      lbl.style.color = isForce ? '#ef4444' : '#10b981';
    }

    const pTitle = document.getElementById('previewTitle');
    if (pTitle) pTitle.innerText = title;

    const pBadge = document.getElementById('previewVersionBadge');
    if (pBadge) pBadge.innerText = `الإصدار الجديد: ${ver}`;

    const pMsg = document.getElementById('previewMessage');
    if (pMsg) pMsg.innerText = msg;

    const pNotice = document.getElementById('previewForceNotice');
    if (pNotice) {
      pNotice.innerText = isForce ? 'تحديث إجباري لمتابعة الاستخدام' : 'تحديث اختياري متوفر';
      pNotice.style.color = isForce ? '#ef4444' : '#10b981';
    }
  }

  async saveAppConfigToFirebase(btn) {
    if (!this.appConfigData) this.appConfigData = {};

    const oldRates = { ...(this.appConfigData.rates || {}) };
    const oldVipRates = { ...(this.appConfigData.vip_rates || {}) };

    const rates = {};
    const vipRates = {};

    document.querySelectorAll('.rate-field-general').forEach(inp => {
      const key = inp.dataset.key;
      const num = parseFloat(inp.value);
      rates[key] = isNaN(num) ? 0 : num;
    });

    document.querySelectorAll('.rate-field-vip').forEach(inp => {
      const key = inp.dataset.key;
      const num = parseFloat(inp.value);
      vipRates[key] = isNaN(num) ? 0 : num;
    });

    const catalogMap = {};
    for (const svc of this.getServicesCatalog()) {
      catalogMap[svc.key] = svc.label;
    }
    const generalChanges = [];
    const directChanges = [];
    for (const key of Object.keys(rates)) {
      const prev = Number(oldRates[key] ?? 0);
      const next = Number(rates[key] ?? 0);
      if (prev !== next) {
        const label = catalogMap[key] || key;
        generalChanges.push(`${label} : من ${prev} الى ${next}`);
      }
    }
    for (const key of Object.keys(vipRates)) {
      const prev = Number(oldVipRates[key] ?? 0);
      const next = Number(vipRates[key] ?? 0);
      if (prev !== next) {
        const label = catalogMap[key] || key;
        directChanges.push(`${label} : من ${prev} الى ${next}`);
      }
    }

    if (oldRates.games !== undefined && Number(oldRates.games) > 0) rates.games = Number(oldRates.games);
    else rates.games = 3.3;
    if (oldVipRates.games !== undefined && Number(oldVipRates.games) > 0) vipRates.games = Number(oldVipRates.games);
    else vipRates.games = 3.3;
    this.appConfigData.rates = rates;
    this.appConfigData.vip_rates = vipRates;

    const verInp = document.getElementById('updateLatestVersion');
    if (verInp) {
      const isForce = document.getElementById('updateForceToggle')?.checked || false;
      const title = document.getElementById('updateTitle')?.value || 'تحديث جديد !';
      const msg = document.getElementById('updateMessage')?.value || '';
      const playUrl = document.getElementById('updatePlayStoreUrl')?.value || 'https://play.google.com/store/apps/details?id=com.alqahoum.app';

      this.appConfigData.app_update = {
        latest_version: verInp.value.trim() || '1.0.0',
        force_update: isForce,
        title: title.trim(),
        message: msg.trim(),
        play_store_url: playUrl.trim()
      };
    }

    const patchVerInp = document.getElementById('updatePatchVersion');
    if (patchVerInp) {
      const pv = parseInt(patchVerInp.value, 10);
      this.appConfigData.patch_version = isNaN(pv) || pv < 0 ? 0 : pv;
    }

    const usdRateInp = document.getElementById('gamesUsdRateInput');
    if (usdRateInp) {
      const rateVal = parseFloat(usdRateInp.value);
      if (!isNaN(rateVal) && rateVal > 0) {
        this.appConfigData.games_usd_rate = rateVal;
      }
    }

    const supportPhoneInp = document.getElementById('contactSupportPhoneInput');
    const smsPhoneInp = document.getElementById('contactSmsGatewayPhoneInput');
    const verifyPhoneInp = document.getElementById('contactDeviceVerifyPhoneInput');
    if (supportPhoneInp || smsPhoneInp || verifyPhoneInp) {
      const cleanLocalPhone = (v, fb) => {
        const digits = String(v || '').replace(/\D/g, '').replace(/^00967/, '').replace(/^967/, '');
        return digits || fb;
      };
      const prevPhones = this.appConfigData.contact_phones || {};
      this.appConfigData.contact_phones = {
        support_phone: cleanLocalPhone(supportPhoneInp?.value, prevPhones.support_phone || '781032368'),
        sms_gateway_phone: cleanLocalPhone(smsPhoneInp?.value, prevPhones.sms_gateway_phone || '781032368'),
        device_verify_phone: cleanLocalPhone(verifyPhoneInp?.value, prevPhones.device_verify_phone || '781032368'),
      };
    }

    const netFeeInp = document.getElementById('networkOwnerFeeInput');
    if (netFeeInp) {
      const feeVal = parseFloat(netFeeInp.value);
      if (!isNaN(feeVal) && feeVal >= 0 && feeVal <= 100) {
        this.appConfigData.network_owner_fee_percent = feeVal;
      }
    }

    if (!Array.isArray(this.appConfigData.vip_numbers)) {
      this.appConfigData.vip_numbers = [];
    }

    if (!this.appConfigData.custom_rates) {
      this.appConfigData.custom_rates = {};
    }

    const bannerInputs = document.querySelectorAll('.home-banner-url-input');
    if (bannerInputs.length > 0) {
      this.appConfigData.home_banners = Array.from(bannerInputs)
        .map(input => input.value.trim())
        .filter(url => /^https?:\/\//i.test(url));
    }

    if (document.getElementById('ratesTabContent_messages')) {
      const existingMsgCfg = this._getNormalizedMessagesConfig(this.appConfigData);
      const errorRules = Array.from(document.querySelectorAll('.provider-error-rule-row'))
        .map(row => ({
          matchType: row.querySelector('.per-match-type')?.value || 'contains',
          pattern: (row.querySelector('.per-pattern')?.value || '').trim(),
          replacement: (row.querySelector('.per-replacement')?.value || '').trim(),
          enabled: row.querySelector('.per-enabled')?.checked !== false
        }))
        .filter(r => r.pattern && r.replacement);

      const serviceNotifs = Array.from(document.querySelectorAll('.service-notif-rule-row'))
        .map(row => ({
          serviceKey: row.querySelector('.snr-service')?.value || 'all',
          trigger: row.querySelector('.snr-trigger')?.value || 'on_success',
          title: (row.querySelector('.snr-title')?.value || '').trim(),
          body: (row.querySelector('.snr-body')?.value || '').trim(),
          storeInApp: row.querySelector('.snr-store')?.checked !== false,
          enabled: row.querySelector('.snr-enabled')?.checked !== false
        }))
        .filter(r => r.title && r.body);

      const notificationTemplates = { ...existingMsgCfg.notification_templates };
      document.querySelectorAll('.notif-template-card').forEach(card => {
        const key = card.dataset.tplKey;
        if (!key) return;
        notificationTemplates[key] = {
          enabled: card.querySelector('.tpl-enabled')?.checked !== false,
          title: (card.querySelector('.tpl-title')?.value || '').trim(),
          body: (card.querySelector('.tpl-body')?.value || '').trim()
        };
      });

      const appTexts = { ...existingMsgCfg.app_texts };
      document.querySelectorAll('.app-text-input').forEach(inp => {
        const key = inp.dataset.textKey;
        if (!key) return;
        const val = (inp.value || '').trim();
        if (val) appTexts[key] = val;
      });

      this.appConfigData.messages_config = {
        version: Date.now(),
        provider_error_rules: errorRules,
        service_notifications: serviceNotifs,
        notification_templates: notificationTemplates,
        app_texts: appTexts
      };
    }

    const oldBtnHtml = btn ? btn.innerHTML : '';
    if (btn) {
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري الحفظ في السحابة...';
      btn.disabled = true;
    }

    const providerInputs = document.querySelectorAll('.rate-field-provider');
    const commUpdates = {};
    if (providerInputs.length > 0) {
      const providerRates = { ...(this.appConfigData.provider_rates || {}) };
      delete providerRates.games;
      providerInputs.forEach(inp => {
        const key = inp.dataset.key;
        const raw = String(inp.value || '').trim();
        const num = parseFloat(raw);
        if (!raw || isNaN(num) || num <= 0) {
          delete providerRates[key];
          return;
        }
        providerRates[key] = num;
        const autoRate = this.computeAutoCommissionRate(key, rates[key], num);
        if (autoRate !== null) {
          for (const svcName of this.getCommissionServiceMapping(key)) {
            commUpdates[svcName] = autoRate;
          }
        }
      });
      this.appConfigData.provider_rates = providerRates;
    }

    try {
      await this.firebase.saveAppConfig(this.appConfigData);
      if (Object.keys(commUpdates).length > 0) {
        const baseAdvRates = await this.firebase.fetchAdvancedCommissionsConfig();
        const existingSet = new Set();
        const mergedAdvRates = (baseAdvRates || [])
          .filter(item => {
            const n = String(item?.service || '').trim();
            return n !== 'الألعاب' && n !== 'العاب';
          })
          .map(item => {
            const svcName = String(item?.service || '').trim();
            existingSet.add(svcName);
            if (commUpdates[svcName] !== undefined) {
              return { ...item, service: svcName, rate: commUpdates[svcName] };
            }
            return item;
          });
        for (const [svcName, rateVal] of Object.entries(commUpdates)) {
          if (!existingSet.has(svcName)) {
            mergedAdvRates.push({ service: svcName, rate: rateVal });
          }
        }
        await this.firebase.saveAdvancedCommissionsConfig(mergedAdvRates);
        this.advancedCommissionRates = mergedAdvRates;
      }
      if (generalChanges.length > 0 || directChanges.length > 0) {
        this.firebase.sendRatesChangeNotifications({
          generalChanges,
          directChanges,
          vipPhones: this.appConfigData.vip_numbers || []
        }).then(sentCount => {
          if (sentCount > 0) {
            window.showToast(`تم إرسال إشعار تعديل التسعيرات لـ ${sentCount} عميل`, 'info');
          }
        }).catch(() => {});
      }
      window.showToast('تم حفظ وتطبيق جميع النسب وإعدادات التحديث بنجاح في Firebase Lineage!', 'success');
      if (btn) {
        btn.innerHTML = '<i class="fa-solid fa-circle-check"></i> تم الحفظ بنجاح!';
        btn.style.background = '#10b981';
        btn.style.borderColor = '#10b981';
        setTimeout(() => {
          btn.innerHTML = oldBtnHtml;
          btn.style.background = '';
          btn.style.borderColor = '';
          btn.disabled = false;
        }, 2200);
      }
    } catch (err) {
      window.showToast(err.message || 'فشل حفظ الإعدادات في فايربيس', 'error');
      if (btn) {
        btn.innerHTML = oldBtnHtml;
        btn.disabled = false;
      }
    }
  }

  openManualBankDepositModal() {
    const oldModal = document.getElementById('manualBankDepositModal');
    if (oldModal) oldModal.remove();

    const modal = document.createElement('div');
    modal.id = 'manualBankDepositModal';
    modal.className = 'modal-overlay active';
    modal.style.zIndex = '10050';
    modal.innerHTML = `
      <div class="modal-card" style="max-width:440px; width:92%; border-radius:18px; padding:22px; background:#ffffff; box-shadow:0 20px 50px rgba(15,23,42,0.22);">
        <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:16px;">
          <h3 style="margin:0; font-size:17px; font-weight:800; color:#0f172a;">
            <i class="fa-solid fa-plus-circle" style="color:#059669; margin-left:6px;"></i> إضافة إيداع يدوي
          </h3>
          <button type="button" onclick="document.getElementById('manualBankDepositModal')?.remove()" style="background:none; border:none; font-size:20px; cursor:pointer; color:#64748b;">&times;</button>
        </div>
        <div style="display:grid; gap:12px;">
          <div>
            <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:5px; color:#334155;">البنك / الصرافة</label>
            <select id="mbdBank" style="width:100%; padding:10px 12px; border-radius:10px; border:1px solid #cbd5e1; font-size:13.5px;">
              <option value="kuraimi">بنك الكريمي</option>
              <option value="mashqas">المشقاص للصرافة (العمقي)</option>
            </select>
          </div>
          <div>
            <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:5px; color:#334155;">رقم المرجع / العملية</label>
            <input id="mbdRef" type="text" placeholder="مثال: 70264913 أو 252598795" style="width:100%; padding:10px 12px; border-radius:10px; border:1px solid #cbd5e1; font-size:13.5px; box-sizing:border-box;" />
          </div>
          <div>
            <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:5px; color:#334155;">المبلغ (ريال يمني)</label>
            <input id="mbdAmount" type="number" step="0.01" placeholder="مثال: 3000" style="width:100%; padding:10px 12px; border-radius:10px; border:1px solid #cbd5e1; font-size:13.5px; box-sizing:border-box;" />
          </div>
          <div>
            <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:5px; color:#334155;">اسم المرسل (اختياري)</label>
            <input id="mbdSender" type="text" placeholder="اسم العميل المرسل" style="width:100%; padding:10px 12px; border-radius:10px; border:1px solid #cbd5e1; font-size:13.5px; box-sizing:border-box;" />
          </div>
          <button type="button" id="mbdSubmitBtn" class="btn-primary" style="width:100%; padding:11px; border-radius:10px; font-weight:800; background:#059669; border-color:#059669; margin-top:4px;">
            حفظ الإيداع وتفعيل المطابقة
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    document.getElementById('mbdSubmitBtn').onclick = async () => {
      const bank = document.getElementById('mbdBank').value;
      const ref = String(document.getElementById('mbdRef').value || '').trim().replace(/^\d+-/, '');
      const amount = Number(document.getElementById('mbdAmount').value || 0);
      const senderName = String(document.getElementById('mbdSender').value || '').trim();
      if (!ref || !Number.isFinite(amount) || amount <= 0) {
        window.showToast('يرجى إدخال رقم المرجع والمبلغ بشكل صحيح.', 'error');
        return;
      }
      const btn = document.getElementById('mbdSubmitBtn');
      btn.disabled = true;
      btn.textContent = 'جاري الحفظ...';
      try {
        const res = await fetch('/api/bank-deposit-webhook', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-admin-session': window.authManager?.getSessionToken?.() || ''
          },
          body: JSON.stringify({
            action: 'incoming_deposit',
            uniqueKey: `${bank}_${ref}`,
            bank,
            referenceNumber: ref,
            operationId: ref,
            amount,
            senderName: senderName || 'إضافة يدوية',
            receivedAt: new Date().toISOString()
          })
        });
        const data = await res.json();
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || 'فشل حفظ الإيداع');
        }
        modal.remove();
        window.showToast(
          data.duplicate
            ? 'هذا المرجع مسجل مسبقاً في مراقبة الإيداعات.'
            : 'تمت إضافة الإيداع اليدوي بنجاح وتفعيل المطابقة التلقائية.',
          data.duplicate ? 'info' : 'success'
        );
        await this.loadBankMonitorData();
      } catch (err) {
        window.showToast(err.message || 'تعذر حفظ الإيداع اليدوي', 'error');
        btn.disabled = false;
        btn.textContent = 'حفظ الإيداع وتفعيل المطابقة';
      }
    };
  }

  async renderBankDepositsMonitorView() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;
    if (!this._bankMonitorFilter) this._bankMonitorFilter = 'all';

    pageContent.innerHTML = `
      <div class="page-header" style="flex-wrap:wrap; gap:14px;">
        <div class="page-title-box">
          <h1 style="display:flex; align-items:center; gap:10px;">
            <i class="fa-solid fa-satellite-dish" style="color:#059669;"></i> مراقبة الإيداعات التلقائية
          </h1>
          <span style="font-size:12.5px; color:var(--text-muted);">مراقبة إشعارات المشقاص (omqy.jawal) ورسائل بنك الكريمي (MFloos) مباشرة بدون مفتاح</span>
        </div>
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <div id="bdListenerPill" style="display:inline-flex; align-items:center; gap:8px; padding:8px 14px; border-radius:999px; background:#f1f5f9; font-size:12.5px; font-weight:800; color:#334155;">
            <span id="bdListenerDot" style="width:10px; height:10px; border-radius:50%; background:#94a3b8;"></span>
            <span id="bdListenerText">جاري التحقق...</span>
          </div>
          <button class="btn-primary" onclick="app.openManualBankDepositModal()" style="padding:9px 16px; border-radius:10px; font-weight:700; background:#059669; border-color:#059669;">
            <i class="fa-solid fa-plus"></i> إضافة إيداع يدوي
          </button>
          <button class="btn-primary" onclick="app.loadBankMonitorData()" style="padding:9px 18px; border-radius:10px; font-weight:700;">
            <i class="fa-solid fa-rotate"></i> تحديث
          </button>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(200px, 1fr)); gap:14px; margin-bottom:16px;">
        <div class="finance-card" style="padding:16px;">
          <span style="font-size:12.5px; color:var(--text-muted); font-weight:700;">إجمالي الوارد</span>
          <div id="bdKpiTotal" style="font-size:24px; font-weight:900; color:#0F4CAF; margin-top:6px;">0</div>
        </div>
        <div class="finance-card" style="padding:16px;">
          <span style="font-size:12.5px; color:var(--text-muted); font-weight:700;">مطابقة ومعتمدة</span>
          <div id="bdKpiMatched" style="font-size:24px; font-weight:900; color:#059669; margin-top:6px;">0</div>
        </div>
        <div class="finance-card" style="padding:16px;">
          <span style="font-size:12.5px; color:var(--text-muted); font-weight:700;">متاحة للمطابقة</span>
          <div id="bdKpiAvailable" style="font-size:24px; font-weight:900; color:#d97706; margin-top:6px;">0</div>
        </div>
        <div class="finance-card" style="padding:16px;">
          <span style="font-size:12.5px; color:var(--text-muted); font-weight:700;">إجمالي المبالغ (ر.ي)</span>
          <div id="bdKpiAmount" style="font-size:24px; font-weight:900; color:#0f172a; margin-top:6px;">0</div>
        </div>
      </div>

      <div class="finance-card" style="padding:18px; border-top:3px solid #0F4CAF;">
        <div style="display:flex; flex-wrap:wrap; gap:10px; align-items:center; justify-content:space-between; margin-bottom:14px;">
          <div style="display:flex; flex-wrap:wrap; gap:8px;" id="bdFilterGroup">
            <button type="button" class="rates-tab-btn ${this._bankMonitorFilter === 'all' ? 'active' : ''}" onclick="app.setBankMonitorFilter('all', this)">الكل</button>
            <button type="button" class="rates-tab-btn ${this._bankMonitorFilter === 'mashqas' ? 'active' : ''}" onclick="app.setBankMonitorFilter('mashqas', this)">المشقاص</button>
            <button type="button" class="rates-tab-btn ${this._bankMonitorFilter === 'kuraimi' ? 'active' : ''}" onclick="app.setBankMonitorFilter('kuraimi', this)">الكريمي</button>
            <button type="button" class="rates-tab-btn ${this._bankMonitorFilter === 'matched' ? 'active' : ''}" onclick="app.setBankMonitorFilter('matched', this)">مطابقة</button>
            <button type="button" class="rates-tab-btn ${this._bankMonitorFilter === 'available' ? 'active' : ''}" onclick="app.setBankMonitorFilter('available', this)">متاحة</button>
          </div>
          <input type="text" id="bdSearchInput" class="form-control" placeholder="بحث بالمرجع أو الحساب أو الاسم..." oninput="app.renderBankMonitorTable()" style="max-width:280px;" />
        </div>

        <div style="overflow-x:auto;">
          <table style="width:100%; border-collapse:collapse; min-width:760px;">
            <thead>
              <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;">
                <th style="padding:12px 10px; text-align:right; font-size:13px;">البنك</th>
                <th style="padding:12px 10px; text-align:right; font-size:13px;">المبلغ</th>
                <th style="padding:12px 10px; text-align:right; font-size:13px;">المرجع / العملية</th>
                <th style="padding:12px 10px; text-align:right; font-size:13px;">حساب المحوّل</th>
                <th style="padding:12px 10px; text-align:right; font-size:13px;">المرسل</th>
                <th style="padding:12px 10px; text-align:right; font-size:13px;">الحالة</th>
                <th style="padding:12px 10px; text-align:right; font-size:13px;">الوقت</th>
                <th style="padding:12px 10px; text-align:center; font-size:13px;">التفاصيل</th>
              </tr>
            </thead>
            <tbody id="bdLogsBody">
              <tr><td colspan="8" style="text-align:center; padding:26px; color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> جاري تحميل السجل...</td></tr>
            </tbody>
          </table>
        </div>

      </div>
    `;

    await this.loadBankMonitorData();
  }

  async loadBankMonitorData() {
    const tbody = document.getElementById('bdLogsBody');
    try {
      const sessionToken = this.auth?.getSessionToken?.() || '';
      const res = await fetch('/api/bank-deposit-webhook', {
        headers: {
          'x-admin-session': sessionToken,
        },
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'تعذر جلب سجل الإيداعات');
      }
      this._bankMonitorLogs = data.logs || [];
      const st = data.listenerStatus || {};
      const dot = document.getElementById('bdListenerDot');
      const txt = document.getElementById('bdListenerText');
      if (dot && txt) {
        if (st.online) {
          dot.style.background = '#10b981';
          dot.style.boxShadow = '0 0 8px #10b981';
          txt.textContent = 'جوال الأدمن متصل 24/7';
        } else {
          dot.style.background = '#ef4444';
          dot.style.boxShadow = 'none';
          txt.textContent = 'جوال الأدمن غير متصل';
        }
      }

      const logs = this._bankMonitorLogs;
      const total = logs.length;
      const matched = logs.filter(x => x.status === 'matched').length;
      const available = total - matched;
      const sum = logs.reduce((acc, x) => acc + Number(x.amount || 0), 0);
      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = String(v); };
      setTxt('bdKpiTotal', total);
      setTxt('bdKpiMatched', matched);
      setTxt('bdKpiAvailable', available);
      setTxt('bdKpiAmount', sum.toLocaleString('en-US'));

      this.renderBankMonitorTable();
    } catch (e) {
      if (tbody) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; padding:26px; color:#dc2626; font-weight:700;">${e.message || 'تعذر الاتصال بالخادم'}</td></tr>`;
      }
    }
  }

  setBankMonitorFilter(filter, btn) {
    this._bankMonitorFilter = filter;
    document.querySelectorAll('#bdFilterGroup button').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    this.renderBankMonitorTable();
  }

  renderBankMonitorTable() {
    const tbody = document.getElementById('bdLogsBody');
    if (!tbody) return;
    const logs = this._bankMonitorLogs || [];
    const q = (document.getElementById('bdSearchInput')?.value || '').trim().toLowerCase();
    const f = this._bankMonitorFilter || 'all';

    const filtered = logs.filter(x => {
      if (f === 'mashqas' && x.bank !== 'mashqas') return false;
      if (f === 'kuraimi' && x.bank !== 'kuraimi') return false;
      if (f === 'matched' && x.status !== 'matched') return false;
      if (f === 'available' && x.status !== 'available') return false;
      if (!q) return true;
      return [x.referenceNumber, x.accountNumber, x.senderName, x.bankName, x.amount, x.matchedUserName]
        .some(v => String(v || '').toLowerCase().includes(q));
    });

    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:26px; color:var(--text-muted);">لا توجد عمليات مطابقة</td></tr>';
      return;
    }

    const esc = (s) => String(s || '').replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
    this._bankMonitorFiltered = filtered;

    tbody.innerHTML = filtered.map((x, idx) => `
      <tr style="border-bottom:1px solid #f1f5f9;">
        <td style="padding:11px 10px;"><span style="background:#faf0f4; color:#9e1946; padding:4px 10px; border-radius:999px; font-size:11.5px; font-weight:800;">${esc(x.bankName || x.bank)}</span></td>
        <td style="padding:11px 10px;"><strong>${Number(x.amount || 0).toLocaleString('en-US')} ر.ي</strong></td>
        <td style="padding:11px 10px;">${esc(x.referenceNumber || x.operationId || '-')}</td>
        <td style="padding:11px 10px;">${esc(x.accountNumber || '-')}</td>
        <td style="padding:11px 10px;">${esc(x.senderName || '-')}</td>
        <td style="padding:11px 10px;">
          <span style="background:${x.status === 'matched' ? '#ecfdf5' : '#fef7ec'}; color:${x.status === 'matched' ? '#059669' : '#d97706'}; padding:4px 10px; border-radius:999px; font-size:11.5px; font-weight:800;">
            ${x.status === 'matched' ? 'مطابقة ✓' : 'متاحة'}
          </span>
        </td>
        <td style="padding:11px 10px; font-size:12px; color:var(--text-muted);">${esc(x.createdAt || '')}</td>
        <td style="padding:11px 10px; text-align:center; white-space:nowrap;">
          <div style="display:inline-flex; align-items:center; gap:6px;">
            <button type="button" class="btn-secondary" style="padding:5px 12px; font-size:12px; border-radius:8px;" onclick="app.openBankMonitorDetail(${idx})">عرض</button>
            <button type="button" class="btn-bank-action" style="color:#dc2626; border-color:rgba(220,38,38,0.4); background:rgba(220,38,38,0.08); padding:5px 10px; font-size:12px; border-radius:8px;" title="حذف الإيداع" onclick="app.deleteBankIncomingDeposit(${idx})"><i class="fa-solid fa-trash-can"></i> حذف</button>
          </div>
        </td>
      </tr>
    `).join('');
  }

  async deleteBankIncomingDeposit(idx) {
    const item = (this._bankMonitorFiltered || [])[idx];
    if (!item) return;
    const key = String(item.uniqueKey || item.k || item.id || '').trim();
    if (!key) return window.showToast('معرّف الإيداع غير متوفر', 'error');
    const ok = await window.showAppConfirm(
      `هل تريد حذف إيداع ${item.bankName || item.bank} بمبلغ ${Number(item.amount || 0).toLocaleString()} ر.ي (مرجع: ${item.referenceNumber || '-'}) نهائياً؟`,
      'حذف الإيداع التلقائي',
      'danger'
    );
    if (!ok) return;
    try {
      const sessionToken = this.auth?.getSessionToken?.() || '';
      const res = await fetch('/api/bank-deposit-webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-session': sessionToken,
        },
        body: JSON.stringify({
          action: 'delete_incoming_deposit',
          uniqueKey: key,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'تعذر حذف الإيداع');
      window.showToast('تم حذف الإيداع التلقائي بنجاح.', 'success');
      await this.loadBankMonitorData();
    } catch (e) {
      window.showToast(e.message || 'فشل حذف الإيداع', 'error');
    }
  }

  openBankMonitorDetail(idx) {
    const item = (this._bankMonitorFiltered || [])[idx];
    if (!item) return;
    const old = document.getElementById('bdDetailModal');
    if (old) old.remove();
    const esc = (s) => String(s || '').replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
    const modal = document.createElement('div');
    modal.id = 'bdDetailModal';
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(15,23,42,0.55); z-index:9999; display:flex; align-items:center; justify-content:center; padding:16px;';
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
    modal.innerHTML = `
      <div style="background:#fff; border-radius:20px; max-width:540px; width:100%; padding:20px; box-shadow:0 20px 50px rgba(0,0,0,0.25); direction:rtl;">
        <h3 style="margin-top:0; font-size:16px; font-weight:800;">تفاصيل العملية الواردة</h3>
        <div style="font-size:13px; color:var(--text-muted); margin-bottom:10px;">
          ${esc(item.bankName || '')} — ${Number(item.amount || 0).toLocaleString('en-US')} ر.ي ${item.matchedUserName ? `— تم الاعتماد للعميل: ${esc(item.matchedUserName)}` : ''}
        </div>
        <pre style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:12px; white-space:pre-wrap; word-break:break-word; font-family:inherit; font-size:13px; line-height:1.7;">${esc(item.rawText || item.notes || 'لا يوجد نص خام')}</pre>
        <div style="text-align:left; margin-top:12px;">
          <button type="button" class="btn-primary" onclick="document.getElementById('bdDetailModal').remove()">إغلاق</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  }

  async renderAdvancedCommissionsView() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;

    if (!this._advCommTab) this._advCommTab = 'rates';
    const activeTab = this._advCommTab;

    pageContent.innerHTML = `
      <div class="page-header" style="flex-wrap:wrap; gap:16px;">
        <div class="page-title-box">
          <h1 style="display:flex; align-items:center; gap:10px;">
            <i class="fa-solid fa-percent" style="color:var(--primary);"></i> نظام العمولات المتقدم
          </h1>
          <span style="font-size:12px; color:var(--text-muted);">إدارة نسب الخدمات في قاعدة البيانات، إرسال الإشعارات اليومية (6 صباحاً)، واعتماد العمولات الشهرية للعملاء.</span>
        </div>
        <div class="page-actions-group" style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
          <button class="btn-primary" onclick="app.navigateTo('rates-and-update')" style="background:#0F4CAF; border-color:#0F4CAF; padding:10px 20px; font-weight:700; border-radius:8px; box-shadow:0 4px 14px rgba(15,76,175,0.28); font-size:13px;">
            <i class="fa-solid fa-sliders" style="margin-left:6px;"></i> تعديل من النسب والتحديث
          </button>
        </div>
      </div>

      <div class="rates-tabs-nav">
        <button class="rates-tab-btn ${activeTab === 'rates' ? 'active' : ''}" onclick="app.switchAdvCommTab('rates')">
          <i class="fa-solid fa-sliders"></i> نسب الخدمات
        </button>
        <button class="rates-tab-btn ${activeTab === 'agents' ? 'active' : ''}" onclick="app.switchAdvCommTab('agents')">
          <i class="fa-solid fa-users-gear" style="color:#0284c7;"></i> العملاء وتفعيل الوكلاء
        </button>
        <button class="rates-tab-btn ${activeTab === 'monthly' ? 'active' : ''}" onclick="app.switchAdvCommTab('monthly')">
          <i class="fa-solid fa-calendar-check" style="color:#10b981;"></i> اعتماد الشهرية للعملاء
        </button>
      </div>

      <!-- تبويب 1: نسب الخدمات -->
      <div id="advTab_rates" style="display:${activeTab === 'rates' ? 'block' : 'none'};">
        <div class="finance-card" style="padding:20px; border-top:3px solid var(--primary);">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:16px;">
            <div>
              <h3 style="margin:0; font-size:15px; font-weight:800;">جدول نسب العمولات (مزامنة تلقائية)</h3>
              <p style="margin:4px 0 0; font-size:12px; color:var(--text-muted);">تُحسب هذه النسب وتُحدَّث تلقائياً من صفحة «تعديل النسب والتحديث» (النسبة العامة − نسبة المزود) ولا تحتاج لإدخال يدوي.</p>
            </div>
            <span class="badge" style="background:#ecfdf5; color:#047857; padding:6px 12px; border-radius:999px; font-weight:700; font-size:12px;">
              <i class="fa-solid fa-wand-magic-sparkles" style="margin-left:4px;"></i> تلقائي من النسب والتحديث
            </span>
          </div>
          <div style="overflow-x:auto;">
            <table style="width:100%; border-collapse:collapse;">
              <thead>
                <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;">
                  <th style="padding:12px; text-align:right; font-size:13px; color:#334155; width:44%;">اسم الخدمة</th>
                  <th style="padding:12px; text-align:center; font-size:13px; color:#334155; width:20%;">نسبة العمولة</th>
                  <th style="padding:12px; text-align:center; font-size:13px; color:#334155; width:22%;">الربح من كل 1000 ر.ي</th>
                  <th style="padding:12px; text-align:center; font-size:13px; color:#334155; width:14%;">المصدر</th>
                </tr>
              </thead>
              <tbody id="advCommRatesBody">
                <tr><td colspan="4" style="text-align:center; padding:24px; color:var(--text-muted);">جاري تحميل النسب...</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- تبويب 2: العملاء وتفعيل صلاحية الوكيل + عرض اليومية والشهرية -->
      <div id="advTab_agents" style="display:${activeTab === 'agents' ? 'block' : 'none'};">
        <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap:14px; margin-bottom:18px;">
          <div class="finance-card" style="padding:16px; border-top:3px solid #0284c7;">
            <div style="font-size:12px; color:var(--text-muted); font-weight:700;">العملاء المفعلين (وكلاء)</div>
            <div id="advAgentsEnabledCount" style="font-size:22px; font-weight:900; color:#0284c7; margin-top:4px;">0</div>
          </div>
          <div class="finance-card" style="padding:16px; border-top:3px solid #10b981;">
            <div style="font-size:12px; color:var(--text-muted); font-weight:700;">إجمالي تحصيل العملاء المفعلين</div>
            <div id="advAgentsTotalCol" style="font-size:22px; font-weight:900; color:#0f172a; margin-top:4px;">0 ر.ي</div>
          </div>
          <div class="finance-card" style="padding:16px; border-top:3px solid #0F4CAF;">
            <div style="font-size:12px; color:var(--text-muted); font-weight:700;">إجمالي عمولة العملاء المفعلين</div>
            <div id="advAgentsTotalCom" style="font-size:22px; font-weight:900; color:#0F4CAF; margin-top:4px;">0 ر.ي</div>
          </div>
        </div>

        <div class="finance-card" style="padding:20px; border-top:3px solid #0284c7; margin-bottom:18px;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
            <div>
              <h3 style="margin:0; font-size:15.5px; font-weight:800;">الوكلاء المفعلون في نظام العمولات المتقدم</h3>
              <p style="margin:4px 0 0; font-size:12px; color:var(--text-muted);">يتم عرض العملاء المفعلين فقط لسرعة الأداء؛ اضغط "إضافة / تفعيل عميل" للبحث وتفعيل عميل جديد.</p>
            </div>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button class="btn-secondary" onclick="app.toggleAddAgentSearchPanel()" style="padding:8px 14px; border-radius:8px; font-weight:700;">
                <i class="fa-solid fa-user-plus" style="margin-left:5px; color:#10b981;"></i> إضافة / تفعيل عميل
              </button>
              <button class="btn-primary" onclick="app.loadAdvAgentsOverview(true)" style="padding:8px 14px; border-radius:8px; font-weight:700;">
                <i class="fa-solid fa-rotate"></i> تحديث
              </button>
            </div>
          </div>

          <!-- لوحة البحث وإضافة عميل جديد -->
          <div id="advAddAgentSearchBox" style="display:none; background:#f8fafc; border:1px solid #cbd5e1; border-radius:12px; padding:14px; margin-bottom:16px;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px; flex-wrap:wrap;">
              <input type="text" id="advAgentSearchInput" class="form-control" placeholder="ابحث باسم العميل أو رقم الجوال لتفعيله..." oninput="app.filterAllCustomersForAgentActivation(this.value)" style="max-width:380px;" />
              <button type="button" onclick="document.getElementById('advAddAgentSearchBox').style.display='none'" style="background:#e2e8f0; border:none; border-radius:8px; padding:7px 14px; font-weight:700; cursor:pointer;">إغلاق</button>
            </div>
            <div id="advAddAgentSearchResults" style="max-height:240px; overflow-y:auto;"></div>
          </div>
          <div style="overflow-x:auto;">
            <table style="width:100%; border-collapse:collapse;">
              <thead>
                <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;">
                  <th style="padding:11px; text-align:right; font-size:13px;">العميل</th>
                  <th style="padding:11px; text-align:center; font-size:13px;">صلاحية الوكيل</th>
                  <th style="padding:11px; text-align:center; font-size:13px;">إجمالي التحصيل</th>
                  <th style="padding:11px; text-align:center; font-size:13px;">إجمالي العمولة</th>
                  <th style="padding:11px; text-align:center; font-size:13px;">التفاصيل</th>
                </tr>
              </thead>
              <tbody id="advAgentsTableBody">
                <tr><td colspan="5" style="text-align:center; padding:22px; color:var(--text-muted);">اضغط على "تحديث البيانات" أو انتظر التحميل...</td></tr>
              </tbody>
            </table>
          </div>
        </div>

        <div id="advCustomerDetailPanel" style="display:none;"></div>
      </div>

      <!-- تبويب 3: اعتماد الشهرية -->
      <div id="advTab_monthly" style="display:${activeTab === 'monthly' ? 'block' : 'none'};">
        <div class="finance-card" style="padding:22px; border-top:3px solid #10b981;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:16px;">
            <div>
              <h3 style="margin:0; font-size:15.5px; font-weight:800;">اعتماد العمولات الشهرية للعملاء المفعلين</h3>
              <p style="margin:4px 0 0; color:var(--text-muted); font-size:12.5px;">تظهر مباشرة عمولات الشهر الحالي للوكلاء المفعلين للموافقة وإضافتها للرصيد</p>
            </div>
            <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
              ${this.renderCustomMonthSelector('advMonthlyTargetInput', new Date().toISOString().slice(0, 7), 'app.loadMonthlyCommissionsTable')}
              <button class="btn-primary" onclick="app.loadMonthlyCommissionsTable()" style="padding:10px 18px; border-radius:8px; font-weight:700;">
                <i class="fa-solid fa-rotate" style="margin-left:6px;"></i> تحديث الشهر
              </button>
            </div>
          </div>
          <div style="overflow-x:auto;">
            <table style="width:100%; border-collapse:collapse;">
              <thead>
                <tr style="background:#f8fafc; border-bottom:2px solid #e2e8f0;">
                  <th style="padding:12px; text-align:center; font-size:13px; width:26%;">العميل</th>
                  <th style="padding:12px; text-align:center; font-size:13px; width:18%;">إجمالي التحصيل</th>
                  <th style="padding:12px; text-align:center; font-size:13px; width:18%;">العمولة المستحقة</th>
                  <th style="padding:12px; text-align:center; font-size:13px; width:18%;">الحالة</th>
                  <th style="padding:12px; text-align:center; font-size:13px; width:20%;">إجراء</th>
                </tr>
              </thead>
              <tbody id="advMonthlyCustomersBody">
                <tr><td colspan="5" style="text-align:center; padding:24px; color:var(--text-muted);">جاري تحميل عمولات الشهر...</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

    const now = new Date();
    const mInp = document.getElementById('advMonthlyTargetInput');
    if (mInp) mInp.value = now.toISOString().slice(0, 7);

    this._advRatesCache = await this.firebase.fetchAdvancedCommissionsConfig();
    this._renderAdvancedCommissionRows();
    if (activeTab === 'agents') this.loadAdvAgentsOverview();
    if (activeTab === 'monthly') this.loadMonthlyCommissionsTable();
  }

  switchAdvCommTab(tab) {
    this._advCommTab = tab;
    ['rates', 'agents', 'monthly'].forEach(t => {
      const el = document.getElementById(`advTab_${t}`);
      if (el) el.style.display = t === tab ? 'block' : 'none';
    });
    document.querySelectorAll('.rates-tabs-nav .rates-tab-btn').forEach((btn, idx) => {
      const names = ['rates', 'agents', 'monthly'];
      btn.classList.toggle('active', names[idx] === tab);
    });
    if (tab === 'agents') {
      this.loadAdvAgentsOverview();
    } else if (tab === 'monthly') {
      this.loadMonthlyCommissionsTable();
    }
  }

  toggleAddAgentSearchPanel() {
    const box = document.getElementById('advAddAgentSearchBox');
    if (!box) return;
    const next = box.style.display === 'none';
    box.style.display = next ? 'block' : 'none';
    if (next) {
      const inp = document.getElementById('advAgentSearchInput');
      if (inp) inp.value = '';
      this.filterAllCustomersForAgentActivation('');
    }
  }

  filterAllCustomersForAgentActivation(query) {
    const container = document.getElementById('advAddAgentSearchResults');
    if (!container) return;
    const q = String(query || '').trim().toLowerCase();
    const customers = this.engine.getState().customers || [];
    const matches = customers.filter(c => {
      const name = String(c.name || c.fullName || '').toLowerCase();
      const phone = String(c.phone || '').toLowerCase();
      return !q || name.includes(q) || phone.includes(q);
    }).slice(0, 25);

    if (matches.length === 0) {
      container.innerHTML = '<div style="text-align:center; padding:12px; color:#64748b;">لا توجد نتائج مطابقة</div>';
      return;
    }

    container.innerHTML = matches.map(c => {
      const uid = c.uid || c.id;
      const enabled = Boolean(c.agentEnabled || c.isAgent);
      return `
        <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 10px; background:#fff; border:1px solid #e2e8f0; border-radius:8px; margin-bottom:6px;">
          <div>
            <strong>${c.name || c.fullName || 'عميل'}</strong>
            <span style="color:#64748b; font-size:12px; margin-right:8px;">${c.phone || ''}</span>
          </div>
          <button type="button" onclick="app.toggleAgentPermission('${uid}', ${!enabled})" style="background:${enabled ? '#fef2f2' : '#10b981'}; color:${enabled ? '#dc2626' : '#fff'}; border:none; border-radius:8px; padding:6px 12px; font-size:12px; font-weight:700; cursor:pointer;">
            ${enabled ? 'إلغاء التفعيل' : 'تفعيل كوكيل'}
          </button>
        </div>
      `;
    }).join('');
  }

  async loadAdvAgentsOverview(forceRefresh = false) {
    const tbody = document.getElementById('advAgentsTableBody');
    if (!tbody) return;

    if (forceRefresh) {
      const freshCustomers = await this.firebase.fetchCustomers(true);
      if (Array.isArray(freshCustomers)) {
        const st = this.engine.getState();
        st.customers = freshCustomers;
        this.engine.saveState(st);
      }
    }

    const rates = this._advRatesCache || await this.firebase.fetchAdvancedCommissionsConfig();
    const customers = (this.engine.getState().customers || []).filter(c => Boolean(c.agentEnabled || c.isAgent));
    this._advAgentDetailsMap = {};

    if (customers.length === 0) {
      const cEl = document.getElementById('advAgentsEnabledCount');
      const colEl = document.getElementById('advAgentsTotalCol');
      const comEl = document.getElementById('advAgentsTotalCom');
      if (cEl) cEl.textContent = '0';
      if (colEl) colEl.textContent = '0 ر.ي';
      if (comEl) comEl.textContent = '0 ر.ي';
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:22px; color:#64748b;">لا يوجد عملاء مفعلين حالياً. اضغط على "إضافة / تفعيل عميل" لتفعيل أول وكيل.</td></tr>';
      return;
    }

    tbody.innerHTML = `
      <tr>
        <td colspan="5" style="text-align:center; padding:36px 20px;">
          <i class="fa-solid fa-spinner fa-spin" style="font-size:32px; color:var(--primary);"></i>
          <p style="margin-top:12px; color:var(--text-muted); font-size:13.5px; font-weight:700;">جاري تحميل بيانات الوكلاء المفعلين...</p>
        </td>
      </tr>
    `;

    const results = await Promise.all(customers.map(async c => {
      const uid = c.uid || c.id;
      if (!uid) return null;
      const details = await this.firebase.fetchCustomerFullCommissionDetails(uid, rates);
      return { c, uid, details };
    }));

    let enabledCount = 0;
    let enabledColSum = 0;
    let enabledComSum = 0;
    const rowsHtml = [];

    for (const item of results) {
      if (!item) continue;
      const { c, uid, details } = item;
      this._advAgentDetailsMap[uid] = { customer: c, details };

      enabledCount++;
      enabledColSum += details.totalDailyCollection;
      enabledComSum += details.totalDailyCommission;

      rowsHtml.push(`
        <tr style="border-bottom:1px solid #f1f5f9;">
          <td style="padding:10px;"><strong>${c.name || c.fullName || 'عميل'}</strong><br/><small style="color:#64748b;">${c.phone || ''}</small></td>
          <td style="padding:10px; text-align:center;">
            <span style="background:#dcfce7; color:#15803d; padding:4px 10px; border-radius:20px; font-size:12px; font-weight:800;">مفعل</span>
            <button type="button" onclick="app.toggleAgentPermission('${uid}', false)" style="margin-right:8px; background:#fef2f2; color:#dc2626; border:1px solid #fecaca; border-radius:8px; padding:5px 10px; font-size:11.5px; font-weight:700; cursor:pointer;">
              إلغاء التفعيل
            </button>
          </td>
          <td style="padding:10px; text-align:center; font-weight:700;">${details.totalDailyCollection.toLocaleString()}</td>
          <td style="padding:10px; text-align:center; font-weight:800; color:#0F4CAF;">${details.totalDailyCommission.toLocaleString()}</td>
          <td style="padding:10px; text-align:center;">
            <button type="button" class="btn-primary" style="padding:6px 10px; font-size:12px; border-radius:8px; margin-left:4px;" onclick="app.openAdvCustomerDetails('${uid}')">
              <i class="fa-solid fa-eye"></i> اليومية والشهرية
            </button>
            <button type="button" class="btn-secondary" style="padding:6px 10px; font-size:12px; border-radius:8px; background:#eff6ff; color:#1d4ed8; border:1px solid #bfdbfe;" onclick="app.openAgentPermissionsModal('${uid}')">
              <i class="fa-solid fa-user-shield"></i> صلاحيات الوكيل
            </button>
          </td>
        </tr>
      `);
    }

    const cEl = document.getElementById('advAgentsEnabledCount');
    const colEl = document.getElementById('advAgentsTotalCol');
    const comEl = document.getElementById('advAgentsTotalCom');
    if (cEl) cEl.textContent = String(enabledCount);
    if (colEl) colEl.textContent = `${Math.round(enabledColSum * 10000) / 10000} ر.ي`;
    if (comEl) comEl.textContent = `${Math.round(enabledComSum * 10000) / 10000} ر.ي`;

    tbody.innerHTML = rowsHtml.join('');
  }

  openAgentPermissionsModal(uid) {
    const cust = (this.engine.getState().customers || []).find(c => String(c.uid || c.id) === String(uid));
    if (!cust) return;
    const p = cust.agentPermissions && typeof cust.agentPermissions === 'object' ? cust.agentPermissions : {};
    const permItems = [
      { key: 'canViewLoginName', label: 'عرض اسم الدخول' },
      { key: 'canFundCustomer', label: 'تغذية حساب العميل' },
      { key: 'canViewCustomerReport', label: 'تقرير حساب العميل (كشف الحساب)' },
      { key: 'canResetCustomerPassword', label: 'طلب كلمة سر جديدة للعميل' },
      { key: 'canManageCustomerDevices', label: 'تأكيد الأجهزة وحذفها' },
      { key: 'canToggleCustomerStatus', label: 'إلغاء تفعيل / تشغيل حساب العميل' },
      { key: 'canCreateCustomer', label: 'إنشاء حساب عميل جديد (+)' }
    ];

    const oldModal = document.getElementById('agentPermissionsModal');
    if (oldModal) oldModal.remove();

    const modal = document.createElement('div');
    modal.id = 'agentPermissionsModal';
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(15,23,42,0.55); z-index:9999; display:flex; align-items:center; justify-content:center; padding:16px;';
    modal.innerHTML = `
      <div style="background:#fff; width:100%; max-width:440px; border-radius:16px; padding:22px; box-shadow:0 20px 50px rgba(0,0,0,0.25); direction:rtl;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
          <h3 style="margin:0; font-size:16px; font-weight:800; color:#0f172a;">
            <i class="fa-solid fa-user-shield" style="color:#0F4CAF;"></i> صلاحيات الوكيل: ${cust.name || cust.fullName || ''}
          </h3>
          <button type="button" onclick="document.getElementById('agentPermissionsModal').remove()" style="border:none; background:#f1f5f9; width:30px; height:30px; border-radius:8px; cursor:pointer; font-weight:800;">✕</button>
        </div>
        <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:18px;">
          ${permItems.map(item => {
            const checked = p[item.key] !== false ? 'checked' : '';
            return `
              <label style="display:flex; align-items:center; justify-content:space-between; padding:10px 12px; border:1px solid #e2e8f0; border-radius:10px; cursor:pointer; background:#f8fafc;">
                <span style="font-size:13.5px; font-weight:700; color:#1e293b;">${item.label}</span>
                <input type="checkbox" data-agent-perm="${item.key}" ${checked} style="width:18px; height:18px; accent-color:#0F4CAF; cursor:pointer;" />
              </label>
            `;
          }).join('')}
        </div>
        <div style="display:flex; gap:10px; justify-content:flex-end;">
          <button type="button" class="btn-secondary" onclick="document.getElementById('agentPermissionsModal').remove()" style="padding:9px 16px; border-radius:10px;">إلغاء</button>
          <button type="button" class="btn-primary" id="saveAgentPermsBtn" onclick="app.saveAgentPermissionsFromModal('${uid}')" style="background:#0F4CAF; border-color:#0F4CAF; padding:9px 20px; border-radius:10px; font-weight:700;">حفظ الصلاحيات</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
  }

  async saveAgentPermissionsFromModal(uid) {
    const modal = document.getElementById('agentPermissionsModal');
    if (!modal) return;
    const btn = document.getElementById('saveAgentPermsBtn');
    if (btn) btn.disabled = true;

    const perms = {};
    modal.querySelectorAll('input[data-agent-perm]').forEach(cb => {
      perms[cb.getAttribute('data-agent-perm')] = cb.checked;
    });

    try {
      await this.firebase.saveAgentPermissions(uid, perms);
      modal.remove();
      window.showToast('تم حفظ صلاحيات الوكيل بنجاح', 'success');
    } catch (e) {
      window.showToast(e.message || 'تعذر حفظ الصلاحيات', 'error');
      if (btn) btn.disabled = false;
    }
  }

  async toggleAgentPermission(uid, nextEnabled) {
    try {
      await this.firebase.setCustomerAgentEnabled(uid, nextEnabled);
      window.showToast(nextEnabled ? 'تم تفعيل صلاحية الوكيل بنجاح' : 'تم إلغاء تفعيل صلاحية الوكيل', 'success');
      const searchBox = document.getElementById('advAddAgentSearchBox');
      if (searchBox && searchBox.style.display !== 'none') {
        const q = document.getElementById('advAgentSearchInput')?.value || '';
        this.filterAllCustomersForAgentActivation(q);
      }
      await this.loadAdvAgentsOverview();
    } catch (e) {
      window.showToast(e.message || 'تعذر تحديث الصلاحية', 'error');
    }
  }

  openAdvCustomerDetails(uid) {
    const entry = this._advAgentDetailsMap?.[uid];
    const panel = document.getElementById('advCustomerDetailPanel');
    if (!entry || !panel) return;
    const { customer, details } = entry;
    this._selectedAdvDetailUid = uid;
    if (!this._selectedAdvDetailMode) this._selectedAdvDetailMode = 'daily';

    const dailyRows = details.dailyGroups.map((g, idx) => `
      <tr style="border-bottom:1px solid #e2e8f0;">
        <td style="padding:9px; text-align:center; font-weight:700;">${g.dayKey}</td>
        <td style="padding:9px; text-align:center;">${g.totalCollection.toLocaleString()}</td>
        <td style="padding:9px; text-align:center; font-weight:800;">${g.totalCommission.toLocaleString()}</td>
        <td style="padding:9px; text-align:center;">
          <button type="button" onclick="app.toggleAdvSubRow('daySub_${idx}')" style="background:none; border:none; color:#0284c7; font-weight:800; cursor:pointer;">تفاصيل</button>
        </td>
      </tr>
      <tr id="daySub_${idx}" style="display:none;">
        <td colspan="4" style="padding:6px 10px; background:#f8fafc;">
          <table style="width:100%; border:1.5px solid #0284c7; border-collapse:collapse;">
            <thead>
              <tr style="background:#fef9c3;">
                <th style="padding:7px; text-align:center; font-size:12px;">الخدمة</th>
                <th style="padding:7px; text-align:center; font-size:12px;">النسبة</th>
                <th style="padding:7px; text-align:center; font-size:12px;">التحصيل</th>
                <th style="padding:7px; text-align:center; font-size:12px;">العمولة</th>
                <th style="padding:7px; text-align:center; font-size:12px;">حذف</th>
              </tr>
            </thead>
            <tbody>
              ${g.services.map(s => `
                <tr style="background:#fff; border-top:1px solid #cbd5e1;">
                  <td style="padding:7px; text-align:center;">${s.service}</td>
                  <td style="padding:7px; text-align:center;">${s.rate}</td>
                  <td style="padding:7px; text-align:center;">${s.collection}</td>
                  <td style="padding:7px; text-align:center; font-weight:800;">${s.commission}</td>
                  <td style="padding:7px; text-align:center;">
                    <button type="button" onclick="app.deleteAdvCommissionService('${uid}', 'daily', '${g.dayKey}', '${encodeURIComponent(s.service)}', ${Number(s.rate || 0)})" style="background:rgba(239,68,68,0.08); color:#dc2626; border:1px solid rgba(239,68,68,0.35); border-radius:6px; padding:3px 8px; font-size:11px; cursor:pointer;" title="حذف هذه الخدمة">
                      <i class="fa-solid fa-trash-can"></i>
                    </button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </td>
      </tr>
    `).join('');

    const monthlyTotalCol = details.approvedMonthly.reduce((s, m) => s + Number(m.totalCollection || 0), 0);
    const monthlyTotalCom = details.approvedMonthly.reduce((s, m) => s + Number(m.totalCommission || 0), 0);

    const monthlyRows = details.approvedMonthly.map((m, idx) => `
      <tr style="border-bottom:1px solid #e2e8f0;">
        <td style="padding:9px; text-align:center; font-weight:700;">${m.month || ''}</td>
        <td style="padding:9px; text-align:center;">${Number(m.totalCollection || 0).toLocaleString()}</td>
        <td style="padding:9px; text-align:center; font-weight:800;">${Number(m.totalCommission || 0).toLocaleString()}</td>
        <td style="padding:9px; text-align:center;">
          <button type="button" onclick="app.toggleAdvSubRow('monthSub_${idx}')" style="background:none; border:none; color:#0284c7; font-weight:800; cursor:pointer;">تفاصيل</button>
        </td>
      </tr>
      <tr id="monthSub_${idx}" style="display:none;">
        <td colspan="4" style="padding:6px 10px; background:#f8fafc;">
          <table style="width:100%; border:1.5px solid #0284c7; border-collapse:collapse;">
            <thead>
              <tr style="background:#fef9c3;">
                <th style="padding:7px; text-align:center; font-size:12px;">الخدمة</th>
                <th style="padding:7px; text-align:center; font-size:12px;">النسبة</th>
                <th style="padding:7px; text-align:center; font-size:12px;">التحصيل</th>
                <th style="padding:7px; text-align:center; font-size:12px;">العمولة</th>
                <th style="padding:7px; text-align:center; font-size:12px;">حذف</th>
              </tr>
            </thead>
            <tbody>
              ${(m.services || []).map(s => `
                <tr style="background:#fff; border-top:1px solid #cbd5e1;">
                  <td style="padding:7px; text-align:center;">${s.service}</td>
                  <td style="padding:7px; text-align:center;">${s.rate}</td>
                  <td style="padding:7px; text-align:center;">${s.collection}</td>
                  <td style="padding:7px; text-align:center; font-weight:800;">${s.commission}</td>
                  <td style="padding:7px; text-align:center;">
                    <button type="button" onclick="app.deleteAdvCommissionService('${uid}', 'monthly', '${m.month || ''}', '${encodeURIComponent(s.service)}', ${Number(s.rate || 0)})" style="background:rgba(239,68,68,0.08); color:#dc2626; border:1px solid rgba(239,68,68,0.35); border-radius:6px; padding:3px 8px; font-size:11px; cursor:pointer;" title="حذف هذه الخدمة">
                      <i class="fa-solid fa-trash-can"></i>
                    </button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </td>
      </tr>
    `).join('');

    panel.style.display = 'block';
    panel.innerHTML = `
      <div class="finance-card" style="padding:20px; border-top:3px solid #0F4CAF;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
          <h3 style="margin:0; font-size:16px; font-weight:900;">
            <i class="fa-solid fa-user-check" style="color:#0F4CAF;"></i> عمولات العميل: ${customer.name || customer.fullName || 'عميل'}
          </h3>
          <div style="display:flex; gap:8px;">
            <button type="button" class="rates-tab-btn ${this._selectedAdvDetailMode === 'daily' ? 'active' : ''}" onclick="app._selectedAdvDetailMode='daily'; app.openAdvCustomerDetails('${uid}')">اليومية</button>
            <button type="button" class="rates-tab-btn ${this._selectedAdvDetailMode === 'monthly' ? 'active' : ''}" onclick="app._selectedAdvDetailMode='monthly'; app.openAdvCustomerDetails('${uid}')">الشهرية</button>
            <button type="button" onclick="document.getElementById('advCustomerDetailPanel').style.display='none'" style="background:#f1f5f9; border:none; border-radius:8px; padding:6px 12px; cursor:pointer; font-weight:700;">إغلاق</button>
          </div>
        </div>

        ${this._selectedAdvDetailMode === 'daily' ? `
          <table style="width:100%; border-collapse:collapse; border:1px solid #cbd5e1;">
            <thead>
              <tr style="background:#e8eef5;">
                <th style="padding:10px; text-align:center;">اليوم</th>
                <th style="padding:10px; text-align:center;">التحصيل</th>
                <th style="padding:10px; text-align:center;">العمولة</th>
                <th style="padding:10px; text-align:center;">تفاصيل</th>
              </tr>
            </thead>
            <tbody>${dailyRows || '<tr><td colspan="4" style="text-align:center; padding:18px;">لا توجد عمولات يومية</td></tr>'}</tbody>
          </table>
          <div style="background:#fde047; border-radius:12px; padding:10px 16px; margin-top:10px; display:flex; justify-content:space-around; font-weight:900; color:#0f172a;">
            <span>اجمالي التحصيل: ${details.totalDailyCollection.toLocaleString()}</span>
            <span>اجمالي العمولة: ${details.totalDailyCommission.toLocaleString()}</span>
          </div>
        ` : `
          <table style="width:100%; border-collapse:collapse; border:1px solid #cbd5e1;">
            <thead>
              <tr style="background:#e8eef5;">
                <th style="padding:10px; text-align:center;">الشهر</th>
                <th style="padding:10px; text-align:center;">التحصيل</th>
                <th style="padding:10px; text-align:center;">العمولة</th>
                <th style="padding:10px; text-align:center;">تفاصيل</th>
              </tr>
            </thead>
            <tbody>${monthlyRows || '<tr><td colspan="4" style="text-align:center; padding:18px;">لا توجد عمولات شهرية معتمدة</td></tr>'}</tbody>
          </table>
          <div style="background:#fde047; border-radius:12px; padding:10px 16px; margin-top:10px; display:flex; justify-content:space-around; font-weight:900; color:#0f172a;">
            <span>اجمالي التحصيل: ${monthlyTotalCol.toLocaleString()}</span>
            <span>اجمالي العمولة: ${monthlyTotalCom.toLocaleString()}</span>
          </div>
        `}
      </div>
    `;
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  toggleAdvSubRow(rowId) {
    const el = document.getElementById(rowId);
    if (el) el.style.display = el.style.display === 'none' ? 'table-row' : 'none';
  }

  async deleteAdvCommissionService(uid, mode, key, serviceEncoded, rate) {
    const service = decodeURIComponent(serviceEncoded || '');
    const ok = await window.showAppConfirm(`هل تريد حذف "${service}" من تفاصيل العمولة (${key})؟`, 'حذف تفاصيل العمولة', 'danger');
    if (!ok) return;
    try {
      await this.firebase.deleteCommissionServiceItem(uid, {
        mode,
        dayKey: mode === 'daily' ? key : '',
        month: mode === 'monthly' ? key : '',
        service,
        rate
      });
      const fresh = await this.firebase.fetchCustomerCommissionDetails(uid);
      if (this._advAgentDetailsMap?.[uid]) {
        this._advAgentDetailsMap[uid].details = fresh;
      }
      this._selectedAdvDetailMode = mode;
      this.openAdvCustomerDetails(uid);
      window.showToast(`تم حذف "${service}" بنجاح.`, 'success');
    } catch (e) {
      window.showToast(e.message || 'تعذر حذف الخدمة', 'error');
    }
  }

  _formatAdvRatePreviewHtml(rawVal) {
    const num = Number(rawVal || 0);
    if (!Number.isFinite(num) || num <= 0) {
      return '<span style="color:#64748b; font-size:12px; font-weight:700;">0% (0 ر.ي)</span>';
    }
    const pct = Math.round(num * 10000) / 100;
    const per1000 = Math.round(num * 1000 * 100) / 100;
    return `<span style="display:inline-block; background:#EFF6FF; color:#0F4CAF; border:1px solid #BFDBFE; padding:5px 10px; border-radius:8px; font-size:12.5px; font-weight:800;">${pct}% ← ${per1000} ر.ي</span>`;
  }

  updateAdvRatePreview(idx, val) {
    const el = document.getElementById(`advRatePreview_${idx}`);
    if (el) el.innerHTML = this._formatAdvRatePreviewHtml(val);
  }

  _renderAdvancedCommissionRows() {
    const tbody = document.getElementById('advCommRatesBody');
    if (!tbody) return;
    const rates = (this._advRatesCache || []).filter(r => {
      const n = String(r?.service || '').trim();
      return n && n !== 'الألعاب' && n !== 'العاب';
    });
    if (rates.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" style="text-align:center; padding:20px; color:var(--text-muted);">لا توجد نسب مسجلة بعد. أدخل نسبة المزود من صفحة «تعديل النسب والتحديث» واضغط حفظ.</td></tr>';
      return;
    }
    tbody.innerHTML = rates.map((r) => `
      <tr style="border-bottom:1px solid #f1f5f9;">
        <td style="padding:10px 12px; font-weight:700; color:#0f172a; font-size:13px;">
          ${String(r.service || '')}
        </td>
        <td style="padding:10px 12px; text-align:center;">
          <span class="badge" style="background:#f1f5f9; color:#0f172a; padding:5px 12px; border-radius:8px; font-weight:800; font-size:13px; direction:ltr; display:inline-block;">
            ${Number(r.rate || 0)}
          </span>
        </td>
        <td style="padding:10px 12px; text-align:center;">
          ${this._formatAdvRatePreviewHtml(r.rate)}
        </td>
        <td style="padding:10px 12px; text-align:center;">
          <span class="badge" style="background:#ecfdf5; color:#047857; padding:4px 10px; border-radius:999px; font-size:11px; font-weight:700;">تلقائي</span>
        </td>
      </tr>
    `).join('');
  }

  _syncAdvancedCommissionInputs() {
    const names = document.querySelectorAll('.adv-rate-name');
    const vals = document.querySelectorAll('.adv-rate-val');
    const prevCache = Array.isArray(this._advRatesCache) ? this._advRatesCache : [];
    const updated = [];
    for (let i = 0; i < names.length; i++) {
      updated.push({
        service: names[i].value.trim(),
        rate: Number(vals[i]?.value || 0),
        ...(Array.isArray(prevCache[i]?.history) ? { history: prevCache[i].history } : {})
      });
    }
    this._advRatesCache = updated;
    return updated;
  }

  addAdvancedCommissionRow() {
    this._syncAdvancedCommissionInputs();
    this._advRatesCache = [...(this._advRatesCache || []), { service: '', rate: 0.02 }];
    this._renderAdvancedCommissionRows();
  }

  removeAdvancedCommissionRow(idx) {
    this._syncAdvancedCommissionInputs();
    this._advRatesCache = (this._advRatesCache || []).filter((_, i) => i !== idx);
    this._renderAdvancedCommissionRows();
  }

  async saveAdvancedCommissionRates() {
    const btn = document.getElementById('saveAdvRatesBtn');
    const rates = this._syncAdvancedCommissionInputs();
    if (btn) btn.disabled = true;
    try {
      this._advRatesCache = await this.firebase.saveAdvancedCommissionsConfig(rates);
      this._renderAdvancedCommissionRows();
      window.showToast('تم حفظ نسب العمولات المتقدمة في قاعدة البيانات بنجاح!', 'success');
    } catch (e) {
      window.showToast(e.message || 'تعذر حفظ النسب', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async sendDailyCommissionPushFromPanel() {
    const dateStr = document.getElementById('advDailyPushDate')?.value;
    if (!dateStr) return window.showToast('يرجى تحديد التاريخ', 'warning');
    const btn = document.getElementById('sendDailyComPushBtn');
    if (btn) btn.disabled = true;
    try {
      const rates = this._advRatesCache || await this.firebase.fetchAdvancedCommissionsConfig();
      const count = await this.firebase.sendDailyCommissionNotificationsForDate(dateStr, rates);
      window.showToast(`تم إرسال إشعارات العمولة اليومية لـ ${count} عميل بنجاح!`, 'success');
    } catch (e) {
      window.showToast(e.message || 'فشل إرسال الإشعارات', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async loadMonthlyCommissionsTable() {
    const monthYm = document.getElementById('advMonthlyTargetInput')?.value;
    const tbody = document.getElementById('advMonthlyCustomersBody');
    if (!monthYm || !tbody) return;

    const rates = this._advRatesCache || await this.firebase.fetchAdvancedCommissionsConfig();
    const customers = (this.engine.getState().customers || []).filter(c => Boolean(c.agentEnabled || c.isAgent));
    this._monthlyPreviewMap = {};

    if (customers.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; padding:22px; color:#64748b;">لا يوجد وكلاء مفعلين حالياً.</td></tr>';
      return;
    }

    tbody.innerHTML = `
      <tr>
        <td colspan="5" style="text-align:center; padding:36px 20px;">
          <i class="fa-solid fa-spinner fa-spin" style="font-size:32px; color:var(--primary);"></i>
          <p style="margin-top:12px; color:var(--text-muted); font-size:13.5px; font-weight:700;">جاري حساب عمولات الشهر...</p>
        </td>
      </tr>
    `;

    const results = await Promise.all(customers.map(async c => {
      const uid = c.uid || c.id;
      if (!uid) return null;
      const [summary, details] = await Promise.all([
        this.firebase.computeCustomerCommissionForFilter(uid, monthYm, rates, c.agentActivatedAt || ''),
        this.firebase.fetchCustomerFullCommissionDetails(uid, rates)
      ]);
      const isApproved = (details.approvedMonthly || []).some(
        m => String(m.month) === String(monthYm)
      );
      return { c, uid, summary, isApproved };
    }));

    const rowsHtml = [];
    for (const item of results) {
      if (!item) continue;
      const { c, uid, summary, isApproved } = item;
      if (summary.totalCollection <= 0 && summary.totalCommission <= 0 && !isApproved) continue;

      this._monthlyPreviewMap[uid] = { customer: c, summary, monthYm };
      rowsHtml.push(`
        <tr id="advMonthRow_${uid}" style="border-bottom:1px solid #f1f5f9;">
          <td style="padding:12px; text-align:center; vertical-align:middle;">
            <strong>${c.name || c.fullName || 'عميل'}</strong>
            <br/><small style="color:#64748b;">${c.phone || ''}</small>
          </td>
          <td style="padding:12px; text-align:center; vertical-align:middle; font-weight:700; color:#0f172a;">
            ${summary.totalCollection.toLocaleString()} ر.ي
          </td>
          <td style="padding:12px; text-align:center; vertical-align:middle; font-weight:800; color:#10b981;">
            ${summary.totalCommission.toLocaleString()} ر.ي
          </td>
          <td id="advMonthStatus_${uid}" style="padding:12px; text-align:center; vertical-align:middle;">
            ${isApproved
              ? '<span style="background:#dcfce7; color:#15803d; padding:4px 10px; border-radius:20px; font-size:12px; font-weight:800;">تم الاعتماد والإضافة للرصيد</span>'
              : '<span style="background:#fef3c7; color:#b45309; padding:4px 10px; border-radius:20px; font-size:12px; font-weight:800;">بانتظار الموافقة</span>'}
          </td>
          <td id="advMonthAction_${uid}" style="padding:12px; text-align:center; vertical-align:middle;">
            ${isApproved
              ? '<span style="color:#15803d; font-weight:800; font-size:12px;"><i class="fa-solid fa-circle-check"></i> معتمد</span>'
              : `<button type="button" class="btn-primary" style="padding:7px 14px; font-size:12px; border-radius:8px; font-weight:700;" onclick="app.approveMonthlyCommissionForCustomer('${uid}')"><i class="fa-solid fa-check"></i> موافقة وإضافة للرصيد</button>`}
          </td>
        </tr>
      `);
    }

    tbody.innerHTML = rowsHtml.length > 0
      ? rowsHtml.join('')
      : '<tr><td colspan="5" style="text-align:center; padding:22px; color:#64748b;">لا توجد مبيعات خاضعة للعمولة للوكلاء المفعلين في هذا الشهر.</td></tr>';
  }

  async approveMonthlyCommissionForCustomer(uid) {
    const item = this._monthlyPreviewMap?.[uid];
    if (!item) return;
    try {
      await this.firebase.approveCustomerMonthlyCommission(
        uid,
        item.monthYm,
        item.summary,
        item.customer?.fcmToken || ''
      );
      const statusCell = document.getElementById(`advMonthStatus_${uid}`);
      if (statusCell) {
        statusCell.innerHTML = '<span style="background:#dcfce7; color:#15803d; padding:4px 10px; border-radius:20px; font-size:12px; font-weight:800;">تم الاعتماد والإضافة للرصيد</span>';
      }
      const actionCell = document.getElementById(`advMonthAction_${uid}`);
      if (actionCell) {
        actionCell.innerHTML = '<span style="color:#15803d; font-weight:800; font-size:12px;"><i class="fa-solid fa-circle-check"></i> معتمد</span>';
      }
      window.showToast(`تمت الموافقة وإضافة ${item.summary.totalCommission} ر.ي لرصيد ${item.customer?.name || 'العميل'}`, 'success');
    } catch (e) {
      window.showToast(e.message || 'تعذر اعتماد العمولة', 'error');
    }
  }

  renderCustomMonthSelector(inputId, selectedYm, onChangeCallbackName) {
    const [yrStr, moStr] = String(selectedYm || '').split('-');
    const yr = parseInt(yrStr, 10) || new Date().getFullYear();
    const mo = parseInt(moStr, 10) || (new Date().getMonth() + 1);
    const months = [
      'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
      'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'
    ];
    const years = [2024, 2025, 2026, 2027, 2028, 2029, 2030];

    return `
      <div class="custom-month-picker" style="display:inline-flex; align-items:center; gap:6px; background:#fff; border:1px solid #cbd5e1; border-radius:12px; padding:4px 8px; box-shadow:0 2px 6px rgba(0,0,0,0.04);">
        <input type="hidden" id="${inputId}" value="${yr}-${String(mo).padStart(2, '0')}" />
        <button type="button" onclick="app._stepCustomMonth('${inputId}', -1, ${onChangeCallbackName})" title="الشهر السابق" style="width:30px; height:30px; border:none; background:#f1f5f9; color:#334155; border-radius:8px; cursor:pointer; display:flex; align-items:center; justify-content:center;">
          <i class="fa-solid fa-chevron-right" style="font-size:11px;"></i>
        </button>
        <select id="${inputId}_mo" onchange="app._onCustomMonthSelect('${inputId}', ${onChangeCallbackName})" style="border:none; background:transparent; font-weight:800; font-size:13px; color:#0f172a; padding:4px 6px; cursor:pointer; outline:none;">
          ${months.map((mName, idx) => {
            const val = idx + 1;
            return `<option value="${val}" ${val === mo ? 'selected' : ''}>${mName} (${String(val).padStart(2, '0')})</option>`;
          }).join('')}
        </select>
        <select id="${inputId}_yr" onchange="app._onCustomMonthSelect('${inputId}', ${onChangeCallbackName})" style="border:none; background:transparent; font-weight:800; font-size:13px; color:#0F4CAF; padding:4px 6px; cursor:pointer; outline:none; direction:ltr;">
          ${years.map(y => `<option value="${y}" ${y === yr ? 'selected' : ''}>${y}</option>`).join('')}
        </select>
        <button type="button" onclick="app._stepCustomMonth('${inputId}', 1, ${onChangeCallbackName})" title="الشهر التالي" style="width:30px; height:30px; border:none; background:#f1f5f9; color:#334155; border-radius:8px; cursor:pointer; display:flex; align-items:center; justify-content:center;">
          <i class="fa-solid fa-chevron-left" style="font-size:11px;"></i>
        </button>
      </div>
    `;
  }

  _onCustomMonthSelect(inputId, cb) {
    const mo = parseInt(document.getElementById(`${inputId}_mo`)?.value || '1', 10);
    const yr = parseInt(document.getElementById(`${inputId}_yr`)?.value || '2026', 10);
    const ym = `${yr}-${String(mo).padStart(2, '0')}`;
    const hidden = document.getElementById(inputId);
    if (hidden) hidden.value = ym;
    if (typeof cb === 'function') cb.call(this, ym);
  }

  _stepCustomMonth(inputId, delta, cb) {
    const hidden = document.getElementById(inputId);
    const [yrStr, moStr] = String(hidden?.value || '').split('-');
    let yr = parseInt(yrStr, 10) || new Date().getFullYear();
    let mo = (parseInt(moStr, 10) || 1) + delta;
    if (mo < 1) { mo = 12; yr -= 1; }
    if (mo > 12) { mo = 1; yr += 1; }
    const ym = `${yr}-${String(mo).padStart(2, '0')}`;
    if (hidden) hidden.value = ym;
    const moEl = document.getElementById(`${inputId}_mo`);
    const yrEl = document.getElementById(`${inputId}_yr`);
    if (moEl) moEl.value = String(mo);
    if (yrEl) yrEl.value = String(yr);
    if (typeof cb === 'function') cb.call(this, ym);
  }

  getDefaultSmsTemplates() {
    return {
      signup_otp: {
        enabled: true,
        label: 'رمز التحقق — إنشاء حساب جديد',
        varsHint: '{code}',
        text: 'رمز التحقق الخاص بك هو: {code}\nيرجى عدم مشاركة الرمز مع أي شخص'
      },
      forgot_otp: {
        enabled: true,
        label: 'رمز التحقق — نسيت كلمة السر',
        varsHint: '{code}',
        text: 'رمز التحقق الخاص بك هو: {code}\nيرجى عدم مشاركة الرمز مع أي شخص'
      },
      agent_enabled: {
        enabled: true,
        label: 'تفعيل خدمة الوكيل',
        varsHint: 'بدون متغيرات',
        text: 'تم تفعيل صلاحية الوكيل ونظام العمولات المتقدم لحسابك، يمكنك الآن متابعة النسب وعمولاتك اليومية والشهرية من التطبيق'
      },
      agent_disabled: {
        enabled: true,
        label: 'إلغاء خدمة الوكيل',
        varsHint: 'بدون متغيرات',
        text: 'تم إلغاء تفعيل صلاحية الوكيل ونظام العمولات المتقدم من حسابك، للمزيد من التفاصيل يرجى التواصل مع الإدارة'
      },
      telecom_payment: {
        enabled: true,
        label: 'تسديدات الاتصالات (عند التفعيل عبر الرسائل)',
        varsHint: '{amount} , {phone} , {balance}',
        text: 'ستار موبايل | تم تسديد مبلغ {amount} ريال بنجاح\nتـ : {phone} رصيدك الحالي: {balance} ريال.'
      },
      transfer_sender: {
        enabled: true,
        label: 'تحويل لمشترك — رسالة المُحوِّل',
        varsHint: '{amount} , {name} , {balance}',
        text: 'تم تحويل مبلغ {amount} ريال بنجاح إلى المشترك {name}\nرصيدك الحالي: {balance} ريال'
      },
      transfer_receiver: {
        enabled: true,
        label: 'تحويل لمشترك — رسالة المستلِم',
        varsHint: '{amount} , {name} , {balance}',
        text: 'تم إيداع مبلغ {amount} ريال في حسابكم من {name} بنجاح.\nرصيدكم الحالي: {balance} ريال.'
      },
      network_card: {
        enabled: true,
        label: 'شراء كرت شبكة (عند إدخال رقم هاتف)',
        varsHint: '{network} , {card} , {amount} , {balance}',
        text: 'تم شراء كرت {network} بنجاح، رقم الكرت: {card}، قيمة الكرت: {amount} ريال'
      },
      admin_credit: {
        enabled: true,
        label: 'إضافة رصيد من لوحة التحكم',
        varsHint: '{amount} , {balance}',
        text: 'ستار موبايل | تم إيداع مبلغ {amount} ريال يمني إلى حسابكم بواسطة الإدارة، رصيدكم الحالي: {balance} ريال.'
      },
      deposit_approved: {
        enabled: true,
        label: 'تغذية الحساب (إيداع مباشر أو موافقة الإدارة)',
        varsHint: '{amount} , {bank} , {balance}',
        text: 'تم إيداع مبلغ {amount} ريال يمني إلى حسابكم عبر {bank} بنجاح، رصيدكم الحالي: {balance} ريال.'
      }
    };
  }

  async renderSmsTemplatesView() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;
    pageContent.innerHTML = `
      <div class="page-header">
        <div>
          <h2 class="page-title"><i class="fa-solid fa-comment-sms" style="color:#0ea5e9;"></i> قوالب رسائل SMS</h2>
          <p class="page-subtitle">تحكم كامل بأشكال رسائل التطبيق المرسلة عبر جوال الإدارة (محفوظة في مستند واحد: app_config/sms_templates)</p>
        </div>
        <button class="btn-primary" onclick="app.saveSmsTemplatesFromUI()" style="padding:10px 20px; border-radius:10px; font-weight:800;">
          <i class="fa-solid fa-floppy-disk"></i> حفظ جميع القوالب
        </button>
      </div>
      <div id="smsTemplatesContainer" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(360px, 1fr)); gap:16px; margin-top:16px;">
        <div class="finance-card" style="padding:30px; text-align:center;">جاري تحميل القوالب...</div>
      </div>
    `;

    const defaults = this.getDefaultSmsTemplates();
    const remote = await this.firebase.fetchSmsTemplates().catch(() => null);
    const merged = {};
    for (const [k, def] of Object.entries(defaults)) {
      const r = remote && remote[k] ? remote[k] : {};
      merged[k] = {
        ...def,
        enabled: r.enabled !== undefined ? r.enabled : def.enabled,
        text: r.text ? String(r.text) : def.text
      };
    }
    this._currentSmsTemplates = merged;

    const container = document.getElementById('smsTemplatesContainer');
    if (!container) return;
    container.innerHTML = Object.entries(merged).map(([key, item]) => `
      <div class="finance-card" style="padding:18px; border-radius:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; margin-bottom:10px;">
          <strong style="font-size:14.5px; color:var(--text-main);">${item.label}</strong>
          <label style="display:flex; align-items:center; gap:6px; cursor:pointer; font-size:12.5px; font-weight:700;">
            <input type="checkbox" id="sms_en_${key}" ${item.enabled ? 'checked' : ''} style="width:16px; height:16px;" />
            مفعلة
          </label>
        </div>
        <div style="font-size:11.5px; color:var(--text-muted); margin-bottom:8px;">
          المتغيرات المتاحة: <code style="background:#f1f5f9; padding:2px 6px; border-radius:6px; color:#0284c7;">${item.varsHint}</code>
        </div>
        <textarea id="sms_txt_${key}" rows="3" style="width:100%; padding:10px; border:1px solid var(--border-color); border-radius:10px; font-family:inherit; font-size:13px; line-height:1.6; resize:vertical;">${item.text}</textarea>
      </div>
    `).join('');
  }

  async saveSmsTemplatesFromUI() {
    const defaults = this.getDefaultSmsTemplates();
    const payload = {};
    for (const [key, def] of Object.entries(defaults)) {
      const enEl = document.getElementById(`sms_en_${key}`);
      const txtEl = document.getElementById(`sms_txt_${key}`);
      payload[key] = {
        enabled: enEl ? enEl.checked : true,
        text: txtEl ? txtEl.value.trim() : def.text
      };
    }
    try {
      await this.firebase.saveSmsTemplates(payload);
      window.showToast('تم حفظ قوالب رسائل SMS وتحديث الكاش بنجاح', 'success');
    } catch (err) {
      window.showToast(err.message || 'تعذر حفظ القوالب', 'error');
    }
  }

  getControlledServicesMeta() {
    const services = [
      { key: 'yemen_mobile', label: 'يمن موبايل', group: 'الاتصالات', logo: 'assets/images/mobel.png', color: '#dc2626' },
      { key: 'you', label: 'يو (YOU)', group: 'الاتصالات', logo: 'assets/images/you.png', color: '#ca8a04' },
      { key: 'sabafon', label: 'سبأفون', group: 'الاتصالات', logo: 'assets/images/spfoon.png', color: '#0284c7' },
      { key: 'wy', label: 'واي (Y)', group: 'الاتصالات', logo: 'assets/images/y.png', color: '#7c3aed' },
      { key: 'yemen_4g', label: 'يمن فورجي (4G)', group: 'الاتصالات', logo: 'assets/images/g4.png', color: '#2563eb' },
      { key: 'aden_net', label: 'عدن نت', group: 'الاتصالات', logo: 'assets/images/aden.png', color: '#0891b2' },
      { key: 'internet_and_telephone', label: 'الهاتف الثابت والإنترنت الأرضي', group: 'الاتصالات', logo: 'assets/images/hatf.png', color: '#0d9488' },
      { key: 'networks', label: 'الشبكات (كروت الواي فاي)', group: 'الخدمات المحلية والمالية', logo: 'assets/images/service_shbkat.png', color: '#db2777' },
      { key: 'baity_networks', label: 'شبكات بيتي', group: 'الخدمات المحلية والمالية', logo: 'assets/images/service_shbkat.png', color: '#059669' },
      { key: 'alwadi', label: 'منظومة الوادي', group: 'الخدمات المحلية والمالية', logo: 'assets/images/wadi.jpg', color: '#ea580c' },
      { key: 'electricity', label: 'سداد الكهرباء', group: 'الخدمات المحلية والمالية', logo: 'assets/images/khrba.jpg', color: '#d97706' },
      { key: 'water', label: 'سداد الماء', group: 'الخدمات المحلية والمالية', logo: 'assets/images/maa.jpg', color: '#0284c7' },
      { key: 'transfer', label: 'تحويل لمشترك', group: 'الخدمات المحلية والمالية', logo: 'assets/images/service_tahwel.png', color: '#16a34a' },
      { key: 'feed_account', label: 'غذي حسابك', group: 'الخدمات المحلية والمالية', logo: 'assets/images/service_tadia.png', color: '#059669' },
      { key: 'add_network', label: 'أضف شبكتك', group: 'الخدمات المحلية والمالية', logo: 'assets/images/logo.jpg', color: '#9333ea' },
    ];
    const games = this.appConfigData?.telecom_catalog?.games?.games;
    const gameServices = Array.isArray(games)
      ? games.map(game => ({
          key: `games_${String(game.id || game.type || '').trim()}`,
          label: String(game.name || game.title || game.type || 'لعبة'),
          group: 'الألعاب',
          logo: String(game.imageUrl || 'assets/images/bbgi.jpg'),
          color: '#7c3aed'
        })).filter(game => game.key !== 'games_')
      : [];
    return [...services, ...gameServices];
  }

  async renderServiceControlView() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;

    pageContent.innerHTML = `
      <div class="page-header">
        <div>
          <h2 class="page-title"><i class="fa-solid fa-shield-halved" style="color:#ef4444;"></i> إدارة وإيقاف الخدمات</h2>
          <p class="page-subtitle">تحكم كامل بإيقاف خدمات محددة أو إيقاف جميع خدمات التطبيق مؤقتاً للصيانة بـ 0 قراءات إضافية</p>
        </div>
        <button class="btn-primary" id="saveServiceControlBtn" onclick="app.saveServiceControlToFirebase(this)" style="background:#0F4CAF; border-color:#0F4CAF; padding:10px 22px; border-radius:10px; font-weight:800; box-shadow:0 4px 14px rgba(15,76,175,0.28);">
          <i class="fa-solid fa-floppy-disk"></i> حفظ التعديلات
        </button>
      </div>
      <div id="serviceControlContainer" style="margin-top:16px;">
        <div class="finance-card" style="padding:36px; text-align:center; border-radius:16px;">
          <i class="fa-solid fa-spinner fa-spin" style="font-size:26px; color:#0F4CAF;"></i>
          <p style="margin-top:10px; color:var(--text-muted); font-weight:700;">جاري تحميل حالة الخدمات من Firebase...</p>
        </div>
      </div>
    `;

    try {
      const cfg = await this.firebase.fetchAppConfig();
      this.appConfigData = cfg || {};
      const allDisabled = cfg?.allServicesDisabled === true;
      const disabledMap = (cfg?.disabledServices && typeof cfg.disabledServices === 'object') ? cfg.disabledServices : {};
      const maintenanceMsg = String(cfg?.maintenanceMessage || 'الخدمة متوقفة مؤقتاً للصيانة، يرجى المحاولة لاحقاً.');
      const services = this.getControlledServicesMeta();
      const groups = ['الاتصالات', 'الخدمات المحلية والمالية', 'الألعاب'];

      const container = document.getElementById('serviceControlContainer');
      if (!container) return;

      container.innerHTML = `
        <div class="finance-card" style="padding:20px; border-radius:16px; margin-bottom:18px; border:2px solid ${allDisabled ? '#ef4444' : 'var(--border-color)'};">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:14px;">
            <div style="display:flex; align-items:center; gap:12px;">
              <div style="width:44px; height:44px; border-radius:12px; background:rgba(239,68,68,0.12); color:#ef4444; display:flex; align-items:center; justify-content:center; font-size:20px;">
                <i class="fa-solid fa-power-off"></i>
              </div>
              <div>
                <strong style="font-size:15.5px; color:var(--text-main); display:block;">إيقاف جميع خدمات التطبيق بالكامل (وضع الصيانة الشامل)</strong>
                <span style="font-size:12.5px; color:var(--text-muted);">عند التفعيل تتوقف جميع عمليات الشحن والسداد والتحويل والتغذية والألعاب فوراً للعملاء.</span>
              </div>
            </div>
            <label style="display:flex; align-items:center; gap:10px; cursor:pointer; padding:10px 16px; border-radius:12px; background:${allDisabled ? 'rgba(239,68,68,0.12)' : 'var(--bg-body)'}; border:1px solid ${allDisabled ? '#ef4444' : 'var(--border-color)'}; font-weight:800; color:${allDisabled ? '#ef4444' : 'var(--text-main)'};">
              <input type="checkbox" id="allServicesDisabledToggle" ${allDisabled ? 'checked' : ''} onchange="app.toggleAllServicesControl(this.checked)" style="width:18px; height:18px; accent-color:#ef4444;" />
              <span id="allServicesDisabledLabel">${allDisabled ? 'جميع الخدمات متوقفة حالياً' : 'تفعيل الإيقاف الشامل'}</span>
            </label>
          </div>
          <div style="margin-top:16px;">
            <label style="display:block; font-size:12.5px; font-weight:800; color:var(--text-main); margin-bottom:6px;">رسالة الصيانة التي تظهر للمستخدم في التطبيق:</label>
            <input type="text" id="maintenanceMessageInput" value="${maintenanceMsg.replace(/"/g, '&quot;')}" style="width:100%; padding:11px 14px; border:1px solid var(--border-color); border-radius:10px; background:var(--bg-body); color:var(--text-main); font-family:inherit; font-size:13.5px;" placeholder="الخدمة متوقفة مؤقتاً للصيانة، يرجى المحاولة لاحقاً." />
          </div>
        </div>

        ${groups.map(groupName => {
          const groupItems = services.filter(s => s.group === groupName);
          return `
            <div class="finance-card" style="padding:20px; border-radius:16px; margin-bottom:18px;">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; padding-bottom:10px; border-bottom:1px solid var(--border-color);">
                <h3 style="margin:0; font-size:15.5px; font-weight:900; color:var(--text-main);">${groupName}</h3>
                <span style="font-size:12px; font-weight:700; color:var(--text-muted);">${groupItems.length} خدمات</span>
              </div>
              <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); gap:14px;">
                ${groupItems.map(item => {
                  const isStopped = disabledMap[item.key] === true;
                  return `
                    <div id="svc_card_${item.key}" style="display:flex; justify-content:space-between; align-items:center; gap:12px; padding:14px 16px; border-radius:14px; border:1.5px solid ${isStopped ? 'rgba(239,68,68,0.55)' : 'var(--border-color)'}; background:${isStopped ? 'rgba(239,68,68,0.05)' : 'var(--bg-body)'}; transition:all 0.2s ease;">
                      <div style="display:flex; align-items:center; gap:12px; min-width:0;">
                        <div style="width:48px; height:48px; border-radius:12px; background:#ffffff; border:1px solid var(--border-color); padding:5px; display:flex; align-items:center; justify-content:center; flex-shrink:0; box-shadow:0 2px 6px rgba(0,0,0,0.05);">
                          <img src="${item.logo}" alt="${item.label}" style="width:100%; height:100%; object-fit:contain; border-radius:8px; ${isStopped ? 'filter:grayscale(75%); opacity:0.7;' : ''}" id="svc_logo_${item.key}" />
                        </div>
                        <div style="min-width:0;">
                          <div style="font-size:14px; font-weight:800; color:var(--text-main); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${item.label}</div>
                          <div id="svc_status_${item.key}" style="display:inline-flex; align-items:center; gap:5px; font-size:11.5px; font-weight:700; color:${isStopped ? '#ef4444' : '#16a34a'}; margin-top:4px;">
                            <span style="width:7px; height:7px; border-radius:50%; background:${isStopped ? '#ef4444' : '#16a34a'}; display:inline-block;"></span>
                            <span>${isStopped ? 'متوقفة للصيانة' : 'تعمل بشكل طبيعي'}</span>
                          </div>
                        </div>
                      </div>
                      <label title="إيقاف / تشغيل الخدمة" style="position:relative; display:inline-block; width:46px; height:26px; flex-shrink:0; cursor:pointer;">
                        <input type="checkbox" class="svc-stop-checkbox" data-key="${item.key}" id="svc_stop_${item.key}" ${isStopped ? 'checked' : ''} onchange="app.updateServiceControlCardStyle('${item.key}', this.checked)" style="opacity:0; width:0; height:0;" />
                        <span id="svc_track_${item.key}" style="position:absolute; inset:0; border-radius:999px; background:${isStopped ? '#ef4444' : '#cbd5e1'}; transition:0.25s;"></span>
                        <span id="svc_knob_${item.key}" style="position:absolute; top:3px; ${isStopped ? 'right:3px;' : 'right:23px;'} width:20px; height:20px; border-radius:50%; background:#ffffff; box-shadow:0 1px 4px rgba(0,0,0,0.25); transition:0.25s;"></span>
                      </label>
                    </div>
                  `;
                }).join('')}
              </div>
            </div>
          `;
        }).join('')}
      `;
    } catch (err) {
      const container = document.getElementById('serviceControlContainer');
      if (container) {
        container.innerHTML = `<div class="finance-card" style="padding:24px; color:#ef4444; text-align:center; font-weight:700; border-radius:16px;">تعذر تحميل الإعدادات: ${err.message || err}</div>`;
      }
    }
  }

  toggleAllServicesControl(checked) {
    const lbl = document.getElementById('allServicesDisabledLabel');
    if (lbl) {
      lbl.textContent = checked ? 'جميع الخدمات متوقفة حالياً' : 'تفعيل الإيقاف الشامل';
    }
  }

  updateServiceControlCardStyle(key, isStopped) {
    const card = document.getElementById(`svc_card_${key}`);
    const status = document.getElementById(`svc_status_${key}`);
    const logo = document.getElementById(`svc_logo_${key}`);
    const track = document.getElementById(`svc_track_${key}`);
    const knob = document.getElementById(`svc_knob_${key}`);
    if (card) {
      card.style.borderColor = isStopped ? 'rgba(239,68,68,0.55)' : 'var(--border-color)';
      card.style.background = isStopped ? 'rgba(239,68,68,0.05)' : 'var(--bg-body)';
    }
    if (status) {
      status.style.color = isStopped ? '#ef4444' : '#16a34a';
      status.innerHTML = `<span style="width:7px; height:7px; border-radius:50%; background:${isStopped ? '#ef4444' : '#16a34a'}; display:inline-block;"></span><span>${isStopped ? 'متوقفة للصيانة' : 'تعمل بشكل طبيعي'}</span>`;
    }
    if (logo) {
      logo.style.filter = isStopped ? 'grayscale(75%)' : 'none';
      logo.style.opacity = isStopped ? '0.7' : '1';
    }
    if (track) track.style.background = isStopped ? '#ef4444' : '#cbd5e1';
    if (knob) knob.style.right = isStopped ? '3px' : '23px';
  }

  async saveServiceControlToFirebase(btn) {
    const allToggle = document.getElementById('allServicesDisabledToggle');
    const msgInput = document.getElementById('maintenanceMessageInput');
    const checkboxes = document.querySelectorAll('.svc-stop-checkbox');

    const disabledServices = {};
    checkboxes.forEach(cb => {
      const k = cb.getAttribute('data-key');
      if (k) disabledServices[k] = cb.checked === true;
    });

    const payload = {
      allServicesDisabled: allToggle ? allToggle.checked === true : false,
      disabledServices,
      maintenanceMessage: (msgInput?.value || '').trim() || 'الخدمة متوقفة مؤقتاً للصيانة، يرجى المحاولة لاحقاً.',
    };

    const origHtml = btn ? btn.innerHTML : '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري الحفظ...';
    }

    try {
      await this.firebase.patchAppConfigFields(payload);
      window.showToast('تم حفظ حالة الخدمات وإرسال التحديث للتطبيق فوراً', 'success');
    } catch (err) {
      window.showToast(err.message || 'تعذر حفظ حالة الخدمات', 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }
    }
  }

  // =========================================================================
  // إدارة الباقات والفوري والأيقونات (0 قراءات إضافية — ضمن Lineage/app_config)
  // =========================================================================
  getPackagesSchema() {
    return [
      {
        key: 'yemen_mobile',
        name: 'يمن موبايل',
        color: '#0F4CAF',
        logo: 'assets/images/mobel.png',
        icon: 'fa-sim-card',
        sections: [
          { key: 'categories', label: 'باقات الدفع المسبق', type: 'categories' },
          { key: 'postpaid_categories', label: 'باقات الفوترة', type: 'categories' },
          { key: 'fawry', label: 'فئات فوري', type: 'flat' }
        ]
      },
      {
        key: 'you',
        name: 'يو (YOU)',
        color: '#d97706',
        logo: 'assets/images/you.png',
        icon: 'fa-tower-cell',
        sections: [
          { key: 'categories', label: 'باقات الدفع المسبق', type: 'categories' },
          { key: 'postpaid_categories', label: 'باقات الفوترة', type: 'categories' },
          { key: 'fawry', label: 'فئات فوري', type: 'flat' }
        ]
      },
      {
        key: 'sabafon',
        name: 'سبأفون',
        color: '#0284c7',
        logo: 'assets/images/spfoon.png',
        icon: 'fa-signal',
        sections: [
          { key: 'categories', label: 'باقات الدفع المسبق', type: 'categories' },
          { key: 'postpaid_categories', label: 'باقات الفوترة', type: 'categories' },
          { key: 'north_fawry', label: 'فوري الشمال', type: 'flat' },
          { key: 'south_fawry', label: 'فوري الجنوب', type: 'flat' }
        ]
      },
      {
        key: 'why',
        name: 'واي (Y)',
        color: '#7c3aed',
        logo: 'assets/images/Wahi.png',
        icon: 'fa-wifi',
        sections: [
          { key: 'categories', label: 'الباقات', type: 'categories' },
          { key: 'fawry', label: 'فئات فوري', type: 'flat' }
        ]
      },
      {
        key: 'aden_net',
        name: 'عدن نت',
        color: '#0d9488',
        logo: 'assets/images/aden.png',
        icon: 'fa-globe',
        sections: [
          { key: 'offers', label: 'الباقات', type: 'flat' }
        ]
      },
      {
        key: 'yemen_4g',
        name: 'يمن فورجي (4G)',
        color: '#0369a1',
        logo: 'assets/images/g4.png',
        icon: 'fa-bolt',
        sections: [
          { key: 'offers', label: 'الباقات', type: 'flat' },
          { key: 'fawry', label: 'فئات الرصيد', type: 'flat' }
        ]
      },
      {
        key: 'internet',
        name: 'الإنترنت والأرضي',
        color: '#ea580c',
        logo: 'assets/images/net.png',
        icon: 'fa-router',
        sections: [
          { key: 'categories', label: 'باقات الإنترنت', type: 'categories' },
          { key: 'fawry', label: 'فئات الرصيد', type: 'flat' }
        ]
      },
      {
        key: 'games',
        name: 'الألعاب',
        color: '#7c3aed',
        logo: 'assets/images/bbgi.jpg',
        icon: 'fa-gamepad',
        sections: [
          { key: 'games', label: 'الألعاب والفئات', type: 'games' }
        ]
      }
    ];
  }

  async renderPackagesCatalogView() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;

    pageContent.innerHTML = `<div class="card" style="padding:36px; text-align:center; color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> جاري تحميل الباقات والأيقونات...</div>`;

    if (!this._telecomCatalog) {
      const defaults = this.getDefaultTelecomCatalog();
      const fetched = await window.firebaseService.fetchTelecomCatalog();
      const merged = JSON.parse(JSON.stringify(defaults));
      if (fetched && typeof fetched === 'object') {
        for (const k of Object.keys(fetched)) {
          if (fetched[k] && typeof fetched[k] === 'object') {
            merged[k] = { ...(merged[k] || {}), ...fetched[k] };
          }
        }
      }
      this._telecomCatalog = merged;
    }
    const schema = this.getPackagesSchema();
    this._selectedPkgCompany = this._selectedPkgCompany || schema[0].key;
    const comp = schema.find(c => c.key === this._selectedPkgCompany) || schema[0];
    if (!this._selectedPkgSection || !comp.sections.some(s => s.key === this._selectedPkgSection)) {
      this._selectedPkgSection = comp.sections[0].key;
    }

    this.drawPackagesCatalogUI();
  }

  getDefaultTelecomCatalog() {
    return JSON.parse(JSON.stringify(window.DEFAULT_TELECOM_CATALOG || {}));
  }

  drawPackagesCatalogUI() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;

    const schema = this.getPackagesSchema();
    const comp = schema.find(c => c.key === this._selectedPkgCompany) || schema[0];
    const sec = comp.sections.find(s => s.key === this._selectedPkgSection) || comp.sections[0];
    const catalog = this._telecomCatalog || {};
    const compData = catalog[comp.key] || {};
    const compIconUrl = compData.iconUrl || '';

    const companyCardsHtml = schema.map(c => {
      const active = c.key === comp.key;
      const cIcon = (catalog[c.key]?.iconUrl || '').trim() || c.logo;
      return `
        <button onclick="app.selectPkgCompany('${c.key}')" style="display:flex; align-items:center; gap:10px; padding:10px 14px; border-radius:14px; border:2px solid ${active ? c.color : 'var(--border-light)'}; background:${active ? c.color + '14' : 'var(--bg-card)'}; box-shadow:${active ? '0 4px 14px ' + c.color + '22' : 'none'}; cursor:pointer; transition:all .15s;">
          <div style="width:36px; height:36px; border-radius:10px; background:#fff; border:1px solid var(--border-light); display:flex; align-items:center; justify-content:center; overflow:hidden; flex-shrink:0; padding:3px;">
            <img src="${this.escapeHtml(cIcon)}" style="width:100%;height:100%;object-fit:contain;" onerror="this.style.display='none'">
          </div>
          <span style="font-weight:800; font-size:13px; color:${active ? c.color : 'var(--text-main)'}; white-space:nowrap;">${c.name}</span>
        </button>
      `;
    }).join('');

    const sectionTabsHtml = comp.sections.map(s => {
      const active = s.key === sec.key;
      return `
        <button onclick="app.selectPkgSection('${s.key}')" style="padding:8px 16px; border-radius:10px; border:1px solid ${active ? comp.color : 'var(--border-light)'}; background:${active ? comp.color : 'var(--bg-subtle)'}; color:${active ? '#fff' : 'var(--text-main)'}; font-weight:700; font-size:12.5px; cursor:pointer;">
          ${s.label}
        </button>
      `;
    }).join('');

    let bodyHtml = '';
    if (sec.type === 'games') {
      const games = Array.isArray(compData[sec.key]) ? compData[sec.key] : [];
      bodyHtml = `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
          <div style="font-size:13.5px; font-weight:800; color:var(--text-main);">الألعاب (${games.length})</div>
          <button class="btn-primary" onclick="app.openGameCatalogModal(-1)" style="padding:8px 15px; font-size:12.5px;">
            <i class="fa-solid fa-plus"></i> إضافة لعبة
          </button>
        </div>
        ${games.length === 0 ? `
          <div style="padding:28px; text-align:center; background:var(--bg-subtle); border-radius:12px; color:var(--text-muted); font-size:13px;">
            لا توجد ألعاب في الكتالوج. أضف لعبة وحدد حقول اللاعب وفئات الشحن وأسعارها وأكواد المزود.
          </div>
        ` : games.map((game, gameIndex) => {
          const fields = Array.isArray(game.fields) ? game.fields : [];
          const categories = Array.isArray(game.categories) ? game.categories : [];
          const gameImage = String(game.imageUrl || '').trim();
          return `
            <div style="border:1px solid var(--border-light); border-radius:14px; margin-bottom:14px; overflow:hidden; background:var(--bg-card);">
              <div style="padding:12px 16px; background:var(--bg-subtle); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; border-bottom:1px solid var(--border-light);">
                <div style="display:flex; align-items:center; gap:10px; min-width:0;">
                  ${gameImage ? `<img src="${this.escapeHtml(gameImage)}" alt="" style="width:38px;height:38px;object-fit:cover;border-radius:10px;background:#fff;" onerror="this.style.display='none'">` : `<div style="width:38px;height:38px;border-radius:10px;background:${comp.color}20;color:${comp.color};display:flex;align-items:center;justify-content:center;"><i class="fa-solid fa-gamepad"></i></div>`}
                  <div>
                    <div style="font-weight:800; font-size:14px;">${this.escapeHtml(game.name || game.title || 'لعبة')}</div>
                    <div style="font-size:11px; color:var(--text-muted); direction:ltr; text-align:right;">${this.escapeHtml(game.type || '')} • ${fields.length} حقول • ${categories.length} فئات</div>
                  </div>
                </div>
                <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
                  <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-muted);">
                    <input type="checkbox" ${game.enabled === false ? '' : 'checked'} onchange="app.setGameCatalogEnabled(${gameIndex}, this.checked)"> مفعلة
                  </label>
                  <button class="btn-bank-action" style="color:#0284c7;" onclick="app.openGameCatalogModal(${gameIndex})"><i class="fa-solid fa-pen"></i> تعديل اللعبة</button>
                  <button class="btn-bank-action" style="color:#dc2626;" onclick="app.deleteGameCatalog(${gameIndex})"><i class="fa-solid fa-trash"></i></button>
                </div>
              </div>
              <div style="padding:12px 16px;">
                <div style="font-size:12px;font-weight:800;margin-bottom:8px;">فئات الشحن</div>
                <div class="table-responsive">
                  <table class="finance-table" style="margin:0;font-size:12px;width:100%;">
                    <thead><tr><th>الفئة</th><th>السعر</th><th>uniqcode</th><th>إجراء</th></tr></thead>
                    <tbody>
                      ${categories.length === 0 ? `<tr><td colspan="4" style="text-align:center;padding:12px;color:var(--text-muted);">لا توجد فئات لهذه اللعبة</td></tr>` : categories.map((category, categoryIndex) => `
                        <tr>
                          <td style="font-weight:700;">${this.escapeHtml(category.name || '')}</td>
                          <td style="font-weight:800;color:${comp.color};">${Number(category.price || 0).toLocaleString()} ر.ي</td>
                          <td style="font-family:monospace;direction:ltr;">${this.escapeHtml(category.uniqcode || '—')}</td>
                          <td style="white-space:nowrap;">
                            <button class="btn-bank-action" style="color:#0284c7;" onclick="app.openGameCategoryModal(${gameIndex}, ${categoryIndex})"><i class="fa-solid fa-pen"></i></button>
                            <button class="btn-bank-action" style="color:#dc2626;" onclick="app.deleteGameCategory(${gameIndex}, ${categoryIndex})"><i class="fa-solid fa-trash"></i></button>
                          </td>
                        </tr>
                      `).join('')}
                    </tbody>
                  </table>
                </div>
                <button class="btn-bank-action" style="color:${comp.color};margin-top:8px;" onclick="app.openGameCategoryModal(${gameIndex}, -1)"><i class="fa-solid fa-plus"></i> إضافة فئة</button>
              </div>
            </div>
          `;
        }).join('')}
      `;
    } else if (sec.type === 'categories') {
      const cats = Array.isArray(compData[sec.key]) ? compData[sec.key] : [];
      bodyHtml = `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
          <div style="font-size:13.5px; font-weight:800; color:var(--text-main);">القوائم (${cats.length})</div>
          <button class="btn-primary" onclick="app.openAddCategoryModal()" style="padding:8px 15px; font-size:12.5px;">
            <i class="fa-solid fa-folder-plus"></i> إضافة قائمة باقات جديدة
          </button>
        </div>
        ${cats.length === 0 ? `
          <div style="padding:28px; text-align:center; background:var(--bg-subtle); border-radius:12px; color:var(--text-muted); font-size:13px;">
            لم تتم إضافة قوائم مخصصة لهذا القسم بعد (التطبيق يعرض الباقات المدمجة افتراضياً حتى تضيف قوائمك هنا).
          </div>
        ` : cats.map((cat, cIdx) => {
          const offers = Array.isArray(cat.offers) ? cat.offers : [];
          return `
            <div style="border:1px solid var(--border-light); border-radius:14px; margin-bottom:16px; overflow:hidden; background:var(--bg-card);">
              <div style="padding:12px 16px; background:var(--bg-subtle); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; border-bottom:1px solid var(--border-light);">
                <div style="display:flex; align-items:center; gap:10px;">
                  ${(() => {
                    const catIcon = (cat.iconUrl || cat.imageAsset || comp.logo || '').trim();
                    return catIcon
                      ? `<div style="width:34px;height:34px;border-radius:9px;background:#fff;border:1px solid var(--border-light);display:flex;align-items:center;justify-content:center;padding:3px;overflow:hidden;"><img src="${this.escapeHtml(catIcon)}" style="width:100%;height:100%;object-fit:contain;" onerror="this.style.display='none'"></div>`
                      : `<div style="width:34px;height:34px;border-radius:9px;background:${comp.color}20;color:${comp.color};display:flex;align-items:center;justify-content:center;"><i class="fa-solid fa-layer-group"></i></div>`;
                  })()}
                  <div>
                    <div style="font-weight:800; font-size:14px;">${this.escapeHtml(cat.title || 'قائمة')}</div>
                    <div style="font-size:11px; color:var(--text-muted);">${this.escapeHtml(cat.badge || '')} • ${offers.length} باقة</div>
                  </div>
                </div>
                <div style="display:flex; gap:8px;">
                  <button class="btn-bank-action" style="color:${comp.color};" onclick="app.openAddOfferModal(${cIdx})"><i class="fa-solid fa-plus"></i> إضافة باقة</button>
                  <button class="btn-bank-action" style="color:#0284c7;" onclick="app.openEditCategoryModal(${cIdx})"><i class="fa-solid fa-pen"></i> تعديل القائمة</button>
                  <button class="btn-bank-action" style="color:#dc2626;" onclick="app.deletePkgCategory(${cIdx})"><i class="fa-solid fa-trash"></i></button>
                </div>
              </div>
              <div class="table-responsive">
                <table class="finance-table" style="margin:0; font-size:12.5px; width:100%;">
                  <thead>
                    <tr>
                      <th>اسم الباقة</th>
                      <th>السعر</th>
                      <th>الكود الحقيقي (offertype)</th>
                      <th>البيانات / الدقائق / الصلاحية</th>
                      <th>إجراء</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${offers.length === 0 ? `<tr><td colspan="5" style="text-align:center; padding:14px; color:var(--text-muted);">لا توجد باقات داخل هذه القائمة</td></tr>` : offers.map((o, oIdx) => `
                      <tr>
                        <td style="font-weight:700;">${this.escapeHtml(o.offerName || o.name || '')}</td>
                        <td style="font-weight:800; color:${comp.color};">${Number(o.price || 0).toLocaleString()} ر.ي</td>
                        <td style="font-family:monospace; direction:ltr;">${this.escapeHtml(o.offertype || o.packageCode || o.packageid || o.code || o.num || o.offerId || '—')}</td>
                        <td style="font-size:11.5px; color:var(--text-muted);">${this.escapeHtml([o.data, o.minutes, o.sms, o.validity].filter(x => x && x !== '-').join(' • ') || '—')}</td>
                        <td style="white-space:nowrap;">
                          <button class="btn-bank-action" style="color:#0284c7;" onclick="app.openEditOfferModal(${cIdx}, ${oIdx})"><i class="fa-solid fa-pen"></i></button>
                          <button class="btn-bank-action" style="color:#dc2626;" onclick="app.deletePkgOffer(${cIdx}, ${oIdx})"><i class="fa-solid fa-trash"></i></button>
                        </td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            </div>
          `;
        }).join('')}
      `;
    } else {
      const items = Array.isArray(compData[sec.key]) ? compData[sec.key] : [];
      bodyHtml = `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; flex-wrap:wrap; gap:10px;">
          <div style="font-size:13.5px; font-weight:800; color:var(--text-main);">العناصر (${items.length})</div>
          <button class="btn-primary" onclick="app.openAddOfferModal(-1)" style="padding:8px 15px; font-size:12.5px;">
            <i class="fa-solid fa-plus"></i> إضافة ${sec.label}
          </button>
        </div>
        <div class="table-responsive" style="border:1px solid var(--border-light); border-radius:12px;">
          <table class="finance-table" style="margin:0; font-size:12.5px; width:100%;">
            <thead>
              <tr>
                <th>الاسم / الفئة</th>
                <th>السعر</th>
                <th>الكود / الرقم</th>
                <th>التفاصيل / الصلاحية</th>
                <th>إجراء</th>
              </tr>
            </thead>
            <tbody>
              ${items.length === 0 ? `<tr><td colspan="5" style="text-align:center; padding:22px; color:var(--text-muted);">لم تتم إضافة عناصر مخصصة هنا بعد (يستخدم التطبيق القائمة المدمجة افتراضياً).</td></tr>` : items.map((o, oIdx) => `
                <tr>
                  <td style="font-weight:700;">${this.escapeHtml(o.offerName || o.name || o.category || '')}</td>
                  <td style="font-weight:800; color:${comp.color};">${Number(o.price || 0).toLocaleString()} ر.ي</td>
                  <td style="font-family:monospace; direction:ltr;">${this.escapeHtml(o.offertype || o.packageCode || o.packageid || o.code || o.num || o.offerId || '—')}</td>
                  <td style="font-size:11.5px; color:var(--text-muted);">${this.escapeHtml([o.data, o.validity, o.days].filter(x => x && x !== '-').join(' • ') || '—')}</td>
                  <td style="white-space:nowrap;">
                    <button class="btn-bank-action" style="color:#0284c7;" onclick="app.openEditOfferModal(-1, ${oIdx})"><i class="fa-solid fa-pen"></i></button>
                    <button class="btn-bank-action" style="color:#dc2626;" onclick="app.deletePkgOffer(-1, ${oIdx})"><i class="fa-solid fa-trash"></i></button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    pageContent.innerHTML = `
      <div class="card" style="padding:20px; margin-bottom:18px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:16px;">
          <div>
            <h2 style="margin:0; font-size:18px; font-weight:900;">إدارة الباقات والفوري والأيقونات</h2>
            <div style="font-size:12px; color:var(--text-muted); margin-top:4px;">تحكم كامل بالباقات وفئات فوري وأسماء القوائم والروابط بأيقونات الشركات — <strong>0 قراءات إضافية</strong> في التطبيق</div>
          </div>
          <button id="saveCatalogBtn" class="btn-primary" onclick="app.savePackagesCatalog()" style="padding:10px 20px; font-size:13.5px;">
            <i class="fa-solid fa-cloud-arrow-up"></i> حفظ ونشر التعديلات للتطبيق
          </button>
        </div>
        <div style="display:flex; gap:10px; flex-wrap:wrap;">
          ${companyCardsHtml}
        </div>
      </div>

      <div class="card" style="padding:20px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; padding-bottom:14px; margin-bottom:16px; border-bottom:1px solid var(--border-light);">
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            ${sectionTabsHtml}
          </div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <input type="text" id="compIconUrlInput" value="${this.escapeHtml(compIconUrl)}" placeholder="رابط أيقونة الشركة (اختياري)" style="padding:7px 11px; border:1px solid var(--border-light); border-radius:10px; font-size:12px; min-width:220px; direction:ltr;" onchange="app.updateCompanyIconUrl(this.value)">
          </div>
        </div>
        ${bodyHtml}
      </div>
    `;
  }

  openGameCatalogModal(gameIndex) {
    const games = this._telecomCatalog?.games?.games;
    const game = Array.isArray(games) && gameIndex >= 0 ? games[gameIndex] : null;
    this._editGameIndex = gameIndex;
    let overlay = document.getElementById('gameCatalogModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'gameCatalogModal';
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal-dialog" style="max-width:620px;width:95%;">
          <div class="modal-header">
            <h3 id="gameCatalogModalTitle"><i class="fa-solid fa-gamepad"></i> إدارة لعبة</h3>
            <button class="modal-close" onclick="app.closeModal('gameCatalogModal')">&times;</button>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;max-height:75vh;overflow:auto;">
            <div>
              <label style="display:block;font-size:12.5px;font-weight:700;margin-bottom:5px;">اسم اللعبة</label>
              <input type="text" id="gameCatalogName" placeholder="مثال: PUBG Mobile" style="width:100%;padding:10px 12px;border:1px solid var(--border-light);border-radius:10px;">
            </div>
            <div>
              <label style="display:block;font-size:12.5px;font-weight:700;margin-bottom:5px;">كود الخدمة لدى المزود (type)</label>
              <input type="text" id="gameCatalogType" placeholder="كود الخدمة كما أعطاه مزود الخدمة" dir="ltr" style="width:100%;padding:10px 12px;border:1px solid var(--border-light);border-radius:10px;">
            </div>
            <div>
              <label style="display:block;font-size:12.5px;font-weight:700;margin-bottom:5px;">رابط صورة اللعبة</label>
              <input type="text" id="gameCatalogImage" placeholder="https://..." dir="ltr" style="width:100%;padding:10px 12px;border:1px solid var(--border-light);border-radius:10px;">
            </div>
            <div>
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:7px;">
                <label style="font-size:12.5px;font-weight:700;">حقول حساب اللاعب</label>
                <button class="btn-bank-action" style="color:#7c3aed;" onclick="app.addGameCatalogFieldRow()"><i class="fa-solid fa-plus"></i> إضافة حقل</button>
              </div>
              <div id="gameCatalogFields" style="display:flex;flex-direction:column;gap:8px;"></div>
              <div style="font-size:11px;color:var(--text-muted);margin-top:5px;">هذه الحقول تُطلب من المستخدم وتُرسل للمزود بمفاتيحها المحددة.</div>
            </div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
              <button class="btn-bank-action" onclick="app.closeModal('gameCatalogModal')">إلغاء</button>
              <button class="btn-primary" onclick="app.submitGameCatalogModal()" style="padding:9px 20px;">حفظ اللعبة</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
    }

    document.getElementById('gameCatalogModalTitle').innerHTML = `<i class="fa-solid fa-gamepad"></i> ${game ? 'تعديل اللعبة' : 'إضافة لعبة'}`;
    document.getElementById('gameCatalogName').value = game?.name || game?.title || '';
    document.getElementById('gameCatalogType').value = game?.type || '';
    document.getElementById('gameCatalogImage').value = game?.imageUrl || '';
    const fields = document.getElementById('gameCatalogFields');
    fields.innerHTML = '';
    const gameFields = Array.isArray(game?.fields) && game.fields.length
      ? game.fields
      : [{ key: 'playerid', label: 'رقم اللاعب', required: true }];
    gameFields.forEach(field => this.addGameCatalogFieldRow(field));
    overlay.classList.add('active');
  }

  addGameCatalogFieldRow(field = {}) {
    const container = document.getElementById('gameCatalogFields');
    if (!container) return;
    const labels = {
      playerid: 'معرّف اللاعب',
      playername: 'اسم اللاعب',
      zoneid: 'رقم المنطقة',
      email: 'البريد الإلكتروني',
      mobile: 'رقم الهاتف'
    };
    const keys = Object.keys(labels);
    const row = document.createElement('div');
    row.setAttribute('data-game-field-row', 'true');
    row.style.cssText = 'display:grid;grid-template-columns:1fr 1.4fr auto auto;gap:7px;align-items:center;';
    row.innerHTML = `
      <select data-game-field-key style="min-width:0;padding:9px 8px;border:1px solid var(--border-light);border-radius:9px;">
        ${keys.map(key => `<option value="${key}" ${field.key === key ? 'selected' : ''}>${labels[key]}</option>`).join('')}
      </select>
      <input data-game-field-label type="text" value="${this.escapeHtml(field.label || labels[field.key] || '')}" placeholder="الاسم الظاهر للمستخدم" style="min-width:0;padding:9px 8px;border:1px solid var(--border-light);border-radius:9px;">
      <label style="display:flex;align-items:center;gap:4px;font-size:11px;white-space:nowrap;"><input data-game-field-required type="checkbox" ${field.required === false ? '' : 'checked'}> مطلوب</label>
      <button type="button" class="btn-bank-action" style="color:#dc2626;" onclick="this.closest('[data-game-field-row]').remove()"><i class="fa-solid fa-trash"></i></button>
    `;
    container.appendChild(row);
  }

  submitGameCatalogModal() {
    const name = (document.getElementById('gameCatalogName')?.value || '').trim();
    const type = (document.getElementById('gameCatalogType')?.value || '').trim();
    const imageUrl = (document.getElementById('gameCatalogImage')?.value || '').trim();
    const fieldRows = [...(document.querySelectorAll('#gameCatalogFields [data-game-field-row]') || [])];
    const fields = fieldRows.map(row => ({
      key: row.querySelector('[data-game-field-key]')?.value || '',
      label: (row.querySelector('[data-game-field-label]')?.value || '').trim(),
      required: Boolean(row.querySelector('[data-game-field-required]')?.checked)
    }));
    if (!name || !type) {
      window.showToast('يرجى إدخال اسم اللعبة وكود الخدمة', 'warning');
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(type)) {
      window.showToast('كود الخدمة يجب أن يحتوي على أحرف أو أرقام أو - أو _ فقط', 'warning');
      return;
    }
    if (imageUrl && !/^https?:\/\//i.test(imageUrl) && !imageUrl.startsWith('assets/')) {
      window.showToast('أدخل رابط صورة يبدأ بـ http(s) أو مساراً محلياً داخل assets/', 'warning');
      return;
    }
    if (!fields.length || fields.some(field => !field.key || !field.label)) {
      window.showToast('أضف حقل لاعب واحداً على الأقل وأدخل اسمه الظاهر', 'warning');
      return;
    }
    if (new Set(fields.map(field => field.key)).size !== fields.length) {
      window.showToast('لا يمكن إضافة مفتاح الحقل نفسه أكثر من مرة', 'warning');
      return;
    }

    this._telecomCatalog = this._telecomCatalog || {};
    this._telecomCatalog.games = this._telecomCatalog.games || {};
    const games = Array.isArray(this._telecomCatalog.games.games)
      ? [...this._telecomCatalog.games.games]
      : [];
    const duplicateTypeIndex = games.findIndex(
      (item, index) =>
        index !== this._editGameIndex &&
        String(item?.type || '').trim() === type
    );
    if (duplicateTypeIndex >= 0) {
      window.showToast('كود الخدمة مستخدم في لعبة أخرى', 'warning');
      return;
    }
    const existing = this._editGameIndex >= 0 ? games[this._editGameIndex] : null;
    const game = {
      ...(existing || {}),
      id: existing?.id || `game_${Date.now()}`,
      name,
      type,
      imageUrl,
      enabled: existing?.enabled !== false,
      fields,
      categories: Array.isArray(existing?.categories) ? existing.categories : []
    };
    if (this._editGameIndex >= 0 && existing) games[this._editGameIndex] = game;
    else games.push(game);
    this._telecomCatalog.games.games = games;
    this.closeModal('gameCatalogModal');
    this.drawPackagesCatalogUI();
    this.savePackagesCatalog(true);
  }

  setGameCatalogEnabled(gameIndex, enabled) {
    const games = this._telecomCatalog?.games?.games;
    if (!Array.isArray(games) || !games[gameIndex]) return;
    games[gameIndex].enabled = Boolean(enabled);
    this.savePackagesCatalog(true);
  }

  deleteGameCatalog(gameIndex) {
    const games = this._telecomCatalog?.games?.games;
    if (!Array.isArray(games) || !games[gameIndex]) return;
    if (!window.confirm(`هل تريد حذف لعبة "${games[gameIndex].name || games[gameIndex].type}" وفئاتها؟`)) return;
    games.splice(gameIndex, 1);
    this.drawPackagesCatalogUI();
    this.savePackagesCatalog(true);
  }

  openGameCategoryModal(gameIndex, categoryIndex) {
    const games = this._telecomCatalog?.games?.games;
    const game = Array.isArray(games) ? games[gameIndex] : null;
    if (!game) return;
    const categories = Array.isArray(game.categories) ? game.categories : [];
    const category = categoryIndex >= 0 ? categories[categoryIndex] : null;
    this._editGameCategoryGameIndex = gameIndex;
    this._editGameCategoryIndex = categoryIndex;
    let overlay = document.getElementById('gameCategoryModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'gameCategoryModal';
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal-dialog" style="max-width:460px;width:95%;">
          <div class="modal-header">
            <h3 id="gameCategoryModalTitle"><i class="fa-solid fa-layer-group"></i> فئة الشحن</h3>
            <button class="modal-close" onclick="app.closeModal('gameCategoryModal')">&times;</button>
          </div>
          <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;">
            <div><label style="display:block;font-size:12.5px;font-weight:700;margin-bottom:5px;">اسم الفئة</label><input id="gameCategoryName" type="text" style="width:100%;padding:10px 12px;border:1px solid var(--border-light);border-radius:10px;"></div>
            <div><label style="display:block;font-size:12.5px;font-weight:700;margin-bottom:5px;">السعر (ر.ي)</label><input id="gameCategoryPrice" type="number" min="1" step="1" style="width:100%;padding:10px 12px;border:1px solid var(--border-light);border-radius:10px;"></div>
            <div><label style="display:block;font-size:12.5px;font-weight:700;margin-bottom:5px;">كود الفئة لدى المزود (uniqcode)</label><input id="gameCategoryUniqcode" type="text" dir="ltr" style="width:100%;padding:10px 12px;border:1px solid var(--border-light);border-radius:10px;"></div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
              <button class="btn-bank-action" onclick="app.closeModal('gameCategoryModal')">إلغاء</button>
              <button class="btn-primary" onclick="app.submitGameCategoryModal()" style="padding:9px 20px;">حفظ الفئة</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
    }
    document.getElementById('gameCategoryModalTitle').innerHTML = `<i class="fa-solid fa-layer-group"></i> ${category ? 'تعديل فئة' : 'إضافة فئة'} — ${this.escapeHtml(game.name || '')}`;
    document.getElementById('gameCategoryName').value = category?.name || '';
    document.getElementById('gameCategoryPrice').value = category?.price ?? '';
    document.getElementById('gameCategoryUniqcode').value = category?.uniqcode || '';
    overlay.classList.add('active');
  }

  submitGameCategoryModal() {
    const name = (document.getElementById('gameCategoryName')?.value || '').trim();
    const price = Number(document.getElementById('gameCategoryPrice')?.value);
    const uniqcode = (document.getElementById('gameCategoryUniqcode')?.value || '').trim();
    if (!name || !uniqcode || !Number.isFinite(price) || price <= 0) {
      window.showToast('أدخل اسم الفئة وسعراً صحيحاً وكود uniqcode', 'warning');
      return;
    }
    const games = this._telecomCatalog?.games?.games;
    const game = Array.isArray(games) ? games[this._editGameCategoryGameIndex] : null;
    if (!game) return;
    const categories = Array.isArray(game.categories) ? [...game.categories] : [];
    const duplicateCategory = categories.some(
      (item, index) =>
        index !== this._editGameCategoryIndex &&
        String(item?.uniqcode || '').trim() === uniqcode
    );
    if (duplicateCategory) {
      window.showToast('كود uniqcode مستخدم في فئة أخرى لهذه اللعبة', 'warning');
      return;
    }
    const category = {
      ...(this._editGameCategoryIndex >= 0 ? categories[this._editGameCategoryIndex] : {}),
      id: this._editGameCategoryIndex >= 0
        ? categories[this._editGameCategoryIndex]?.id || `category_${Date.now()}`
        : `category_${Date.now()}`,
      name,
      price,
      uniqcode,
      enabled: true
    };
    if (this._editGameCategoryIndex >= 0 && categories[this._editGameCategoryIndex]) {
      categories[this._editGameCategoryIndex] = category;
    } else {
      categories.push(category);
    }
    game.categories = categories;
    this.closeModal('gameCategoryModal');
    this.drawPackagesCatalogUI();
    this.savePackagesCatalog(true);
  }

  deleteGameCategory(gameIndex, categoryIndex) {
    const games = this._telecomCatalog?.games?.games;
    const game = Array.isArray(games) ? games[gameIndex] : null;
    if (!game || !Array.isArray(game.categories) || !game.categories[categoryIndex]) return;
    game.categories.splice(categoryIndex, 1);
    this.drawPackagesCatalogUI();
    this.savePackagesCatalog(true);
  }

  selectPkgCompany(key) {
    this._selectedPkgCompany = key;
    const comp = this.getPackagesSchema().find(c => c.key === key);
    this._selectedPkgSection = comp?.sections?.[0]?.key || 'categories';
    this.drawPackagesCatalogUI();
  }

  selectPkgSection(secKey) {
    this._selectedPkgSection = secKey;
    this.drawPackagesCatalogUI();
  }

  updateCompanyIconUrl(url) {
    this._telecomCatalog = this._telecomCatalog || {};
    this._telecomCatalog[this._selectedPkgCompany] = this._telecomCatalog[this._selectedPkgCompany] || {};
    this._telecomCatalog[this._selectedPkgCompany].iconUrl = String(url || '').trim();
    this.drawPackagesCatalogUI();
    this.savePackagesCatalog(true);
  }

  openAddCategoryModal() {
    this._editCatIndex = -1;
    this._openCategoryDialog({ title: '', badge: '', iconUrl: '' });
  }

  openEditCategoryModal(idx) {
    this._editCatIndex = idx;
    const list = this._telecomCatalog?.[this._selectedPkgCompany]?.[this._selectedPkgSection] || [];
    this._openCategoryDialog(list[idx] || {});
  }

  _openCategoryDialog(cat) {
    let overlay = document.getElementById('pkgCategoryModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'pkgCategoryModal';
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal-dialog" style="max-width:480px; width:95%;">
          <div class="modal-header">
            <h3 id="pkgCatModalTitle"><i class="fa-solid fa-layer-group"></i> إدارة القائمة</h3>
            <button class="modal-close" onclick="app.closeModal('pkgCategoryModal')">&times;</button>
          </div>
          <div class="modal-body" style="display:flex; flex-direction:column; gap:12px;">
            <div>
              <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:5px;">اسم القائمة</label>
              <input type="text" id="pkgCatTitleInput" placeholder="مثال: باقات مزايا" style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px;">
            </div>
            <div>
              <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:5px;">الشارة / الوصف القصير</label>
              <input type="text" id="pkgCatBadgeInput" placeholder="مثال: 4G / دفع مسبق" style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px;">
            </div>
            <div>
              <label style="display:block; font-size:12.5px; font-weight:700; margin-bottom:5px;">رابط أيقونة القائمة (اختياري)</label>
              <input type="text" id="pkgCatIconInput" placeholder="https://..." style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px; direction:ltr;">
            </div>
            <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
              <button class="btn-bank-action" onclick="app.closeModal('pkgCategoryModal')">إلغاء</button>
              <button class="btn-primary" onclick="app.submitCategoryModal()" style="padding:9px 20px;">حفظ القائمة</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
    }
    document.getElementById('pkgCatModalTitle').innerHTML = `<i class="fa-solid fa-layer-group"></i> ${this._editCatIndex >= 0 ? 'تعديل القائمة' : 'إضافة قائمة جديدة'}`;
    document.getElementById('pkgCatTitleInput').value = cat.title || '';
    document.getElementById('pkgCatBadgeInput').value = cat.badge || '';
    document.getElementById('pkgCatIconInput').value = cat.iconUrl || '';
    overlay.classList.add('active');
  }

  submitCategoryModal() {
    const title = (document.getElementById('pkgCatTitleInput')?.value || '').trim();
    const badge = (document.getElementById('pkgCatBadgeInput')?.value || '').trim();
    const iconUrl = (document.getElementById('pkgCatIconInput')?.value || '').trim();
    if (!title) {
      window.showToast('يرجى إدخال اسم القائمة', 'warning');
      return;
    }

    this._telecomCatalog = this._telecomCatalog || {};
    this._telecomCatalog[this._selectedPkgCompany] = this._telecomCatalog[this._selectedPkgCompany] || {};
    const arr = Array.isArray(this._telecomCatalog[this._selectedPkgCompany][this._selectedPkgSection])
      ? [...this._telecomCatalog[this._selectedPkgCompany][this._selectedPkgSection]]
      : [];

    if (this._editCatIndex >= 0 && arr[this._editCatIndex]) {
      arr[this._editCatIndex] = { ...arr[this._editCatIndex], title, badge, iconUrl };
    } else {
      arr.push({ id: 'cat_' + Date.now(), title, badge, iconUrl, offers: [] });
    }
    this._telecomCatalog[this._selectedPkgCompany][this._selectedPkgSection] = arr;
    this.closeModal('pkgCategoryModal');
    this.drawPackagesCatalogUI();
    this.savePackagesCatalog(true);
  }

  deletePkgCategory(idx) {
    const arr = this._telecomCatalog?.[this._selectedPkgCompany]?.[this._selectedPkgSection];
    if (Array.isArray(arr)) {
      arr.splice(idx, 1);
      this.drawPackagesCatalogUI();
      this.savePackagesCatalog(true);
    }
  }

  openAddOfferModal(catIdx) {
    this._openOfferDialog(catIdx, -1, {});
  }

  openEditOfferModal(catIdx, offerIdx) {
    const compData = this._telecomCatalog?.[this._selectedPkgCompany] || {};
    const item = catIdx >= 0
      ? (compData[this._selectedPkgSection]?.[catIdx]?.offers?.[offerIdx] || {})
      : (compData[this._selectedPkgSection]?.[offerIdx] || {});
    this._openOfferDialog(catIdx, offerIdx, item);
  }

  _openOfferDialog(catIdx, offerIdx, item) {
    this._editOfferTarget = { catIdx, offerIdx };
    let overlay = document.getElementById('pkgOfferModal');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'pkgOfferModal';
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal-dialog" style="max-width:560px; width:95%;">
          <div class="modal-header">
            <h3 id="pkgOfferModalTitle"><i class="fa-solid fa-box-open"></i> بيانات الباقة</h3>
            <button class="modal-close" onclick="app.closeModal('pkgOfferModal')">&times;</button>
          </div>
          <div class="modal-body" style="display:flex; flex-direction:column; gap:12px;">
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
              <div style="grid-column:span 2;">
                <label style="display:block; font-size:12px; font-weight:700; margin-bottom:4px;">اسم الباقة / الفئة *</label>
                <input type="text" id="pkgOffNameInput" placeholder="مثال: مزايا الشهري 1000" style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px;">
              </div>
              <div>
                <label style="display:block; font-size:12px; font-weight:700; margin-bottom:4px;">السعر (ر.ي) *</label>
                <input type="number" id="pkgOffPriceInput" placeholder="1000" style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px; direction:ltr;">
              </div>
              <div>
                <label style="display:block; font-size:12px; font-weight:700; margin-bottom:4px;">كود الباقة الحقيقي (offertype / packageCode / num)</label>
                <input type="text" id="pkgOffCodeInput" placeholder="مثال: A38394" style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px; font-family:monospace; direction:ltr;">
              </div>
              <div>
                <label style="display:block; font-size:12px; font-weight:700; margin-bottom:4px;">الإنترنت / البيانات</label>
                <input type="text" id="pkgOffDataInput" placeholder="مثال: 4GB أو -" style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px;">
              </div>
              <div>
                <label style="display:block; font-size:12px; font-weight:700; margin-bottom:4px;">الدقائق</label>
                <input type="text" id="pkgOffMinInput" placeholder="مثال: 300 أو -" style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px;">
              </div>
              <div>
                <label style="display:block; font-size:12px; font-weight:700; margin-bottom:4px;">الرسائل</label>
                <input type="text" id="pkgOffSmsInput" placeholder="مثال: 100 أو -" style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px;">
              </div>
              <div>
                <label style="display:block; font-size:12px; font-weight:700; margin-bottom:4px;">الصلاحية</label>
                <input type="text" id="pkgOffValInput" placeholder="مثال: 30 يوم" style="width:100%; padding:10px 12px; border:1px solid var(--border-light); border-radius:10px;">
              </div>
            </div>
            <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:6px;">
              <button class="btn-bank-action" onclick="app.closeModal('pkgOfferModal')">إلغاء</button>
              <button class="btn-primary" onclick="app.submitOfferModal()" style="padding:9px 22px;">حفظ الباقة</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
    }

    document.getElementById('pkgOfferModalTitle').innerHTML = `<i class="fa-solid fa-box-open"></i> ${offerIdx >= 0 ? 'تعديل الباقة' : 'إضافة باقة جديدة'}`;
    document.getElementById('pkgOffNameInput').value = item.offerName || item.name || item.category || '';
    document.getElementById('pkgOffPriceInput').value = item.price || '';
    document.getElementById('pkgOffCodeInput').value = item.offertype || item.packageCode || item.packageid || item.code || item.num || item.offerId || '';
    document.getElementById('pkgOffDataInput').value = item.data || '-';
    document.getElementById('pkgOffMinInput').value = item.minutes || '-';
    document.getElementById('pkgOffSmsInput').value = item.sms || '-';
    document.getElementById('pkgOffValInput').value = item.validity || item.days || 'شهر';
    overlay.classList.add('active');
  }

  submitOfferModal() {
    const { catIdx, offerIdx } = this._editOfferTarget || { catIdx: -1, offerIdx: -1 };
    const offerName = (document.getElementById('pkgOffNameInput')?.value || '').trim();
    const price = Number(document.getElementById('pkgOffPriceInput')?.value || 0) || 0;
    const code = (document.getElementById('pkgOffCodeInput')?.value || '').trim();
    const data = (document.getElementById('pkgOffDataInput')?.value || '-').trim() || '-';
    const minutes = (document.getElementById('pkgOffMinInput')?.value || '-').trim() || '-';
    const sms = (document.getElementById('pkgOffSmsInput')?.value || '-').trim() || '-';
    const validity = (document.getElementById('pkgOffValInput')?.value || '').trim();

    if (!offerName || price <= 0) {
      window.showToast('يرجى إدخال اسم الباقة والسعر الصحيح', 'warning');
      return;
    }

    const newItem = {
      offerName,
      name: offerName,
      category: offerName,
      price,
      offerId: code || ('off_' + Date.now()),
      offertype: code,
      packageid: code,
      packageCode: code,
      code,
      num: code || String(price),
      data,
      minutes,
      sms,
      validity,
      days: validity
    };

    this._telecomCatalog = this._telecomCatalog || {};
    this._telecomCatalog[this._selectedPkgCompany] = this._telecomCatalog[this._selectedPkgCompany] || {};

    if (catIdx >= 0) {
      const cats = this._telecomCatalog[this._selectedPkgCompany][this._selectedPkgSection] || [];
      if (!cats[catIdx]) return;
      cats[catIdx].offers = Array.isArray(cats[catIdx].offers) ? [...cats[catIdx].offers] : [];
      if (offerIdx >= 0) cats[catIdx].offers[offerIdx] = newItem;
      else cats[catIdx].offers.push(newItem);
    } else {
      const list = Array.isArray(this._telecomCatalog[this._selectedPkgCompany][this._selectedPkgSection])
        ? [...this._telecomCatalog[this._selectedPkgCompany][this._selectedPkgSection]]
        : [];
      if (offerIdx >= 0) list[offerIdx] = newItem;
      else list.push(newItem);
      this._telecomCatalog[this._selectedPkgCompany][this._selectedPkgSection] = list;
    }

    this.closeModal('pkgOfferModal');
    this.drawPackagesCatalogUI();
    this.savePackagesCatalog(true);
  }

  deletePkgOffer(catIdx, offerIdx) {
    const compData = this._telecomCatalog?.[this._selectedPkgCompany] || {};
    if (catIdx >= 0) {
      compData[this._selectedPkgSection]?.[catIdx]?.offers?.splice(offerIdx, 1);
    } else {
      compData[this._selectedPkgSection]?.splice(offerIdx, 1);
    }
    this.drawPackagesCatalogUI();
    this.savePackagesCatalog(true);
  }

  async savePackagesCatalog(silent = false) {
    const btn = document.getElementById('saveCatalogBtn');
    const orig = btn?.innerHTML || '';
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري الحفظ...';
    }
    try {
      await window.firebaseService.saveTelecomCatalog(this._telecomCatalog || {});
      window.showToast(
        silent ? 'تم الحفظ ونشر التعديل تلقائياً' : 'تم حفظ ونشر الباقات والأيقونات للتطبيق بنجاح (0 قراءات إضافية)!',
        'success'
      );
    } catch (e) {
      window.showToast(e.message || 'تعذر حفظ الباقات', 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = orig;
      }
    }
  }

  // =========================================================
  // إدارة مالكين الشبكات في صفحة العملاء
  // =========================================================

  switchCustomersSubTab(tab) {
    this._customersSubTab = tab === 'network_owners' ? 'network_owners' : 'regular';
    const pageContent = document.getElementById('pageContentContainer');
    if (pageContent) pageContent.innerHTML = this.renderCustomersView();
    if (this._customersSubTab === 'network_owners' && !this._networkOwnersData?.loaded) {
      this.ensureNetworkOwnersLoaded(true);
    }
  }

  setNetworkOwnersFilter(filter) {
    this._networkOwnersFilter = filter || 'all';
    const pageContent = document.getElementById('pageContentContainer');
    if (pageContent && (this.currentView === 'customers' || this.currentView === 'customer-balances')) {
      pageContent.innerHTML = this.renderCustomersView();
    }
  }

  setNetworkWithdrawFilter(filter) {
    this._networkWithdrawFilter = filter || 'all';
    const pageContent = document.getElementById('pageContentContainer');
    if (pageContent && (this.currentView === 'customers' || this.currentView === 'customer-balances')) {
      pageContent.innerHTML = this.renderCustomersView();
    }
  }

  async ensureNetworkOwnersLoaded(force = false) {
    if (!this.firebase) return;
    if (this._networkOwnersData.loading) return;
    if (this._networkOwnersData.loaded && !force) return;

    this._networkOwnersData.loading = true;
    this._networkOwnersData.error = '';
    try {
      const [networks, withdrawals, freshCustomers] = await Promise.all([
        this.firebase.fetchAllLocalNetworks(),
        this.firebase.fetchAllNetworkWithdrawals().catch(() => []),
        force ? this.firebase.fetchCustomers(true).catch(() => null) : Promise.resolve(null)
      ]);
      if (Array.isArray(freshCustomers)) {
        this.engine.getState().customers = freshCustomers;
      }
      this._networkOwnersData = {
        loaded: true,
        loading: false,
        error: '',
        networks: Array.isArray(networks) ? networks : [],
        withdrawals: Array.isArray(withdrawals) ? withdrawals : []
      };
    } catch (e) {
      this._networkOwnersData = {
        loaded: true,
        loading: false,
        error: e?.message || 'تعذر جلب الشبكات',
        networks: this._networkOwnersData.networks || [],
        withdrawals: this._networkOwnersData.withdrawals || []
      };
    }

    if (this.currentView === 'customers' || this.currentView === 'customer-balances') {
      const pageContent = document.getElementById('pageContentContainer');
      if (pageContent) pageContent.innerHTML = this.renderCustomersView();
    }
  }

  _escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  _netStatusBadge(status, isSalesPaused = false) {
    const s = String(status || '').toLowerCase();
    if (s === 'approved' || s === 'مقبول' || s === 'موافق' || s === 'نشطة') {
      return isSalesPaused
        ? '<span class="status-pill" style="background:rgba(245,158,11,0.14);color:#b45309;border:1px solid rgba(245,158,11,0.35);">معتمدة (متوقفة مؤقتاً)</span>'
        : '<span class="status-pill active">معتمدة ونشطة</span>';
    }
    if (s === 'rejected' || s === 'مرفوض') {
      return '<span class="status-pill" style="background:rgba(239,68,68,0.12);color:#dc2626;border:1px solid rgba(239,68,68,0.3);">مرفوضة</span>';
    }
    return '<span class="status-pill" style="background:rgba(217,119,6,0.12);color:#d97706;border:1px solid rgba(217,119,6,0.35);">طلب جديد (قيد الانتظار)</span>';
  }

  renderNetworkOwnersTab(allCustomers) {
    const noData = this._networkOwnersData || {};
    if (noData.loading && !noData.loaded) {
      return `<div class="content-box" style="text-align:center;padding:42px;">
        <i class="fa-solid fa-spinner fa-spin" style="font-size:26px;color:var(--primary);"></i>
        <div style="margin-top:10px;font-weight:700;color:var(--text-muted);">جاري تحميل مالكين الشبكات وطلبات السحب...</div>
      </div>`;
    }

    const custMap = new Map();
    (allCustomers || []).forEach(c => {
      if (c.id) custMap.set(c.id, c);
      if (c.uid) custMap.set(c.uid, c);
    });
    const networks = noData.networks || [];
    const withdrawals = noData.withdrawals || [];

    const pendingNets = networks.filter(n => n.status === 'pending');
    const approvedNets = networks.filter(n => ['approved', 'مقبول', 'موافق', 'نشطة'].includes(n.status));
    const pendingWds = withdrawals.filter(w => w.status === 'pending');
    const approvedWds = withdrawals.filter(w => w.status === 'approved');
    const failedWds = withdrawals.filter(w => w.status === 'failed');

    const filter = this._networkOwnersFilter || 'all';
    let filteredNets = networks;
    if (filter === 'pending') filteredNets = pendingNets;
    else if (filter === 'approved') filteredNets = approvedNets;

    const wdFilter = this._networkWithdrawFilter || 'all';
    let filteredWds = withdrawals;
    if (wdFilter === 'pending') filteredWds = pendingWds;
    else if (wdFilter === 'approved') filteredWds = approvedWds;
    else if (wdFilter === 'failed') filteredWds = failedWds;

    return `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:16px;">
        <div class="content-box" style="padding:14px 16px;">
          <div style="font-size:12px;color:var(--text-muted);">إجمالي الشبكات المسجلة</div>
          <div style="font-size:22px;font-weight:900;margin-top:4px;">${networks.length}</div>
        </div>
        <div class="content-box" style="padding:14px 16px;">
          <div style="font-size:12px;color:var(--text-muted);">طلبات إضافة شبكة (قيد الانتظار)</div>
          <div style="font-size:22px;font-weight:900;color:#d97706;margin-top:4px;">${pendingNets.length}</div>
        </div>
        <div class="content-box" style="padding:14px 16px;">
          <div style="font-size:12px;color:var(--text-muted);">الشبكات المعتمدة</div>
          <div style="font-size:22px;font-weight:900;color:#059669;margin-top:4px;">${approvedNets.length}</div>
        </div>
        <div class="content-box" style="padding:14px 16px;">
          <div style="font-size:12px;color:var(--text-muted);">طلبات سحب رصيد (معلقة)</div>
          <div style="font-size:22px;font-weight:900;color:#dc2626;margin-top:4px;">${pendingWds.length}</div>
        </div>
      </div>

      <div class="content-box">
        <div class="box-title-row" style="flex-wrap:wrap;gap:10px;">
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn-bank-action" onclick="app.setNetworkOwnersFilter('all')"
              style="${filter === 'all' ? 'background:var(--primary);color:#fff;border-color:var(--primary);' : ''}">
              الكل (${networks.length})
            </button>
            <button class="btn-bank-action" onclick="app.setNetworkOwnersFilter('pending')"
              style="${filter === 'pending' ? 'background:#d97706;color:#fff;border-color:#d97706;' : ''}">
              طلبات إضافة شبكة (${pendingNets.length})
            </button>
            <button class="btn-bank-action" onclick="app.setNetworkOwnersFilter('approved')"
              style="${filter === 'approved' ? 'background:#059669;color:#fff;border-color:#059669;' : ''}">
              الشبكات المعتمدة (${approvedNets.length})
            </button>
            <button class="btn-bank-action" onclick="app.setNetworkOwnersFilter('withdrawals')"
              style="${filter === 'withdrawals' ? 'background:#0f172a;color:#fff;border-color:#0f172a;' : ''}">
              طلبات سحب الرصيد (${withdrawals.length})
            </button>
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            ${filter !== 'withdrawals' ? `
              <input type="text" placeholder="بحث باسم الشبكة أو المالك..." oninput="app.filterCustomersTable(this.value)"
                class="form-control" style="width:240px;border-radius:20px;font-size:12.5px;" />
            ` : ''}
            <button class="btn-bank-action" onclick="app.ensureNetworkOwnersLoaded(true)" title="تحديث من السيرفر">
              <i class="fa-solid fa-rotate"></i> تحديث
            </button>
          </div>
        </div>

        ${filter === 'withdrawals' ? `
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;">
            <button class="btn-bank-action" onclick="app.setNetworkWithdrawFilter('all')" style="${wdFilter === 'all' ? 'background:var(--primary);color:#fff;' : ''}">الكل (${withdrawals.length})</button>
            <button class="btn-bank-action" onclick="app.setNetworkWithdrawFilter('pending')" style="${wdFilter === 'pending' ? 'background:#d97706;color:#fff;' : ''}">قيد الانتظار (${pendingWds.length})</button>
            <button class="btn-bank-action" onclick="app.setNetworkWithdrawFilter('approved')" style="${wdFilter === 'approved' ? 'background:#059669;color:#fff;' : ''}">مقبولة (${approvedWds.length})</button>
            <button class="btn-bank-action" onclick="app.setNetworkWithdrawFilter('failed')" style="${wdFilter === 'failed' ? 'background:#dc2626;color:#fff;' : ''}">مرفوضة (${failedWds.length})</button>
          </div>
          <div class="table-responsive">
            <table class="finance-table">
              <thead>
                <tr>
                  <th>رقم العملية</th>
                  <th>مالك الشبكة</th>
                  <th>المبلغ</th>
                  <th>التفاصيل / البنك</th>
                  <th>الحالة</th>
                  <th>إجراء</th>
                </tr>
              </thead>
              <tbody>
                ${filteredWds.length === 0 ? `<tr><td colspan="6" style="text-align:center;padding:24px;color:var(--text-muted);">لا توجد طلبات سحب في هذا التصنيف</td></tr>` : filteredWds.map(w => {
                  const owner = custMap.get(w.ownerUid) || {};
                  const statusBadge = w.status === 'approved'
                    ? '<span class="status-pill active">مقبولة</span>'
                    : w.status === 'failed'
                    ? '<span class="status-pill" style="background:rgba(239,68,68,0.12);color:#dc2626;">مرفوضة</span>'
                    : '<span class="status-pill" style="background:rgba(217,119,6,0.12);color:#d97706;">قيد الانتظار</span>';
                  return `<tr>
                    <td style="font-family:monospace;font-weight:700;">#${this._escapeHtml(w.operationId)}</td>
                    <td>
                      <div style="font-weight:800;">${this._escapeHtml(owner.name || w.ownerName || w.ownerUid)}</div>
                      <div style="font-size:11px;color:var(--text-muted);">${this._escapeHtml(owner.phone || '')}</div>
                    </td>
                    <td class="trx-amount-cell">${Number(w.amount || 0).toLocaleString()} ريال</td>
                    <td style="font-size:12px;">
                      ${this._escapeHtml(w.bankName || w.bank || w.note || w.notes || '—')}
                      ${w.reason ? `<div style="color:#dc2626;font-size:11px;margin-top:2px;">السبب: ${this._escapeHtml(w.reason)}</div>` : ''}
                    </td>
                    <td>${statusBadge}</td>
                    <td>
                      ${w.status === 'pending' ? `
                        <div style="display:flex;gap:6px;flex-wrap:wrap;">
                          <button class="btn-bank-action" style="color:#059669;border-color:rgba(5,150,105,0.4);" onclick="app.handleWithdrawalDecision('${w.ownerUid}','${w.operationId}','approved')">موافقة</button>
                          <button class="btn-bank-action" style="color:#dc2626;border-color:rgba(220,38,38,0.4);" onclick="app.handleWithdrawalDecision('${w.ownerUid}','${w.operationId}','failed')">رفض</button>
                        </div>
                      ` : '<span style="font-size:11.5px;color:var(--text-muted);">تمت المعالجة</span>'}
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : `
          <div class="table-responsive">
            <table class="finance-table" id="customersMainTable">
              <thead>
                <tr>
                  <th>الشبكة</th>
                  <th>المالك والهاتف</th>
                  <th>العنوان / المنطقة</th>
                  <th>رصيد المالك</th>
                  <th>الفئات</th>
                  <th>الحالة</th>
                  <th>طلبات السحب</th>
                  <th>إدارة وتحكم</th>
                </tr>
              </thead>
              <tbody>
                ${filteredNets.length === 0 ? `<tr><td colspan="8" style="text-align:center;padding:24px;color:var(--text-muted);">لا توجد شبكات في هذا التصنيف</td></tr>` : filteredNets.map(n => {
                  const owner = custMap.get(n.ownerUid) || {};
                  const ownerId = owner.id || n.ownerUid;
                  const isSuspended = owner.status === 'suspended' || owner.isSuspended;
                  const ownerPendingWds = pendingWds.filter(w => w.ownerUid === n.ownerUid).length;
                  return `<tr style="cursor:pointer;" onclick="app.showCustomerDetails('${ownerId}')" title="اضغط لعرض كشف حساب وعمليات مالك الشبكة">
                    <td>
                      <div style="font-weight:800;color:var(--text-main);">${this._escapeHtml(n.name)}</div>
                      <div style="font-size:11px;color:var(--text-muted);">${this._escapeHtml(n.networkId)}</div>
                    </td>
                    <td>
                      <div style="font-weight:700;">${this._escapeHtml(owner.name || n.ownerName || 'مالك شبكة')}</div>
                      <div style="font-size:11.5px;font-family:monospace;color:var(--text-muted);">${this._escapeHtml(owner.phone || '')}</div>
                    </td>
                    <td style="font-size:12.5px;">${this._escapeHtml(n.location || `${n.governorate} ${n.city}`.trim() || '—')}</td>
                    <td class="trx-amount-cell positive">${Number(owner.balance || 0).toLocaleString()} ريال</td>
                    <td><span class="tag-pill">${(n.categories || []).length} فئات</span></td>
                    <td>${this._netStatusBadge(n.status, n.isSalesPaused)}</td>
                    <td>${ownerPendingWds > 0 ? `<span class="tag-pill" style="background:rgba(220,38,38,0.12);color:#dc2626;">${ownerPendingWds} معلق</span>` : '—'}</td>
                    <td onclick="event.stopPropagation();">
                      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                        <button class="btn-bank-action" onclick="event.stopPropagation(); app.showCustomerDetails('${ownerId}')" title="كشف الحساب والعمليات">
                          <i class="fa-solid fa-file-invoice"></i> كشف
                        </button>
                        <button class="btn-bank-action" style="color:var(--primary);" onclick="event.stopPropagation(); app.openRechargeForCustomer('${ownerId}')" title="شحن رصيد المالك">
                          <i class="fa-solid fa-bolt"></i> شحن
                        </button>
                        <button class="btn-bank-action" style="color:#d97706; border-color:rgba(217,119,6,0.35); background:rgba(217,119,6,0.08);" onclick="event.stopPropagation(); app.openWithdrawForCustomer('${ownerId}')" title="سحب من رصيد المالك">
                          <i class="fa-solid fa-hand-holding-dollar"></i> سحب
                        </button>
                        ${isSuspended
                          ? `<button class="btn-bank-action" style="color:#059669; border-color:rgba(5,150,105,0.35); background:rgba(5,150,105,0.08);" onclick="event.stopPropagation(); app.toggleCustomerSuspendConfirm('${ownerId}', false)" title="إعادة تفعيل الحساب">
                              <i class="fa-solid fa-circle-check"></i> تفعيل
                            </button>`
                          : `<button class="btn-bank-action" style="color:#ea580c; border-color:rgba(234,88,12,0.35); background:rgba(234,88,12,0.08);" onclick="event.stopPropagation(); app.toggleCustomerSuspendConfirm('${ownerId}', true)" title="توقيف الحساب">
                              <i class="fa-solid fa-ban"></i> توقيف
                            </button>`}
                        <button class="btn-bank-action" style="color:#ef4444; border-color:rgba(239,68,68,0.35); background:rgba(239,68,68,0.08);" onclick="event.stopPropagation(); app.deleteCustomerConfirm('${ownerId}')" title="حذف العميل وعملياته">
                          <i class="fa-solid fa-trash-can"></i> حذف
                        </button>
                        ${n.status === 'pending' ? `
                          <button class="btn-bank-action" style="color:#059669;border-color:rgba(5,150,105,0.4);" onclick="event.stopPropagation(); app.handleApproveNetwork('${n.ownerUid}','${n.networkId}')">
                            <i class="fa-solid fa-check"></i> موافقة
                          </button>
                          <button class="btn-bank-action" style="color:#dc2626;border-color:rgba(220,38,38,0.4);" onclick="event.stopPropagation(); app.handleRejectNetwork('${n.ownerUid}','${n.networkId}')">
                            <i class="fa-solid fa-xmark"></i> رفض
                          </button>
                        ` : ''}
                        <button class="btn-bank-action" style="color:var(--primary);border-color:var(--primary);" onclick="event.stopPropagation(); app.openNetworkOwnerModal('${n.ownerUid}','${n.networkId}')">
                          <i class="fa-solid fa-sliders"></i> إدارة الشبكة
                        </button>
                      </div>
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    `;
  }

  async handleApproveNetwork(ownerUid, networkId) {
    const net = (this._networkOwnersData.networks || []).find(n => n.ownerUid === ownerUid && n.networkId === networkId);
    if (!net) return;
    const ok = await window.confirm(`هل تريد اعتماد وتفعيل شبكة "${net.name}" وإرسال إشعار سحابي للمالك؟`, 'اعتماد شبكة');
    if (!ok) return;
    const owner = (this.engine.getState().customers || []).find(c => c.id === ownerUid || c.uid === ownerUid);
    try {
      await this.firebase.approveLocalNetwork({
        ownerUid,
        networkId,
        docPath: net.docPath || '',
        networkName: net.name,
        fcmToken: owner?.fcmToken || ''
      });
      window.showToast('تم اعتماد الشبكة وإرسال الإشعار السحابي للمالك بنجاح.', 'success');
      await this.ensureNetworkOwnersLoaded(true);
    } catch (e) {
      window.showToast(e.message || 'تعذر اعتماد الشبكة', 'error');
    }
  }

  async handleRejectNetwork(ownerUid, networkId) {
    const net = (this._networkOwnersData.networks || []).find(n => n.ownerUid === ownerUid && n.networkId === networkId);
    if (!net) return;
    const reason = window.prompt(`أدخل سبب رفض شبكة "${net.name}":`, 'البيانات غير مكتملة');
    if (!reason || !reason.trim()) return;
    const owner = (this.engine.getState().customers || []).find(c => c.id === ownerUid || c.uid === ownerUid);
    try {
      await this.firebase.rejectLocalNetwork({
        ownerUid,
        networkId,
        docPath: net.docPath || '',
        networkName: net.name,
        reason: reason.trim(),
        fcmToken: owner?.fcmToken || ''
      });
      window.showToast('تم رفض الشبكة وإرسال الإشعار السحابي للمالك.', 'success');
      await this.ensureNetworkOwnersLoaded(true);
    } catch (e) {
      window.showToast(e.message || 'تعذر رفض الشبكة', 'error');
    }
  }

  async handleWithdrawalDecision(ownerUid, operationId, newStatus, insideModal = false) {
    let reason = '';
    if (newStatus === 'failed') {
      const input = window.prompt('أدخل سبب رفض طلب السحب (سيتم إرجاع المبلغ لمحفظة المالك):', 'تعذر التحويل للحساب المحدد');
      if (input === null) return;
      reason = input;
    } else {
      const ok = await window.confirm('هل تريد الموافقة على طلب السحب وإرسال إشعار سحابي لمالك الشبكة؟', 'الموافقة على السحب');
      if (!ok) return;
    }
    const owner = (this.engine.getState().customers || []).find(c => c.id === ownerUid || c.uid === ownerUid);
    try {
      await this.firebase.updateNetworkWithdrawalStatus({
        ownerUid,
        operationId,
        newStatus,
        reason,
        fcmToken: owner?.fcmToken || ''
      });
      window.showToast(
        newStatus === 'approved' ? 'تمت الموافقة وإرسال الإشعار السحابي.' : 'تم رفض الطلب وإعادة الرصيد وإرسال الإشعار السحابي.',
        'success'
      );
      await this.ensureNetworkOwnersLoaded(true);
      if (insideModal && this._networkModalState) {
        this.renderNetworkOwnerModalContent();
      }
    } catch (e) {
      window.showToast(e.message || 'تعذر تحديث طلب السحب', 'error');
    }
  }

  async openNetworkOwnerModal(ownerUid, networkId, initialTab = 'categories') {
    const net = (this._networkOwnersData.networks || []).find(n => n.ownerUid === ownerUid && n.networkId === networkId);
    if (!net) return;

    let modal = document.getElementById('networkOwnerManageModal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'networkOwnerManageModal';
      modal.className = 'modal-overlay';
      modal.innerHTML = '<div class="modal-dialog" style="max-width:900px;width:95%;background:#ffffff;border-radius:18px;box-shadow:0 24px 60px rgba(15,23,42,0.28);overflow:hidden;" id="networkOwnerModalBody"></div>';
      document.body.appendChild(modal);
    }

    this._networkModalState = {
      ownerUid,
      networkId,
      tab: initialTab,
      cardFilter: 'all',
      withdrawFilter: 'all',
      cardsLoading: true,
      cards: []
    };
    this.openModal('networkOwnerManageModal');
    this.renderNetworkOwnerModalContent();

    try {
      const cards = await this.firebase.fetchNetworkCards(ownerUid, networkId);
      if (this._networkModalState && this._networkModalState.networkId === networkId) {
        this._networkModalState.cards = cards;
        this._networkModalState.cardsLoading = false;
        this.renderNetworkOwnerModalContent();
      }
    } catch (e) {
      if (this._networkModalState) {
        this._networkModalState.cardsLoading = false;
        this.renderNetworkOwnerModalContent();
      }
    }
  }

  setNetworkModalTab(tab) {
    if (!this._networkModalState) return;
    this._networkModalState.tab = tab;
    this.renderNetworkOwnerModalContent();
  }

  renderNetworkOwnerModalContent() {
    const st = this._networkModalState;
    const container = document.getElementById('networkOwnerModalBody');
    if (!st || !container) return;

    const net = (this._networkOwnersData.networks || []).find(n => n.ownerUid === st.ownerUid && n.networkId === st.networkId);
    if (!net) return;
    const owner = (this.engine.getState().customers || []).find(c => c.id === st.ownerUid || c.uid === st.ownerUid) || {};
    const ownerWds = (this._networkOwnersData.withdrawals || []).filter(w => w.ownerUid === st.ownerUid);

    const cards = st.cards || [];
    const availCards = cards.filter(c => c.u !== true && c.isUsed !== true);
    const soldCards = cards
      .filter(c => c.u === true || c.isUsed === true)
      .sort((a, b) => {
        const ta = Date.parse(a.soldAt || '') || 0;
        const tb = Date.parse(b.soldAt || '') || 0;
        return tb - ta;
      });
    const formatSoldAt = (raw) => {
      if (!raw) return '—';
      const d = new Date(raw);
      if (isNaN(d.getTime())) return String(raw);
      const days = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
      const dayName = days[d.getDay()];
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      let h = d.getHours();
      const ampm = h >= 12 ? 'م' : 'ص';
      h = h % 12 || 12;
      const min = String(d.getMinutes()).padStart(2, '0');
      return `${dayName} ${dd}/${mm}/${yyyy} - ${h}:${min} ${ampm}`;
    };
    const totalSales = soldCards.reduce((s, c) => s + (Number(c.p ?? c.price ?? 0) || 0), 0);
    const ownerShare = Math.round(soldCards.reduce((s, c) => {
      if (c.net !== undefined && c.net !== null && !isNaN(Number(c.net))) return s + Number(c.net);
      return s + (Number(c.p ?? c.price ?? 0) || 0) * 0.90;
    }, 0));

    const catMap = {};
    (net.categories || []).forEach(c => { catMap[String(c.id || '')] = c.name || ''; });

    let bodyHtml = '';
    if (st.tab === 'categories') {
      const cats = net.categories || [];
      bodyHtml = cats.length === 0
        ? '<div style="text-align:center;padding:24px;color:var(--text-muted);">لا توجد فئات مضافة لهذه الشبكة.</div>'
        : `<table class="finance-table"><thead><tr><th>الفئة</th><th>السعر</th><th>الكروت المتاحة</th><th>الكروت المباعة</th></tr></thead><tbody>
            ${cats.map(cat => {
              const cid = String(cat.id || '');
              const av = availCards.filter(c => String(c.cat ?? c.categoryId ?? '') === cid).length;
              const sd = soldCards.filter(c => String(c.cat ?? c.categoryId ?? '') === cid).length;
              return `<tr>
                <td style="font-weight:800;">${this._escapeHtml(cat.name)}</td>
                <td>${Number(cat.price || 0).toLocaleString()} ريال</td>
                <td><span class="status-pill active">${av}</span></td>
                <td><span class="tag-pill">${sd}</span></td>
              </tr>`;
            }).join('')}
          </tbody></table>`;
    } else if (st.tab === 'cards') {
      if (st.cardsLoading) {
        bodyHtml = '<div style="text-align:center;padding:24px;"><i class="fa-solid fa-spinner fa-spin"></i> جاري تحميل الكروت...</div>';
      } else {
        const cf = st.cardFilter || 'all';
        const showCards = cf === 'available' ? availCards : cf === 'sold' ? soldCards : cards;
        bodyHtml = `
          <div style="display:flex;gap:8px;margin-bottom:12px;">
            <button class="btn-bank-action" onclick="app._networkModalState.cardFilter='all';app.renderNetworkOwnerModalContent()" style="${cf==='all'?'background:var(--primary);color:#fff;':''}">الكل (${cards.length})</button>
            <button class="btn-bank-action" onclick="app._networkModalState.cardFilter='available';app.renderNetworkOwnerModalContent()" style="${cf==='available'?'background:#059669;color:#fff;':''}">متاحة (${availCards.length})</button>
            <button class="btn-bank-action" onclick="app._networkModalState.cardFilter='sold';app.renderNetworkOwnerModalContent()" style="${cf==='sold'?'background:#0f172a;color:#fff;':''}">مباعة (${soldCards.length})</button>
          </div>
          <div style="max-height:340px;overflow-y:auto;">
            <table class="finance-table"><thead><tr><th>رقم الكرت</th><th>الفئة</th><th>السعر</th><th>الحالة</th><th>تاريخ البيع</th></tr></thead><tbody>
              ${showCards.slice(0, 150).map(c => {
                const used = c.u === true || c.isUsed === true;
                const catName = c.categoryName || catMap[String(c.cat ?? c.categoryId ?? '')] || 'فئة';
                return `<tr>
                  <td style="font-family:monospace;font-weight:700;">${this._escapeHtml(c.c || c.cardNo || '')}</td>
                  <td>${this._escapeHtml(catName)}</td>
                  <td>${Number(c.p ?? c.price ?? 0).toLocaleString()} ر.ي</td>
                  <td>${used ? '<span class="tag-pill">مباع</span>' : '<span class="status-pill active">متاح</span>'}</td>
                  <td style="font-size:11.5px;color:var(--text-muted);">${this._escapeHtml(formatSoldAt(c.soldAt))}</td>
                </tr>`;
              }).join('')}
            </tbody></table>
          </div>`;
      }
    } else if (st.tab === 'sales') {
      bodyHtml = `
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:14px;">
          <div class="content-box" style="padding:12px;"><div style="font-size:11.5px;color:var(--text-muted);">عدد الكروت المباعة</div><div style="font-size:20px;font-weight:900;">${soldCards.length}</div></div>
          <div class="content-box" style="padding:12px;"><div style="font-size:11.5px;color:var(--text-muted);">إجمالي المبيعات</div><div style="font-size:20px;font-weight:900;color:var(--primary);">${totalSales.toLocaleString()} ر.ي</div></div>
          <div class="content-box" style="padding:12px;"><div style="font-size:11.5px;color:var(--text-muted);">صافي حصة المالك (90%)</div><div style="font-size:20px;font-weight:900;color:#059669;">${ownerShare.toLocaleString()} ر.ي</div></div>
        </div>
        <div style="max-height:300px;overflow-y:auto;">
          <table class="finance-table"><thead><tr><th>رقم الكرت</th><th>الفئة</th><th>السعر</th><th>وقت البيع</th></tr></thead><tbody>
            ${soldCards.length === 0 ? '<tr><td colspan="4" style="text-align:center;padding:20px;color:var(--text-muted);">لا توجد مبيعات حتى الآن</td></tr>' : soldCards.slice(0, 100).map(c => `<tr>
              <td style="font-family:monospace;">${this._escapeHtml(c.c || c.cardNo || '')}</td>
              <td>${this._escapeHtml(c.categoryName || catMap[String(c.cat ?? c.categoryId ?? '')] || 'فئة')}</td>
              <td>${Number(c.p ?? c.price ?? 0).toLocaleString()} ر.ي</td>
              <td style="font-size:11.5px;font-weight:600;">${this._escapeHtml(formatSoldAt(c.soldAt))}</td>
            </tr>`).join('')}
          </tbody></table>
        </div>`;
    } else if (st.tab === 'settings') {
      bodyHtml = `
        <div class="form-group" style="margin-bottom:12px;">
          <label style="font-weight:700;display:block;margin-bottom:6px;">اسم الشبكة</label>
          <input type="text" id="netEditNameInput" class="form-control" value="${this._escapeHtml(net.name)}" />
        </div>
        <div class="form-group" style="margin-bottom:12px;">
          <label style="font-weight:700;display:block;margin-bottom:6px;">عنوان / موقع الشبكة</label>
          <input type="text" id="netEditLocationInput" class="form-control" value="${this._escapeHtml(net.location)}" />
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-weight:700;margin:14px 0;cursor:pointer;">
          <input type="checkbox" id="netEditPausedCheck" ${net.isSalesPaused ? 'checked' : ''} />
          إيقاف مبيعات الشبكة مؤقتاً
        </label>
        <div style="display:flex;gap:10px;justify-content:space-between;flex-wrap:wrap;margin-top:18px;">
          <button type="button" onclick="app.saveNetworkModalSettings()" style="background:var(--primary);color:#fff;border:none;padding:10px 22px;border-radius:10px;font-weight:800;font-size:13.5px;cursor:pointer;">
            <i class="fa-solid fa-floppy-disk"></i> حفظ التغييرات
          </button>
          <button type="button" onclick="app.deleteNetworkFromModal()" style="background:#fef2f2;color:#dc2626;border:1px solid #fecaca;padding:10px 18px;border-radius:10px;font-weight:800;font-size:13px;cursor:pointer;">
            <i class="fa-solid fa-trash"></i> حذف الشبكة نهائياً
          </button>
        </div>`;
    } else if (st.tab === 'withdrawals') {
      const wf = st.withdrawFilter || 'all';
      const list = wf === 'all' ? ownerWds : ownerWds.filter(w => w.status === wf);
      bodyHtml = `
        <div style="display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap;">
          <button class="btn-bank-action" onclick="app._networkModalState.withdrawFilter='all';app.renderNetworkOwnerModalContent()" style="${wf==='all'?'background:var(--primary);color:#fff;':''}">الكل (${ownerWds.length})</button>
          <button class="btn-bank-action" onclick="app._networkModalState.withdrawFilter='pending';app.renderNetworkOwnerModalContent()" style="${wf==='pending'?'background:#d97706;color:#fff;':''}">قيد الانتظار</button>
          <button class="btn-bank-action" onclick="app._networkModalState.withdrawFilter='approved';app.renderNetworkOwnerModalContent()" style="${wf==='approved'?'background:#059669;color:#fff;':''}">مقبولة</button>
          <button class="btn-bank-action" onclick="app._networkModalState.withdrawFilter='failed';app.renderNetworkOwnerModalContent()" style="${wf==='failed'?'background:#dc2626;color:#fff;':''}">مرفوضة</button>
        </div>
        <table class="finance-table"><thead><tr><th>رقم العملية</th><th>المبلغ</th><th>التفاصيل</th><th>الحالة</th><th>إجراء</th></tr></thead><tbody>
          ${list.length === 0 ? '<tr><td colspan="5" style="text-align:center;padding:20px;color:var(--text-muted);">لا توجد طلبات سحب</td></tr>' : list.map(w => {
            const sb = w.status === 'approved' ? '<span class="status-pill active">مقبولة</span>'
              : w.status === 'failed' ? '<span class="status-pill" style="background:rgba(239,68,68,0.12);color:#dc2626;">مرفوضة</span>'
              : '<span class="status-pill" style="background:rgba(217,119,6,0.12);color:#d97706;">قيد الانتظار</span>';
            return `<tr>
              <td style="font-family:monospace;">#${this._escapeHtml(w.operationId)}</td>
              <td class="trx-amount-cell">${Number(w.amount || 0).toLocaleString()} ر.ي</td>
              <td style="font-size:12px;">${this._escapeHtml(w.bankName || w.bank || w.note || '—')}</td>
              <td>${sb}</td>
              <td>${w.status === 'pending' ? `
                <button class="btn-bank-action" style="color:#059669;" onclick="app.handleWithdrawalDecision('${st.ownerUid}','${w.operationId}','approved',true)">موافقة</button>
                <button class="btn-bank-action" style="color:#dc2626;" onclick="app.handleWithdrawalDecision('${st.ownerUid}','${w.operationId}','failed',true)">رفض</button>
              ` : '—'}</td>
            </tr>`;
          }).join('')}
        </tbody></table>`;
    }

    const tabBtnStyle = (active) =>
      `padding:8px 14px;border-radius:10px;font-size:12.5px;font-weight:800;cursor:pointer;border:1px solid ${active ? 'var(--primary)' : '#cbd5e1'};background:${active ? 'var(--primary)' : '#f8fafc'};color:${active ? '#ffffff' : '#0f172a'};`;

    container.innerHTML = `
      <div class="modal-header" style="display:flex;justify-content:space-between;align-items:center;padding:16px 20px;background:#f8fafc;border-bottom:1px solid #e2e8f0;">
        <div>
          <h3 style="margin:0;font-size:17px;color:#0f172a;">${this._escapeHtml(net.name)}</h3>
          <div style="font-size:12px;color:#64748b;margin-top:3px;">
            المالك: ${this._escapeHtml(owner.name || net.ownerName || st.ownerUid)} | الرصيد: <strong style="color:var(--primary);">${Number(owner.balance || 0).toLocaleString()} ر.ي</strong>
          </div>
        </div>
        <button class="modal-close" onclick="app.closeModal('networkOwnerManageModal')" style="font-size:24px;line-height:1;background:#fff;border:1px solid #e2e8f0;width:34px;height:34px;border-radius:50%;cursor:pointer;">&times;</button>
      </div>
      <div class="modal-body" style="padding:18px 20px;max-height:76vh;overflow-y:auto;background:#ffffff;color:#0f172a;">
        <div style="display:flex;gap:8px;flex-wrap:wrap;border-bottom:1px solid #e2e8f0;padding-bottom:12px;margin-bottom:16px;">
          <button type="button" onclick="app.setNetworkModalTab('categories')" style="${tabBtnStyle(st.tab==='categories')}">الفئات (${(net.categories||[]).length})</button>
          <button type="button" onclick="app.setNetworkModalTab('cards')" style="${tabBtnStyle(st.tab==='cards')}">الكروت (${cards.length})</button>
          <button type="button" onclick="app.setNetworkModalTab('sales')" style="${tabBtnStyle(st.tab==='sales')}">المبيعات (${soldCards.length})</button>
          <button type="button" onclick="app.setNetworkModalTab('settings')" style="${tabBtnStyle(st.tab==='settings')}">الإعدادات</button>
          <button type="button" onclick="app.setNetworkModalTab('withdrawals')" style="${tabBtnStyle(st.tab==='withdrawals')}">طلبات السحب (${ownerWds.length})</button>
        </div>
        ${bodyHtml}
      </div>
    `;
  }

  async saveNetworkModalSettings() {
    const st = this._networkModalState;
    if (!st) return;
    const name = document.getElementById('netEditNameInput')?.value?.trim() || '';
    const location = document.getElementById('netEditLocationInput')?.value?.trim() || '';
    const isSalesPaused = Boolean(document.getElementById('netEditPausedCheck')?.checked);
    if (!name) {
      window.showToast('يرجى إدخال اسم الشبكة.', 'error');
      return;
    }
    const net = (this._networkOwnersData.networks || []).find(n => n.ownerUid === st.ownerUid && n.networkId === st.networkId);
    try {
      await this.firebase.updateLocalNetworkSettings({
        ownerUid: st.ownerUid,
        networkId: st.networkId,
        docPath: net?.docPath || '',
        name,
        location,
        isSalesPaused
      });
      window.showToast('تم حفظ إعدادات الشبكة بنجاح.', 'success');
      await this.ensureNetworkOwnersLoaded(true);
      this.renderNetworkOwnerModalContent();
    } catch (e) {
      window.showToast(e.message || 'تعذر حفظ الإعدادات', 'error');
    }
  }

  async deleteNetworkFromModal() {
    const st = this._networkModalState;
    if (!st) return;
    const net = (this._networkOwnersData.networks || []).find(n => n.ownerUid === st.ownerUid && n.networkId === st.networkId);
    if (!net) return;
    const ok = await window.confirm(`تحذير: هل أنت متأكد من حذف شبكة "${net.name}" وكافة كروتها نهائياً؟`, 'حذف الشبكة نهائياً', 'danger');
    if (!ok) return;
    const owner = (this.engine.getState().customers || []).find(c => c.id === st.ownerUid || c.uid === st.ownerUid);
    try {
      await this.firebase.deleteLocalNetwork({
        ownerUid: st.ownerUid,
        networkId: st.networkId,
        docPath: net.docPath || '',
        networkName: net.name,
        fcmToken: owner?.fcmToken || ''
      });
      this.closeModal('networkOwnerManageModal');
      window.showToast('تم حذف الشبكة وإشعار المالك بنجاح.', 'success');
      await this.ensureNetworkOwnersLoaded(true);
    } catch (e) {
      window.showToast(e.message || 'تعذر حذف الشبكة', 'error');
    }
  }

  async _callPendingWalletApi(payload) {
    const sessionToken = window.authManager?.getSessionToken?.() || '';
    const res = await fetch('/api/wallet', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-session': sessionToken,
      },
      body: JSON.stringify(payload || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `خطأ في الخادم (${res.status})`);
    }
    return data;
  }

  async renderWhatsAppWebView() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;
    if (!this._waTheme) this._waTheme = localStorage.getItem('wa_web_theme') || 'dark';
    if (!this._waFilter) this._waFilter = 'all';
    if (!this._waSearch) this._waSearch = '';
    if (!this._waContacts) this._waContacts = [];
    if (!this._waMessages) this._waMessages = [];

    const dark = this._waTheme === 'dark';
    const bgMain = dark ? '#111b21' : '#f0f2f5';
    const bgSidebar = dark ? '#111b21' : '#ffffff';
    const bgHeader = dark ? '#202c33' : '#f0f2f5';
    const bgChat = dark ? '#0b141a' : '#efeae2';
    const bgInput = dark ? '#2a3942' : '#ffffff';
    const borderCol = dark ? '#222e35' : '#d1d7db';
    const textMain = dark ? '#e9edef' : '#111b21';
    const textMuted = dark ? '#8696a0' : '#667781';
    const doodleOpacity = dark ? '0.06' : '0.08';
    const doodleFill = dark ? '%23ffffff' : '%23000000';
    const doodleSvg = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120' viewBox='0 0 120 120'%3E%3Cg fill='none' stroke='${doodleFill}' stroke-opacity='${doodleOpacity}' stroke-width='1.5'%3E%3Ccircle cx='22' cy='24' r='8'/%3E%3Cpath d='M65 18l10 16H55z'/%3E%3Crect x='88' y='68' width='16' height='16' rx='4'/%3E%3Cpath d='M18 82c6-8 14-8 20 0'/%3E%3Cpath d='M92 22c4 0 8 4 8 8s-4 8-8 8'/%3E%3C/g%3E%3C/svg%3E`;

    pageContent.innerHTML = `
      <div id="waWebRoot" style="display:flex; height:calc(100vh - 76px); min-height:580px; margin:-16px; border-top:1px solid ${borderCol}; overflow:hidden; background:${bgMain}; color:${textMain}; font-family:'Segoe UI',Tahoma,Arial,sans-serif;">
        <!-- القائمة الجانبية (العملاء) -->
        <div style="width:360px; min-width:300px; border-left:1px solid ${borderCol}; background:${bgSidebar}; display:flex; flex-direction:column;">
          <div style="padding:10px 16px; height:59px; box-sizing:border-box; background:${bgHeader}; display:flex; align-items:center; justify-content:space-between; border-bottom:1px solid ${borderCol};">
            <div style="display:flex; align-items:center; gap:10px;">
              <i class="fa-brands fa-whatsapp" style="color:#25d366; font-size:24px;"></i>
              <span style="font-weight:700; font-size:17px; letter-spacing:0;">WhatsApp</span>
            </div>
            <div style="display:flex; align-items:center; gap:6px;">
              <button type="button" onclick="app.toggleWhatsAppTheme()" title="تبديل المظهر (فاتح / داكن)" style="background:none; border:none; color:${textMuted}; border-radius:50%; width:34px; height:34px; cursor:pointer; font-size:15px; display:flex; align-items:center; justify-content:center;">
                <i class="fa-solid ${dark ? 'fa-sun' : 'fa-moon'}"></i>
              </button>
              <button type="button" onclick="const r=document.getElementById('waWebRoot'); if(r){ if(!document.fullscreenElement){r.requestFullscreen?.();}else{document.exitFullscreen?.();} }" title="ملء الشاشة" style="background:none; border:none; color:${textMuted}; border-radius:50%; width:34px; height:34px; cursor:pointer; font-size:14px; display:flex; align-items:center; justify-content:center;">
                <i class="fa-solid fa-expand"></i>
              </button>
              <button type="button" onclick="app.loadWhatsAppContacts()" title="تحديث" style="background:none; border:none; color:${textMuted}; border-radius:50%; width:34px; height:34px; cursor:pointer; font-size:14px; display:flex; align-items:center; justify-content:center;">
                <i class="fa-solid fa-rotate"></i>
              </button>
            </div>
          </div>
          <div style="padding:8px 12px 10px; border-bottom:1px solid ${borderCol};">
            <div style="display:flex; align-items:center; gap:10px; background:${bgHeader}; border-radius:8px; padding:0 12px; height:36px;">
              <i class="fa-solid fa-magnifying-glass" style="color:${textMuted}; font-size:13px;"></i>
              <input id="waSearchInput" type="text" value="${this.escapeHtml(this._waSearch)}" oninput="app._waSearch=this.value; app.paintWhatsAppContacts();" placeholder="البحث عن دردشة..." style="width:100%; border:none; background:transparent; color:${textMain}; font-size:13px; outline:none;" />
            </div>
            <div style="display:flex; gap:6px; margin-top:8px;">
              <button type="button" onclick="app._waFilter='all'; app.renderWhatsAppFilterBtns(); app.paintWhatsAppContacts();" data-wafilter="all" style="padding:5px 12px; border-radius:999px; border:none; cursor:pointer; font-size:12px; font-weight:600; background:${this._waFilter === 'all' ? (dark ? '#0a332c' : '#e7fce3') : bgHeader}; color:${this._waFilter === 'all' ? '#00a884' : textMuted};">الكل</button>
              <button type="button" onclick="app._waFilter='unread'; app.renderWhatsAppFilterBtns(); app.paintWhatsAppContacts();" data-wafilter="unread" style="padding:5px 12px; border-radius:999px; border:none; cursor:pointer; font-size:12px; font-weight:600; background:${this._waFilter === 'unread' ? (dark ? '#0a332c' : '#e7fce3') : bgHeader}; color:${this._waFilter === 'unread' ? '#00a884' : textMuted};">غير مقروء</button>
              <button type="button" onclick="app._waFilter='blocked'; app.renderWhatsAppFilterBtns(); app.paintWhatsAppContacts();" data-wafilter="blocked" style="padding:5px 12px; border-radius:999px; border:none; cursor:pointer; font-size:12px; font-weight:600; background:${this._waFilter === 'blocked' ? 'rgba(239,68,68,0.18)' : bgHeader}; color:${this._waFilter === 'blocked' ? '#ef4444' : textMuted};">المحظورين</button>
            </div>
          </div>
          <div id="waContactsList" style="flex:1; overflow-y:auto;">
            <div style="text-align:center; padding:30px; color:${textMuted}; font-size:13px;">جاري تحميل المحادثات...</div>
          </div>
        </div>

        <!-- نافذة المحادثة -->
        <div style="flex:1; display:flex; flex-direction:column; background-color:${bgChat}; background-image:url(\"${doodleSvg}\");">
          <div id="waChatHeader" style="padding:10px 16px; height:59px; box-sizing:border-box; background:${bgHeader}; border-bottom:1px solid ${borderCol}; display:flex; align-items:center; justify-content:space-between;">
            <span style="color:${textMuted}; font-size:13.5px;">اختر محادثة من القائمة لعرضها والرد عليها</span>
          </div>
          <div id="waChatMessages" style="flex:1; overflow-y:auto; padding:16px 48px; display:flex; flex-direction:column; gap:4px;">
          </div>
          <div id="waChatComposer" style="padding:10px 16px; background:${bgHeader}; border-top:1px solid ${borderCol}; display:none; align-items:center; gap:10px;">
            <input id="waReplyInput" type="text" onkeydown="if(event.key==='Enter'){app.sendWhatsAppManualReply();}" placeholder="اكتب رسالة" style="flex:1; padding:10px 14px; border-radius:8px; border:none; background:${bgInput}; color:${textMain}; font-size:14px; outline:none;" />
            <button type="button" id="waSendBtn" onclick="app.sendWhatsAppManualReply()" style="background:none; color:${textMuted}; border:none; width:40px; height:40px; border-radius:50%; font-size:18px; cursor:pointer; display:flex; align-items:center; justify-content:center;">
              <i class="fa-solid fa-paper-plane" style="color:#00a884;"></i>
            </button>
          </div>
        </div>
      </div>
    `;
    await this.loadWhatsAppContacts();
  }

  renderWhatsAppFilterBtns() {
    const dark = this._waTheme === 'dark';
    const bgHeader = dark ? '#202c33' : '#f0f2f5';
    const textMuted = dark ? '#8696a0' : '#667781';
    document.querySelectorAll('[data-wafilter]').forEach(btn => {
      const f = btn.getAttribute('data-wafilter');
      const active = f === this._waFilter;
      if (f === 'blocked') {
        btn.style.background = active ? 'rgba(239,68,68,0.18)' : bgHeader;
        btn.style.color = active ? '#ef4444' : textMuted;
      } else {
        btn.style.background = active ? (dark ? '#0a332c' : '#e7fce3') : bgHeader;
        btn.style.color = active ? '#00a884' : textMuted;
      }
    });
  }

  toggleWhatsAppTheme() {
    this._waTheme = this._waTheme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('wa_web_theme', this._waTheme);
    this.renderWhatsAppWebView();
  }

  async _callWaInboxApi(payload) {
    const res = await fetch('/api/whatsapp-webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-session': window.authManager?.getSessionToken?.() || ''
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok || !data?.ok) throw new Error(data?.error || 'خطأ في الاتصال');
    return data;
  }

  async loadWhatsAppContacts() {
    try {
      const data = await this._callWaInboxApi({ adminAction: 'list_contacts' });
      this._waContacts = Array.isArray(data.contacts) ? data.contacts : [];
      this.paintWhatsAppContacts();
      if (this._waSelectedPhone) {
        this.openWhatsAppChat(this._waSelectedPhone, { silent: true });
      }
    } catch (e) {
      const el = document.getElementById('waContactsList');
      if (el) el.innerHTML = `<div style="text-align:center; padding:24px; color:#ef4444;">${this.escapeHtml(e.message)}</div>`;
    }
  }

  paintWhatsAppContacts() {
    const el = document.getElementById('waContactsList');
    if (!el) return;
    const dark = this._waTheme === 'dark';
    const borderCol = dark ? '#222e35' : '#e2e8f0';
    const textMain = dark ? '#e9edef' : '#111b21';
    const textMuted = dark ? '#8696a0' : '#667781';
    const activeBg = dark ? '#2a3942' : '#f0f2f5';
    const q = String(this._waSearch || '').trim().toLowerCase();

    const filtered = (this._waContacts || []).filter(c => {
      if (!c) return false;
      if (this._waFilter === 'unread' && Number(c.unread || 0) <= 0) return false;
      if (this._waFilter === 'blocked' && !c.blocked) return false;
      if (q && !`${c.name || ''} ${c.phone || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (filtered.length === 0) {
      el.innerHTML = `<div style="text-align:center; padding:30px; color:${textMuted}; font-size:13px;">لا توجد محادثات مطابقة</div>`;
      return;
    }

    el.innerHTML = filtered.map(c => {
      const isSelected = this._waSelectedPhone === c.phone;
      const timeStr = c.lastAt ? new Date(c.lastAt).toLocaleTimeString('ar-YE', { hour: '2-digit', minute: '2-digit' }) : '';
      return `
        <div onclick="app.openWhatsAppChat('${this.escapeHtml(c.phone)}')" style="padding:12px 14px; border-bottom:1px solid ${borderCol}; cursor:pointer; background:${isSelected ? activeBg : 'transparent'}; display:flex; align-items:center; gap:12px;">
          <div style="width:42px; height:42px; border-radius:50%; background:${c.blocked ? '#ef4444' : '#00a884'}; color:#fff; display:flex; align-items:center; justify-content:center; font-weight:800; flex-shrink:0;">
            <i class="fa-solid ${c.blocked ? 'fa-ban' : 'fa-user'}"></i>
          </div>
          <div style="flex:1; min-width:0;">
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <span style="font-weight:700; font-size:14px; color:${textMain}; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${this.escapeHtml(c.name || c.phone)}</span>
              <span style="font-size:11px; color:${Number(c.unread || 0) > 0 ? '#00a884' : textMuted};">${this.escapeHtml(timeStr)}</span>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; margin-top:3px;">
              <span style="font-size:12.5px; color:${textMuted}; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${this.escapeHtml(c.lastMessage || c.phone)}</span>
              ${Number(c.unread || 0) > 0 ? `<span style="background:#00a884; color:#fff; font-size:11px; font-weight:800; padding:1px 7px; border-radius:999px;">${c.unread}</span>` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  async openWhatsAppChat(phone, { silent = false } = {}) {
    this._waSelectedPhone = phone;
    this.paintWhatsAppContacts();
    const header = document.getElementById('waChatHeader');
    const msgsEl = document.getElementById('waChatMessages');
    const composer = document.getElementById('waChatComposer');
    if (!header || !msgsEl || !composer) return;

    if (!silent) {
      msgsEl.innerHTML = `<div style="text-align:center; padding:30px; color:#8696a0;">جاري تحميل الرسائل...</div>`;
    }

    try {
      const data = await this._callWaInboxApi({ adminAction: 'get_chat', phone });
      const contact = data.contact || { phone, name: phone };
      this._waMessages = Array.isArray(data.messages) ? data.messages : [];
      const idx = (this._waContacts || []).findIndex(c => c && c.phone === phone);
      if (idx >= 0) {
        this._waContacts[idx] = { ...this._waContacts[idx], unread: 0 };
        this.paintWhatsAppContacts();
      }

      const lastInMs = contact.lastInboundAt ? new Date(contact.lastInboundAt).getTime() : 0;
      const within24h = lastInMs > 0 && (Date.now() - lastInMs) < 24 * 60 * 60 * 1000;
      const dark = this._waTheme === 'dark';
      const textMain = dark ? '#e9edef' : '#111b21';
      const textMuted = dark ? '#8696a0' : '#667781';

      header.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="width:40px; height:40px; border-radius:50%; background:${contact.blocked ? '#ef4444' : '#00a884'}; color:#fff; display:flex; align-items:center; justify-content:center; font-weight:800;">
            <i class="fa-solid ${contact.blocked ? 'fa-ban' : 'fa-user'}"></i>
          </div>
          <div>
            <div style="font-weight:800; font-size:14.5px; color:${textMain};">${this.escapeHtml(contact.name || phone)}</div>
            <div style="font-size:11.5px; color:${textMuted};">
              ${this.escapeHtml(phone)} •
              <span style="color:${within24h ? '#10b981' : '#f59e0b'}; font-weight:700;">
                ${within24h ? 'نافذة 24 ساعة مفتوحة (رد مجاني)' : 'انتهت نافذة 24 ساعة'}
              </span>
            </div>
          </div>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <button type="button" onclick="app.toggleBlockWhatsAppContact('${this.escapeHtml(phone)}')" style="padding:6px 12px; border-radius:8px; border:1px solid ${contact.blocked ? '#10b981' : '#ef4444'}; background:transparent; color:${contact.blocked ? '#10b981' : '#ef4444'}; font-size:12px; font-weight:700; cursor:pointer;">
            <i class="fa-solid ${contact.blocked ? 'fa-unlock' : 'fa-ban'}"></i> ${contact.blocked ? 'فك الحظر' : 'حظر'}
          </button>
          <button type="button" onclick="app.clearWhatsAppChat('${this.escapeHtml(phone)}')" style="padding:6px 12px; border-radius:8px; border:1px solid #64748b; background:transparent; color:${textMuted}; font-size:12px; font-weight:700; cursor:pointer;">
            <i class="fa-solid fa-trash"></i> مسح المحادثة
          </button>
        </div>
      `;

      const inBubbleBg = dark ? '#202c33' : '#ffffff';
      const outBubbleBg = dark ? '#005c4b' : '#d9fdd3';
      const timeColor = dark ? 'rgba(233,237,239,0.6)' : 'rgba(17,27,33,0.55)';
      msgsEl.innerHTML = this._waMessages.length === 0
        ? `<div style="text-align:center; padding:40px; color:${textMuted};">لا توجد رسائل في هذه المحادثة</div>`
        : this._waMessages.map(m => {
            const isOut = m.dir === 'out';
            const tStr = m.at ? new Date(m.at).toLocaleTimeString('ar-YE', { hour: 'numeric', minute: '2-digit' }) : '';
            const cleanText = this.escapeHtml(String(m.text || '').trim());
            const radius = isOut ? '0 8px 8px 8px' : '8px 0 8px 8px';
            return `<div style="display:flex; justify-content:${isOut ? 'flex-start' : 'flex-end'}; margin-bottom:2px;"><div style="max-width:65%; width:fit-content; padding:6px 10px 6px 10px; border-radius:${radius}; background:${isOut ? outBubbleBg : inBubbleBg}; color:${textMain}; font-size:14.2px; line-height:1.42; box-shadow:0 1px 0.5px rgba(11,20,26,0.13);"><span style="white-space:pre-wrap; word-break:break-word;">${cleanText}</span><span style="display:inline-flex; align-items:center; gap:3px; font-size:11px; color:${timeColor}; margin-right:8px; float:left; margin-top:4px;">${this.escapeHtml(tStr)}${isOut ? ' <i class="fa-solid fa-check-double" style="color:#53bdeb; font-size:11px;"></i>' : ''}</span></div></div>`;
          }).join('');
      msgsEl.scrollTop = msgsEl.scrollHeight;
      composer.style.display = within24h && !contact.blocked ? 'flex' : 'none';
    } catch (e) {
      msgsEl.innerHTML = `<div style="text-align:center; padding:30px; color:#ef4444;">${this.escapeHtml(e.message)}</div>`;
    }
  }

  async sendWhatsAppManualReply() {
    const input = document.getElementById('waReplyInput');
    const btn = document.getElementById('waSendBtn');
    const text = String(input?.value || '').trim();
    const phone = this._waSelectedPhone;
    if (!phone || !text) return;
    btn.disabled = true;
    try {
      await this._callWaInboxApi({ adminAction: 'send_manual', phone, text });
      input.value = '';
      await this.openWhatsAppChat(phone, { silent: true });
    } catch (e) {
      window.showToast(e.message || 'تعذر الإرسال', 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async toggleBlockWhatsAppContact(phone) {
    try {
      const data = await this._callWaInboxApi({ adminAction: 'toggle_block', phone });
      window.showToast(data.blocked ? 'تم حظر العميل بنجاح' : 'تم فك حظر العميل', 'success');
      await this.loadWhatsAppContacts();
    } catch (e) {
      window.showToast(e.message || 'تعذر التحديث', 'error');
    }
  }

  async clearWhatsAppChat(phone) {
    if (!confirm('هل تريد مسح جميع رسائل هذه المحادثة؟')) return;
    try {
      await this._callWaInboxApi({ adminAction: 'clear_chat', phone });
      window.showToast('تم مسح المحادثة', 'success');
      await this.loadWhatsAppContacts();
    } catch (e) {
      window.showToast(e.message || 'تعذر المسح', 'error');
    }
  }

  async renderPendingTransactionsView() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;
    if (!this._pendingFilterSource) this._pendingFilterSource = 'all';
    pageContent.innerHTML = `
      <div class="page-header" style="flex-wrap:wrap; gap:14px;">
        <div class="page-title-box">
          <h1 style="display:flex; align-items:center; gap:10px;">
            <i class="fa-solid fa-clock-rotate-left" style="color:#d97706;"></i>
            العمليات المعلقة والفاشلة
          </h1>
        </div>
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <button class="btn-primary" onclick="app.loadPendingTransactions()" style="padding:9px 18px; border-radius:10px; font-weight:700;">
            <i class="fa-solid fa-rotate"></i> تحديث
          </button>
        </div>
      </div>

      <div class="content-box">
        <div class="box-title-row" style="margin-bottom:14px;">
          <h3><i class="fa-solid fa-clock-rotate-left" style="color:#d97706; margin-left:8px;"></i> سجل العمليات المعلقة والفاشلة</h3>
          <div style="display:flex; flex-wrap:wrap; gap:8px;" id="pendingFilterGroup">
            <button type="button" class="rates-tab-btn ${this._pendingFilterSource === 'all' ? 'active' : ''}" onclick="app.setPendingFilter('all', this)">الكل</button>
            <button type="button" class="rates-tab-btn ${this._pendingFilterSource === 'pending' ? 'active' : ''}" onclick="app.setPendingFilter('pending', this)">قيد الانتظار</button>
            <button type="button" class="rates-tab-btn ${this._pendingFilterSource === 'deposits' ? 'active' : ''}" onclick="app.setPendingFilter('deposits', this)"><i class="fa-solid fa-building-columns" style="margin-left:4px;"></i> الإيداعات</button>
            <button type="button" class="rates-tab-btn ${this._pendingFilterSource === 'failed' ? 'active' : ''}" onclick="app.setPendingFilter('failed', this)">الفاشلة</button>
            <button type="button" class="rates-tab-btn ${this._pendingFilterSource === 'auto' ? 'active' : ''}" onclick="app.setPendingFilter('auto', this)">المزود الآلي</button>
            <button type="button" class="rates-tab-btn ${this._pendingFilterSource === 'manual' ? 'active' : ''}" onclick="app.setPendingFilter('manual', this)">الخدمات اليدوية</button>
          </div>
        </div>
        <div id="pendingDepositBankFilterRow" style="display:${this._pendingFilterSource === 'deposits' ? 'flex' : 'none'}; flex-wrap:wrap; gap:8px; margin-bottom:14px; padding:10px 12px; background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; align-items:center;">
          <span style="font-size:12px; font-weight:800; color:var(--text-muted); margin-left:6px;">البنك / الصرافة:</span>
          <button type="button" class="rates-tab-btn ${(!this._pendingDepositBankFilter || this._pendingDepositBankFilter === 'all') ? 'active' : ''}" onclick="app.setPendingDepositBankFilter('all', this)">الكل</button>
          <button type="button" class="rates-tab-btn ${this._pendingDepositBankFilter === 'mashqas' ? 'active' : ''}" onclick="app.setPendingDepositBankFilter('mashqas', this)">العمقي / المشقاص</button>
          <button type="button" class="rates-tab-btn ${this._pendingDepositBankFilter === 'kuraimi' ? 'active' : ''}" onclick="app.setPendingDepositBankFilter('kuraimi', this)">الكريمي</button>
        </div>
        <div id="pendingTransactionsTableWrap">
          <div style="text-align:center; padding:32px; color:var(--text-muted);">
            <i class="fa-solid fa-spinner fa-spin" style="margin-left:6px;"></i> جاري تحميل العمليات المعلقة...
          </div>
        </div>
      </div>
    `;
    this.loadPendingTransactions();
  }

  setPendingFilter(filter, btnEl) {
    this._pendingFilterSource = filter || 'all';
    document.querySelectorAll('#pendingFilterGroup .rates-tab-btn').forEach(b => b.classList.remove('active'));
    if (btnEl) btnEl.classList.add('active');
    const bankRow = document.getElementById('pendingDepositBankFilterRow');
    if (bankRow) bankRow.style.display = this._pendingFilterSource === 'deposits' ? 'flex' : 'none';
    this.renderPendingTableOnly();
  }

  setPendingDepositBankFilter(bankFilter, btnEl) {
    this._pendingDepositBankFilter = bankFilter || 'all';
    document.querySelectorAll('#pendingDepositBankFilterRow .rates-tab-btn').forEach(b => b.classList.remove('active'));
    if (btnEl) btnEl.classList.add('active');
    this.renderPendingTableOnly();
  }

  async loadPendingTransactions() {
    const wrap = document.getElementById('pendingTransactionsTableWrap');
    if (wrap) {
      wrap.innerHTML = '<div style="text-align:center; padding:32px; color:var(--text-muted);"><i class="fa-solid fa-spinner fa-spin" style="margin-left:6px;"></i> جاري تحميل العمليات المعلقة...</div>';
    }
    try {
      const data = await this._callPendingWalletApi({ action: 'list_pending_admin' });
      this._pendingTransactionsCache = Array.isArray(data.list) ? data.list : [];
      this.renderPendingTableOnly();
    } catch (e) {
      if (wrap) {
        wrap.innerHTML = `<div style="text-align:center; padding:28px; color:#dc2626; font-weight:700;">${this.escapeHtml(e.message || 'تعذر تحميل العمليات المعلقة')}</div>`;
      }
    }
  }

  renderPendingTableOnly() {
    const wrap = document.getElementById('pendingTransactionsTableWrap');
    if (!wrap) return;
    const filter = this._pendingFilterSource || 'all';
    const bankFilter = this._pendingDepositBankFilter || 'all';
    const raw = Array.isArray(this._pendingTransactionsCache) ? this._pendingTransactionsCache : [];
    const list = raw.filter(item => {
      if (filter === 'all') return true;
      const isDepositItem = item.type === 'deposit' || item.cat === 'إيداع' || /تغذية|إيداع/.test(`${item.t || ''} ${item.op || ''}`);
      if (filter === 'deposits') {
        if (!isDepositItem) return false;
        if (bankFilter === 'all') return true;
        const bankText = `${item.net || ''} ${item.bankName || ''} ${item.t || ''} ${item.note || ''}`.toLowerCase();
        if (bankFilter === 'mashqas') return /مشقاص|عمقي|omqy|mashqas/.test(bankText);
        if (bankFilter === 'kuraimi') return /كريمي|kuraimi|mfloos/.test(bankText);
        return true;
      }
      const isFailedItem = String(item.s || '').toLowerCase() === 'failed' || String(item.r || '') === 'فاشلة';
      if (filter === 'failed') return isFailedItem;
      if (filter === 'pending') return !isFailedItem;
      const isMan = item.source === 'manual' || /كهرباء|ماء|تغذية|تحويل/.test(`${item.t || ''} ${item.op || ''}`);
      return filter === 'manual' ? isMan : !isMan;
    });

    if (list.length === 0) {
      wrap.innerHTML = `
        <div style="text-align:center; padding:40px; color:#059669; font-weight:700;">
          <i class="fa-solid fa-circle-check" style="font-size:28px; display:block; margin-bottom:8px;"></i>
          لا توجد عمليات معلقة أو فاشلة حالياً
        </div>
      `;
      return;
    }

    const rowsHtml = list.map(item => {
      const tid = String(item.transid || item.id || '').trim();
      const uid = String(item.uid || item.customerId || '').trim();
      const isMan = item.source === 'manual' || /كهرباء|ماء|تغذية|تحويل/.test(`${item.t || ''} ${item.op || ''}`);
      const isFailedItem = String(item.s || '').toLowerCase() === 'failed' || String(item.r || '') === 'فاشلة';
      const dt = item.d ? new Date(item.d).toLocaleString('ar-YE') : '-';
      const safeTid = this.escapeHtml(tid);
      const safeUid = this.escapeHtml(uid);
      const amt = Math.abs(Number(item.a || 0));
      const reasonText = String(item.reason || '').trim();
      const statusBadge = isFailedItem
        ? `<span style="display:inline-block; background:rgba(239,68,68,0.12); color:#dc2626; padding:3px 9px; border-radius:8px; font-size:11.5px; font-weight:800;">فاشلة</span>${reasonText ? `<div style="font-size:10.5px; color:#b91c1c; margin-top:3px; max-width:190px; white-space:normal;">${this.escapeHtml(reasonText)}</div>` : ''}`
        : `<span style="display:inline-block; background:rgba(245,158,11,0.14); color:#b45309; padding:3px 9px; border-radius:8px; font-size:11.5px; font-weight:800;">قيد الانتظار</span>`;
      return `
        <tr>
          <td style="font-size:11.5px; white-space:nowrap; color:var(--text-muted);">${this.escapeHtml(dt)}</td>
          <td style="white-space:nowrap; font-weight:700; color:var(--text-main);">${this.escapeHtml(item.customerName || uid || 'عميل')}</td>
          <td style="white-space:nowrap; font-weight:700; color:#0284c7;">
            <span style="background:rgba(2,132,199,0.1); padding:3px 8px; border-radius:8px; font-size:11.5px;">${this.escapeHtml(item.t || item.op || '-')}</span>
          </td>
          <td dir="ltr" style="font-family:monospace; font-size:11.5px; color:var(--text-main); white-space:nowrap;">${this.escapeHtml(item.p || '—')}</td>
          <td style="font-weight:800; white-space:nowrap; color:${isFailedItem ? '#dc2626' : '#d97706'};">${amt.toLocaleString()} ريال</td>
          <td dir="ltr" style="font-family:monospace; font-size:11.5px; color:var(--text-muted); white-space:nowrap;">${safeTid}</td>
          <td style="white-space:nowrap;">${statusBadge}</td>
          <td style="white-space:nowrap;">
            <span style="display:inline-block; background:${isMan ? 'rgba(245,158,11,0.14)' : 'rgba(2,132,199,0.12)'}; color:${isMan ? '#b45309' : '#0369a1'}; padding:3px 10px; border-radius:8px; font-size:11.5px; font-weight:700;">
              ${isMan ? 'يدوية' : 'آلية'}
            </span>
          </td>
          <td style="white-space:nowrap;">
            <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
              ${isFailedItem
                ? `<button type="button" class="btn-bank-action" style="color:#dc2626; border-color:rgba(220,38,38,0.4); background:rgba(220,38,38,0.08); padding:4px 9px; font-size:11.5px;" onclick="app.removePendingTxFromAdmin('${safeTid}',this)"><i class="fa-solid fa-trash-can"></i> إزالة</button>`
                : (item.type === 'deposit' || item.cat === 'إيداع' || /تغذية|إيداع/.test(`${item.t || ''} ${item.op || ''}`))
                  ? `<button type="button" class="btn-bank-action" style="color:#10b981; border-color:rgba(16,185,129,0.4); background:rgba(16,185,129,0.08); padding:4px 9px; font-size:11.5px;" onclick="app.approvePendingDeposit('${safeUid}','${safeTid}')">اعتماد (بنك / وكيل)</button>
                     <button type="button" class="btn-bank-action" style="color:#ef4444; border-color:rgba(239,68,68,0.4); background:rgba(239,68,68,0.08); padding:4px 9px; font-size:11.5px;" onclick="app.rejectPendingDeposit('${safeUid}','${safeTid}')">إلغاء</button>`
                  : `${!isMan ? `<button type="button" class="btn-bank-action" style="color:#0284c7; border-color:rgba(2,132,199,0.4); background:rgba(2,132,199,0.08); padding:4px 9px; font-size:11.5px;" onclick="app.checkPendingTxFromAdmin('${safeTid}','${safeUid}',this)"><i class="fa-solid fa-magnifying-glass"></i> فحص</button>` : ''}
                     <button type="button" class="btn-bank-action" style="color:#10b981; border-color:rgba(16,185,129,0.4); background:rgba(16,185,129,0.08); padding:4px 9px; font-size:11.5px;" onclick="app.resolvePendingTxFromAdmin('${safeTid}','${safeUid}','completed',this)">ناجحة</button>
                     <button type="button" class="btn-bank-action" style="color:#ef4444; border-color:rgba(239,68,68,0.4); background:rgba(239,68,68,0.08); padding:4px 9px; font-size:11.5px;" onclick="app.resolvePendingTxFromAdmin('${safeTid}','${safeUid}','failed',this)">فاشلة</button>`}
            </div>
          </td>
        </tr>
      `;
    }).join('');

    wrap.innerHTML = `
      <div class="table-responsive" style="border:1px solid var(--border-light); border-radius:var(--radius-sm);">
        <table class="finance-table" style="margin:0; font-size:12.5px; width:100%;">
          <thead>
            <tr>
              <th>التاريخ</th>
              <th>العميل</th>
              <th>الخدمة</th>
              <th>الرقم</th>
              <th>المبلغ</th>
              <th>رقم العملية</th>
              <th>الحالة</th>
              <th>النوع</th>
              <th>الإجراء</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
  }

  async removePendingTxFromAdmin(transid, btnEl) {
    if (btnEl) btnEl.disabled = true;
    try {
      await this._callPendingWalletApi({ action: 'remove_pending_admin', transid });
      window.showToast('تمت إزالة العملية من القائمة', 'success');
      await this.loadPendingTransactions();
    } catch (e) {
      window.showToast(e.message || 'تعذر إزالة العملية', 'error');
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
  }

  async checkPendingTxFromAdmin(transid, uid, btnEl) {
    if (btnEl) btnEl.disabled = true;
    try {
      const res = await this._callPendingWalletApi({
        action: 'check_pending_status',
        transid,
        uid,
      });
      window.showToast(res.message || 'تم الفحص', res.status === 'failed' ? 'warning' : 'success');
      await this.loadPendingTransactions();
    } catch (e) {
      window.showToast(e.message || 'تعذر فحص العملية', 'error');
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
  }

  async resolvePendingTxFromAdmin(transid, uid, status, btnEl) {
    const isCompleted = status === 'completed';
    const title = isCompleted ? 'تحويل العملية إلى ناجحة' : 'تحويل العملية إلى فاشلة';
    const label = isCompleted
      ? 'هل تريد اعتماد هذه العملية كناجحة؟'
      : 'هل تريد تحويل هذه العملية إلى فاشلة وإرجاع المبلغ تلقائياً إلى رصيد العميل؟';
    const ok = await window.showAppConfirm(label, title, isCompleted ? 'primary' : 'danger');
    if (!ok) return;
    if (btnEl) btnEl.disabled = true;
    try {
      const res = await this._callPendingWalletApi({
        action: 'resolve_pending_admin',
        transid,
        uid,
        status,
      });
      window.showToast(res.message || 'تم التحديث', 'success');
      await this.loadPendingTransactions();
    } catch (e) {
      window.showToast(e.message || 'تعذر تنفيذ الإجراء', 'error');
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
  }
  async renderAiSupportView() {
    const pageContent = document.getElementById('pageContentContainer');
    if (!pageContent) return;
    pageContent.innerHTML = `
      <div style="max-width:620px; margin:16px auto;">
        <div class="card" style="padding:28px; border-radius:20px; border:1px solid #e2e8f0; box-shadow:0 8px 24px rgba(15,23,42,0.05);">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:24px;">
            <div style="display:flex; align-items:center; gap:12px;">
              <div style="width:46px; height:46px; border-radius:14px; background:linear-gradient(135deg,#6366f1,#4f46e5); display:flex; align-items:center; justify-content:center; color:#fff; font-size:20px; box-shadow:0 6px 14px rgba(99,102,241,0.28);">
                <i class="fa-solid fa-robot"></i>
              </div>
              <h2 style="margin:0; font-size:20px; font-weight:800; color:var(--text-main, #0f172a);">الذكاء الاصطناعي</h2>
            </div>
            <span id="aiStatusBadge" style="padding:6px 16px; border-radius:20px; font-size:12.5px; font-weight:800; background:#f1f5f9; color:#64748b;">
              مغلق
            </span>
          </div>

          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:16px; padding:16px 18px; margin-bottom:20px; display:flex; align-items:center; justify-content:space-between; gap:16px;">
            <span style="font-weight:800; font-size:15px; color:#1e293b;">تفعيل الرد بالذكاء الاصطناعي</span>
            <label style="position:relative; display:inline-block; width:54px; height:30px; flex-shrink:0; cursor:pointer; margin:0;">
              <input type="checkbox" id="aiSupportEnabledToggle" style="opacity:0; width:0; height:0;" onchange="window.app.updateAiStatusBadge()" />
              <span id="aiToggleTrack" style="position:absolute; inset:0; background:#cbd5e1; border-radius:30px; transition:0.25s;"></span>
              <span id="aiToggleThumb" style="position:absolute; top:3px; left:3px; width:24px; height:24px; background:#fff; border-radius:50%; transition:0.25s; box-shadow:0 2px 4px rgba(0,0,0,0.18);"></span>
            </label>
          </div>

          <div style="margin-bottom:22px;">
            <label style="display:block; font-weight:800; font-size:14px; color:#1e293b; margin-bottom:8px;">مفتاح Gemini API</label>
            <div style="display:flex; gap:8px;">
              <input type="password" id="aiGeminiApiKeyInput" class="form-control" placeholder="AIzaSy..." dir="ltr" style="flex:1; height:46px; border-radius:12px; font-size:14px;" />
              <button type="button" class="btn-secondary" onclick="const i=document.getElementById('aiGeminiApiKeyInput'); i.type=i.type==='password'?'text':'password';" style="width:46px; height:46px; border-radius:12px; display:flex; align-items:center; justify-content:center;">
                <i class="fa-solid fa-eye"></i>
              </button>
            </div>
          </div>

          <button type="button" id="saveAiSupportBtn" class="btn-primary" onclick="window.app.saveAiSupportSettings()" style="width:100%; height:48px; font-size:15px; font-weight:800; border-radius:14px; background:linear-gradient(135deg,#6366f1,#4f46e5); border:none;">
            <i class="fa-solid fa-floppy-disk" style="margin-left:6px;"></i> حفظ
          </button>
        </div>
      </div>
    `;

    try {
      const cfg = await window.firebaseService.fetchAppConfig();
      const enabled = Boolean(cfg && cfg.aiSupportEnabled);
      const key = (cfg && cfg.geminiApiKey) ? String(cfg.geminiApiKey) : '';
      const toggle = document.getElementById('aiSupportEnabledToggle');
      const keyInput = document.getElementById('aiGeminiApiKeyInput');
      if (toggle) toggle.checked = enabled;
      if (keyInput) keyInput.value = key;
      this.updateAiStatusBadge();
    } catch (e) {
      window.showToast('تعذر تحميل إعدادات الذكاء الاصطناعي', 'error');
    }
  }

  updateAiStatusBadge() {
    const toggle = document.getElementById('aiSupportEnabledToggle');
    const badge = document.getElementById('aiStatusBadge');
    const track = document.getElementById('aiToggleTrack');
    const thumb = document.getElementById('aiToggleThumb');
    const on = Boolean(toggle && toggle.checked);
    if (track) track.style.background = on ? '#6366f1' : '#cbd5e1';
    if (thumb) thumb.style.transform = on ? 'translateX(24px)' : 'translateX(0)';
    if (badge) {
      badge.textContent = on ? 'مفعّل' : 'مغلق';
      badge.style.background = on ? '#eef2ff' : '#f1f5f9';
      badge.style.color = on ? '#4f46e5' : '#64748b';
    }
  }

  async saveAiSupportSettings() {
    const toggle = document.getElementById('aiSupportEnabledToggle');
    const keyInput = document.getElementById('aiGeminiApiKeyInput');
    const btn = document.getElementById('saveAiSupportBtn');
    const aiSupportEnabled = Boolean(toggle && toggle.checked);
    const geminiApiKey = (keyInput ? keyInput.value : '').trim();

    if (aiSupportEnabled && !geminiApiKey) {
      window.showToast('يرجى إدخال مفتاح Gemini API أولاً قبل التفعيل', 'error');
      return;
    }

    if (btn) btn.disabled = true;
    try {
      await window.firebaseService.patchAppConfigFields({
        aiSupportEnabled,
        geminiApiKey,
      });
      this.updateAiStatusBadge();
      window.showToast('تم حفظ إعدادات الذكاء الاصطناعي بنجاح!', 'success');
    } catch (e) {
      window.showToast(e.message || 'تعذر حفظ الإعدادات', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.app = new AppController();
});
