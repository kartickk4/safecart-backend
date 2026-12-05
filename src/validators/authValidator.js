const { z } = require('zod');

// Schema for user signup
const signupSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters long'),
  phone: z.string().trim().min(10, 'Phone number must be at least 10 digits'),
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters long'),
  role: z.enum(['Supplier', 'Receiver']).optional().default('Supplier'),
  referralCode: z.string().trim().optional(),
  agreedToDpdpConsent: z.boolean().optional(),
  is18Plus: z.boolean().optional(),
  termsAndPrivacyConsent: z.boolean().optional(),
  logisticsProcessingConsent: z.boolean().optional()
});

// Schema for user login - supports either email or phone number
const loginSchema = z.object({
  email: z.string().trim().min(3, 'Please provide a valid email address or mobile number'),
  password: z.string().min(1, 'Password is required'),
  role: z.enum(['Supplier', 'Receiver', 'Admin', 'super_admin']).optional()
});

// Schema for sending OTP
const sendOtpSchema = z.object({
  phone: z.string().trim().min(10, 'Valid 10-digit mobile number required'),
  email: z.string().trim().email().optional(),
  role: z.enum(['Supplier', 'Receiver']).optional(),
  purpose: z.string().optional()
});

// Schema for verifying OTP
// NOTE: frontend sends the code as either 'code' or 'otp' — accept both
const verifyOtpSchema = z.object({
  phone: z.string().trim().min(10, 'Valid 10-digit mobile number required'),
  code: z.string().trim().length(6, 'OTP must be 6 digits').optional(),
  otp: z.string().trim().length(6, 'OTP must be 6 digits').optional(),
  role: z.enum(['Supplier', 'Receiver']).optional(),
  purpose: z.string().optional(),
  isSignUp: z.boolean().optional(),
  createIfNotFound: z.boolean().optional(),
  referralCode: z.string().optional(),
  fullName: z.string().trim().optional(),
  email: z.string().trim().optional(),
  password: z.string().optional(),
  agreedToDpdpConsent: z.boolean().optional(),
  is18Plus: z.boolean().optional(),
  termsAndPrivacyConsent: z.boolean().optional(),
  logisticsProcessingConsent: z.boolean().optional()
}).refine(data => data.code || data.otp, {
  message: 'OTP code is required (send as "code" or "otp")',
  path: ['code']
});

// Schema for sending Email OTP
const sendEmailOtpSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address'),
  role: z.enum(['Supplier', 'Receiver']).optional()
});

// Schema for verifying Email OTP
const verifyEmailOtpSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address'),
  code: z.string().trim().length(6, 'Verification code must be 6 digits'),
  role: z.enum(['Supplier', 'Receiver']).optional()
});

// Schema for forgot password
const forgotPasswordSchema = z.object({
  email: z.string().trim().email('Please provide a valid email address').optional(),
  phone: z.string().trim().min(10, 'Valid 10-digit phone number required').optional(),
  role: z.enum(['Supplier', 'Receiver']).optional().default('Receiver')
}).refine(data => data.email || data.phone, {
  message: 'Either email or phone is required to reset password'
});

// Schema for password reset
const resetPasswordSchema = z.object({
  identifier: z.string().trim().min(3, 'Email or phone identifier required').optional(),
  email: z.string().trim().email('Please provide a valid email address').optional(),
  phone: z.string().trim().min(10, 'Valid 10-digit phone number required').optional(),
  code: z.string().trim().min(4, 'Valid OTP required').optional(),
  otp: z.string().trim().min(4, 'Valid OTP required').optional(),
  newPassword: z.string().min(6, 'New password must be at least 6 characters long'),
  role: z.enum(['Supplier', 'Receiver']).optional().default('Receiver')
}).refine(data => data.identifier || data.email || data.phone, {
  message: 'Email or phone identifier required'
});

module.exports = {
  signupSchema,
  loginSchema,
  sendOtpSchema,
  verifyOtpSchema,
  sendEmailOtpSchema,
  verifyEmailOtpSchema,
  forgotPasswordSchema,
  resetPasswordSchema
};
