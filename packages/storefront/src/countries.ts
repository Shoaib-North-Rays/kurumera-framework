/**
 * Countries, for a pricing page that asks where the buyer is so a store's
 * own tax rates can be applied to a plan (store subscriptions, 0.13.0).
 * The codes are ISO 3166-1 alpha-2; the names come from the browser's own
 * `Intl.DisplayNames`, in the page's language.
 */

/** Every ISO 3166-1 alpha-2 country code. */
export const COUNTRY_CODES: readonly string[] = (
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ " +
  "BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ " +
  "DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY " +
  "HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY " +
  "MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
  "NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY " +
  "QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ " +
  "TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ " +
  "VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
).split(" ");

export interface CountryOption {
  /** ISO 3166-1 alpha-2, e.g. "US". */
  code: string;
  /** The country's name in the page's language, e.g. "United States". */
  name: string;
}

/** Every country, named in `locale` (default: the browser's), sorted by name. */
export function countryOptions(locale?: string): CountryOption[] {
  let names: { of(code: string): string | undefined } | null = null;
  try {
    names = new Intl.DisplayNames(locale ? [locale] : undefined, { type: "region" });
  } catch {
    names = null;
  }
  return COUNTRY_CODES
    .map((code) => ({ code, name: names?.of(code) || code }))
    .sort((a, b) => a.name.localeCompare(b.name, locale));
}

/**
 * The buyer's likely country from the browser's languages ("en-US" -> "US"),
 * or "" when none says one. A starting choice only: always let the buyer
 * change it.
 */
export function guessCountry(languages?: readonly string[]): string {
  const list = languages ?? (typeof navigator !== "undefined" ? navigator.languages ?? [navigator.language] : []);
  for (const tag of list) {
    const region = String(tag || "").split(/[-_]/)[1];
    if (region && region.length === 2 && COUNTRY_CODES.includes(region.toUpperCase())) return region.toUpperCase();
  }
  return "";
}
