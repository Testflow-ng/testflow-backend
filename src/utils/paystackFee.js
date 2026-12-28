/**
 * Paystack reports its cut on verify/webhook payloads as `fees` (kobo), with
 * `requested_amount` the amount asked for and `amount` the amount charged.
 * Our normalized payment objects carry it as `providerFeeKobo`; raw payloads
 * keep `fees`. Returns null when the provider did not report a usable fee,
 * so historic/unknown rows stay distinguishable from a real zero fee.
 */
export const extractProviderFeeKobo = (payment) => {
  if (!payment || typeof payment !== 'object') return null;
  const candidates = [
    payment.providerFeeKobo,
    payment.fees,
    payment.fee,
    payment.raw?.fees,
    payment.data?.fees,
  ];
  for (const value of candidates) {
    const fee = Number(value);
    if (value != null && Number.isFinite(fee) && fee >= 0) return Math.round(fee);
  }
  return null;
};
