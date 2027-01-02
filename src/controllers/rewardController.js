const User = require('../models/User');
const Reward = require('../models/Reward');
const Shipment = require('../models/Shipment');
const WalletTransaction = require('../models/WalletTransaction');
const rewardService = require('../services/rewardService');
const { getActiveShipmentsCount, calculateSecurityReserve } = require('../utils/securityReserve');
const { maskBankDetails } = require('../utils/maskBankDetails');

const MILESTONE_100_TARGET = 100;
const MILESTONE_100_REWARD = 100;
const SUCCESSFUL_SHIPMENT_STATUSES = ['Delivered', 'Released', 'Completed'];

/**
 * @desc    Get user's cashback balance & reward history
 * @route   GET /api/v1/rewards/wallet
 * @access  Private
 */
const getRewardWallet = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (user.role !== 'Supplier' && !user.isAdmin) {
      return res.status(403).json({ error: 'Wallet & Rewards are available for Seller accounts only.' });
    }

    const history = await Reward.find({ userId: req.user._id }).sort({ createdAt: -1 });
    const isSupplier = user.role === 'Supplier';
    const supplierWallet = isSupplier ? await rewardService.computeSupplierWallet(req.user._id) : null;

    // user.walletBalance holds credits from direct recharges & order adjustments (for sellers).
    // Sellers must maintain a minimum reserve buffer for active shipments.
    const directWalletCredits = parseFloat((Number(user.walletBalance) || 0).toFixed(2));
    const activeShipmentsCount = isSupplier ? await getActiveShipmentsCount(req.user._id) : 0;
    const securityReserve = isSupplier ? calculateSecurityReserve(activeShipmentsCount) : 0;
    const withdrawableDirectCredits = Math.max(0, parseFloat((directWalletCredits - securityReserve).toFixed(2)));

    // Strict role separation:
    // For suppliers: withdrawable from shipping wallet (after reserve) + cashback
    // For buyers: withdrawable from order balance (walletBalance) + cashback
    const cashback = parseFloat((Number(user.cashbackBalance) || 0).toFixed(2));
    const withdrawableBalance = isSupplier
      ? parseFloat((withdrawableDirectCredits + cashback).toFixed(2))
      : parseFloat((directWalletCredits + cashback).toFixed(2));
    const pendingConfirmationBalance = supplierWallet ? supplierWallet.pendingConfirmationBalance : 0;
    const totalWalletBalance = parseFloat((directWalletCredits + cashback).toFixed(2));

    res.json({
      cashbackBalance: cashback,
      walletBalance: directWalletCredits,
      withdrawableBalance,
      pendingConfirmationBalance,
      totalWalletBalance,
      activeShipmentsCount,
      securityReserve,
      reservePerShipment: 100,
      maxReserveCap: 1000,
      confirmationPipeline: supplierWallet ? supplierWallet.confirmationPipeline : [],
      supplierWallet: supplierWallet || null,
      bankDetails: user.bankDetails ? maskBankDetails(user.bankDetails) : {},
      history: history || []
    });
  } catch (error) {
    console.error('Get Reward Wallet Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Request withdrawal of cashback balance to Bank or UPI
 * @route   POST /api/v1/rewards/withdraw
 * @access  Private
 */
const requestWithdrawal = async (req, res) => {
  return res.status(403).json({
    success: false,
    code: 'CLOSED_WALLET_WITHDRAWAL_DISABLED',
    error: 'Wallet withdrawals are disabled. SecureKaro operates an RBI-compliant Closed Wallet: cashback and wallet credits can only be used on SecureKaro.'
  });
};

/**
 * @desc    Get active seller offers & live completion progress
 * @route   GET /api/v1/rewards/offers
 * @access  Private (Seller)
 */
const getOffers = async (req, res) => {
  try {
    if (req.user?.role !== 'Supplier' && !req.user?.isAdmin) {
      return res.status(403).json({ error: 'Offers & Rewards are available for Seller accounts only.' });
    }
    const userId = req.user._id;
    const [user, totalShipments, successfulShipments, milestoneTx, cashbackAgg] = await Promise.all([
      User.findById(userId).select('role walletBalance cashbackBalance createdAt').lean(),
      Shipment.countDocuments({ senderId: userId }),
      Shipment.countDocuments({
        senderId: userId,
        status: { $in: SUCCESSFUL_SHIPMENT_STATUSES }
      }),
      WalletTransaction.findOne({ idempotencyKey: `MILESTONE_100_${userId}` }).select('_id createdAt amount').lean(),
      Reward.aggregate([
        { $match: { userId, type: { $ne: 'reversal' } } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ])
    ]);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const now = new Date();
    const isJanuary = now.getMonth() === 0; // 0 = January
    const OFFER_STARTS_AT = '2027-01-01T00:00:00+05:30';
    const OFFER_EXPIRES_AT = '2027-01-31T23:59:59+05:30';
    const totalCashbackEarned = parseFloat(
      Math.max(Number(cashbackAgg?.[0]?.total) || 0, Number(user.cashbackBalance) || 0).toFixed(2)
    );
    const milestoneClaimed = Boolean(milestoneTx);
    const milestoneEligible = successfulShipments >= MILESTONE_100_TARGET && !milestoneClaimed;
    const milestoneProgressPct = Math.min(100, Math.round((successfulShipments / MILESTONE_100_TARGET) * 100));

    const offers = [
      {
        id: 'jan_first_shipment_50',
        title: '₹50 Off on First Shipment',
        subtitle: 'January Special Offer',
        description: 'New sellers get a flat ₹50 discount on their very first forward parcel booked during the month of January.',
        rewardLabel: '₹50 OFF',
        badge: isJanuary ? 'Active Now' : 'January Offer',
        status: totalShipments === 0 ? (isJanuary ? 'eligible' : 'upcoming') : 'used',
        validity: 'Valid Jan 1 – Jan 31, 2027',
        startsAt: OFFER_STARTS_AT,
        expiresAt: OFFER_EXPIRES_AT,
        ctaTab: 'create-shipment',
        ctaLabel: totalShipments === 0 ? 'Book First Shipment' : 'View Shipments'
      },
      {
        id: 'flat_5_shipping_discount',
        title: 'Flat ₹4 Off Every Shipment',
        subtitle: 'Auto-Applied Shipping Discount',
        description: 'Enjoy an instant ₹4 discount automatically applied on every eligible live shipping rate across your orders — no coupon code needed.',
        rewardLabel: '₹4 / ORDER',
        badge: 'Active',
        status: 'active',
        validity: 'Auto-applied · Valid till 31 Jan 2027',
        startsAt: OFFER_STARTS_AT,
        expiresAt: OFFER_EXPIRES_AT,
        ctaTab: 'rate-calculator',
        ctaLabel: 'Check Live Rates'
      },
      {
        id: 'cashback_session_10',
        title: 'Up to ₹10 Cashback / Shipment',
        subtitle: 'Cashback Session',
        description: 'Earn stepped cashback up to ₹10 per successfully delivered shipment straight into your SecureKaro wallet.',
        rewardLabel: 'UP TO ₹10',
        badge: 'Active Session',
        status: 'active',
        validity: 'Valid till 31 Jan 2027',
        startsAt: OFFER_STARTS_AT,
        expiresAt: OFFER_EXPIRES_AT,
        metaValue: `₹${totalCashbackEarned.toFixed(2)} earned`,
        ctaTab: 'wallet',
        ctaLabel: 'View Wallet'
      },
      {
        id: 'milestone_100_shipments',
        title: '100 Shipments Completion Reward',
        subtitle: 'Milestone Bonus',
        description: 'Complete 100 successful delivered shipments and claim ₹100 bonus wallet balance directly in your SecureKaro shipping wallet.',
        rewardLabel: '₹100 BONUS',
        badge: milestoneClaimed ? 'Claimed' : (milestoneEligible ? 'Ready to Claim' : 'In Progress'),
        status: milestoneClaimed ? 'claimed' : (milestoneEligible ? 'claimable' : 'in_progress'),
        validity: 'One-time reward · Valid till 31 Jan 2027',
        startsAt: OFFER_STARTS_AT,
        expiresAt: OFFER_EXPIRES_AT,
        progress: {
          current: Math.min(successfulShipments, MILESTONE_100_TARGET),
          target: MILESTONE_100_TARGET,
          percent: milestoneProgressPct,
          remaining: Math.max(0, MILESTONE_100_TARGET - successfulShipments),
          claimed: milestoneClaimed,
          claimedAt: milestoneTx?.createdAt || null
        },
        rewardAmount: MILESTONE_100_REWARD,
        ctaLabel: milestoneClaimed ? 'Claimed ₹100' : (milestoneEligible ? 'Claim ₹100 Bonus' : `${Math.max(0, MILESTONE_100_TARGET - successfulShipments)} more to unlock`)
      }
    ];

    return res.json({
      success: true,
      summary: {
        activeOffersCount: offers.length,
        totalShipments,
        successfulShipments,
        milestoneTarget: MILESTONE_100_TARGET,
        milestoneClaimed,
        totalCashbackEarned,
        walletBalance: parseFloat((Number(user.walletBalance) || 0).toFixed(2))
      },
      offers
    });
  } catch (error) {
    console.error('Get Offers Error:', error);
    return res.status(500).json({ error: 'Unable to load offers right now.' });
  }
};

/**
 * @desc    Atomically claim the ₹100 bonus wallet balance after 100 successful shipments
 * @route   POST /api/v1/rewards/offers/claim-milestone-100
 * @access  Private (Seller)
 */
const claimMilestone100 = async (req, res) => {
  try {
    const userId = req.user._id;
    const user = await User.findById(userId).select('role walletBalance').lean();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (user.role !== 'Supplier') {
      return res.status(403).json({ error: 'Offers & completion rewards are available for Seller accounts only.' });
    }

    const successfulShipments = await Shipment.countDocuments({
      senderId: userId,
      status: { $in: SUCCESSFUL_SHIPMENT_STATUSES }
    });

    if (successfulShipments < MILESTONE_100_TARGET) {
      return res.status(400).json({
        error: `You have completed ${successfulShipments} of ${MILESTONE_100_TARGET} successful shipments. Complete ${MILESTONE_100_TARGET - successfulShipments} more to claim ₹${MILESTONE_100_REWARD}.`
      });
    }

    const idempotencyKey = `MILESTONE_100_${userId}`;

    // Reserve unique ledger entry FIRST to prevent concurrent double-claim race conditions
    let tx;
    try {
      tx = await WalletTransaction.create({
        userId,
        sellerId: userId,
        walletType: 'seller',
        type: 'credit',
        amount: MILESTONE_100_REWARD,
        source: 'cashback_reward',
        description: 'Completion Reward: 100 successful shipments milestone bonus',
        paymentGateway: 'system',
        gatewayPaymentId: idempotencyKey,
        idempotencyKey,
        status: 'pending'
      });
    } catch (dupErr) {
      if (dupErr?.code === 11000) {
        return res.status(409).json({ error: 'You have already claimed the 100 Shipments ₹100 completion reward.' });
      }
      throw dupErr;
    }

    const updatedUser = await User.findByIdAndUpdate(
      userId,
      { $inc: { walletBalance: MILESTONE_100_REWARD } },
      { new: true, select: 'walletBalance' }
    );

    const balAfter = parseFloat((Number(updatedUser?.walletBalance) || 0).toFixed(2));
    const balBefore = parseFloat((balAfter - MILESTONE_100_REWARD).toFixed(2));

    tx.balanceBefore = balBefore;
    tx.balanceAfter = balAfter;
    tx.status = 'success';
    await tx.save();

    return res.json({
      success: true,
      message: `₹${MILESTONE_100_REWARD} completion reward credited to your shipping wallet!`,
      rewardAmount: MILESTONE_100_REWARD,
      walletBalance: balAfter
    });
  } catch (error) {
    console.error('Claim Milestone 100 Error:', error);
    return res.status(500).json({ error: 'Unable to claim reward right now. Please try again.' });
  }
};

module.exports = {
  getRewardWallet,
  requestWithdrawal,
  getOffers,
  claimMilestone100
};
