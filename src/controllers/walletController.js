const UPI_REGEX = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;
const User = require('../models/User');
const WalletTransaction = require('../models/WalletTransaction');
const cashfreeService = require('../services/cashfreeService');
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
      paymentGateway: 'cashfree',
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

    // Lock Cashfree checkout payment methods to match the selected fee tier
    // Prevents choosing UPI (0% fee) then switching to Card/NB (1.9% fee) inside Cashfree popup
    const cashfreePaymentMethods =
      normalizedMethod === 'card' || normalizedMethod === 'debit'
        ? 'cc,dc'
        : normalizedMethod === 'netbanking'
          ? 'nb'
          : 'upi';

    // Create live Cashfree PG Order when credentials are configured
    let cfOrder = null;
    if (cashfreeService.isCashfreeConfigured()) {
      try {
        cfOrder = await cashfreeService.createOrder({
          orderId,
          amount: totalPayable,
          customerId: user._id.toString(),
          customerName: user.fullName || 'SecureKaro Seller',
          customerEmail: user.email || 'support@securekaro.in',
          customerPhone: user.phone || '9876543210',
          paymentMethods: cashfreePaymentMethods,
          orderNote: `SecureKaro Wallet Recharge ₹${numAmount.toFixed(2)}`
        });
      } catch (cfErr) {
        console.error('[Wallet Controller] Cashfree createOrder error:', cfErr.response?.data || cfErr.message);
        await WalletTransaction.deleteOne({ gatewayOrderId: orderId, status: 'pending' }).catch(() => {});
        return res.status(502).json({
          error: cfErr.response?.data?.message || 'Failed to initiate payment session with Cashfree.'
        });
      }
    }

    // Return order details for Cashfree checkout
    res.json({
      success: true,
      orderId,
      cfOrderId: cfOrder?.cfOrderId || '',
      paymentSessionId: cfOrder?.paymentSessionId || '',
      cashfreeEnv: cfOrder?.environment || (String(process.env.CASHFREE_ENV || '').toLowerCase() === 'sandbox' ? 'sandbox' : 'production'),
      gateway: 'cashfree',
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
      gateway = 'cashfree',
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
      $or: [
        { cashfreeOrderId: { $in: [effectivePaymentId, cleanOrderId].filter(Boolean) } },
        { cashfreePaymentId: { $in: [effectivePaymentId, cleanOrderId].filter(Boolean) } },
        { cashfreeLinkId: { $in: [effectivePaymentId, cleanOrderId].filter(Boolean) } }
      ]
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

    // 2. Gateway Verification: Never trust client-side claims alone (Cashfree PG)
    const verification = await cashfreeService.verifyPaymentWithGateway({
      orderId: orderId || effectivePaymentId,
      expectedAmount: calculatedTotal || numAmount
    });

    if (!verification.verified) {
      console.warn(`[Wallet Recharge Security] Payment verification failed for user ${req.user._id}: ${verification.error}`);
      return res.status(400).json({
        error: verification.error || 'Payment verification failed with Cashfree gateway. Wallet was not credited.'
      });
    }

    // 3. Claim pending WalletTransaction atomically (or create unique pending record) BEFORE crediting wallet
    const resolvedOrderId = orderId ? String(orderId).trim() : `ORD_${Date.now()}`;
    const resolvedGatewayPaymentId = String(verification.gatewayPaymentId || effectivePaymentId).trim();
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
    // Strict account isolation: always read the authenticated user's own wallet
    const user = await User.findById(req.user._id).select('walletBalance cashbackBalance totalCashbackEarned payoutsFrozen fullName email role');
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }
    const activeRole = (user.role || '').toLowerCase();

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
    const totalCashbackEarned = parseFloat((Number(user.totalCashbackEarned) || 0).toFixed(2));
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
        totalCashbackEarned,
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
      totalCashbackEarned,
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

    const query = {
      $or: [{ sellerId: req.user._id }, { userId: req.user._id }],
      $nor: [{ source: 'recharge', status: 'pending' }]
    };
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


/**
 * @desc    Public webhook for payment gateway callbacks
 * @route   POST /api/v1/wallet/webhook
 * @access  Public
 */
const handleWebhook = async (req, res) => {
  try {
    const signature = req.headers['x-webhook-signature'];
    const timestamp = req.headers['x-webhook-timestamp'];
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
    if (!signature || !timestamp || !cashfreeService.verifyCashfreeWebhookSignature(rawBody, timestamp, signature)) {
      console.warn('[Wallet Webhook Security] Missing or invalid Cashfree signature rejected');
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }
    const event = req.body || {};
    const eventType = event?.type || 'PAYMENT_EVENT';
    console.log('[Wallet Webhook] Verified Cashfree event:', eventType);

    if (eventType === 'PAYMENT_SUCCESS_WEBHOOK') {
      const orderId = event?.data?.order?.order_id;
      const cfPaymentId = event?.data?.payment?.cf_payment_id ? String(event.data.payment.cf_payment_id) : '';
      const paidAmount = parseFloat(Number(event?.data?.payment?.payment_amount || event?.data?.order?.order_amount || 0).toFixed(2));
      if (orderId) {
        const pendingTx = await WalletTransaction.findOne({ gatewayOrderId: orderId, status: 'pending' });
        const expectedPaid = Number(pendingTx?.metadata?.totalPaid || pendingTx?.amount || 0);
        if (pendingTx && Number(pendingTx.amount) > 0 && expectedPaid > 0 && paidAmount >= expectedPaid - 0.05) {
          const claimed = await WalletTransaction.findOneAndUpdate(
            { _id: pendingTx._id, status: 'pending' },
            {
              $set: {
                status: 'success',
                paymentGateway: 'cashfree',
                gatewayPaymentId: cfPaymentId || `CF_${orderId}`
              }
            },
            { new: true }
          );
          if (claimed) {
            const creditAmt = parseFloat(Number(claimed.amount).toFixed(2));
            const updatedUser = await User.findOneAndUpdate(
              { _id: claimed.userId },
              { $inc: { walletBalance: creditAmt } },
              { new: true }
            );
            if (updatedUser) {
              const balAfter = parseFloat(Number(updatedUser.walletBalance).toFixed(2));
              const balBefore = parseFloat((balAfter - creditAmt).toFixed(2));
              await WalletTransaction.updateOne(
                { _id: claimed._id },
                { $set: { balanceBefore: balBefore, balanceAfter: balAfter } }
              );
              console.log(`[Wallet Webhook] Credited ₹${creditAmt} to user ${updatedUser._id} for Cashfree order ${orderId}`);
            }
          }
        }
      }
    }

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
