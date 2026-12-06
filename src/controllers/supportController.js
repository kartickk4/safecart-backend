const crypto = require('crypto');
const SupportTicket = require('../models/SupportTicket');
const { SUPPORT_CATEGORIES, SUPPORT_PRIORITIES } = require('../models/SupportTicket');
const { createNotification } = require('../services/notification');

const generateTicketId = () => {
  const year = new Date().getFullYear();
  const num = crypto.randomInt(1000, 10000);
  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `TKT-${year}-${num}${suffix}`;
};

/**
 * @desc    Create a new support ticket
 * @route   POST /api/v1/support
 * @access  Private
 */
const createTicket = async (req, res) => {
  try {
    const { category, priority, subject, message, shipmentId } = req.body || {};

    if (typeof category !== 'string' || !SUPPORT_CATEGORIES.includes(category.trim())) {
      return res.status(400).json({ error: 'Please select a valid support category.' });
    }

    const cleanPriority = typeof priority === 'string' && priority.trim() ? priority.trim() : 'Normal';
    if (!SUPPORT_PRIORITIES.includes(cleanPriority)) {
      return res.status(400).json({ error: 'Invalid priority level. Choose Normal, High, or Urgent.' });
    }

    const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
    if (cleanSubject.length < 3 || cleanSubject.length > 200) {
      return res.status(400).json({ error: 'Subject must be between 3 and 200 characters.' });
    }

    const cleanMessage = typeof message === 'string' ? message.trim() : '';
    if (cleanMessage.length < 10 || cleanMessage.length > 3000) {
      return res.status(400).json({ error: 'Detailed message must be between 10 and 3000 characters.' });
    }

    const cleanShipmentId = typeof shipmentId === 'string' ? shipmentId.trim().toUpperCase().slice(0, 40) : '';

    const ticket = await SupportTicket.create({
      ticketId: generateTicketId(),
      userId: req.user._id,
      category: category.trim(),
      priority: cleanPriority,
      subject: cleanSubject,
      message: cleanMessage,
      shipmentId: cleanShipmentId,
      status: 'Open'
    });

    await createNotification(
      req.user._id,
      'help',
      `Support Ticket Created — ${ticket.ticketId}`,
      `Your ${cleanPriority.toLowerCase()} priority ticket "${cleanSubject}" has been received. Our support team will respond shortly.`,
      'info'
    );

    return res.status(201).json({ success: true, ticket });
  } catch (error) {
    console.error('Create Support Ticket Error:', error);
    return res.status(500).json({ error: 'Failed to create support ticket' });
  }
};

/**
 * @desc    Get current user's support tickets
 * @route   GET /api/v1/support/my
 * @access  Private
 */
const getMyTickets = async (req, res) => {
  try {
    const tickets = await SupportTicket.find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return res.json({ success: true, tickets });
  } catch (error) {
    console.error('Get My Tickets Error:', error);
    return res.status(500).json({ error: 'Failed to load support tickets' });
  }
};

/**
 * @desc    Generate HMAC-SHA256 identity hash for authenticated Chatwoot widget sessions
 * @route   GET /api/v1/support/chatwoot-identity
 * @access  Private
 */
const getChatwootIdentity = async (req, res) => {
  try {
    const secret = (process.env.CHATWOOT_IDENTITY_HMAC_SECRET || '').trim();
    if (!secret) {
      return res.json({ enabled: false });
    }

    const identifier = String(req.user._id);
    const identifierHash = crypto
      .createHmac('sha256', secret)
      .update(identifier)
      .digest('hex');

    return res.json({
      enabled: true,
      identifier,
      identifierHash,
      name: req.user.fullName || 'SecureKaro User',
      email: req.user.email || undefined,
      phone: req.user.phone || undefined,
      role: req.user.role || 'Buyer',
      kycTier: req.user.kycTier || 'none'
    });
  } catch (error) {
    console.error('Chatwoot Identity Error:', error);
    return res.status(500).json({ error: 'Failed to generate chat identity' });
  }
};

module.exports = {
  createTicket,
  getMyTickets,
  getChatwootIdentity
};
