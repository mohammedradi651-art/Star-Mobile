class AccountingEngine {
  constructor(store) {
    this.store = store;
  }

  getState() {
    return this.store.getState();
  }

  saveState(state) {
    return this.store.saveState(state);
  }

  syncSummaryIfAvailable() {
    const state = this.getState();
    state.accounts.useRemoteSummaryCustomers = false;
    state.accounts.useRemoteSummaryBanks = false;
    state.accounts.useRemoteTotalGeneral = false;
    this.saveState(state);
    if (window.firebaseService && typeof window.firebaseService.saveFinanceSummary === 'function') {
      window.firebaseService.saveFinanceSummary().catch((e) => {
        console.warn('Could not sync finance summary to Firebase:', e);
      });
    }
  }

  generateRandomOpId() {
    const used = new Set();
    try {
      const state = this.getState();
      (state.transactions || []).forEach(t => {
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

  generateTrxId() {
    const dateStr = (window.yemenTime
      ? window.yemenTime.getLocalIso().slice(0, 10)
      : new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10)
    ).replace(/-/g, '');
    const rand = Math.floor(1000 + Math.random() * 9000);
    return `TRX-${dateStr}-${rand}`;
  }

  getCurrentTimestamp() {
    if (window.yemenTime) {
      return window.yemenTime.getTimestamp();
    }
    const y = new Date(Date.now() + 3 * 3600000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${y.getUTCFullYear()}-${pad(y.getUTCMonth() + 1)}-${pad(y.getUTCDate())} ${pad(y.getUTCHours())}:${pad(y.getUTCMinutes())}:${pad(y.getUTCSeconds())}`;
  }

  getCustomersBalanceAudit() {
    const state = this.getState();
    const customers = state.customers || [];

    const calculatedSum = customers.reduce((sum, c) => sum + (Number(c.balance) || 0), 0);

    const totalRecorded = calculatedSum;

    const difference = Math.abs(calculatedSum - totalRecorded);
    const isMatched = difference < 0.001;

    return {
      calculatedSum,
      totalRecorded,
      difference,
      isMatched,
      statusText: isMatched ? 'متطابق بنسبة 100%' : 'يوجد اختلاف في الأرصدة',
      customerCount: customers.length,
      activeCustomerCount: customers.filter(c => c.status === 'active').length
    };
  }

  getGeneralBalancesSummary() {
    const state = this.getState();
    const cash = Number(state.accounts.cashBalance) || 0;
    const provider = Number(state.accounts.providerBalance) || 0;
    const bankList = state.accounts.bankAccounts || [];
    const debtsTotal = (state.accounts.debts || []).reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
    const banks = state.accounts.useRemoteSummaryBanks
      ? (Number(state.accounts.cachedBanksTotal) || 0)
      : (bankList.length > 0 || (state.accounts.debts || []).length > 0
          ? bankList.reduce((sum, b) => sum + (Number(b.balance) || 0), 0) + debtsTotal
          : (Number(state.accounts.cachedBanksTotal) || 0));

    const totalGeneral = state.accounts.useRemoteTotalGeneral
      ? (Number(state.accounts.cachedTotalGeneral) || (cash + provider + banks))
      : (cash + provider + banks);

    const customerList = state.customers || [];
    const hasCachedCustomersTotal =
      state.accounts.cachedCustomersTotal !== null &&
      state.accounts.cachedCustomersTotal !== undefined &&
      !Number.isNaN(Number(state.accounts.cachedCustomersTotal));
    const customersTotal = (state.accounts.useRemoteSummaryCustomers || hasCachedCustomersTotal)
      ? (Number(state.accounts.cachedCustomersTotal) || 0)
      : customerList.reduce((sum, c) => sum + (Number(c.balance) || 0), 0);

    return {
      cash,
      provider,
      banks,
      totalGeneral,
      customersTotal
    };
  }

  logAudit(state, { user, role, action, actionTitle, details, ip = '127.0.0.1' }) {
    const auditLog = {
      id: `AUD-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      user: user || 'مدير النظام',
      role: role || 'admin',
      action,
      actionTitle,
      ip,
      timestamp: this.getCurrentTimestamp(),
      details
    };
    if (!state.auditLogs) state.auditLogs = [];
    state.auditLogs.unshift(auditLog);
  }

  addAlert(state, { type, category, title, message }) {
    const alert = {
      id: `alt-${Date.now()}`,
      type: type || 'info',
      category: category || 'general',
      title,
      message,
      date: this.getCurrentTimestamp(),
      isRead: false
    };
    if (!state.alerts) state.alerts = [];
    state.alerts.unshift(alert);
  }

  rechargeCustomer({
    customerId,
    amount,
    paymentMethod,
    bankId = null,
    receiptNumber = '',
    notes = '',
    executor = 'المدير العام'
  }) {
    amount = Number(amount);
    if (isNaN(amount) || amount <= 0) {
      throw new Error('المبلغ المدخل غير صالح. يجب أن يكون أكبر من صفر.');
    }

    const state = this.getState();
    const customer = state.customers.find((c) => String(c.id) === String(customerId) || String(c.uid) === String(customerId));
    if (!customer) {
      throw new Error('العميل المحدد غير موجود في النظام.');
    }

    let sourceName = '';
    let sourceBefore = 0;
    let sourceAfter = 0;
    let targetBank = null;

    if (paymentMethod === 'cash') {
      sourceName = 'الكاش';
      sourceBefore = Number(state.accounts.cashBalance) || 0;
      sourceAfter = sourceBefore + amount;
      state.accounts.cashBalance = sourceAfter;
    } else if (paymentMethod === 'bank') {
      targetBank = state.accounts.bankAccounts.find((b) => b.id === bankId);
      if (!targetBank) {
        throw new Error('الحساب البنكي المحدد غير موجود.');
      }
      sourceName = targetBank.accountNumber ? `${targetBank.bankName} (${targetBank.accountNumber})` : targetBank.bankName;
      sourceBefore = Number(targetBank.balance) || 0;
      sourceAfter = sourceBefore + amount;
      targetBank.balance = sourceAfter;
      if (window.firebaseService && typeof window.firebaseService.updateBankBalance === 'function') {
        window.firebaseService.updateBankBalance(targetBank.id, sourceAfter);
      }
    } else {
      throw new Error('طريقة الدفع غير مدعومة.');
    }

    const custBefore = Number(customer.balance) || 0;
    const custAfter = custBefore + amount;
    customer.balance = custAfter;
    customer.totalDeposits = (Number(customer.totalDeposits) || 0) + amount;
    customer.totalOperations = (Number(customer.totalOperations) || 0) + 1;
    customer.lastOperationAt = this.getCurrentTimestamp();

    const trxId = this.generateRandomOpId();
    const transaction = {
      trxId,
      type: 'customer_recharge',
      typeName: 'شحن رصيد عميل',
      date: this.getCurrentTimestamp(),
      amount,
      source: paymentMethod === 'cash' ? 'cash' : 'bank',
      sourceName,
      bankId: targetBank ? targetBank.id : null,
      destination: 'customer',
      destinationName: `العميل: ${customer.name}`,
      customerId: customer.id,
      executor,
      receiptNumber: receiptNumber || 'بدون إيصال',
      notes,
      description: `شحن رصيد للعميل ${customer.name} بمبلغ ${amount.toLocaleString()} ريال عبر ${sourceName}`,
      sourceBalanceBefore: sourceBefore,
      sourceBalanceAfter: sourceAfter,
      destBalanceBefore: custBefore,
      destBalanceAfter: custAfter,
      status: 'completed'
    };

    state.transactions.unshift(transaction);

    this.logAudit(state, {
      user: executor,
      action: 'customer_recharge',
      actionTitle: 'شحن رصيد عميل',
      details: `شحن العميل ${customer.name} بمبلغ ${amount.toLocaleString()} ريال (عملية ${trxId})`
    });

    this.saveState(state);
    this.syncSummaryIfAvailable();
    return { success: true, trxId, transaction };
  }

  depositToProvider({
    source,
    bankId = null,
    amount,
    receiptNumber = '',
    notes = '',
    executor = 'المدير العام'
  }) {
    amount = Number(amount);
    if (isNaN(amount) || amount <= 0) {
      throw new Error('المبلغ المدخل غير صالح. يجب أن يكون أكبر من صفر.');
    }

    const state = this.getState();
    let sourceName = '';
    let sourceBefore = 0;
    let sourceAfter = 0;
    let targetBank = null;

    if (source === 'cash') {
      sourceName = 'الكاش';
      sourceBefore = Number(state.accounts.cashBalance) || 0;
      if (sourceBefore < amount && !state.settings.allowNegativeBalances) {
        throw new Error(
          `رصيد الكاش غير كافٍ لإتمام الإيداع. الرصيد الحالي: ${sourceBefore.toLocaleString()} ريال.`
        );
      }
      sourceAfter = sourceBefore - amount;
      state.accounts.cashBalance = sourceAfter;
    } else if (source === 'bank') {
      targetBank = state.accounts.bankAccounts.find((b) => b.id === bankId);
      if (!targetBank) {
        throw new Error('الحساب البنكي المحدد غير موجود.');
      }
      sourceName = targetBank.accountNumber ? `${targetBank.bankName} (${targetBank.accountNumber})` : targetBank.bankName;
      sourceBefore = Number(targetBank.balance) || 0;
      if (sourceBefore < amount && !state.settings.allowNegativeBalances) {
        throw new Error(
          `رصيد الحساب البنكي غير كافٍ لإتمام الإيداع. الرصيد الحالي: ${sourceBefore.toLocaleString()} ريال.`
        );
      }
      sourceAfter = sourceBefore - amount;
      targetBank.balance = sourceAfter;
      if (window.firebaseService && typeof window.firebaseService.updateBankBalance === 'function') {
        window.firebaseService.updateBankBalance(targetBank.id, sourceAfter);
      }
    } else {
      throw new Error('يرجى تحديد مصدر التمويل (كاش أو بنك).');
    }

    const provBefore = Number(state.accounts.providerBalance) || 0;
    const provAfter = provBefore + amount;
    state.accounts.providerBalance = provAfter;

    const trxId = this.generateTrxId();
    const transaction = {
      trxId,
      type: 'provider_deposit',
      typeName: 'إيداع للمزود',
      date: this.getCurrentTimestamp(),
      amount,
      source: source === 'cash' ? 'cash' : 'bank',
      sourceName,
      bankId: targetBank ? targetBank.id : null,
      destination: 'provider',
      destinationName: 'رصيد المزود Star Mobile',
      executor,
      receiptNumber: receiptNumber || 'بدون إيصال',
      notes,
      description: `إيداع للمزود بمبلغ ${amount.toLocaleString()} ريال خصماً من ${sourceName}`,
      sourceBalanceBefore: sourceBefore,
      sourceBalanceAfter: sourceAfter,
      destBalanceBefore: provBefore,
      destBalanceAfter: provAfter,
      status: 'completed'
    };

    state.transactions.unshift(transaction);

    this.logAudit(state, {
      user: executor,
      action: 'provider_deposit',
      actionTitle: 'إيداع للمزود',
      details: `إيداع للمزود بمبلغ ${amount.toLocaleString()} ريال من ${sourceName} (عملية ${trxId})`
    });

    this.saveState(state);
    this.syncSummaryIfAvailable();
    return { success: true, trxId, transaction };
  }

  addBankAccount({
    id = null,
    bankName,
    accountHolder = '',
    accountName = '',
    accountNumber = '',
    initialBalance = 0,
    logoUrl = '',
    notes = '',
    executor = 'المدير العام'
  }) {
    initialBalance = Number(initialBalance) || 0;
    if (!bankName || !bankName.trim()) {
      throw new Error('يرجى كتابة اسم البنك أو المصرف.');
    }

    const state = this.getState();
    const bankId = id || `bank-${Date.now().toString().slice(-4)}`;
    const holderName = (accountHolder || accountName || '').trim();
    const newBank = {
      id: bankId,
      bankName: bankName.trim(),
      accountHolder: holderName,
      accountName: holderName,
      accountNumber: (accountNumber || '').trim(),
      balance: initialBalance,
      initialBalance,
      status: 'active',
      icon: 'building-columns',
      logoUrl: (logoUrl || '').trim(),
      createdAt: this.getCurrentTimestamp()
    };

    if (!state.accounts.bankAccounts) state.accounts.bankAccounts = [];
    state.accounts.bankAccounts.push(newBank);

    if (initialBalance > 0) {
      const trxId = this.generateTrxId();
      state.transactions.unshift({
        trxId,
        type: 'bank_initial',
        typeName: 'رصيد افتتاحي لحساب بنكي',
        date: this.getCurrentTimestamp(),
        amount: initialBalance,
        source: 'initial_balance',
        sourceName: 'رصيد افتتاحي',
        destination: 'bank',
        destinationName: newBank.bankName,
        bankId,
        executor,
        receiptNumber: 'سند افتتاح',
        notes: 'رصيد ابتدائي عند إضافة الحساب',
        description: `تسجيل رصيد افتتاحي لحساب ${newBank.bankName} بمبلغ ${initialBalance.toLocaleString()} ريال`,
        sourceBalanceBefore: 0,
        sourceBalanceAfter: 0,
        destBalanceBefore: 0,
        destBalanceAfter: initialBalance,
        status: 'completed'
      });
    }

    this.logAudit(state, {
      user: executor,
      action: 'bank_add',
      actionTitle: 'إضافة حساب بنكي جديد',
      details: `تمت إضافة حساب ${newBank.bankName} برصيد ابتدائي ${initialBalance.toLocaleString()} ريال`
    });

    this.saveState(state);
    this.syncSummaryIfAvailable();
    return { success: true, bankId, bank: newBank };
  }

  deleteBankAccount(bankId) {
    const state = this.getState();
    const bankIndex = (state.accounts.bankAccounts || []).findIndex(b => b.id === bankId);
    if (bankIndex === -1) {
      throw new Error('الحساب البنكي غير موجود.');
    }
    const [deleted] = state.accounts.bankAccounts.splice(bankIndex, 1);
    if (state.accounts.bankAccounts.length === 0) {
      state.accounts.cachedBanksTotal = 0;
    }
    this.logAudit(state, {
      user: 'المدير العام',
      action: 'bank_delete',
      actionTitle: 'حذف حساب بنكي',
      details: `تم حذف حساب ${deleted.bankName} من النظام.`
    });
    this.saveState(state);
    this.syncSummaryIfAvailable();
    return { success: true, deleted };
  }

  updateBankAccount({ id, bankName, accountHolder, accountNumber, logoUrl }) {
    const state = this.getState();
    const bank = (state.accounts.bankAccounts || []).find(b => String(b.id) === String(id));
    if (!bank) throw new Error('الحساب البنكي غير موجود.');
    if (bankName) bank.bankName = bankName.trim();
    if (accountHolder !== undefined) {
      bank.accountHolder = accountHolder.trim();
      bank.accountName = accountHolder.trim();
    }
    if (accountNumber !== undefined) {
      bank.accountNumber = accountNumber.trim();
    }
    if (logoUrl !== undefined) {
      bank.logoUrl = String(logoUrl || '').trim();
    }
    this.saveState(state);
    return bank;
  }

  _resolveBankOrCashAccount(state, accountId) {
    if (String(accountId) === 'cash') {
      return {
        id: 'cash',
        kind: 'cash',
        name: 'الكاش (الصندوق النقدي)',
        getBalance: () => Number(state.accounts.cashBalance) || 0,
        setBalance: (val) => { state.accounts.cashBalance = val; }
      };
    }
    const bank = (state.accounts.bankAccounts || []).find((b) => String(b.id) === String(accountId));
    if (!bank) throw new Error('الحساب المحدد غير موجود.');
    return {
      id: bank.id,
      kind: 'bank',
      bank,
      name: bank.bankName,
      getBalance: () => Number(bank.balance) || 0,
      setBalance: (val) => { bank.balance = val; }
    };
  }

  bankOperation({
    bankId,
    type,
    amount,
    receiptNumber = '',
    notes = '',
    executor = 'المدير العام'
  }) {
    amount = Number(amount);
    if (isNaN(amount) || amount <= 0) {
      throw new Error('المبلغ غير صالح.');
    }

    const state = this.getState();
    const acc = this._resolveBankOrCashAccount(state, bankId);
    const before = acc.getBalance();
    let after = 0;

    if (type === 'deposit') {
      after = before + amount;
    } else if (type === 'withdraw') {
      if (before < amount && !state.settings.allowNegativeBalances) {
        throw new Error(
          `رصيد الحساب (${before.toLocaleString()} ريال) لا يكفي للسحب.`
        );
      }
      after = before - amount;
    } else {
      throw new Error('نوع العملية البنكية غير صحيح.');
    }

    acc.setBalance(after);

    const isCash = acc.kind === 'cash';

    this.logAudit(state, {
      user: executor,
      action: `${isCash ? 'cash' : 'bank'}_${type}`,
      actionTitle: isCash
        ? (type === 'deposit' ? 'إيداع في الكاش' : 'سحب من الكاش')
        : (type === 'deposit' ? 'إيداع بنكي' : 'سحب بنكي'),
      details: `${type === 'deposit' ? 'إيداع' : 'سحب'} ${amount.toLocaleString()} ريال في ${acc.name}`
    });

    this.saveState(state);
    if (!isCash && window.firebaseService && typeof window.firebaseService.updateBankBalance === 'function') {
      window.firebaseService.updateBankBalance(acc.id, after);
    }
    this.syncSummaryIfAvailable();
    return { success: true, newBalance: after };
  }

  transferBetweenAccounts({
    fromAccountId,
    toAccountId,
    amount,
    receiptNumber = '',
    notes = '',
    executor = 'المدير العام'
  }) {
    amount = Number(amount);
    if (isNaN(amount) || amount <= 0) {
      throw new Error('مبلغ التحويل غير صالح.');
    }
    if (!fromAccountId || !toAccountId) {
      throw new Error('يرجى تحديد حساب المصدر وحساب الوجهة.');
    }
    if (String(fromAccountId) === String(toAccountId)) {
      throw new Error('لا يمكن التحويل من الحساب إلى نفس الحساب.');
    }

    const state = this.getState();
    const fromAcc = this._resolveBankOrCashAccount(state, fromAccountId);
    const toAcc = this._resolveBankOrCashAccount(state, toAccountId);

    const fromBefore = fromAcc.getBalance();
    const toBefore = toAcc.getBalance();

    if (fromBefore < amount && !state.settings.allowNegativeBalances) {
      throw new Error(
        `رصيد ${fromAcc.name} (${fromBefore.toLocaleString()} ريال) لا يكفي لتحويل مبلغ ${amount.toLocaleString()} ريال.`
      );
    }

    const fromAfter = fromBefore - amount;
    const toAfter = toBefore + amount;
    fromAcc.setBalance(fromAfter);
    toAcc.setBalance(toAfter);

    this.logAudit(state, {
      user: executor,
      action: 'account_transfer',
      actionTitle: 'تحويل بين الحسابات',
      details: `تحويل ${amount.toLocaleString()} ريال من ${fromAcc.name} إلى ${toAcc.name}`
    });

    this.saveState(state);
    if (window.firebaseService && typeof window.firebaseService.updateBankBalance === 'function') {
      if (fromAcc.kind === 'bank') window.firebaseService.updateBankBalance(fromAcc.id, fromAfter);
      if (toAcc.kind === 'bank') window.firebaseService.updateBankBalance(toAcc.id, toAfter);
    }
    this.syncSummaryIfAvailable();
    return {
      success: true,
      fromName: fromAcc.name,
      toName: toAcc.name,
      fromAfter,
      toAfter
    };
  }

  createSettlement({
    accountType,
    accountId = null,
    expectedBalance,
    actualBalance,
    reason,
    notes = '',
    executor = 'المدير العام'
  }) {
    expectedBalance = Number(expectedBalance);
    actualBalance = Number(actualBalance);
    const difference = actualBalance - expectedBalance;

    if (!reason || !reason.trim()) {
      throw new Error('يرجى توضيح سبب التسوية المحاسبية بالتفصيل.');
    }

    const state = this.getState();
    let accountName = '';

    if (accountType === 'cash') {
      accountName = 'صندوق الكاش';
      state.accounts.cashBalance = actualBalance;
    } else if (accountType === 'provider') {
      accountName = 'رصيد المزود';
      state.accounts.providerBalance = actualBalance;
    } else if (accountType === 'bank') {
      const bank = state.accounts.bankAccounts.find((b) => b.id === accountId);
      if (!bank) throw new Error('الحساب البنكي غير موجود.');
      accountName = `${bank.bankName} (${bank.accountNumber})`;
      bank.balance = actualBalance;
      if (window.firebaseService && typeof window.firebaseService.updateBankBalance === 'function') {
        window.firebaseService.updateBankBalance(bank.id, actualBalance);
      }
    } else {
      throw new Error('نوع الحساب للتسوية غير صالح.');
    }

    const settlementId = `SET-${Date.now().toString().slice(-4)}`;
    const settlementRecord = {
      id: settlementId,
      accountType,
      accountName,
      expectedBalance,
      actualBalance,
      difference,
      reason: reason.trim(),
      notes: notes.trim(),
      executor,
      date: this.getCurrentTimestamp(),
      status: difference === 0 ? 'matched' : 'adjusted'
    };

    if (!state.settlements) state.settlements = [];
    state.settlements.unshift(settlementRecord);

    const trxId = this.generateTrxId();
    state.transactions.unshift({
      trxId,
      type: 'settlement',
      typeName: 'تسوية محاسبية معتمدة',
      date: this.getCurrentTimestamp(),
      amount: Math.abs(difference),
      source: difference >= 0 ? 'settlement_credit' : accountType,
      sourceName: difference >= 0 ? 'تسوية دائنة' : accountName,
      destination: difference >= 0 ? accountType : 'settlement_debit',
      destinationName: difference >= 0 ? accountName : 'تسوية مدينة',
      executor,
      receiptNumber: settlementId,
      notes: `سبب التسوية: ${reason}`,
      description: `تسوية محاسبية لحساب ${accountName}: الفرق (${difference.toLocaleString()} ريال) - الرصيد الجديد: ${actualBalance.toLocaleString()} ريال`,
      sourceBalanceBefore: expectedBalance,
      sourceBalanceAfter: actualBalance,
      destBalanceBefore: expectedBalance,
      destBalanceAfter: actualBalance,
      status: 'completed'
    });

    this.logAudit(state, {
      user: executor,
      action: 'settlement_created',
      actionTitle: 'إجراء تسوية محاسبية',
      details: `تسوية حساب ${accountName} بفارق ${difference.toLocaleString()} ريال. السبب: ${reason}`
    });

    this.saveState(state);
    this.syncSummaryIfAvailable();
    return { success: true, settlementId, trxId, difference };
  }

  reverseTransaction({ trxId, reason, executor = 'المدير العام' }) {
    if (!reason || !reason.trim()) {
      throw new Error('يجب تحديد سبب إلغاء/عكس العملية.');
    }

    const state = this.getState();
    const originalTrx = state.transactions.find((t) => t.trxId === trxId);
    if (!originalTrx) {
      throw new Error('العملية المطلوب عكسها غير موجودة.');
    }

    if (originalTrx.isReversed) {
      throw new Error('تم عكس هذه العملية مسبقاً.');
    }

    const amount = Number(originalTrx.amount);
    const newTrxId = this.generateTrxId();

    if (originalTrx.type === 'customer_recharge') {

      const customer = state.customers.find((c) => String(c.id) === String(originalTrx.customerId) || String(c.uid) === String(originalTrx.customerId));
      if (customer) {
        customer.balance = Math.max(0, (Number(customer.balance) || 0) - amount);
      }
      if (originalTrx.source === 'cash') {
        state.accounts.cashBalance = Math.max(0, (Number(state.accounts.cashBalance) || 0) - amount);
      } else if (originalTrx.bankId) {
        const bank = state.accounts.bankAccounts.find((b) => b.id === originalTrx.bankId);
        if (bank) {
          bank.balance = Math.max(0, (Number(bank.balance) || 0) - amount);
        }
      }
    } else if (originalTrx.type === 'provider_deposit') {

      state.accounts.providerBalance = Math.max(0, (Number(state.accounts.providerBalance) || 0) - amount);
      if (originalTrx.source === 'cash') {
        state.accounts.cashBalance = (Number(state.accounts.cashBalance) || 0) + amount;
      } else if (originalTrx.bankId) {
        const bank = state.accounts.bankAccounts.find((b) => b.id === originalTrx.bankId);
        if (bank) {
          bank.balance = (Number(bank.balance) || 0) + amount;
        }
      }
    } else {
      throw new Error('عكس هذا النوع من العمليات يحتاج تسوية محاسبية يدوية.');
    }

    originalTrx.isReversed = true;
    originalTrx.reversedBy = executor;
    originalTrx.reversalDate = this.getCurrentTimestamp();
    originalTrx.reversalTrxId = newTrxId;

    state.transactions.unshift({
      trxId: newTrxId,
      type: 'reversal',
      typeName: `قيد عكسي للعملية #${trxId}`,
      date: this.getCurrentTimestamp(),
      amount,
      source: originalTrx.destination,
      sourceName: `عكس: ${originalTrx.destinationName}`,
      destination: originalTrx.source,
      destinationName: `عكس: ${originalTrx.sourceName}`,
      executor,
      receiptNumber: `REV-${trxId}`,
      notes: `سبب القيد العكسي: ${reason}`,
      description: `قيد عكسي وتصحيح محاسبي للعملية ${trxId} بمبلغ ${amount.toLocaleString()} ريال`,
      sourceBalanceBefore: 0,
      sourceBalanceAfter: 0,
      destBalanceBefore: 0,
      destBalanceAfter: 0,
      status: 'completed'
    });

    this.logAudit(state, {
      user: executor,
      action: 'transaction_reversal',
      actionTitle: 'عكس عملية مالية',
      details: `تم عكس العملية ${trxId} بمبلغ ${amount.toLocaleString()} ريال. السبب: ${reason}`
    });

    this.saveState(state);
    this.syncSummaryIfAvailable();
    return { success: true, newTrxId };
  }
}

window.accountingEngine = new AccountingEngine(window.dataStore);
