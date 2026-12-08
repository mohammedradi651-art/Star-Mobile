const SESSION_USER_KEY = 'alqahoum_active_session_v1';

class AuthManager {
  constructor(engine) {
    this.engine = engine;
    this.currentUser = this.loadSession();
  }

  loadSession() {
    try {
      const data = sessionStorage.getItem(SESSION_USER_KEY);
      if (data) return JSON.parse(data);
    } catch (_) {}
    return null;
  }

  saveSession(user) {
    this.currentUser = user;
    sessionStorage.setItem(SESSION_USER_KEY, JSON.stringify(user));
  }

  clearSession() {
    this.currentUser = null;
    sessionStorage.removeItem(SESSION_USER_KEY);
  }

  isAuthenticated() {
    return this.currentUser !== null;
  }

  getCurrentUser() {
    return this.currentUser;
  }

  getSessionToken() {
    return this.currentUser?.sessionToken || '';
  }

  async login(phone, password) {
    const state = this.engine.getState();
    const toEng = window.toEnglishDigits || ((s) => s);
    const cleanPhone = toEng(String(phone || '').trim());
    const cleanPass = String(password || '').trim();

    const res = await fetch('/api/admin-proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'verify_admin_login',
        phone: cleanPhone,
        password: cleanPass
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.sessionToken) {
      throw new Error(data.message || 'رقم الهاتف أو كلمة المرور غير صحيحة. يرجى التأكد من البيانات.');
    }

    const user = data.user || {
      id: 'usr-1',
      name: 'وفاق موبايل',
      phone: cleanPhone,
      role: 'super_admin',
      roleTitle: 'مدير عام بصلاحيات كاملة'
    };

    const sessionUser = {
      id: user.id,
      name: user.name,
      phone: user.phone,
      role: user.role,
      roleTitle: user.roleTitle,
      sessionToken: data.sessionToken,
      loggedInAt: new Date().toISOString()
    };

    this.saveSession(sessionUser);

    this.engine.logAudit(state, {
      user: user.name,
      role: user.role,
      action: 'login',
      actionTitle: 'تسجيل دخول للنظام',
      details: `تم تسجيل الدخول بنجاح من رقم الهاتف ${cleanPhone}`
    });
    this.engine.saveState(state);

    return sessionUser;
  }

  logout() {
    if (this.currentUser) {
      const state = this.engine.getState();
      this.engine.logAudit(state, {
        user: this.currentUser.name,
        role: this.currentUser.role,
        action: 'logout',
        actionTitle: 'تسجيل خروج من النظام',
        details: 'قام المستخدم بإنهاء الجلسة وتسجيل الخروج'
      });
      this.engine.saveState(state);
    }
    this.clearSession();
  }

  hasPermission(permission) {
    if (!this.currentUser) return false;
    const role = this.currentUser.role;

    if (role === 'super_admin') return true;

    const permissions = {
      accountant: [
        'view_dashboard',
        'view_customers',
        'recharge_customer',
        'view_banks',
        'view_cash',
        'view_provider',
        'repay_debt',
        'view_debts',
        'view_reports',
        'view_transactions'
      ],
      support: [
        'view_dashboard',
        'view_customers',
        'view_transactions',
        'view_debts',
        'view_provider'
      ],
      admin: [
        'view_dashboard',
        'view_customers',
        'recharge_customer',
        'view_banks',
        'manage_banks',
        'view_cash',
        'view_provider',
        'deposit_provider',
        'issue_debt',
        'repay_debt',
        'view_debts',
        'view_reports',
        'view_transactions',
        'reverse_transaction',
        'view_audit_logs'
      ]
    };

    const allowed = permissions[role] || [];
    return allowed.includes(permission);
  }
}

window.authManager = new AuthManager(window.accountingEngine);
