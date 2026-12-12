// Checks for the ABHA desk. The Aadhaar number is validated here only to catch typing mistakes
// before it is sent; it is never stored, logged or shown except masked (XXXX-XXXX-1234).

// Verhoeff tables (the check digit UIDAI uses for Aadhaar numbers).
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7], [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

function verhoeffValid(digits: string): boolean {
  let check = 0;
  for (let i = 0; i < digits.length; i++) {
    check = D[check]![P[i % 8]![Number(digits[digits.length - 1 - i])]!]!;
  }
  return check === 0;
}

/** The digits of an Aadhaar number as typed (spaces and hyphens removed). */
export const aadhaarDigits = (raw: string) => raw.replace(/[\s-]/g, '');

/** Why an Aadhaar number cannot be right, or null. */
export function aadhaarProblem(raw: string): string | null {
  const digits = aadhaarDigits(raw);
  if (!/^\d{12}$/.test(digits)) return 'An Aadhaar number has 12 digits';
  if (!/^[2-9]/.test(digits)) return 'An Aadhaar number does not start with 0 or 1';
  if (!verhoeffValid(digits)) return 'This Aadhaar number has a typing mistake (its check digit does not match)';
  return null;
}

/** XXXX-XXXX-1234. */
export const maskAadhaar = (raw: string) => `XXXX-XXXX-${aadhaarDigits(raw).slice(-4)}`;

/** Why an ABHA number cannot be right, or null (14 digits, hyphens allowed). */
export function abhaNumberProblem(raw: string): string | null {
  return /^\d{14}$/.test(raw.replace(/[\s-]/g, '')) ? null : 'An ABHA number has 14 digits (XX-XXXX-XXXX-XXXX)';
}

/** 91-1111-2222-3333. */
export function formatAbhaNumber(raw: string | undefined): string {
  const d = (raw ?? '').replace(/\D/g, '');
  return d.length === 14 ? `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6, 10)}-${d.slice(10)}` : raw ?? '';
}

export const otpProblem = (otp: string) => (/^\d{6}$/.test(otp.trim()) ? null : 'The OTP has 6 digits');

/** An ABHA address as ABDM allows it: 8–18 letters or digits, at most one dot or underscore inside. */
export function abhaAddressProblem(raw: string): string | null {
  return /^(?=.{8,18}$)[A-Za-z0-9]+(?:[._][A-Za-z0-9]+)?$/.test(raw.trim())
    ? null : 'Use 8 to 18 letters or digits, with at most one dot or underscore in the middle';
}
