import {
  parsePhoneNumberFromString,
  type CountryCode,
} from "libphonenumber-js";

/** Country assumed for phone numbers written without a country code. */
export const DEFAULT_PHONE_COUNTRY: CountryCode = "IN";

/** Options for normalizePhone. */
export interface NormalizePhoneOptions {
  /** Used when the input has no country calling code. Defaults to IN (sample data). */
  defaultCountry?: CountryCode;
}

/**
 * Turns a phone number into E.164 form (e.g. +919876543210), or null if it isn't a valid number.
 */
export function normalizePhone(
  rawValue: unknown,
  options?: NormalizePhoneOptions,
): string | null {
  if (typeof rawValue !== "string") {
    return null;
  }

  const trimmed = rawValue.trim();
  if (trimmed === "") {
    return null;
  }

  const defaultCountry = options?.defaultCountry ?? DEFAULT_PHONE_COUNTRY;

  try {
    const phone = parsePhoneNumberFromString(trimmed, defaultCountry);
    if (phone?.isValid()) {
      return phone.format("E.164");
    }
    return null;
  } catch {
    return null;
  }
}
