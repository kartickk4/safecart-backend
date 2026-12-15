const User = require('../models/User');
const Reward = require('../models/Reward');
const SystemConfig = require('../models/SystemConfig');
const WalletTransaction = require('../models/WalletTransaction');
const { createNotification } = require('./notification');
const { getSellerDailyCashbackForOrder } = require('./cashbackTierService');

const isEligibleForCashback = async (shipment, beneficiaryUser, sellerDoc = null) => {
  if (!shipment || !beneficiaryUser) return false;
  if (String(beneficiaryUser.email || '').toLowerCase().trim() === 'demo@securekaro.in') return false;
  if (shipment.paymentMode === 'paid_offline' || Number(shipment.amount || 0) < 50) return false;

  const rPhone = String(shipment.receiverPhone || '').replace(/\D/g, '').slice(-10);
  const bPhone = String(beneficiaryUser.phone || '').replace(/\D/g, '').slice(-10);
  const sPhone = String(sellerDoc?.phone || '').replace(/\D/g, '').slice(-10);

  if (shipment.senderId && shipment.receiverId && shipment.senderId.toString() === shipment.receiverId.toString()) {
    return false;
  }
  if (sPhone.length === 10 && rPhone.length === 10 && sPhone === rPhone) {
    return false;
  }
  if (sellerDoc && beneficiaryUser._id.toString() !== sellerDoc._id.toString() && bPhone.length === 10 && sPhone === bPhone) {
    return false;
  }

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const dailyCount = await Reward.countDocuments({
    userId: beneficiaryUser._id,
    createdAt: { $gte: since }
  });
  return dailyCount < 10;
};

const recordCashbackLedger = async ({
  userId,
  amount,
  balBefore,
  balAfter,
  category,
  shipmentId,
  description
}) => {
  try {
    await WalletTransaction.create({
      userId,
      sellerId: userId,
      walletType: 'buyer_cashback',
      type: 'credit',
      amount,
      source: 'cashback_reward',
      idempotencyKey: `CASHBACK_${category}_${shipmentId}_${userId}`,
      description,
      balanceBefore: balBefore,
      balanceAfter: balAfter,
      status: 'success',
      metadata: { category, shipmentId }
    });
  } catch (txErr) {
    if (txErr?.code !== 11000) {
      console.warn('[Reward Service] WalletTransaction ledger note:', txErr.message);
    }
  }
};

/**
/**
 * Calculates delivery confirmation cashback amount for buyers:
 * - Standard: Flat ₹2 across all payment methods (COD, Prepaid, Payment Link)
 * - Promotional Campaign: ₹1 to ₹10 when marketing bonus campaign is active
 */
const generateDeliveryCashback = async () => {
  try {
    const config = await SystemConfig.findOne({ configKey: 'GLOBAL_CONFIG' });
    if (config?.cashbackMarketingBonusActive) {
      const min = Number(config?.cashbackMarketingBonusMin) || 1;
      const max = Number(config?.cashbackMarketingBonusMax) || 10;
      const promoAmount = Math.floor(Math.random() * (max - min + 1)) + min;
      return {
        amount: promoAmount,
        tier: 'marketing_bonus',
        isBonus: true
      };
    }
    if (config?.deliveryConfirmCashbackAmount && Number(config.deliveryConfirmCashbackAmount) > 0) {
      return {
        amount: Number(config.deliveryConfirmCashbackAmount),
        tier: 'standard'
      };
    }
  } catch (err) {
    console.warn('[Reward Service] Config lookup fallback:', err.message);
  }

  // Flat ₹2 for buyer on delivery confirmation (default)
  return { amount: 2, tier: 'standard' };
};

/**
 * Calculates weighted random cashback amount:
 * - 85% chance: ₹7 to ₹8
 * - 10% chance: ₹8 to ₹9
 * - 5% chance: ₹10
 */
const generateWeightedCashback = () => {
  const rand = Math.random() * 100;
  if (rand < 85) {
    // 85% chance: ₹7 or ₹8
    const amounts = [7, 8];
    return amounts[Math.floor(Math.random() * amounts.length)];
  } else if (rand < 95) {
    // 10% chance: ₹8 or ₹9
    const amounts = [8, 9];
    return amounts[Math.floor(Math.random() * amounts.length)];
  } else {
    // 5% chance: ₹10
    return 10;
  }
};

/**
 * Grants seller/supplier cashback (₹2 to ₹3 in rupees) for a completed / fulfilled shipment.
 * Focuses reward budget on sellers (the core customers) to incentivize booking on SecureKaro.
 */
const grantSellerCashback = async (shipmentId) => {
  try {
    if (!shipmentId) return null;

    const Shipment = require('../models/Shipment');
    const shipment = await Shipment.findOne({ shipmentId: shipmentId.toUpperCase() });
    if (!shipment) {
      console.warn(`[Reward Service] Shipment ${shipmentId} not found for seller cashback`);
      return null;
    }

    if (!shipment.senderId) return null;

    // Check if seller cashback was already granted
    const existingReward = await Reward.findOne({
      userId: shipment.senderId,
      shipmentId: shipment.shipmentId,
      category: 'SELLER_SHIPPING_CASHBACK'
    });

    if (existingReward || (shipment.supplierCashbackPaid && shipment.supplierCashbackPaid > 0)) {
      console.log(`[Reward Service] Seller cashback already awarded for shipment ${shipmentId}`);
      return existingReward || { amount: shipment.supplierCashbackPaid };
    }

    // Lookup seller
    const seller = await User.findById(shipment.senderId);
    if (!seller) {
      console.warn(`[Reward Service] Seller ${shipment.senderId} not found`);
      return null;
    }

    if (!(await isEligibleForCashback(shipment, seller, seller))) {
      return null;
    }

    try {
      await SystemConfig.findOne({ configKey: 'GLOBAL_CONFIG' });
    } catch (cErr) {
      console.warn('[Reward Service] Config lookup fallback for seller cashback amount:', cErr.message);
    }

    // Determine cashback amount using authoritative stepped daily volume policy (IST)
    const cashbackDetails = await getSellerDailyCashbackForOrder({
      ShipmentModel: Shipment,
      senderId: shipment.senderId,
      excludeShipmentId: shipment._id
    });
    const cashbackAmount = cashbackDetails.amount;

    // Atomic claim on Shipment BEFORE crediting cashbackBalance (prevents TOCTOU double-credit)
    const claimedShipment = await Shipment.findOneAndUpdate(
      {
        _id: shipment._id,
        $or: [
          { supplierCashbackPaid: { $exists: false } },
          { supplierCashbackPaid: 0 },
          { supplierCashbackPaid: null }
        ]
      },
      { $set: { supplierCashbackPaid: cashbackAmount } },
      { new: true }
    );
    if (!claimedShipment) {
      const latest = await Shipment.findById(shipment._id).select('supplierCashbackPaid').lean();
      return { amount: latest?.supplierCashbackPaid || shipment.supplierCashbackPaid || 0 };
    }

    // Credit seller cashback balance atomically
    const sellerBefore = await User.findOneAndUpdate(
      { _id: seller._id },
      { $inc: { cashbackBalance: cashbackAmount, totalCashbackEarned: cashbackAmount } },
      { new: false }
    );
    const balBefore = Number(sellerBefore?.cashbackBalance ?? seller.cashbackBalance) || 0;
    const balAfter = parseFloat((balBefore + cashbackAmount).toFixed(2));
    seller.cashbackBalance = balAfter;

    const reward = new Reward({
      userId: seller._id,
      shipmentId: shipment.shipmentId,
      type: 'CASHBACK_EARNED',
      category: 'SELLER_SHIPPING_CASHBACK',
      role: seller.role || 'Supplier',
      amount: cashbackAmount,
      status: 'CREDITED',
      description: `🎉 Seller Shipping Cashback (₹${cashbackAmount}) for completed parcel #${shipment.shipmentId}`
    });
    await reward.save();
    await recordCashbackLedger({
      userId: seller._id,
      amount: cashbackAmount,
      balBefore,
      balAfter,
      category: 'SELLER_SHIPPING_CASHBACK',
      shipmentId: shipment.shipmentId,
      description: reward.description
    });

    await createNotification(
      seller._id,
      'card_giftcard',
      `🎉 ₹${cashbackAmount} Seller Cashback Earned!`,
      `You earned ₹${cashbackAmount} seller cashback on completed shipment ${shipment.shipmentId}. Added to your SecureKaro wallet!`,
      'payment'
    );

    console.log(`[Reward Service] Granted ₹${cashbackAmount} seller cashback to ${seller.fullName} for ${shipment.shipmentId}`);
    return reward;
  } catch (error) {
    console.error('[Reward Service] Error granting seller cashback:', error);
    return null;
  }
};

/**
 * Grants buyer instant cashback (Fixed ₹5 per Option B) when paying for a shipment via Payment Link.
 * Incentivizes buyers to prepay online, converting risky COD into guaranteed escrow prepaid orders.
 */
const grantPrepaymentCashback = async (shipmentId, receiverIdentifier, _options = {}) => {
  try {
    if (!receiverIdentifier || !shipmentId) return null;

    const Shipment = require('../models/Shipment');
    const shipment = await Shipment.findOne({ shipmentId: shipmentId.toUpperCase() });

    if (!shipment) {
      console.warn(`[Reward Service] Shipment ${shipmentId} not found for prepayment cashback.`);
      return null;
    }

    // Check if prepayment cashback already awarded
    const existingReward = await Reward.findOne({
      shipmentId: shipment.shipmentId,
      category: 'PREPAYMENT_REWARD'
    });

    if (existingReward) {
      console.log(`[Reward Service] Prepayment cashback already awarded for ${shipment.shipmentId}`);
      const receiver = await User.findById(existingReward.userId);
      return {
        success: true,
        alreadyAwarded: true,
        amount: existingReward.amount,
        totalCashbackBalance: receiver?.cashbackBalance || existingReward.amount,
        minWithdrawal: 50,
        neededForWithdrawal: Math.max(0, 50 - (receiver?.cashbackBalance || 0))
      };
    }

    // Resolve or provision receiver account
    let receiver = null;
    if (typeof receiverIdentifier === 'object' && receiverIdentifier._id) {
      receiver = await User.findById(receiverIdentifier._id);
    } else if (typeof receiverIdentifier === 'string' && receiverIdentifier.match(/^[0-9a-fA-F]{24}$/)) {
      receiver = await User.findById(receiverIdentifier);
    } else {
      const sanitizedPhone = String(receiverIdentifier).replace(/\D/g, '').slice(-10);
      receiver = await User.findOne({
        $or: [
          { phone: receiverIdentifier },
          { phone: sanitizedPhone },
          { phone: `+91${sanitizedPhone}` }
        ]
      });

      if (!receiver && sanitizedPhone.length === 10) {
        try {
          const guestName = shipment.receiverName || `Buyer ${sanitizedPhone.slice(-4)}`;
          receiver = new User({
            phone: sanitizedPhone,
            fullName: guestName,
            email: `buyer_${sanitizedPhone}_${Date.now()}@securekaro.in`,
            passwordHash: 'GUEST_OTP_VERIFIED',
            role: 'Receiver',
            cashbackBalance: 0,
            totalCashbackEarned: 0
          });
          await receiver.save();
          console.log(`[Reward Service] Provisioned guest receiver profile for payment link buyer: ${sanitizedPhone}`);
        } catch (uErr) {
          console.warn('[Reward Service] Guest receiver note:', uErr.message);
          receiver = await User.findOne({ phone: sanitizedPhone });
        }
      }
    }

    if (!receiver) {
      console.warn(`[Reward Service] Receiver ${receiverIdentifier} could not be resolved for prepayment cashback.`);
      return null;
    }

    const sellerForPrepay = shipment.senderId ? await User.findById(shipment.senderId).select('_id phone').lean() : null;
    if (!(await isEligibleForCashback(shipment, receiver, sellerForPrepay))) {
      return { eligible: false, reason: 'NOT_ELIGIBLE', amount: 0 };
    }

    // Check if buyer qualifies for Welcome / First-Order Cashback (₹50 for first 100 users only)
    let isFirstOrder = false;
    let claimedWelcomeSlot = false;
    let cashbackAmount = 5;
    let rewardCategory = 'PREPAYMENT_REWARD';
    let rewardDescription = `🎉 ₹${cashbackAmount} Instant Cashback for paying via Payment Link on #${shipment.shipmentId}`;
    let notifTitle = `🎉 ₹${cashbackAmount} Payment Link Cashback Credited!`;
    let notifBody = `You earned ₹${cashbackAmount} instant cashback for completing payment online via Payment Link for parcel ${shipment.shipmentId}. Your SecureKaro wallet balance is now ₹${(receiver.cashbackBalance || 0) + cashbackAmount}.`;

    try {
      const config = await SystemConfig.findOne({ configKey: 'GLOBAL_CONFIG' });
      const welcomeActive = config?.welcomeFirstOrderCashbackEnabled !== false;
      const welcomeAmt = config?.welcomeFirstOrderCashbackAmount !== undefined ? Number(config.welcomeFirstOrderCashbackAmount) : 50;
      const welcomeMaxUsers = config?.welcomeFirstOrderMaxUsers !== undefined ? Number(config.welcomeFirstOrderMaxUsers) : 100;
      const welcomeClaimedCount = Number(config?.welcomeFirstOrderClaimedCount || 0);

      if (welcomeActive && welcomeAmt > 0 && welcomeClaimedCount < welcomeMaxUsers) {
        const existingWelcomeReward = await Reward.findOne({
          userId: receiver._id,
          category: 'WELCOME_FIRST_ORDER_CASHBACK'
        });

        if (!existingWelcomeReward) {
          const previousPaidCount = await Shipment.countDocuments({
            $or: [
              { receiverPhone: shipment.receiverPhone },
              { receiverId: receiver._id }
            ],
            receiverPaymentDone: true,
            shipmentId: { $ne: shipment.shipmentId }
          });

          if (previousPaidCount === 0) {
            // Atomically claim 1 slot from the First 100 Users cap
            const slotClaim = await SystemConfig.findOneAndUpdate(
              {
                configKey: 'GLOBAL_CONFIG',
                welcomeFirstOrderCashbackEnabled: { $ne: false },
                $expr: {
                  $lt: [
                    { $ifNull: ['$welcomeFirstOrderClaimedCount', 0] },
                    { $ifNull: ['$welcomeFirstOrderMaxUsers', 100] }
                  ]
                }
              },
              { $inc: { welcomeFirstOrderClaimedCount: 1 } },
              { new: true }
            );

            if (slotClaim) {
              claimedWelcomeSlot = true;
              isFirstOrder = true;
              cashbackAmount = welcomeAmt;
              rewardCategory = 'WELCOME_FIRST_ORDER_CASHBACK';
              rewardDescription = `🎉 Welcome Offer (First ${welcomeMaxUsers} Users): ₹${welcomeAmt} First-Order Cashback on #${shipment.shipmentId}`;
              notifTitle = `🎉 Welcome Offer: ₹${welcomeAmt} First-Order Cashback Credited!`;
              notifBody = `Welcome to SecureKaro! You claimed one of the first ${welcomeMaxUsers} user slots and earned ₹${welcomeAmt} Welcome Cashback on order #${shipment.shipmentId}. Your SecureKaro wallet balance is now ₹${(receiver.cashbackBalance || 0) + welcomeAmt}.`;
            }
          }
        }
      }

      if (!isFirstOrder && config?.paymentLinkCashbackAmount && Number(config.paymentLinkCashbackAmount) > 0) {
        cashbackAmount = Number(config.paymentLinkCashbackAmount);
        rewardDescription = `🎉 ₹${cashbackAmount} Instant Cashback for paying via Payment Link on #${shipment.shipmentId}`;
        notifTitle = `🎉 ₹${cashbackAmount} Payment Link Cashback Credited!`;
      }
    } catch (cErr) {
      console.warn('[Reward Service] Config lookup fallback:', cErr.message);
    }

    // Atomic unique ledger claim BEFORE crediting cashbackBalance (defeats concurrent double-credit)
    let claimedLedgerTx;
    try {
      claimedLedgerTx = await WalletTransaction.create({
        userId: receiver._id,
        sellerId: receiver._id,
        walletType: 'buyer_cashback',
        type: 'credit',
        amount: cashbackAmount,
        source: 'cashback_reward',
        idempotencyKey: `CASHBACK_PREPAYMENT_${shipment.shipmentId}`,
        description: rewardDescription,
        balanceBefore: 0,
        balanceAfter: 0,
        status: 'pending',
        metadata: { category: rewardCategory, shipmentId: shipment.shipmentId }
      });
    } catch (dupErr) {
      if (claimedWelcomeSlot) {
        await SystemConfig.updateOne(
          { configKey: 'GLOBAL_CONFIG', welcomeFirstOrderClaimedCount: { $gt: 0 } },
          { $inc: { welcomeFirstOrderClaimedCount: -1 } }
        ).catch(() => {});
      }
      if (dupErr?.code === 11000) {
        const dupReward = await Reward.findOne({ shipmentId: shipment.shipmentId, category: { $in: ['PREPAYMENT_REWARD', 'WELCOME_FIRST_ORDER_CASHBACK'] } });
        return {
          success: true,
          alreadyAwarded: true,
          amount: dupReward?.amount || cashbackAmount,
          totalCashbackBalance: receiver.cashbackBalance || 0,
          minWithdrawal: 50,
          neededForWithdrawal: Math.max(0, 50 - (receiver.cashbackBalance || 0))
        };
      }
      throw dupErr;
    }

    const receiverBefore = await User.findOneAndUpdate(
      { _id: receiver._id },
      { $inc: { cashbackBalance: cashbackAmount, totalCashbackEarned: cashbackAmount } },
      { new: false }
    );
    const balBefore = Number(receiverBefore?.cashbackBalance ?? receiver.cashbackBalance) || 0;
    const balAfter = parseFloat((balBefore + cashbackAmount).toFixed(2));
    receiver.cashbackBalance = balAfter;

    claimedLedgerTx.balanceBefore = balBefore;
    claimedLedgerTx.balanceAfter = balAfter;
    claimedLedgerTx.status = 'success';
    await claimedLedgerTx.save();

    const reward = new Reward({
      userId: receiver._id,
      shipmentId: shipment.shipmentId,
      type: 'CASHBACK_EARNED',
      category: rewardCategory,
      role: receiver.role || 'Receiver',
      amount: cashbackAmount,
      status: 'CREDITED',
      description: rewardDescription
    });
    await reward.save();

    try {
      await createNotification(
        receiver._id,
        'card_giftcard',
        notifTitle,
        notifBody,
        'payment'
      );
    } catch (notifErr) {
      console.warn('[Reward Service] Notification error:', notifErr.message);
    }

    console.log(`[Reward Service] Granted ₹${cashbackAmount} (${isFirstOrder ? 'WELCOME_FIRST_ORDER' : 'PAYMENT_LINK'}) cashback to ${receiver.fullName || receiver.phone}`);

    const minWithdrawal = 50;
    const neededForWithdrawal = Math.max(0, parseFloat((minWithdrawal - receiver.cashbackBalance).toFixed(2)));

    return {
      success: true,
      amount: cashbackAmount,
      isFirstOrder,
      totalCashbackBalance: receiver.cashbackBalance,
      minWithdrawal,
      neededForWithdrawal,
      message: isFirstOrder
        ? `🎉 Welcome to SecureKaro! ₹${cashbackAmount} First-Order Cashback credited directly to your Wallet!`
        : `🎉 ₹${cashbackAmount} instant cashback added to your SecureKaro Wallet for paying online!`
    };
  } catch (error) {
    console.error('[Reward Service] Error granting prepayment cashback:', error);
    return null;
  }
};

/**
 * Grants buyer instant cashback (₹3 - ₹6, up to ₹10 for marketing) when confirming delivery via QR
 * within 24 hours of delivery, without placing a return.
 */
const grantDeliveryConfirmCashback = async (shipmentId, receiverIdentifier, _options = {}) => {
  try {
    if (!receiverIdentifier || !shipmentId) return null;

    const Shipment = require('../models/Shipment');
    const shipment = await Shipment.findOne({ shipmentId });

    if (!shipment) {
      console.warn(`[Reward Service] Shipment ${shipmentId} not found.`);
      return null;
    }

    // Check if return was requested or status is return
    if (shipment.returnRequested || ['Return Requested', 'Return In Transit', 'Returned & Refunded'].includes(shipment.status)) {
      console.log(`[Reward Service] No cashback — return requested for shipment ${shipmentId}`);
      return { eligible: false, reason: 'RETURN_REQUESTED', amount: 0 };
    }

    // 24-hour verification window check:
    const deliveryTimestamp = shipment.deliveredAt || shipment.deliveryConfirmedAt || shipment.createdAt;
    if (deliveryTimestamp) {
      const hoursSinceDelivery = (Date.now() - new Date(deliveryTimestamp).getTime()) / (1000 * 60 * 60);
      if (hoursSinceDelivery > 24) {
        console.log(`[Reward Service] 24-hour window expired (${hoursSinceDelivery.toFixed(1)} hrs elapsed) for ${shipmentId}`);
        return { eligible: false, reason: 'EXPIRED_24H', amount: 0 };
      }
    }

    // Prevent duplicate delivery confirmation cashback
    const existingReward = await Reward.findOne({
      shipmentId,
      category: 'DELIVERY_CONFIRMATION_REWARD'
    });

    if (existingReward) {
      console.log(`[Reward Service] Delivery confirmation cashback already awarded for ${shipmentId}`);
      const receiver = await User.findById(existingReward.userId);
      return {
        alreadyAwarded: true,
        amount: existingReward.amount,
        tier: existingReward.amount >= 5 ? 'lucky' : 'standard',
        totalCashbackBalance: receiver?.cashbackBalance || existingReward.amount,
        minWithdrawal: 50,
        neededForWithdrawal: Math.max(0, 50 - (receiver?.cashbackBalance || 0))
      };
    }

    // Find or automatically create receiver account
    let receiver = null;
    if (typeof receiverIdentifier === 'object' && receiverIdentifier._id) {
      receiver = await User.findById(receiverIdentifier._id);
    } else if (typeof receiverIdentifier === 'string' && receiverIdentifier.match(/^[0-9a-fA-F]{24}$/)) {
      receiver = await User.findById(receiverIdentifier);
    } else {
      const sanitizedPhone = String(receiverIdentifier).replace(/\D/g, '').slice(-10);
      receiver = await User.findOne({
        $or: [
          { phone: receiverIdentifier },
          { phone: sanitizedPhone },
          { phone: `+91${sanitizedPhone}` }
        ]
      });

      if (!receiver && sanitizedPhone.length === 10) {
        try {
          const guestName = shipment.receiverName || `Buyer ${sanitizedPhone.slice(-4)}`;
          receiver = new User({
            phone: sanitizedPhone,
            fullName: guestName,
            email: `buyer_${sanitizedPhone}_${Date.now()}@securekaro.in`,
            passwordHash: 'GUEST_OTP_VERIFIED',
            role: 'Receiver',
            cashbackBalance: 0,
            totalCashbackEarned: 0
          });
          await receiver.save();
          console.log(`[Reward Service] Provisioned guest receiver profile for ${sanitizedPhone}`);
        } catch (uErr) {
          console.warn('[Reward Service] Guest receiver profile note:', uErr.message);
          receiver = await User.findOne({ phone: sanitizedPhone });
        }
      }
    }

    if (!receiver) {
      console.log(`[Reward Service] Receiver ${receiverIdentifier} could not be resolved.`);
      return null;
    }

    const sellerForDelivery = shipment.senderId ? await User.findById(shipment.senderId).select('_id phone').lean() : null;
    if (!(await isEligibleForCashback(shipment, receiver, sellerForDelivery))) {
      return { eligible: false, reason: 'NOT_ELIGIBLE', amount: 0 };
    }

    const { amount: cashbackAmount, tier } = await generateDeliveryCashback();

    // Atomic unique ledger claim BEFORE crediting cashbackBalance (defeats concurrent double-credit)
    const rewardDesc = `Instant Parcel Delivery Confirmation Cashback for #${shipmentId}`;
    let claimedLedgerTx;
    try {
      claimedLedgerTx = await WalletTransaction.create({
        userId: receiver._id,
        sellerId: receiver._id,
        walletType: 'buyer_cashback',
        type: 'credit',
        amount: cashbackAmount,
        source: 'cashback_reward',
        idempotencyKey: `CASHBACK_DELIVERY_CONFIRM_${shipmentId}`,
        description: rewardDesc,
        balanceBefore: 0,
        balanceAfter: 0,
        status: 'pending',
        metadata: { category: 'DELIVERY_CONFIRMATION_REWARD', shipmentId }
      });
    } catch (dupErr) {
      if (dupErr?.code === 11000) {
        const dupReward = await Reward.findOne({ shipmentId, category: 'DELIVERY_CONFIRMATION_REWARD' });
        return {
          alreadyAwarded: true,
          amount: dupReward?.amount || cashbackAmount,
          tier: (dupReward?.amount || cashbackAmount) >= 5 ? 'lucky' : 'standard',
          totalCashbackBalance: receiver.cashbackBalance || 0,
          minWithdrawal: 50,
          neededForWithdrawal: Math.max(0, 50 - (receiver.cashbackBalance || 0))
        };
      }
      throw dupErr;
    }

    const receiverBefore = await User.findOneAndUpdate(
      { _id: receiver._id },
      { $inc: { cashbackBalance: cashbackAmount, totalCashbackEarned: cashbackAmount } },
      { new: false }
    );
    const balBefore = Number(receiverBefore?.cashbackBalance ?? receiver.cashbackBalance) || 0;
    const balAfter = parseFloat((balBefore + cashbackAmount).toFixed(2));
    receiver.cashbackBalance = balAfter;

    claimedLedgerTx.balanceBefore = balBefore;
    claimedLedgerTx.balanceAfter = balAfter;
    claimedLedgerTx.status = 'success';
    await claimedLedgerTx.save();

    const reward = new Reward({
      userId: receiver._id,
      shipmentId,
      type: 'CASHBACK_EARNED',
      category: 'DELIVERY_CONFIRMATION_REWARD',
      role: receiver.role || 'Receiver',
      amount: cashbackAmount,
      status: 'CREDITED',
      description: rewardDesc
    });
    await reward.save();

    try {
      await createNotification(
        receiver._id,
        'card_giftcard',
        `🎉 ₹${cashbackAmount} Instant Cashback Credited!`,
        `You earned ₹${cashbackAmount} for instantly confirming delivery of parcel ${shipmentId} without returns. Your wallet balance is now ₹${receiver.cashbackBalance}.`,
        'payment'
      );
    } catch (notifErr) {
      console.warn('[Reward Service] Notification error:', notifErr.message);
    }

    console.log(`[Reward Service] Granted ₹${cashbackAmount} delivery confirmation cashback to ${receiver.fullName || receiver.phone} (${tier})`);

    const minWithdrawal = 50;
    const neededForWithdrawal = Math.max(0, parseFloat((minWithdrawal - receiver.cashbackBalance).toFixed(2)));

    return {
      success: true,
      amount: cashbackAmount,
      tier,
      isLucky: tier === 'lucky',
      isBonus: tier === 'marketing_bonus',
      totalCashbackBalance: receiver.cashbackBalance,
      minWithdrawal,
      neededForWithdrawal,
      message: `🎉 ₹${cashbackAmount} instant cashback added to your SecureKaro Wallet!`
    };
  } catch (error) {
    console.error('[Reward Service] Error granting delivery confirm cashback:', error);
    return null;
  }
};

/**
 * Computes the complete Supplier Wallet balances:
 * Includes parcel values & cashbacks for shipments where tracking ID is submitted and receiver payment is done.
 * Evaluates the 24-hour buyer confirmation window (automatically closes in 24 hours).
 */
const computeSupplierWallet = async (userId) => {
  const user = await User.findById(userId);
  if (!user) return null;

  const Shipment = require('../models/Shipment');
  const Reward = require('../models/Reward');

  const shipments = await Shipment.find({ senderId: userId });
  const rewards = await Reward.find({ userId }).sort({ createdAt: -1 });

  let withdrawableCashbackAmount = 0;
  let pendingConfirmationCashbackAmount = 0;
  const confirmationPipeline = [];

  for (const s of shipments) {
    const isPaymentDone = s.receiverPaymentDone || s.escrowStage >= 2 || (s.status !== 'Awaiting Payment' && s.status !== 'Cancelled');
    const isTrackingSubmitted = s.trackingSubmitted || (s.awbCode && s.awbCode.trim() !== '');

    if (isPaymentDone && isTrackingSubmitted) {
      // ₹7 to ₹10 seller cashback calculation in rupees (weighted average ~₹8)
      const cbAmt = s.supplierCashbackPaid > 0 
        ? s.supplierCashbackPaid 
        : 8; // expected weighted average cashback in ₹7–₹10 range

      const baseDate = s.trackingSubmittedAt || s.receiverPaidAt || s.createdAt || new Date();
      const expiresAt = s.confirmationWindowExpiresAt || new Date(new Date(baseDate).getTime() + 24 * 60 * 60 * 1000);
      const isWindowClosed = s.confirmationWindowClosed || s.status === 'Released' || Date.now() >= new Date(expiresAt).getTime();

      if (isWindowClosed) {
        if (!s.confirmationWindowClosed) {
          s.confirmationWindowClosed = true;
          s.withdrawableAt = s.withdrawableAt || expiresAt;
          await s.save();
        }
        // SecureKaro does NOT collect or hold parcel principal amounts (buyer pays seller directly outside)
        withdrawableCashbackAmount += cbAmt;
      } else {
        pendingConfirmationCashbackAmount += cbAmt;
        const remainingMs = Math.max(0, new Date(expiresAt).getTime() - Date.now());
        confirmationPipeline.push({
          shipmentId: s.shipmentId,
          parcelAmount: 0,
          cashbackAmount: cbAmt,
          cashbackRate: '₹3 – ₹6',
          totalAmount: cbAmt,
          awbCode: s.awbCode,
          carrierSlug: s.carrierSlug || 'delhivery',
          status: s.status,
          confirmationWindowExpiresAt: expiresAt,
          timeRemainingMs: remainingMs,
          hoursRemaining: Math.ceil(remainingMs / (1000 * 60 * 60))
        });
      }
    }
  }

  // Standalone cashback rewards
  const otherRewards = rewards
    .filter(r => (!shipments.some(s => s.shipmentId === r.shipmentId) && r.type === 'CASHBACK_EARNED'))
    .reduce((sum, r) => sum + (r.amount || 0), 0);

  const directWalletCredits = parseFloat((Number(user.walletBalance) || 0).toFixed(2));
  const totalEarnedCashback = withdrawableCashbackAmount + otherRewards;
  const withdrawableCashback = Math.max(0, parseFloat((totalEarnedCashback - (user.totalWithdrawn || 0)).toFixed(2)));
  const pendingConfirmationBalance = parseFloat((pendingConfirmationCashbackAmount).toFixed(2));
  const totalWalletBalance = parseFloat((directWalletCredits + (user.cashbackBalance || 0)).toFixed(2));

  return {
    withdrawableBalance: withdrawableCashback,
    pendingConfirmationBalance,
    pendingConfirmationParcelAmount: 0,
    pendingConfirmationCashbackAmount,
    withdrawableParcelAmount: 0,
    withdrawableCashbackAmount,
    directWalletCredits,
    totalWalletBalance,
    totalWithdrawn: user.totalWithdrawn || 0,
    confirmationPipeline
  };
};

/**
 * Processes cashback / escrow reward withdrawal to Bank Account or UPI ID.
 * Available for both Suppliers and Receivers.
 * 
 * Rules:
 * - Buyers/Receivers: Must use Mobile App and minimum withdrawal is ₹50
 * - Suppliers: Can withdraw available parcel settlements via Bank or UPI
 */
const withdrawCashback = async () => {
  throw new Error('CLOSED_WALLET_WITHDRAWAL_DISABLED: Wallet withdrawals are disabled. SecureKaro operates an RBI-compliant Closed Wallet.');
};

const _legacyWithdrawCashbackServiceDisabled = async (userId, amount, method, payoutDetails, isMobileApp = false) => {
  const user = await User.findById(userId);
  if (!user) {
    throw new Error('User not found');
  }

  const withdrawAmount = Number(amount);
  if (isNaN(withdrawAmount) || withdrawAmount <= 0) {
    throw new Error('Please enter a valid withdrawal amount greater than ₹0');
  }

  const isSupplier = user.role === 'Supplier';
  const directWalletCredits = parseFloat((Number(user.walletBalance) || 0).toFixed(2));
  let availableBalance = (user.cashbackBalance || 0) + directWalletCredits;

  if (isSupplier) {
    const { getActiveShipmentsCount, calculateSecurityReserve } = require('../utils/securityReserve');
    const activeShipmentsCount = await getActiveShipmentsCount(userId);
    const securityReserve = calculateSecurityReserve(activeShipmentsCount);
    const withdrawableWallet = Math.max(0, directWalletCredits - securityReserve);
    availableBalance = parseFloat((withdrawableWallet + (user.cashbackBalance || 0)).toFixed(2));
    if (withdrawAmount > availableBalance) {
      throw new Error(`Cannot withdraw ₹${withdrawAmount}. You have ${activeShipmentsCount} active shipment(s) requiring a minimum wallet security buffer of ₹${securityReserve} (₹100/shipment, max ₹1,000). Maximum withdrawable balance is ₹${availableBalance.toFixed(2)}.`);
    }
  } else {
    // Non-supplier (Buyer / Receiver):
    // Rule 1: Must be using the mobile app
    if (!isMobileApp) {
      throw new Error('APP_DOWNLOAD_REQUIRED: Cashback withdrawals can only be processed through the SecureKaro Mobile App. Please download the app to transfer your wallet balance to your UPI account.');
    }
    // Rule 2: Minimum withdrawal is ₹50
    const MIN_WITHDRAWAL = 50;
    if (withdrawAmount < MIN_WITHDRAWAL) {
      throw new Error(`Minimum withdrawal amount is ₹${MIN_WITHDRAWAL}. Your current available balance is ₹${availableBalance}.`);
    }
    if (availableBalance < withdrawAmount) {
      throw new Error(`Insufficient balance. Available: ₹${availableBalance}`);
    }
  }

  if (method === 'UPI' && (!payoutDetails?.upiId || !payoutDetails.upiId.includes('@'))) {
    throw new Error('Please provide a valid UPI ID (e.g. user@upi)');
  }

  if (method === 'BANK' && (!payoutDetails?.accountNumber || !payoutDetails?.ifscCode || !payoutDetails?.accountHolderName)) {
    throw new Error('Please provide complete bank account details (Account Number, IFSC Code, Account Holder Name)');
  }

  // Deduct from walletBalance first (direct credits), then cashbackBalance
  let remainingDeduction = withdrawAmount;
  const walletDeduction = Math.min(directWalletCredits, remainingDeduction);
  remainingDeduction -= walletDeduction;
  const cashbackDeduction = Math.min(user.cashbackBalance || 0, remainingDeduction);

  // ATOMIC CONCURRENCY GUARD: Prevents double-spend and race conditions via atomic DB lock
  const atomicQuery = {
    _id: userId,
    walletBalance: { $gte: walletDeduction },
    cashbackBalance: { $gte: cashbackDeduction }
  };

  const atomicUpdates = {
    $inc: {
      walletBalance: -walletDeduction,
      cashbackBalance: -cashbackDeduction,
      totalWithdrawn: withdrawAmount
    }
  };

  if (method === 'UPI' && payoutDetails?.upiId) {
    atomicUpdates.$set = { 'bankDetails.upiId': payoutDetails.upiId };
  } else if (method === 'BANK') {
    atomicUpdates.$set = {
      'bankDetails.accountHolderName': payoutDetails.accountHolderName,
      'bankDetails.accountNumber': payoutDetails.accountNumber,
      'bankDetails.ifscCode': payoutDetails.ifscCode,
      ...(payoutDetails.bankName ? { 'bankDetails.bankName': payoutDetails.bankName } : {})
    };
  }

  const updatedUser = await User.findOneAndUpdate(atomicQuery, atomicUpdates, { new: true });
  if (!updatedUser) {
    throw new Error('Withdrawal rejected: Insufficient balance or concurrent withdrawal request detected.');
  }

  const withdrawalRecord = new Reward({
    userId: user._id,
    type: 'WITHDRAWAL',
    category: 'WITHDRAWAL',
    role: user.role || 'User',
    amount: withdrawAmount,
    status: 'WITHDRAWN',
    payoutMethod: method,
    payoutDetails: {
      accountHolderName: payoutDetails?.accountHolderName || user.bankDetails?.accountHolderName || '',
      accountNumber: payoutDetails?.accountNumber || user.bankDetails?.accountNumber || '',
      ifscCode: payoutDetails?.ifscCode || user.bankDetails?.ifscCode || '',
      bankName: payoutDetails?.bankName || user.bankDetails?.bankName || '',
      upiId: payoutDetails?.upiId || user.bankDetails?.upiId || ''
    },
    description: method === 'UPI'
      ? `Cash withdrawal to UPI ID: ${payoutDetails.upiId}`
      : `Cash withdrawal to Bank A/C ending in ...${(payoutDetails.accountNumber || '').slice(-4)}`
  });

  await withdrawalRecord.save();

  // Payout transfer record created and logged for Bank / UPI processing
  withdrawalRecord.transferMode = method === 'UPI' ? 'UPI' : 'IMPS';
  await withdrawalRecord.save();

  const destText = method === 'UPI'
    ? `UPI ID ${payoutDetails.upiId}`
    : `Bank Account ending in ...${(payoutDetails.accountNumber || '').slice(-4)}`;

  const speedText = method === 'UPI' ? 'near-instant UPI (<5 mins)' : 'fast 24/7 IMPS (30–60 mins)';
  const remainingTotal = parseFloat(((updatedUser.cashbackBalance || 0) + (updatedUser.walletBalance || 0)).toFixed(2));
  await createNotification(
    user._id,
    'payments',
    `💸 ₹${withdrawAmount} Withdrawn Successfully`,
    `Transferred ₹${withdrawAmount} to your ${destText} via ${speedText}. Remaining balance: ₹${remainingTotal}.`,
    'payment'
  );

  return {
    user: updatedUser,
    cashbackBalance: updatedUser.cashbackBalance,
    walletBalance: updatedUser.walletBalance,
    withdrawal: withdrawalRecord
  };
};

module.exports = {
  generateWeightedCashback,
  generateDeliveryCashback,
  grantPrepaymentCashback,
  grantDeliveryConfirmCashback,
  grantSellerCashback,
  computeSupplierWallet,
  withdrawCashback
};
