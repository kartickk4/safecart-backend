const UPI_REGEX = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;
const User = require('../models/User');
const WalletTransaction = require('../models/WalletTransaction');
const phonepeService = require('../services/phonepeService');
const { getActiveShipmentsCount, calculateSecurityReserve } = require('../utils/securityReserve');
const {
  checkCoolingPeriod,
  checkWithdrawalVelocity
} = require('../middleware/walletSecurity');
const { createNotification } = require('../services/notification');
const { verifyUserWithdrawableLedger } = require('../services/reconciliationService');
const { getSellerDailyCashbackStatus } = require('../services/cashbackTierService');
const Shipment = require('../models/Shipment');
const AuditLog = require('../models/AuditLog');
const { redisClient, isConnected: isRedisConnected } = require('../config/redis');

// Per-user withdrawal mutex (Redis NX PX with in-memory fallback)
const localWalletLocks = new Map();
const acquireUserWalletLock = async (userId, ttlMs = 15000) => {
  const key = `lock:wallet:${userId}`;
  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  if (redisClient && isRedisConnected()) {
    try {
      const ok = await redisClient.set(key, token, 'PX', ttlMs, 'NX');
      return ok === 'OK' ? token : null;
    } catch (_) {}
  }
  const existing = localWalletLocks.get(key);
  if (existing && Date.now() < existing.expiresAt) {
    return null;
  }
  localWalletLocks.set(key, { token, expiresAt: Date.now() + ttlMs });
  return token;
};

const releaseUserWalletLock = async (userId, token) => {
  if (!token) return;
  const key = `lock:wallet:${userId}`;
  if (redisClient && isRedisConnected()) {
    try {
      const current = await redisClient.get(key);
      if (current === token) await redisClient.del(key);
    } catch (_) {}
  }
  const existing = localWalletLocks.get(key);
  if (existing && existing.token === token) {
    localWalletLocks.delete(key);
  }
};

const freezeUserPayoutsOnDrift = async (user, ledgerCheck, req) => {
  const reason = `Auto-frozen: cached wallet (₹${ledgerCheck.cachedWalletBalance}) > ledger (₹${ledgerCheck.ledgerSellerBalance}), drift=₹${ledgerCheck.walletDrift}`;
  try {
    await User.findByIdAndUpdate(user._id, {
      $set: {
        payoutsFrozen: true,
        payoutsFrozenReason: reason,
        payoutsFrozenAt: new Date()
      }
    });
    await AuditLog.create({
      adminId: user._id,
      adminEmail: user.email || 'system@securekaro.in',
      action: 'PAYOUT_AUTO_FROZEN_LEDGER_DRIFT',
      targetType: 'User',
      targetId: user._id.toString(),
      details: {
        cachedWalletBalance: ledgerCheck.cachedWalletBalance,
        ledgerSellerBalance: ledgerCheck.ledgerSellerBalance,
        walletDrift: ledgerCheck.walletDrift,
        cachedCashbackBalance: ledgerCheck.cachedCashbackBalance,
        ledgerCashbackBalance: ledgerCheck.ledgerCashbackBalance,
        cashbackDrift: ledgerCheck.cashbackDrift
      },
      ipAddress: req?.ip || ''
    });
  } catch (err) {
    console.error('[FINTECH AUDIT] Failed to persist payout freeze / AuditLog:', err.message);
  }
};

/**
 * @desc    Create a payment order for recharging seller wallet
 * @route   POST /api/v1/wallet/create-order
 * @access  Private
 */
const MIN_RECHARGE_AMOUNT = 200;

const createRechargeOrder = async (req, res) => {
  try {
    const { amount, paymentMethod = 'upi' } = req.body;
    const rawAmount = Number(amount);
    const numAmount = Math.round(rawAmount * 100) / 100;

    if (!Number.isFinite(rawAmount) || numAmount < MIN_RECHARGE_AMOUNT) {
      return res.status(400).json({ error: `Minimum recharge amount is ₹${MIN_RECHARGE_AMOUNT}.` });
    }
    if (Math.abs(rawAmount - numAmount) > 0.0001) {
      return res.status(400).json({ error: 'Recharge amount can have at most 2 decimal places.' });
    }
    if (numAmount > 100000) {
      return res.status(400).json({ error: 'Maximum single recharge limit is ₹1,00,000.' });
    }
    if (typeof paymentMethod !== 'string') {
      return res.status(400).json({ error: 'Invalid payment method.' });
    }

    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const orderId = `WRECH_${user._id.toString().slice(-6)}_${Date.now()}`;

    // Fee logic: 1.9% surcharge for Card & NetBanking, 0% for UPI Instant
    const normalizedMethod = (paymentMethod || '').toLowerCase();
    const isCardOrNetbanking = normalizedMethod === 'card' || normalizedMethod === 'netbanking' || normalizedMethod === 'debit';
    const gatewayFee = isCardOrNetbanking ? parseFloat((numAmount * 0.019).toFixed(2)) : 0;
    const totalPayable = parseFloat((numAmount + gatewayFee).toFixed(2));

    // Persist pending order so verifyPayment binds paymentMode & amount server-side
    await WalletTransaction.create({
      userId: req.user._id,
      sellerId: req.user._id,
      walletType: 'seller',
      type: 'credit',
      amount: numAmount,
      source: 'recharge',
      description: `Pending wallet top-up of ₹${numAmount.toFixed(2)} via ${normalizedMethod.toUpperCase() || 'UPI'}`,
      paymentGateway: 'phonepe',
      gatewayOrderId: orderId,
      idempotencyKey: `RECHARGE_${orderId}`,
      balanceBefore: 0,
      balanceAfter: 0,
      status: 'pending',
      metadata: {
        paymentMode: normalizedMethod || 'upi',
        rechargeAmount: numAmount,
        gatewayFee,
        totalPaid: totalPayable,
        feeRate: isCardOrNetbanking ? '1.9%' : '0%',
        timestamp: new Date().toISOString()
      }
    });

    // Return order details for checkout
    res.json({
      success: true,
      orderId,
      amount: numAmount,
      gatewayFee,
      feeRate: isCardOrNetbanking ? '1.9%' : '0%',
      totalPayable,
      currency: 'INR',
      paymentMethod,
      customer: {
        name: user.fullName,
        email: user.email,
        phone: user.phone || '9876543210'
      },
      message: 'Recharge order created successfully.'
    });
  } catch (error) {
    console.error('[Wallet Controller] createRechargeOrder error:', error);
    res.status(500).json({ error: 'Failed to initiate recharge order.' });
  }
};

/**
 * @desc    Verify payment and credit the seller's wallet
 * @route   POST /api/v1/wallet/verify
 * @access  Private
 */
const verifyPayment = async (req, res) => {
  try {
    const { 
      orderId, 
      paymentId, 
      amount, 
      gateway = 'phonepe',
      signature,
      paymentMode = 'UPI'
    } = req.body;

    const rawAmount = Number(amount);
    const numAmount = Math.round(rawAmount * 100) / 100;
    if (!Number.isFinite(rawAmount) || numAmount <= 0 || numAmount > 100000) {
      return res.status(400).json({ error: 'Invalid payment amount.' });
    }
    if (numAmount < MIN_RECHARGE_AMOUNT) {
      return res.status(400).json({ error: `Minimum recharge amount is ₹${MIN_RECHARGE_AMOUNT}.` });
    }
    if (Math.abs(rawAmount - numAmount) > 0.0001) {
      return res.status(400).json({ error: 'Payment amount can have at most 2 decimal places.' });
    }

    if (!paymentId || typeof paymentId !== 'string' || !paymentId.trim()) {
      return res.status(400).json({ error: 'A valid gateway payment ID is required for verification.' });
    }
    const effectivePaymentId = paymentId.trim();

    if (orderId !== undefined && orderId !== null && typeof orderId !== 'string') {
      return res.status(400).json({ error: 'Invalid orderId format.' });
    }
    const cleanOrderId = orderId ? orderId.trim() : '';
    const userPrefix = `WRECH_${req.user._id.toString().slice(-6)}_`;
    if (
      (cleanOrderId && cleanOrderId.startsWith('WRECH_') && !cleanOrderId.startsWith(userPrefix)) ||
      (effectivePaymentId.startsWith('WRECH_') && !effectivePaymentId.startsWith(userPrefix))
    ) {
      return res.status(403).json({ error: 'Order reference does not belong to your account.' });
    }

    // Prevent replaying a Shipment escrow transaction into Wallet recharge
    const Shipment = require('../models/Shipment');
    const shipmentTxMatch = await Shipment.findOne({
      phonepeMerchantTransactionId: { $in: [effectivePaymentId, cleanOrderId].filter(Boolean) }
    }).select('_id').lean();
    if (shipmentTxMatch) {
      return res.status(409).json({ error: 'Shipment payment references cannot be credited to wallet.' });
    }

    // 1. Idempotency Check: scope to current user & prevent duplicate crediting of same paymentId or orderId
    const txDedupeOr = [{ gatewayPaymentId: effectivePaymentId }];
    if (orderId) txDedupeOr.push({ gatewayOrderId: String(orderId).trim() });
    const existingTx = await WalletTransaction.findOne({
      $or: txDedupeOr,
      status: 'success'
    });

    if (existingTx) {
      if (existingTx.userId && existingTx.userId.toString() !== req.user._id.toString()) {
        return res.status(409).json({ error: 'Payment reference already claimed.' });
      }
      const user = await User.findById(req.user._id).select('walletBalance fullName email');
      return res.json({
        success: true,
        alreadyProcessed: true,
        walletBalance: user ? user.walletBalance : 0,
        transaction: existingTx,
        message: 'Payment already verified and credited.'
      });
    }

    // Bind paymentMode & amount to persisted pending order when present (prevents client surcharge bypass)
    const pendingOrderTx = cleanOrderId
      ? await WalletTransaction.findOne({
          gatewayOrderId: cleanOrderId,
          userId: req.user._id,
          status: 'pending'
        })
      : null;
    if (pendingOrderTx && Number(pendingOrderTx.amount) !== numAmount) {
      return res.status(400).json({ error: 'Payment amount does not match the initiated recharge order.' });
    }
    const effectivePaymentMode = pendingOrderTx?.metadata?.paymentMode || paymentMode;

    // Server-side fee calculation (ignore client-supplied fee/totalPaid to prevent surcharge bypass)
    const normalizedMode = (effectivePaymentMode || '').toLowerCase();
    const isCardOrNetbanking = normalizedMode === 'card' || normalizedMode === 'netbanking' || normalizedMode === 'debit';
    const calculatedFee = isCardOrNetbanking ? parseFloat((numAmount * 0.019).toFixed(2)) : 0;
    const calculatedTotal = parseFloat((numAmount + calculatedFee).toFixed(2));

    // 2. Gateway Verification: Never trust client-side claims alone (PhonePe Gateway)
    const verification = await phonepeService.verifyPaymentWithGateway({
      orderId: orderId || effectivePaymentId,
      paymentId: effectivePaymentId,
      expectedAmount: calculatedTotal || numAmount,
      expectedCurrency: 'INR'
    });

    if (!verification.verified) {
      console.warn(`[Wallet Recharge Security] Payment verification failed for user ${req.user._id}: ${verification.error}`);
      return res.status(400).json({
        error: verification.error || 'Payment verification failed with PhonePe gateway. Wallet was not credited.'
      });
    }

    // 3. Claim pending WalletTransaction atomically (or create unique pending record) BEFORE crediting wallet
    const resolvedOrderId = orderId ? String(orderId).trim() : `ORD_${Date.now()}`;
    const resolvedGatewayPaymentId = String(verification.payment?.transactionId || effectivePaymentId).trim();
    const rechargeIdempotencyKey = `RECHARGE_${orderId ? resolvedOrderId : resolvedGatewayPaymentId}`;
    let transaction;
    try {
      if (pendingOrderTx) {
        transaction = await WalletTransaction.findOneAndUpdate(
          { _id: pendingOrderTx._id, status: 'pending' },
          {
            $set: {
              gatewayPaymentId: resolvedGatewayPaymentId,
              gatewaySignature: signature || '',
              paymentGateway: gateway,
              description: isCardOrNetbanking
                ? `Wallet top-up of ₹${numAmount.toFixed(2)} via ${effectivePaymentMode.toUpperCase()} (₹${calculatedFee.toFixed(2)} gateway fee applied)`
                : `Wallet top-up of ₹${numAmount.toFixed(2)} via UPI Instant (Zero Fee)`,
              status: 'processing'
            }
          },
          { new: true }
        );
        if (!transaction) {
          const user = await User.findById(req.user._id).select('walletBalance');
          return res.json({
            success: true,
            alreadyProcessed: true,
            walletBalance: user ? user.walletBalance : 0,
            message: 'Payment already verified and credited.'
          });
        }
      } else {
        transaction = await WalletTransaction.create({
          userId: req.user._id,
          sellerId: req.user._id,
          walletType: 'seller',
          type: 'credit',
          amount: numAmount,
          source: 'recharge',
          description: isCardOrNetbanking
            ? `Wallet top-up of ₹${numAmount.toFixed(2)} via ${effectivePaymentMode.toUpperCase()} (₹${calculatedFee.toFixed(2)} gateway fee applied)`
            : `Wallet top-up of ₹${numAmount.toFixed(2)} via UPI Instant (Zero Fee)`,
          paymentGateway: gateway,
          gatewayOrderId: resolvedOrderId,
          gatewayPaymentId: resolvedGatewayPaymentId,
          idempotencyKey: rechargeIdempotencyKey,
          gatewaySignature: signature || '',
          balanceBefore: 0,
          balanceAfter: 0,
          status: 'processing',
          metadata: {
            paymentMode: effectivePaymentMode,
            rechargeAmount: numAmount,
            gatewayFee: calculatedFee,
            totalPaid: calculatedTotal,
            feeRate: isCardOrNetbanking ? '1.9%' : '0%',
            timestamp: new Date().toISOString()
          }
        });
      }
    } catch (dupErr) {
      if (dupErr && dupErr.code === 11000) {
        const user = await User.findById(req.user._id).select('walletBalance');
        return res.json({
          success: true,
          alreadyProcessed: true,
          walletBalance: user ? user.walletBalance : 0,
          message: 'Payment already verified and credited.'
        });
      }
      throw dupErr;
    }

    // 4. Atomic credit to User wallet
    const userBefore = await User.findOneAndUpdate(
      { _id: req.user._id },
      { $inc: { walletBalance: numAmount } },
      { new: false }
    );
    if (!userBefore) {
      await WalletTransaction.deleteOne({ _id: transaction._id });
      return res.status(404).json({ error: 'User not found.' });
    }
    const balanceBefore = parseFloat((Number(userBefore.walletBalance) || 0).toFixed(2));
    const balanceAfter = parseFloat((balanceBefore + numAmount).toFixed(2));
    const user = { ...userBefore.toObject(), walletBalance: balanceAfter };

    transaction.balanceBefore = balanceBefore;
    transaction.balanceAfter = balanceAfter;
    transaction.status = 'success';
    try {
      await transaction.save();
    } catch (saveErr) {
      await User.updateOne({ _id: req.user._id }, { $inc: { walletBalance: -numAmount } });
      await WalletTransaction.updateOne(
        { _id: transaction._id, status: 'processing' },
        { $set: { status: 'failed' } }
      );
      throw saveErr;
    }

    console.log(`[Wallet] Seller ${user._id} recharged ₹${numAmount} (Total paid: ₹${calculatedTotal}). Balance: ₹${balanceBefore} -> ₹${balanceAfter}`);

    // Dispatch Wallet Recharge SMS via Fast2SMS DLT Template 232017
    try {
      const smsService = require('../services/smsService');
      if (smsService && smsService.sendWalletRechargeSms && (user.phone || req.user.phone)) {
        smsService.sendWalletRechargeSms({
          phone: user.phone || req.user.phone,
          amount: numAmount,
          balance: balanceAfter
        });
      }
    } catch (_) {}

    res.json({
      success: true,
      walletBalance: balanceAfter,
      balanceBefore,
      creditedAmount: numAmount,
      gatewayFee: calculatedFee,
      totalPaid: calculatedTotal,
      transaction,
      message: `₹${numAmount.toFixed(2)} successfully credited to your wallet!`
    });
  } catch (error) {
    console.error('[Wallet Controller] verifyPayment error:', error);
    res.status(500).json({ error: 'Failed to complete wallet credit.' });
  }
};

/**
 * @desc    Get current wallet balance & ledger summary
 * @route   GET /api/v1/wallet/balance
 * @access  Private
 */
const getWalletBalance = async (req, res) => {
  try {
    const activeRole = (req.headers['x-active-role'] || req.user.role || '').toLowerCase();
    let targetId = req.user._id;
    if (
      activeRole &&
      req.user.role &&
      req.user.role.toLowerCase() !== activeRole &&
      req.user.isEmailVerified === true &&
      req.user.email
    ) {
      const targetRole = activeRole === 'supplier' ? 'Supplier' : 'Receiver';
      const alt = await User.findOne({
        email: req.user.email.toLowerCase().trim(),
        role: targetRole,
        isEmailVerified: true
      }).select('_id');
      if (alt) targetId = alt._id;
    }

    // Always fetch fresh from database to prevent stale middleware cache on first attempt
    const user = await User.findById(targetId).select('walletBalance cashbackBalance payoutsFrozen fullName email role');
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const userMatch = { $or: [{ sellerId: user._id }, { userId: user._id }] };

    // Parallelize recent transactions lookup and combined credit/debit aggregation
    const [recentTransactions, typeAgg] = await Promise.all([
      WalletTransaction.find(userMatch)
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      WalletTransaction.aggregate([
        { $match: { ...userMatch, status: 'success', type: { $in: ['credit', 'debit'] } } },
        { $group: { _id: '$type', total: { $sum: '$amount' } } }
      ])
    ]);

    let totalRecharged = 0;
    let totalDeducted = 0;
    for (const item of typeAgg) {
      if (item._id === 'credit') totalRecharged = parseFloat(Number(item.total).toFixed(2));
      if (item._id === 'debit') totalDeducted = parseFloat(Number(item.total).toFixed(2));
    }

    const currentBalance = parseFloat((Number(user.walletBalance) || 0).toFixed(2));
    const cashback = parseFloat((Number(user.cashbackBalance) || 0).toFixed(2));
    const [activeShipmentsCount, ledgerCheck, dailyCashback] = await Promise.all([
      getActiveShipmentsCount(user._id),
      verifyUserWithdrawableLedger(user._id),
      getSellerDailyCashbackStatus({ ShipmentModel: Shipment, senderId: user._id }).catch(() => null)
    ]);
    const securityReserve = calculateSecurityReserve(activeShipmentsCount);
    const returnWindowHold = ledgerCheck?.returnWindowHold || 0;
    const openClaimsHold = ledgerCheck?.openClaimsHold || 0;
    const effectiveSellerBalance = ledgerCheck?.hasPositiveWalletDrift
      ? ledgerCheck.verifiedSellerBalance
      : currentBalance;
    const effectiveCashback = ledgerCheck?.hasPositiveCashbackDrift
      ? ledgerCheck.verifiedCashbackBalance
      : cashback;
    const withdrawableDirectCredits = Math.max(
      0,
      parseFloat((Math.max(0, effectiveSellerBalance) - securityReserve - returnWindowHold - openClaimsHold).toFixed(2))
    );
    const withdrawableBalance = parseFloat((withdrawableDirectCredits + effectiveCashback).toFixed(2));
    const totalWalletBalance = parseFloat((currentBalance + cashback).toFixed(2));
    const isSuppRole = (activeRole === 'supplier' || user.role === 'Supplier');
    const responseWithdrawable = isSuppRole ? withdrawableDirectCredits : withdrawableBalance;

    res.json({
      success: true,
      // ── Strict Role Separation: Seller Wallet vs Buyer Cashback ─────────
      sellerWallet: {
        balance: currentBalance,
        isNegative: currentBalance < 0,
        activeShipmentsCount,
        securityReserve,
        returnWindowHold,
        openClaimsHold,
        payoutsFrozen: Boolean(user.payoutsFrozen),
        ledgerVerified: !ledgerCheck?.hasPositiveWalletDrift,
        withdrawableBalance: withdrawableDirectCredits,
        withdrawableTotal: withdrawableBalance,
        reservePerShipment: 100,
        maxReserveCap: 1000,
        totalRecharged,
        totalDeducted,
        dailyCashback
      },
      buyerWallet: {
        walletBalance: currentBalance,
        cashbackBalance: cashback,
        returnWindowHold,
        openClaimsHold,
        withdrawableBalance: withdrawableBalance
      },
      // ── Backward-Compatible Top-Level Keys ────────────────────────────────
      walletBalance: currentBalance,
      isNegative: currentBalance < 0,
      activeShipmentsCount,
      securityReserve,
      returnWindowHold,
      openClaimsHold,
      payoutsFrozen: Boolean(user.payoutsFrozen),
      ledgerVerified: !ledgerCheck?.hasPositiveWalletDrift,
      withdrawableBalance: responseWithdrawable,
      totalWalletBalance,
      reservePerShipment: 100,
      maxReserveCap: 1000,
      cashbackBalance: cashback,
      totalRecharged,
      totalDeducted,
      dailyCashback,
      recentTransactions
    });
  } catch (error) {
    console.error('[Wallet Controller] getWalletBalance error:', error);
    res.status(500).json({ error: 'Failed to fetch wallet balance.' });
  }
};

/**
 * @desc    Get full wallet ledger / transactions
 * @route   GET /api/v1/wallet/transactions
 * @access  Private
 */
const getTransactions = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const type = req.query.type; // 'credit' | 'debit'
    const walletType = req.query.walletType; // 'seller' | 'buyer_cashback'

    const query = { $or: [{ sellerId: req.user._id }, { userId: req.user._id }] };
    if (type && ['credit', 'debit'].includes(type)) {
      query.type = type;
    }
    if (walletType && ['seller', 'buyer_cashback'].includes(walletType)) {
      query.walletType = walletType;
    }

    // Execute count and paginated query in parallel
    const [total, transactions] = await Promise.all([
      WalletTransaction.countDocuments(query),
      WalletTransaction.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean()
    ]);

    res.json({
      success: true,
      transactions,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      total
    });
  } catch (error) {
    console.error('[Wallet Controller] getTransactions error:', error);
    res.status(500).json({ error: 'Failed to fetch wallet transactions.' });
  }
};

/**
 * @desc    Buyer withdraws their cashback balance
 *          Fee Rule: if withdrawal amount < ₹100 → ₹3 deducted, remaining transferred
 * @route   POST /api/v1/wallet/buyer/withdraw
 * @access  Private (Buyer / Receiver role)
 */
const withdrawCashback = async (req, res) => {
  return res.status(403).json({
    success: false,
    code: 'CLOSED_WALLET_WITHDRAWAL_DISABLED',
    error: 'Wallet withdrawals are disabled. SecureKaro operates an RBI-compliant Closed Wallet: wallet credits can only be used for courier bookings and services on SecureKaro. COD collections are settled directly to your verified bank account.'
  });
};

const _legacyWithdrawCashbackDisabled = async (req, res) => {
  let lockToken = null;
  try {
    const { amount, upiId } = req.body;
    const requested = Number(amount);

    if (!Number.isFinite(requested) || requested <= 0) {
      return res.status(400).json({ error: 'Invalid withdrawal amount.' });
    }
    if (typeof upiId !== 'string' || !UPI_REGEX.test(upiId.trim())) {
      return res.status(400).json({ error: 'Please provide a valid UPI ID (e.g., name@okhdfcbank, mobile@upi).' });
    }

    lockToken = await acquireUserWalletLock(req.user._id);
    if (!lockToken) {
      return res.status(429).json({
        error: 'Another withdrawal or wallet update is currently in progress. Please wait a few seconds and retry.'
      });
    }

    const currentSnapshot = await User.findById(req.user._id);
    if (!currentSnapshot) {
      return res.status(404).json({ error: 'User not found.' });
    }
    if (currentSnapshot.payoutsFrozen) {
      return res.status(403).json({
        error: 'Withdrawals are temporarily paused on your account pending automated security/ledger review. Please contact support.',
        payoutsFrozen: true
      });
    }

    // ── Banking Security 1: Payout Destination Lock & Cooling-Off Period ──
    const savedUpi = (currentSnapshot.bankDetails?.upiId || '').toLowerCase().trim();
    if (!savedUpi) {
      return res.status(403).json({
        error: 'Please add and verify your payout UPI ID in Profile before withdrawing.'
      });
    }
    if (upiId.trim().toLowerCase() !== savedUpi) {
      return res.status(403).json({
        error: 'For security, withdrawals are locked to your verified profile UPI ID. Update your payout details in Profile first.'
      });
    }
    const cooling = checkCoolingPeriod(currentSnapshot, upiId);
    if (cooling.locked) {
      return res.status(403).json({
        error: cooling.message,
        coolingPeriodActive: true,
        unlocksAt: cooling.unlocksAt,
        remainingMinutes: cooling.remainingMinutes
      });
    }

    // ── Banking Security 2: Daily Velocity Limit & Circuit Breaker ────────
    const velocity = await checkWithdrawalVelocity(req.user._id, requested);
    if (!velocity.allowed) {
      return res.status(400).json({
        error: velocity.reason,
        circuitBreakerTripped: velocity.circuitBreakerTripped || false
      });
    }

    // ── Banking Security 3: Idempotency Key Guard (Scoped per user) ───────
    const cleanUpi = upiId.trim();
    const rawIdempotencyKey = String(
      req.headers['x-idempotency-key'] ||
      req.body.idempotencyKey ||
      `IDEMP_CB_${requested}_${cleanUpi}_${Math.floor(Date.now() / 300000)}`
    ).trim();
    const idempotencyKey = `${req.user._id}:${rawIdempotencyKey}`;
    const existingTx = await WalletTransaction.findOne({
      idempotencyKey: { $in: [idempotencyKey, `${idempotencyKey}:cashback`, `${idempotencyKey}:seller`] },
      userId: req.user._id,
      status: { $in: ['success', 'pending'] }
    });
    if (existingTx) {
      return res.json({
        success: true,
        alreadyProcessed: true,
        transaction: existingTx,
        message: 'This withdrawal request has already been processed.'
      });
    }

    // ── Pre-Withdrawal Ledger Verification Gate & Security Reserve ────────
    const [activeShipmentsCount, ledgerCheck] = await Promise.all([
      getActiveShipmentsCount(req.user._id),
      verifyUserWithdrawableLedger(req.user._id)
    ]);
    const requiredReserve = calculateSecurityReserve(activeShipmentsCount);

    if (ledgerCheck.hasPositiveWalletDrift || ledgerCheck.hasPositiveCashbackDrift) {
      console.warn(
        `[FINTECH SECURITY ALERT] Blocked cashback withdrawal for ${req.user._id}: ` +
        `walletDrift=₹${ledgerCheck.walletDrift}, cashbackDrift=₹${ledgerCheck.cashbackDrift}`
      );
      await freezeUserPayoutsOnDrift(currentSnapshot, ledgerCheck, req);
      return res.status(409).json({
        error: 'Withdrawal paused: your wallet balance is undergoing automated ledger verification. Please contact support if this persists.',
        ledgerVerificationRequired: true,
        payoutsFrozen: true
      });
    }

    const currentCashback = ledgerCheck.verifiedCashbackBalance;
    const totalHolds = (ledgerCheck.returnWindowHold || 0) + (ledgerCheck.openClaimsHold || 0);
    const currentWallet = Math.max(
      0,
      parseFloat((ledgerCheck.verifiedSellerBalance - requiredReserve - totalHolds).toFixed(2))
    );
    const totalAvailable = parseFloat((currentCashback + currentWallet).toFixed(2));

    if (requested > totalAvailable) {
      const holdNotes = [];
      if (ledgerCheck.returnWindowHold > 0) holdNotes.push(`₹${ledgerCheck.returnWindowHold.toFixed(2)} held in 24h return window`);
      if (ledgerCheck.openClaimsHold > 0) holdNotes.push(`₹${ledgerCheck.openClaimsHold.toFixed(2)} held for open buyer claim(s)`);
      if (requiredReserve > 0) holdNotes.push(`₹${requiredReserve.toFixed(2)} active shipment security reserve`);
      return res.status(400).json({
        error: `Insufficient withdrawable balance. Available to withdraw: ₹${totalAvailable.toFixed(2)}${
          holdNotes.length ? ` (${holdNotes.join(', ')})` : ''
        }`
      });
    }

    // Deduct from cashbackBalance first, then walletBalance if needed — compute exact split before fee
    let remainingDeduction = requested;
    const cashbackDeduction = parseFloat(Math.min(currentCashback, remainingDeduction).toFixed(2));
    remainingDeduction = parseFloat((remainingDeduction - cashbackDeduction).toFixed(2));
    const walletDeduction = parseFloat(Math.min(currentWallet, remainingDeduction).toFixed(2));

    // ── Fee Logic ────────────────────────────────────────────────────────────
    // Buyer cashback: < ₹100 → ₹3 fee; Seller wallet deduction: < ₹2,000 → ₹2 fee
    const BUYER_FEE_THRESHOLD = 100;
    const BUYER_FEE = 3;
    const SELLER_FEE_THRESHOLD = 2000;
    const SELLER_FEE = 2;
    const buyerFee = requested < BUYER_FEE_THRESHOLD ? BUYER_FEE : 0;
    const sellerFee = (walletDeduction > 0 && requested < SELLER_FEE_THRESHOLD) ? SELLER_FEE : 0;
    const fee = Math.max(buyerFee, sellerFee);
    const netTransfer = parseFloat((requested - fee).toFixed(2));

    if (netTransfer <= 0) {
      return res.status(400).json({
        error: `Withdrawal amount too low. After ₹${fee} processing fee, nothing will be transferred.`
      });
    }

    // High value threshold: amounts > ₹10,000 flagged for admin security verification
    const requiresAdminApproval = velocity.requiresAdminApproval || Boolean(ledgerCheck.collusionFlag);
    const initialStatus = requiresAdminApproval ? 'pending' : 'success';

    // Atomic deduction: protects both balances from negative / concurrent overdrafts
    const user = await User.findOneAndUpdate(
      { 
        _id: req.user._id, 
        walletBalance: { $gte: walletDeduction },
        cashbackBalance: { $gte: cashbackDeduction }
      },
      { 
        $inc: { 
          walletBalance: -walletDeduction,
          cashbackBalance: -cashbackDeduction,
          totalWithdrawn: netTransfer
        } 
      },
      { new: true }
    );

    if (!user) {
      const freshSnapshot = await User.findById(req.user._id);
      const available = freshSnapshot ? (((Number(freshSnapshot.walletBalance) || 0) + (Number(freshSnapshot.cashbackBalance) || 0)).toFixed(2)) : '0.00';
      return res.status(400).json({
        error: `Insufficient available balance or concurrent transaction in progress. Available: ₹${available}`
      });
    }

    const sellerAfter = parseFloat((Number(user.walletBalance) || 0).toFixed(2));
    const sellerBefore = parseFloat((sellerAfter + walletDeduction).toFixed(2));
    const cashbackAfter = parseFloat((Number(user.cashbackBalance) || 0).toFixed(2));
    const cashbackBefore = parseFloat((cashbackAfter + cashbackDeduction).toFixed(2));

    const maskedUpi = cleanUpi.replace(/^(.{3}).*(@.*)$/, "$1***$2");
    const tsSuffix = Date.now();
    const isSplit = walletDeduction > 0 && cashbackDeduction > 0;
    const createdTxs = [];

    try {
      if (walletDeduction > 0) {
        const sellerTx = await WalletTransaction.create({
          userId: user._id,
          sellerId: user._id,
          walletType: 'seller',
          type: 'debit',
          amount: walletDeduction,
          source: 'withdrawal',
          description: `Wallet withdrawal to UPI: ${maskedUpi}${
            fee > 0 && !cashbackDeduction ? ` | Processing fee: ₹${fee}` : ''
          }${requiresAdminApproval ? ' [High-Value Review Queued]' : ''}`,
          paymentGateway: 'system',
          gatewayOrderId: `CBWD_S_${user._id.toString().slice(-6)}_${tsSuffix}`,
          gatewayPaymentId: `CBPAY_S_${user._id.toString().slice(-6)}_${tsSuffix}`,
          idempotencyKey: isSplit ? `${idempotencyKey}:seller` : idempotencyKey,
          balanceBefore: sellerBefore,
          balanceAfter: sellerAfter,
          status: initialStatus,
          metadata: {
            walletType: 'seller',
            withdrawalType: 'wallet',
            upiId: cleanUpi,
            requestedAmount: requested,
            splitAmount: walletDeduction,
            feeCharged: cashbackDeduction > 0 ? 0 : fee,
            netTransferred: cashbackDeduction > 0 ? walletDeduction : netTransfer,
            requiresAdminApproval,
            timestamp: new Date().toISOString()
          }
        });
        createdTxs.push(sellerTx);
      }

      if (cashbackDeduction > 0) {
        const cbTx = await WalletTransaction.create({
          userId: user._id,
          sellerId: user._id,
          walletType: 'buyer_cashback',
          type: 'debit',
          amount: cashbackDeduction,
          source: 'cashback_withdrawal',
          description: `Buyer cashback withdrawal to UPI: ${maskedUpi}${
            fee > 0 ? ` | Processing fee: ₹${fee}` : ''
          }${requiresAdminApproval ? ' [High-Value Review Queued]' : ''}`,
          paymentGateway: 'system',
          gatewayOrderId: `CBWD_C_${user._id.toString().slice(-6)}_${tsSuffix}`,
          gatewayPaymentId: `CBPAY_C_${user._id.toString().slice(-6)}_${tsSuffix}`,
          idempotencyKey: isSplit ? `${idempotencyKey}:cashback` : idempotencyKey,
          balanceBefore: cashbackBefore,
          balanceAfter: cashbackAfter,
          status: initialStatus,
          metadata: {
            walletType: 'buyer_cashback',
            withdrawalType: 'cashback',
            upiId: cleanUpi,
            requestedAmount: requested,
            splitAmount: cashbackDeduction,
            feeCharged: fee,
            netTransferred: walletDeduction > 0 ? parseFloat((cashbackDeduction - fee).toFixed(2)) : netTransfer,
            feeThreshold: BUYER_FEE_THRESHOLD,
            requiresAdminApproval,
            timestamp: new Date().toISOString()
          }
        });
        createdTxs.push(cbTx);
      }
    } catch (txErr) {
      // Roll back balance deduction if ledger write fails (e.g., duplicate idempotencyKey)
      await User.updateOne(
        { _id: user._id },
        {
          $inc: {
            walletBalance: walletDeduction,
            cashbackBalance: cashbackDeduction,
            totalWithdrawn: -netTransfer
          }
        }
      );
      if (createdTxs.length > 0) {
        await WalletTransaction.deleteMany({ _id: { $in: createdTxs.map(t => t._id) } }).catch(() => {});
      }
      if (txErr && txErr.code === 11000) {
        return res.status(409).json({ error: 'Duplicate withdrawal request (idempotency key already used).' });
      }
      throw txErr;
    }

    const transaction = createdTxs[0];

    if (requiresAdminApproval) {
      console.log(`[FINTECH AUDIT] High-value buyer withdrawal (₹${requested}) by ${user._id} queued for review.`);
      try {
        await createNotification(
          user._id,
          'security',
          '🔒 High-Value Withdrawal Security Verification',
          `Your withdrawal request of ₹${requested.toLocaleString('en-IN')} has been received. For amounts exceeding ₹10,000, our banking security protocol performs an automated verification review. Funds will be transferred to ${upiId} shortly.`,
          'payment'
        );
      } catch (_) {}
    }

    console.log(`[Wallet] Buyer ${user._id} withdrew cashback ₹${requested} → Net ₹${netTransfer} (fee: ₹${fee}) to UPI: ${upiId.replace(/^(.{3}).*(@.*)$/, "$1***$2")} [Status: ${initialStatus}]`);

    res.json({
      success: true,
      requestedAmount: requested,
      feeCharged: fee,
      netTransferred: netTransfer,
      feeApplied: fee > 0,
      feeReason: fee > 0 ? `₹${BUYER_FEE} fee applied because withdrawal was below ₹${BUYER_FEE_THRESHOLD}` : null,
      walletBalance: user.walletBalance || 0,
      cashbackBalance: user.cashbackBalance || 0,
      withdrawableBalance: parseFloat(((Number(user.walletBalance) || 0) + (Number(user.cashbackBalance) || 0)).toFixed(2)),
      walletType: 'buyer_cashback',
      requiresAdminApproval,
      status: initialStatus,
      transaction,
      message: requiresAdminApproval
        ? `₹${netTransfer.toFixed(2)} withdrawal requested. For amounts over ₹10,000, banking security verification is performed. Transferring to ${upiId} shortly.`
        : (fee > 0
            ? `₹${netTransfer.toFixed(2)} will be transferred to ${upiId} (₹${fee} processing fee deducted).`
            : `₹${netTransfer.toFixed(2)} will be transferred to ${upiId}.`)
    });
  } catch (error) {
    console.error('[Wallet Controller] withdrawCashback error:', error);
    res.status(500).json({ error: 'Failed to process cashback withdrawal.' });
  } finally {
    await releaseUserWalletLock(req.user._id, lockToken);
  }
};

/**
 * @desc    Seller withdraws their shipping wallet balance
 *          Fee Rule: if withdrawal amount < ₹2,000 → ₹2 deducted, remaining transferred
 * @route   POST /api/v1/wallet/seller/withdraw
 * @access  Private (Seller role)
 */
const withdrawWallet = async (req, res) => {
  return res.status(403).json({
    success: false,
    code: 'CLOSED_WALLET_WITHDRAWAL_DISABLED',
    error: 'Wallet withdrawals are disabled. SecureKaro operates an RBI-compliant Closed Wallet: wallet credits can only be used for courier bookings and services on SecureKaro. COD collections are settled directly to your verified bank account.'
  });
};

const _legacyWithdrawWalletDisabled = async (req, res) => {
  let lockToken = null;
  try {
    const { amount, upiId } = req.body;
    const requested = Number(amount);

    if (!Number.isFinite(requested) || requested <= 0) {
      return res.status(400).json({ error: 'Invalid withdrawal amount.' });
    }
    if (typeof upiId !== 'string' || !UPI_REGEX.test(upiId.trim())) {
      return res.status(400).json({ error: 'Please provide a valid UPI ID (e.g., name@okhdfcbank, mobile@upi).' });
    }

    lockToken = await acquireUserWalletLock(req.user._id);
    if (!lockToken) {
      return res.status(429).json({
        error: 'Another withdrawal or wallet update is currently in progress. Please wait a few seconds and retry.'
      });
    }

    // ── Fee Logic ────────────────────────────────────────────────────────────
    // If withdrawal amount < ₹2,000 → deduct ₹2 as processing fee
    const SELLER_FEE_THRESHOLD = 2000;
    const SELLER_FEE = 2;
    const fee = requested < SELLER_FEE_THRESHOLD ? SELLER_FEE : 0;
    const netTransfer = parseFloat((requested - fee).toFixed(2));
    // ─────────────────────────────────────────────────────────────────────────

    if (netTransfer <= 0) {
      return res.status(400).json({
        error: `Withdrawal amount too low. After ₹${SELLER_FEE} processing fee, nothing will be transferred.`
      });
    }

    // ── Dynamic Minimum Wallet Security Reserve Buffer Check ────────────────
    // Sellers must maintain a minimum wallet balance: ₹100 per active shipment, capped at ₹1,000 max.
    const activeShipmentsCount = await getActiveShipmentsCount(req.user._id);
    const requiredReserve = calculateSecurityReserve(activeShipmentsCount);

    const currentSnapshot = await User.findById(req.user._id);
    if (!currentSnapshot) {
      return res.status(404).json({ error: 'User not found.' });
    }
    if (currentSnapshot.payoutsFrozen) {
      return res.status(403).json({
        error: 'Withdrawals are temporarily paused on your account pending automated security/ledger review. Please contact support.',
        payoutsFrozen: true
      });
    }

    // ── Banking Security 1: Payout Destination Lock & Cooling-Off Period ──
    const savedUpi = (currentSnapshot.bankDetails?.upiId || '').toLowerCase().trim();
    if (!savedUpi) {
      return res.status(403).json({
        error: 'Please add and verify your payout UPI ID in Profile before withdrawing.'
      });
    }
    if (upiId.trim().toLowerCase() !== savedUpi) {
      return res.status(403).json({
        error: 'For security, withdrawals are locked to your verified profile UPI ID. Update your payout details in Profile first.'
      });
    }
    const cooling = checkCoolingPeriod(currentSnapshot, upiId);
    if (cooling.locked) {
      return res.status(403).json({
        error: cooling.message,
        coolingPeriodActive: true,
        unlocksAt: cooling.unlocksAt,
        remainingMinutes: cooling.remainingMinutes
      });
    }

    // ── Banking Security 2: Daily Velocity Limit & Circuit Breaker ────────
    const velocity = await checkWithdrawalVelocity(req.user._id, requested);
    if (!velocity.allowed) {
      return res.status(400).json({
        error: velocity.reason,
        circuitBreakerTripped: velocity.circuitBreakerTripped || false
      });
    }

    // ── Banking Security 3: Idempotency Key Guard (Scoped per user) ───────
    const cleanUpi = upiId.trim();
    const rawIdempotencyKey = String(
      req.headers['x-idempotency-key'] ||
      req.body.idempotencyKey ||
      `IDEMP_W_${requested}_${cleanUpi}_${Math.floor(Date.now() / 300000)}`
    ).trim();
    const idempotencyKey = `${req.user._id}:${rawIdempotencyKey}`;
    const existingTx = await WalletTransaction.findOne({
      idempotencyKey,
      userId: req.user._id,
      status: { $in: ['success', 'pending'] }
    });
    if (existingTx) {
      return res.json({
        success: true,
        alreadyProcessed: true,
        transaction: existingTx,
        message: 'This withdrawal request has already been processed.'
      });
    }

    // ── Pre-Withdrawal Ledger Verification Gate & 24h Return-Window Hold ──
    const ledgerCheck = await verifyUserWithdrawableLedger(req.user._id);
    if (ledgerCheck.hasPositiveWalletDrift) {
      console.warn(
        `[FINTECH SECURITY ALERT] Blocked seller withdrawal for ${req.user._id}: ` +
        `cached=₹${ledgerCheck.cachedWalletBalance} > ledger=₹${ledgerCheck.ledgerSellerBalance} (drift=₹${ledgerCheck.walletDrift})`
      );
      await freezeUserPayoutsOnDrift(currentSnapshot, ledgerCheck, req);
      return res.status(409).json({
        error: 'Withdrawal paused: your wallet balance is undergoing automated ledger verification. Please contact support if this persists.',
        ledgerVerificationRequired: true,
        payoutsFrozen: true
      });
    }

    const verifiedBalance = ledgerCheck.verifiedSellerBalance;
    const returnWindowHold = ledgerCheck.returnWindowHold || 0;
    const openClaimsHold = ledgerCheck.openClaimsHold || 0;
    const maxWithdrawable = Math.max(
      0,
      parseFloat((verifiedBalance - requiredReserve - returnWindowHold - openClaimsHold).toFixed(2))
    );

    if (requested > maxWithdrawable) {
      const holdNotes = [];
      if (returnWindowHold > 0) holdNotes.push(`₹${returnWindowHold.toFixed(2)} locked in 24h return window`);
      if (openClaimsHold > 0) holdNotes.push(`₹${openClaimsHold.toFixed(2)} held for open buyer claim(s)`);
      if (requiredReserve > 0) holdNotes.push(`₹${requiredReserve.toFixed(2)} active shipment security reserve`);
      return res.status(400).json({
        error: `Cannot withdraw ₹${requested}. Maximum withdrawable balance is ₹${maxWithdrawable.toFixed(2)}${
          holdNotes.length ? ` (${holdNotes.join(', ')})` : ''
        }.`,
        maxWithdrawable,
        returnWindowHold,
        openClaimsHold,
        requiredReserve
      });
    }

    // High value threshold (> ₹10,000) or collusion flag queued for admin security verification
    const requiresAdminApproval = velocity.requiresAdminApproval || Boolean(ledgerCheck.collusionFlag);
    const initialStatus = requiresAdminApproval ? 'pending' : 'success';

    // Atomic deduction: prevents double-spending race conditions
    const user = await User.findOneAndUpdate(
      { _id: req.user._id, walletBalance: { $gte: requested } },
      { 
        $inc: { 
          walletBalance: -requested,
          totalWithdrawn: netTransfer
        } 
      },
      { new: true }
    );

    if (!user) {
      const freshSnapshot = await User.findById(req.user._id);
      const available = freshSnapshot ? freshSnapshot.walletBalance : 0;
      return res.status(400).json({
        error: `Insufficient wallet balance. Available: ₹${available.toFixed(2)}`
      });
    }

    const balanceAfter = parseFloat((Number(user.walletBalance) || 0).toFixed(2));
    const balanceBefore = parseFloat((balanceAfter + requested).toFixed(2));

    // Record the withdrawal in immutable double-entry ledger (roll back balance if ledger write fails)
    let transaction;
    try {
      transaction = await WalletTransaction.create({
        userId: user._id,
        sellerId: user._id,
        walletType: 'seller',
        type: 'debit',
        amount: requested,
        source: 'withdrawal',
        description: `Seller wallet withdrawal to UPI: ${cleanUpi.replace(/^(.{3}).*(@.*)$/, "$1***$2")}${
          fee > 0 ? ` | Processing fee: ₹${fee} (amount < ₹${SELLER_FEE_THRESHOLD})` : ''
        }${requiresAdminApproval ? ' [High-Value Review Queued]' : ''}`,
        paymentGateway: 'system',
        gatewayOrderId: `WDRAW_${user._id.toString().slice(-6)}_${Date.now()}`,
        gatewayPaymentId: `WPAY_${user._id.toString().slice(-6)}_${Date.now()}`,
        idempotencyKey,
        balanceBefore,
        balanceAfter,
        status: initialStatus,
        metadata: {
          withdrawalType: 'wallet',
          upiId: cleanUpi,
          requestedAmount: requested,
          feeCharged: fee,
          netTransferred: netTransfer,
          feeThreshold: SELLER_FEE_THRESHOLD,
          requiresAdminApproval,
          timestamp: new Date().toISOString()
        }
      });
    } catch (txErr) {
      await User.updateOne(
        { _id: user._id },
        {
          $inc: {
            walletBalance: requested,
            totalWithdrawn: -netTransfer
          }
        }
      );
      if (txErr && txErr.code === 11000) {
        return res.status(409).json({ error: 'Duplicate withdrawal request (idempotency key already used).' });
      }
      throw txErr;
    }

    if (requiresAdminApproval) {
      console.log(`[FINTECH AUDIT] High-value seller withdrawal (₹${requested}) by ${user._id} queued for review.`);
      try {
        await createNotification(
          user._id,
          'security',
          '🔒 High-Value Withdrawal Security Verification',
          `Your withdrawal request of ₹${requested.toLocaleString('en-IN')} has been received. For amounts exceeding ₹10,000, our banking security protocol performs an automated verification review. Funds will be transferred to ${upiId} shortly.`,
          'payment'
        );
      } catch (_) {}
    }

    console.log(`[Wallet] Seller ${user._id} withdrew ₹${requested} → Net ₹${netTransfer} (fee: ₹${fee}) to UPI: ${upiId.replace(/^(.{3}).*(@.*)$/, "$1***$2")} [Status: ${initialStatus}]`);

    res.json({
      success: true,
      requestedAmount: requested,
      feeCharged: fee,
      netTransferred: netTransfer,
      feeApplied: fee > 0,
      feeReason: fee > 0 ? `₹${SELLER_FEE} fee applied because withdrawal was below ₹${SELLER_FEE_THRESHOLD}` : null,
      walletBalance: balanceAfter,
      requiresAdminApproval,
      status: initialStatus,
      transaction,
      message: requiresAdminApproval
        ? `₹${netTransfer.toFixed(2)} withdrawal requested. For amounts over ₹10,000, banking security verification is performed. Transferring to ${upiId} shortly.`
        : (fee > 0
            ? `₹${netTransfer.toFixed(2)} will be transferred to ${upiId} (₹${fee} processing fee deducted).`
            : `₹${netTransfer.toFixed(2)} will be transferred to ${upiId}.`)
    });
  } catch (error) {
    console.error('[Wallet Controller] withdrawWallet error:', error);
    res.status(500).json({ error: 'Failed to process wallet withdrawal.' });
  } finally {
    await releaseUserWalletLock(req.user._id, lockToken);
  }
};

/**
 * @desc    Public webhook for payment gateway callbacks
 * @route   POST /api/v1/wallet/webhook
 * @access  Public
 */
const handleWebhook = async (req, res) => {
  try {
    const xVerify = req.headers['x-verify'];
    const base64Response = req.body?.response;
    if (!xVerify || !base64Response || !phonepeService.verifyPhonePeWebhookSignature(base64Response, xVerify)) {
      console.warn('[Wallet Webhook Security] Missing or invalid signature rejected');
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }
    const event = req.body;
    console.log('[Wallet Webhook] Received gateway notification event:', event?.type || 'payment');

    // Return 200 immediately to gateway
    res.status(200).json({ status: 'OK' });
  } catch (error) {
    console.error('[Wallet Webhook] Error:', error);
    res.status(500).json({ error: 'Webhook processing failed.' });
  }
};

module.exports = {
  createRechargeOrder,
  verifyPayment,
  getWalletBalance,
  getTransactions,
  handleWebhook,
  withdrawCashback,
  withdrawWallet
};
