const maskAccountNumber = (val) => {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 4) return '****';
  return `${'*'.repeat(trimmed.length - 4)}${trimmed.slice(-4)}`;
};

const maskBankDetails = (bankDetails) => {
  if (!bankDetails || typeof bankDetails !== 'object') return bankDetails;
  const plain = typeof bankDetails.toObject === 'function' ? bankDetails.toObject() : { ...bankDetails };
  return {
    ...plain,
    accountNumber: maskAccountNumber(plain.accountNumber)
  };
};

module.exports = { maskAccountNumber, maskBankDetails };
