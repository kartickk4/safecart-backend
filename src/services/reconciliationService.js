const User = require('../models/User');
const WalletTransaction = require('../models/WalletTransaction');
const Shipment = require('../models/Shipment');
const Claim = require('../models/Claim');

const round2 = (n) => parseFloat((Number(n) || 0).toFixed(2));
const RETURN_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Real-time Pre-Withdrawal Verification Gate:
 * 1. Computes source-of-truth ledger balance from WalletTransaction (counting 'pending' debits as committed).
 * 2. Detects positive cache drift (User.walletBalance > ledgerBalance) to block unbacked withdrawals.
 * 3. Computes 24h return-window hold on recent escrow_settlement credits whose return window is not yet closed.
 *
 * @param {string|ObjectId} userId
 * @returns {Promise<Object>}
 */
const verifyUserWithdrawableLedger = async (userId) => {
  const user = await User.findById(userId).select('walletBalance cashbackBalance fullName email role');
  if (!user) return { error: 'User not found' };

  const userMatch = { $or: [{ sellerId: user._id }, { userId: user._id }] };
  const cutoff24h = new Date(Date.now() - RETURN_WINDOW_MS);

  const [sellerCreditsAgg, sellerDebitsAgg, cashbackCreditsAgg, cashbackDebitsAgg, recentEscrowCredits] = await Promise.all([
    WalletTransaction.aggregate([
      { $match: { ...userMatch, walletType: 'seller', type: 'credit', status: 'success' } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]),
    WalletTransaction.aggregate([
      { $match: { ...userMatch, walletType: 'seller', type: 'debit', status: { $in: ['success', 'pending'] } } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]),
    WalletTransaction.aggregate([
      { $match: { ...userMatch, walletType: 'buyer_cashback', type: 'credit', status: 'success' } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]),
    WalletTransaction.aggregate([
      { $match: { ...userMatch, walletType: 'buyer_cashback', type: 'debit', status: { $in: ['success', 'pending'] } } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]),
    WalletTransaction.find({
      ...userMatch,
      walletType: 'seller',
      type: 'credit',
      source: 'escrow_settlement',
      status: 'success',
      createdAt: { $gte: cutoff24h }
    }).select('amount createdAt metadata.shipmentId').lean()
  ]);

  const sellerCredits = round2(sellerCreditsAgg[0]?.total || 0);
  const sellerDebits = round2(sellerDebitsAgg[0]?.total || 0);
  const ledgerSellerBalance = round2(sellerCredits - sellerDebits);

  const cashbackCredits = round2(cashbackCreditsAgg[0]?.total || 0);
  const cashbackDebits = round2(cashbackDebitsAgg[0]?.total || 0);
  const ledgerCashbackBalance = round2(cashbackCredits - cashbackDebits);

  const cachedWalletBalance = round2(user.walletBalance);
  const cachedCashbackBalance = round2(user.cashbackBalance);

  // Positive drift means the cached balance shown to the user is higher than the ledger proves
  const walletDrift = round2(cachedWalletBalance - ledgerSellerBalance);
  const cashbackDrift = round2(cachedCashbackBalance - ledgerCashbackBalance);
  const hasPositiveWalletDrift = walletDrift > 0.01;
  const hasPositiveCashbackDrift = cashbackDrift > 0.01;

  // 24h Return-Window Hold: lock recent escrow_settlement credits until returnWindowClosed === true or 24h elapses
  let returnWindowHold = 0;
  if (recentEscrowCredits.length > 0) {
    const shipmentIds = recentEscrowCredits
      .map(tx => tx.metadata?.shipmentId)
      .filter(Boolean);
    const shipments = shipmentIds.length > 0
      ? await Shipment.find({ shipmentId: { $in: shipmentIds } })
          .select('shipmentId returnWindowClosed returnWindowExpiresAt returnStatus')
          .lean()
      : [];
    const shipmentMap = new Map(shipments.map(s => [s.shipmentId, s]));
    const now = Date.now();

    for (const tx of recentEscrowCredits) {
      const sId = tx.metadata?.shipmentId;
      const ship = sId ? shipmentMap.get(sId) : null;
      if (ship) {
        const windowClosed = ship.returnWindowClosed === true ||
          (ship.returnWindowExpiresAt && new Date(ship.returnWindowExpiresAt).getTime() <= now);
        const hasActiveReturn = ['Requested', 'Approved', 'In Return Transit'].includes(ship.returnStatus);
        if (!windowClosed || hasActiveReturn) {
          returnWindowHold = round2(returnWindowHold + (Number(tx.amount) || 0));
        }
      } else {
        // No linked shipment record found: enforce full 24h hold from credit timestamp
        if (now - new Date(tx.createdAt).getTime() < RETURN_WINDOW_MS) {
          returnWindowHold = round2(returnWindowHold + (Number(tx.amount) || 0));
        }
      }
    }
  }

  // Open Buyer Claims Hold & Self-Shipping Collusion Check
  let openClaimsHold = 0;
  let collusionFlag = false;
  try {
    const sellerShipments = await Shipment.find({
      $or: [{ senderId: user._id }, { supplier: user._id }],
      status: { $nin: ['Cancelled', 'Returned & Refunded'] }
    })
      .select('shipmentId amount senderPhone receiverPhone createdAt')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    if (sellerShipments.length > 0) {
      const shipIds = sellerShipments.map(s => s.shipmentId).filter(Boolean);
      const openClaims = await Claim.find({
        shipmentId: { $in: shipIds },
        status: 'Under Review'
      }).select('shipmentId').lean();

      if (openClaims.length > 0) {
        const claimedIds = new Set(openClaims.map(c => c.shipmentId));
        for (const s of sellerShipments) {
          if (claimedIds.has(s.shipmentId)) {
            openClaimsHold = round2(openClaimsHold + (Number(s.amount) || 0));
          }
        }
      }

      // Flag self-shipping collusion if sender and receiver share the same 10-digit phone
      const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
      for (const s of sellerShipments) {
        if (s.createdAt && new Date(s.createdAt).getTime() >= sevenDaysAgo) {
          const sp = String(s.senderPhone || '').replace(/\D/g, '').slice(-10);
          const rp = String(s.receiverPhone || '').replace(/\D/g, '').slice(-10);
          if (sp.length === 10 && sp === rp) {
            collusionFlag = true;
            break;
          }
        }
      }
    }
  } catch (claimErr) {
    console.warn('[FINTECH AUDIT] Open claims check warning:', claimErr.message);
  }

  const verifiedSellerBalance = Math.max(0, Math.min(cachedWalletBalance, ledgerSellerBalance));
  const verifiedCashbackBalance = Math.max(0, Math.min(cachedCashbackBalance, ledgerCashbackBalance));

  return {
    userId: user._id,
    cachedWalletBalance,
    ledgerSellerBalance,
    verifiedSellerBalance,
    walletDrift,
    hasPositiveWalletDrift,
    cachedCashbackBalance,
    ledgerCashbackBalance,
    verifiedCashbackBalance,
    cashbackDrift,
    hasPositiveCashbackDrift,
    returnWindowHold,
    openClaimsHold,
    collusionFlag
  };
};

/**
 * Reconcile a single user's wallet against their immutable transaction ledger
 * @param {string} userId
 * @returns {Promise<Object>}
 */
const reconcileUserWallet = async (userId) => {
  const user = await User.findById(userId).select('walletBalance cashbackBalance fullName email role');
  if (!user) return { error: 'User not found' };

  const userScope = { $or: [{ sellerId: user._id }, { userId: user._id }] };
  const effectiveStatusFilter = {
    $or: [
      { status: 'success' },
      { status: 'pending', type: 'debit', source: { $in: ['withdrawal', 'cashback_withdrawal'] } }
    ]
  };

  const [sellerAgg, cashbackAgg] = await Promise.all([
    WalletTransaction.aggregate([
      { $match: { $and: [userScope, effectiveStatusFilter, { walletType: { $ne: 'buyer_cashback' } }] } },
      { $group: { _id: '$type', total: { $sum: '$amount' } } }
    ]),
    WalletTransaction.aggregate([
      { $match: { $and: [userScope, effectiveStatusFilter, { walletType: 'buyer_cashback' }] } },
      { $group: { _id: '$type', total: { $sum: '$amount' } } }
    ])
  ]);

  let totalCredit = 0;
  let totalDebit = 0;
  for (const item of sellerAgg) {
    if (item._id === 'credit') totalCredit = parseFloat(Number(item.total).toFixed(2));
    if (item._id === 'debit') totalDebit = parseFloat(Number(item.total).toFixed(2));
  }

  let cashbackCredit = 0;
  let cashbackDebit = 0;
  for (const item of cashbackAgg) {
    if (item._id === 'credit') cashbackCredit = parseFloat(Number(item.total).toFixed(2));
    if (item._id === 'debit') cashbackDebit = parseFloat(Number(item.total).toFixed(2));
  }

  const expectedBalance = parseFloat((totalCredit - totalDebit).toFixed(2));
  const actualBalance = parseFloat((Number(user.walletBalance) || 0).toFixed(2));
  const discrepancy = parseFloat((actualBalance - expectedBalance).toFixed(2));

  const expectedCashbackBalance = parseFloat((cashbackCredit - cashbackDebit).toFixed(2));
  const actualCashbackBalance = parseFloat((Number(user.cashbackBalance) || 0).toFixed(2));
  const cashbackDiscrepancy = parseFloat((actualCashbackBalance - expectedCashbackBalance).toFixed(2));

  const isHealthy = Math.abs(discrepancy) < 0.01 && Math.abs(cashbackDiscrepancy) < 0.01;

  return {
    userId: user._id,
    userName: user.fullName,
    role: user.role,
    actualBalance,
    expectedBalance,
    totalCredit,
    totalDebit,
    discrepancy,
    actualCashbackBalance,
    expectedCashbackBalance,
    cashbackDiscrepancy,
    isHealthy
  };
};

/**
 * Platform-wide Ledger Audit: Reconcile all wallets across the entire system
 * @returns {Promise<Object>}
 */
const reconcileAllWallets = async () => {
  console.log('[FINTECH AUDIT] Starting automated platform-wide wallet ledger reconciliation...');
  const startTime = Date.now();

  // Find all users who either have a non-zero balance or have ledger entries
  const usersWithBalance = await User.find({
    $or: [{ walletBalance: { $ne: 0 } }, { cashbackBalance: { $ne: 0 } }]
  }).select('_id walletBalance cashbackBalance fullName email role');

  const distinctTransactionUsers = await WalletTransaction.distinct('sellerId');
  const distinctBuyerIds = await WalletTransaction.distinct('userId');

  const allUserIdsSet = new Set([
    ...usersWithBalance.map(u => u._id.toString()),
    ...distinctTransactionUsers.map(id => id.toString()),
    ...distinctBuyerIds.filter(Boolean).map(id => id.toString())
  ]);

  const auditResults = [];
  let healthyCount = 0;
  let discrepancyCount = 0;
  let totalPlatformActualBalance = 0;
  let totalPlatformExpectedBalance = 0;

  for (const uid of allUserIdsSet) {
    try {
      const res = await reconcileUserWallet(uid);
      if (!res.error) {
        totalPlatformActualBalance += res.actualBalance;
        totalPlatformExpectedBalance += res.expectedBalance;

        if (res.isHealthy) {
          healthyCount++;
        } else {
          discrepancyCount++;
          auditResults.push(res);
          console.warn(`[FINTECH AUDIT ALERT] Discrepancy detected for user ${res.userName} (${uid}): Actual ₹${res.actualBalance} vs Ledger ₹${res.expectedBalance} (Diff: ₹${res.discrepancy})`);
        }
      }
    } catch (e) {
      console.error(`[FINTECH AUDIT] Error reconciling user ${uid}:`, e.message);
    }
  }

  const durationMs = Date.now() - startTime;
  const netPlatformVariance = parseFloat((totalPlatformActualBalance - totalPlatformExpectedBalance).toFixed(2));

  const report = {
    timestamp: new Date().toISOString(),
    durationMs,
    totalAccountsAudited: allUserIdsSet.size,
    healthyAccounts: healthyCount,
    discrepancyCount,
    totalPlatformActualBalance: parseFloat(totalPlatformActualBalance.toFixed(2)),
    totalPlatformExpectedBalance: parseFloat(totalPlatformExpectedBalance.toFixed(2)),
    netPlatformVariance,
    isPlatformHealthy: discrepancyCount === 0 && Math.abs(netPlatformVariance) < 0.05,
    anomalies: auditResults
  };

  console.log(`[FINTECH AUDIT COMPLETE] Audited ${allUserIdsSet.size} accounts in ${durationMs}ms. Healthy: ${healthyCount}, Anomalies: ${discrepancyCount}, Net Variance: ₹${netPlatformVariance}`);
  return report;
};

module.exports = {
  reconcileUserWallet,
  reconcileAllWallets,
  verifyUserWithdrawableLedger
};

