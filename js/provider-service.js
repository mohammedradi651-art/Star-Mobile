/**
 * provider-service.js - خدمة الربط مع مزود خدمات الشبكات (Star Mobile API)
 * يدعم الاستعلام عن الرصيد، الشبكات، الفئات، والتحديث الآمن
 */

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

  /**
   * استخراج الرابط الأساسي لواجهة البرمجة بدقة
   */
  /**
   * جلب عمولات صاحب التطبيق من المزود الخارجي
   * GET /api/external/v1/commission?month=YYYY-MM&months=all
   */
  async fetchProviderCommissions(month = '', includeAll = true) {
    const params = new URLSearchParams();
    if (month) params.set('month', month);
    if (includeAll) params.set('months', 'all');
    const qs = params.toString();
    const endpoint = qs ? `/commission?${qs}` : '/commission';
    return await this.request(endpoint, { method: 'GET' });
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

  /**
   * إرسال طلب للمزود مع التحقق من الهيدرز ودعم GET و POST
   */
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

  /**
   * استعلام الرصيد الحالي لدى المزود
   * المسار: GET /balance (عبر وسيط الخادم الآمن)
   */
  async queryBalance() {
    const res = await this.request('balance', { method: 'GET' });
    if (res.success && res.data && typeof res.data.balance !== 'undefined') {
      const newBalance = Number(res.data.balance);
      const currency = res.data.currency || 'YER';
      const user = res.data.user || '';

      const state = this.engine.getState();
      state.accounts.providerBalance = newBalance;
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

  /**
   * جلب قائمة الشبكات المتاحة من المزود (POST /networks)
   */
  async fetchNetworks() {
    const res = await this.request('networks', { method: 'POST', body: { action: 'list_networks' } });
    if (res.success && Array.isArray(res.data)) {
      return res.data;
    }
    // بيانات احتياطية تطابق شبكات التطبيق الحقيقي
    return [
      { id: 'net-1', name: 'يمن موبايل - تسديد وباقات', location: 'صنعاء - عموم المحافظات', type: 'telecom' },
      { id: 'net-2', name: 'يو (YOU) - فواتير وباقات', location: 'اليمن', type: 'telecom' },
      { id: 'net-3', name: 'سبأفون - باقات فورجي وتعبئة', location: 'اليمن', type: 'telecom' },
      { id: 'net-4', name: 'واي (Y) - باقات واتصالات', location: 'اليمن', type: 'telecom' },
      { id: 'net-5', name: 'شبكة وفاق واي فاي', location: 'صنعاء - الحصبة', type: 'local_wifi' },
      { id: 'net-6', name: 'يمن فورجي (Yemen 4G)', location: 'المؤسسة العامة للاتصالات', type: 'telecom' }
    ];
  }
}

// تصدير الكائن عالمياً
window.providerService = new ProviderService(window.accountingEngine);
