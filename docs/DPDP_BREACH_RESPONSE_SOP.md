# DPDP Act, 2023 — 72-Hour Data Breach Response SOP (SecureKaro)

This document defines the mandatory operational response if a personal data breach (unauthorized access, leak, or accidental disclosure) is suspected or confirmed on SecureKaro.

## 1. Immediate Containment (Hour 0–2)
1. **Isolate affected systems:** Rotate compromised secrets (`JWT_SECRET`, `FAST2SMS_API_KEY`, `R2_SECRET_ACCESS_KEY`, `MONGO_URI` credentials, `PHONEPE_SALT_KEY`) immediately.
2. **Revoke active sessions:** Invalidate compromised admin 2FA / user JWTs if session hijack is suspected.
3. **Preserve forensic logs:** Snapshot `AuditLog` entries, server/WAF logs, and Cloudflare/Render access logs before rotating.

## 2. Impact Assessment (Hour 2–24)
Identify:
- Which collections/records were exposed (`User`, `Shipment`, `WalletTransaction`, `Claim`).
- Exact count of affected Data Principals (users/consignees).
- Categories of personal data affected (name, phone, email, address, masked/unmasked bank details).

## 3. Statutory Notifications (Within 72 Hours — DPDP Act Section 8(6))
Under the Digital Personal Data Protection Act, 2023, **both** notifications are mandatory:
1. **Data Protection Board of India (DPBI):** File a breach report with nature of breach, date/time discovered, likely impact, and mitigation steps taken.
2. **Affected Users (Data Principals):** Notify all affected users in clear, plain language via registered email/SMS explaining:
   - What happened and what data was affected
   - Steps SecureKaro has taken to contain it
   - Actions the user should take (e.g., reset password, enable 2FA, watch for phishing)
   - Grievance Officer contact (`logistic@securekaro.in` / `1800-723-3227`)

## 4. Post-Incident Hardening (Day 3–7)
- Patch the root cause and add an automated regression test (ESLint / Playwright / unit test).
- Document lessons learned and retain incident audit records per statutory compliance.
