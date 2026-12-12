const INITIAL_DATA_KEY = 'alqahoum_store_production_clean_v1';

const DEFAULT_STATE = {

  users: [
    {
      id: 'usr-1',
      name: 'ستار موبايل',
      phone: '781032368',
      role: 'super_admin',
      roleTitle: 'مدير عام بصلاحيات كاملة',
      status: 'active',
      createdAt: '2026-01-01'
    }
  ],

  accounts: {

    cashBalance: 0.0,

    providerBalance: 0.0,

    cachedCustomersTotal: 0.0,
    cachedBanksTotal: 0.0,

    providerConfig: {
      providerName: 'إشحن لي أونلاين (Yrbso API)',
      apiUrl: 'https://echehanly.yrbso.net/api/yr',
      apiKey: '',
      connectionStatus: 'connected',
      lastSync: new Date().toISOString(),
      balanceCurrency: 'ريال يمني',
      userName: '',
      lastPingMs: 120
    },

    bankAccounts: []
  },

  customers: [],

  transactions: [],

  settlements: [],

  auditLogs: [
    {
      id: 'AUD-START-001',
      user: 'ستار موبايل',
      role: 'super_admin',
      action: 'system_initialized',
      actionTitle: 'بدء تشغيل النظام الفعلي الحي وتصفير الأرصدة',
      ip: '127.0.0.1',
      timestamp: new Date().toISOString(),
      details: 'تم تصفير جميع الأرصدة التجريبية وربط رصيد المزود بالـ API الحي.'
    }
  ],

  alerts: [],

  settings: {
    appName: 'ستار موبايل للسداد الإلكتروني',
    currency: 'ريال يمني',
    currencySymbol: 'ر.ي',
    theme: 'light',
    allowNegativeBalances: false,
    requireConfirmation: true,
    autoAuditLog: true,
    providerAutoSync: true,
    providerSyncIntervalMinutes: 5
  }
};

class DataStore {
  constructor() {
    this.key = INITIAL_DATA_KEY;
    this.init();
  }

  init() {

    const legacyKeys = [
      'alqahoum_control_panel_store_v3',
      'alqahoum_control_panel_store_v2',
      'alqahoum_control_panel_store_v1',
      'alqahoum_accounting_state',
      'alqahoum_control_panel_store_clean_v1'
    ];
    legacyKeys.forEach(k => {
      try { localStorage.removeItem(k); } catch (e) { }
    });

    if (localStorage.getItem('alqahoum_live_reset_marker') !== 'live_2026_clean') {
      localStorage.setItem('alqahoum_live_reset_marker', 'live_2026_clean');
      this.saveState(DEFAULT_STATE);
      return;
    }

    if (!localStorage.getItem(this.key)) {
      this.saveState(DEFAULT_STATE);
    }
  }

  getState() {
    try {
      const serialized = localStorage.getItem(this.key);
      if (!serialized) return JSON.parse(JSON.stringify(DEFAULT_STATE));
      const parsed = JSON.parse(serialized);

      if (parsed?.accounts?.bankAccounts) {
        parsed.accounts.bankAccounts = parsed.accounts.bankAccounts.filter(
          b => !['bank-1', 'bank-2', 'bank-3'].includes(b.id)
        );
      }

      if (Array.isArray(parsed?.transactions)) {
        const hiddenInternalTypes = new Set([
          'bank_operation', 'bank_deposit', 'bank_withdraw',
          'cash_deposit', 'cash_withdraw', 'account_transfer'
        ]);
        parsed.transactions = parsed.transactions.filter(
          t => String(t?.id) !== 'history' && String(t?.trxId) !== 'history' && !hiddenInternalTypes.has(t?.type)
        );
      }
      return parsed;
    } catch (e) {
      console.error('Error reading localStorage, resetting to default state', e);
      return JSON.parse(JSON.stringify(DEFAULT_STATE));
    }
  }

  saveState(state) {
    try {
      localStorage.setItem(this.key, JSON.stringify(state));
      return true;
    } catch (e) {
      console.error('Error saving state to localStorage', e);
      return false;
    }
  }

  resetToDefault() {
    this.saveState(DEFAULT_STATE);
    return this.getState();
  }
}

window.dataStore = new DataStore();
