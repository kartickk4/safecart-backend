const mongoose = require('mongoose');

const SUPPORT_CATEGORIES = [
  'Payouts & Disbursal',
  'Logistics & Delivery Delay',
  'Return & Reverse Logistics Assistance',
  'Account & KYC Setup',
  'Other Inquiries'
];

const SUPPORT_PRIORITIES = ['Normal', 'High', 'Urgent'];
const SUPPORT_STATUSES = ['Open', 'In Progress', 'Resolved', 'Closed'];

const SupportTicketSchema = new mongoose.Schema(
  {
    ticketId: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    category: {
      type: String,
      enum: SUPPORT_CATEGORIES,
      required: true
    },
    priority: {
      type: String,
      enum: SUPPORT_PRIORITIES,
      default: 'Normal'
    },
    subject: {
      type: String,
      required: true,
      trim: true,
      minlength: 3,
      maxlength: 200
    },
    message: {
      type: String,
      required: true,
      trim: true,
      minlength: 10,
      maxlength: 3000
    },
    shipmentId: {
      type: String,
      trim: true,
      uppercase: true,
      default: ''
    },
    status: {
      type: String,
      enum: SUPPORT_STATUSES,
      default: 'Open',
      index: true
    },
    adminReply: {
      type: String,
      trim: true,
      maxlength: 3000,
      default: ''
    },
    repliedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    repliedAt: {
      type: Date,
      default: null
    },
    resolvedAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true
  }
);

SupportTicketSchema.index({ userId: 1, createdAt: -1 });
SupportTicketSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('SupportTicket', SupportTicketSchema);
module.exports.SUPPORT_CATEGORIES = SUPPORT_CATEGORIES;
module.exports.SUPPORT_PRIORITIES = SUPPORT_PRIORITIES;
module.exports.SUPPORT_STATUSES = SUPPORT_STATUSES;
