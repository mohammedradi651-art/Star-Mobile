class ProviderService {
  constructor(engine) {
    this.engine = engine;
    this.defaultBaseUrl = 'https://echehanly.yrbso.net/api/yr';
    this.defaultApiKey = '';
  }

  getConfig() {
    const state = this.engine.getState();
    return (
      state.accounts.providerConfig || {
        providerName: 'إشحن لي أونلاين (Yrbso API)',
        apiUrl: this.defaultBaseUrl,
        apiKey: this.defaultApiKey,
        connectionStatus: 'connected',
        lastSync: new Date().toISOString(),
        lastPingMs: 120
      }
    );
  }

  updateConfig(updates) {
    const state = this.engine.getState();
    state.accounts.providerConfig = {
      ...this.getConfig(),
      ...updates
    };
    this.engine.saveState(state);
    return state.accounts.providerConfig;
  }

  getBaseApiUrl() {
    const config = this.getConfig();
    let url = (config.apiUrl || this.defaultBaseUrl).trim().replace(/\/+$/, '');
    if (url.endsWith('/networks')) {
      url = url.slice(0, -'/networks'.length);
    }
    if (url.endsWith('/balance')) {
      url = url.slice(0, -'/balance'.length);
    }
    if (!url.includes('/api/external/v1')) {
      url = `${url}/api/external/v1`;
    }
    return url;
  }

  async request(endpoint, options = {}) {
    const config = this.getConfig();
    let method = 'POST';
    let body = undefined;

    if (options && typeof options === 'object') {
      if (options.method) {
        method = options.method.toUpperCase();
        body = options.body;
      } else if (options.action || options.networkId || options.classId) {
        method = 'POST';
        body = options;
      }
    }

    let cleanEndpoint = endpoint.replace(/^\/+/, '');
    if (cleanEndpoint.startsWith('api/external/v1/')) {
      cleanEndpoint = cleanEndpoint.replace(/^api\/external\/v1\//, '');
    }
    const startTime = performance.now();

    try {
      const sessionToken = window.authManager?.getSessionToken?.() || '';
      const response = await fetch('/api/admin-proxy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-session': sessionToken
        },
        body: JSON.stringify({
          action: 'starmobile_proxy',
          method,
          endpoint: cleanEndpoint,
          body
        })
      });
      const ping = Math.round(performance.now() - startTime);
      const data = await response.json().catch(() => null);

      if (!response.ok || (data && data.success === false)) {
        const errorMsg = (data && data.message) || `تعذر الاتصال بالمزود (${response.status})`;
        this.updateConfig({
          connectionStatus: 'error',
          lastPingMs: ping,
          lastError: errorMsg
        });
        return {
          success: false,
          error: errorMsg,
          status: response.status,
          ping
        };
      }

      this.updateConfig({
        connectionStatus: 'connected',
        lastSync: new Date().toISOString(),
        lastPingMs: ping,
        lastError: null
      });

      return {
        success: true,
        data: data ? data.data : null,
        raw: data,
        ping
      };
    } catch (err) {
      const ping = Math.round(performance.now() - startTime);
      this.updateConfig({
        connectionStatus: 'disconnected',
        lastPingMs: ping,
        lastError: err.message
      });
      return {
        success: false,
        error: `خطأ اتصال: ${err.message}`,
        ping
      };
    }
  }

  async queryBalance() {
    const res = await this.request('balance', { method: 'GET' });
    if (res.success && res.data && typeof res.data.balance !== 'undefined') {
      const southBalance = res.data.southBalance !== undefined && res.data.southBalance !== null
        ? Number(res.data.southBalance)
        : null;
      const northBalance = res.data.northBalance !== undefined && res.data.northBalance !== null
        ? Number(res.data.northBalance)
        : null;
      const baityBalance = res.data.baityBalance !== undefined && res.data.baityBalance !== null
        ? Number(res.data.baityBalance)
        : null;
      const alwadiBalance = res.data.alwadiBalance !== undefined && res.data.alwadiBalance !== null
        ? Number(res.data.alwadiBalance)
        : null;
      const disabledServices = Array.isArray(window.app?.appConfigData?.disabled_services)
        ? window.app.appConfigData.disabled_services
        : [];
      const baityEnabled = !disabledServices.includes('baity_networks');
      const alwadiEnabled = !disabledServices.includes('alwadi');
      const newBalance = (southBalance !== null || northBalance !== null || baityBalance !== null || alwadiBalance !== null)
        ? (southBalance || 0) + (northBalance || 0) + (baityEnabled ? (baityBalance || 0) : 0) + (alwadiEnabled ? (alwadiBalance || 0) : 0)
        : Number(res.data.balance);
      const currency = res.data.currency || 'YER';
      const user = res.data.user || '';

      const state = this.engine.getState();
      state.accounts.providerBalance = newBalance;
      if (southBalance !== null) state.accounts.providerSouthBalance = southBalance;
      if (northBalance !== null) state.accounts.providerNorthBalance = northBalance;
      if (baityBalance !== null) state.accounts.providerBaityBalance = baityBalance;
      if (alwadiBalance !== null) state.accounts.providerAlwadiBalance = alwadiBalance;
      if (!state.accounts.providerConfig) {
        state.accounts.providerConfig = this.getConfig();
      }
      state.accounts.providerConfig.currency = currency;
      state.accounts.providerConfig.userName = user;
      state.accounts.providerConfig.lastBalanceSync = new Date().toISOString();
      this.engine.saveState(state);

      if (window.firebaseService && window.firebaseService._summaryLoaded && typeof window.firebaseService.saveFinanceSummary === 'function') {
        window.firebaseService.saveFinanceSummary({ providerBalance: newBalance }).catch(() => {});
      }

      return {
        success: true,
        balance: newBalance,
        southBalance,
        northBalance,
        baityBalance: baityEnabled ? baityBalance : null,
        alwadiBalance: alwadiEnabled ? alwadiBalance : null,
        currency,
        user,
        ping: res.ping
      };
    }

    const state = this.engine.getState();
    return {
      success: false,
      balance: state.accounts.providerBalance,
      error: res.error || 'تعذر جلب الرصيد من المزود',
      ping: res.ping
    };
  }

  async fetchNetworks() {
    const res = await this.request('networks', { method: 'POST', body: { action: 'list_networks' } });
    if (res.success && Array.isArray(res.data)) {
      return res.data;
    }

    return [
      { id: 'net-1', name: 'يمن موبايل - تسديد وباقات', location: 'صنعاء - عموم المحافظات', type: 'telecom' },
      { id: 'net-2', name: 'يو (YOU) - فواتير وباقات', location: 'اليمن', type: 'telecom' },
      { id: 'net-3', name: 'سبأفون - باقات فورجي وتعبئة', location: 'اليمن', type: 'telecom' },
      { id: 'net-4', name: 'واي (Y) - باقات واتصالات', location: 'اليمن', type: 'telecom' },
      { id: 'net-5', name: 'شبكة ستار واي فاي', location: 'صنعاء - الحصبة', type: 'local_wifi' },
      { id: 'net-6', name: 'يمن فورجي (Yemen 4G)', location: 'المؤسسة العامة للاتصالات', type: 'telecom' }
    ];
  }
}

window.providerService = new ProviderService(window.accountingEngine);
