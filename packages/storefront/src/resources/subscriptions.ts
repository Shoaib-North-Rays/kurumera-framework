/**
 * The store's own subscription plans (KME-551): list them, and start a
 * checkout on the store's own Stripe account.
 *
 *   const { accepting_new, message, results } = await kurumera.subscriptions.plans();
 *   const answer = await kurumera.subscriptions.checkout({
 *     plan: "studio", period: "year", email,
 *     successUrl: "https://app.example.com/welcome",
 *     cancelUrl: "https://example.com/pricing",
 *   });
 *   if (answer.ok) window.location.href = answer.url;
 *   else showMessage(answer.detail);           // already the shopper's sentence
 *
 * The theme holds no key: the platform creates the Stripe checkout with the
 * store's own key, server side, and answers only its address.
 *
 * A refusal is an ordinary answer, not an exception: `checkout()` resolves to
 * `{ ok: false, code, detail }` for "already subscribed", "not taking new
 * subscribers", a throttle or the platform being unreachable. `detail` is
 * written for the shopper; show it as it is. `code` is for the theme's own
 * branching (for example, a sign-in link on `already_subscribed`).
 */
import type { Http } from "../http.js";
import { KurumeraError } from "../http.js";

export type SubscriptionPeriod = "month" | "year";

export interface SubscriptionPrice {
  /** In the currency's own decimals: "29.99", "4500", "1.250". */
  amount: string;
  /** The exact whole number Stripe charges, in the smallest unit (cents). */
  unit_amount: number;
  /** ISO code, e.g. "USD". */
  currency: string;
}

export interface SubscriptionPlan {
  id: string;
  /** The plan's key, e.g. "studio". Pass it to `checkout({ plan })`. */
  handle: string;
  name: string;
  description: string;
  /** The merchant's feature lines, in their order. */
  features: string[];
  /** Days free before the first payment; 0 for none. */
  trial_days: number;
  /**
   * "Charge tax" (0.13.0): false, the plan is never taxed. Absent from an
   * older platform, which taxes no plan.
   */
  taxable?: boolean;
  /** null when the plan is not offered for that period. */
  prices: { month: SubscriptionPrice | null; year: SubscriptionPrice | null };
}

export interface SubscriptionPlanList {
  /** Whether a checkout can start right now. The plans are listed either way. */
  accepting_new: boolean;
  /** When `accepting_new` is false: the sentence to show instead of the buttons. */
  message: string;
  /** Plans on sale, in the merchant's order. */
  results: SubscriptionPlan[];
  /** How plans are taxed (0.13.0). Absent from an older platform: no tax. */
  tax?: SubscriptionTaxRule;
}

/** A state or province the store taxes, with its rate ("8.6" = 8.6%). */
export interface SubscriptionTaxProvince {
  code: string;
  name: string;
  percent: string;
}

/** A country the store taxes. `percent` is null when only some of its states or provinces are taxed. */
export interface SubscriptionTaxPlace {
  /** ISO 3166-1 alpha-2, e.g. "US". */
  country: string;
  name: string;
  percent: string | null;
  provinces: SubscriptionTaxProvince[];
}

/**
 * How the store taxes plans:
 * - "none": no tax.
 * - "rates": the store's own rates, added on top of the price, by where the
 *   buyer is. Ask the buyer's country (and state or province, from `places`)
 *   and send them to `checkout()`; `taxFor()` says the tax before Stripe's page.
 * - "stripe": Stripe Tax works it out from the billing address on Stripe's page.
 */
export interface SubscriptionTaxRule {
  how: "none" | "rates" | "stripe";
  /** "rates" only: where the store charges tax. Anywhere else, none. */
  places?: SubscriptionTaxPlace[];
}

/** The tax a checkout applies, as the platform said it. */
export type SubscriptionCheckoutTax =
  | { how: "rates"; country: string; province: string; percent: string; name: string }
  | { how: "stripe" };

/**
 * The tax a buyer in `country` (and `province`) pays on a taxable plan when
 * the store taxes at its own rates: {name, percent} ("8.6" = 8.6%), or null
 * when none applies there or the rule is not "rates" (with "stripe", Stripe
 * says it on its page). The province's rate wins over the country's, as at
 * checkout.
 */
export function taxFor(
  rule: SubscriptionTaxRule | null | undefined, country: string, province = "",
): { name: string; percent: string } | null {
  if (!rule || rule.how !== "rates") return null;
  const place = (rule.places ?? []).find((p) => p.country === country.trim().toUpperCase());
  if (!place) return null;
  const sub = place.provinces.find((p) => p.code === province.trim().toUpperCase());
  if (sub) return { name: sub.name, percent: sub.percent };
  return place.percent ? { name: place.name, percent: place.percent } : null;
}

export interface SubscriptionCheckoutInput {
  /** The plan's handle (or id). */
  plan: string;
  period: SubscriptionPeriod;
  /** The buyer's email. The subscription belongs to it. */
  email: string;
  /** Where the shopper lands after paying. Must be on the store's own site, over https. */
  successUrl?: string;
  /** Where they land if they leave Stripe's page. Same rule. */
  cancelUrl?: string;
  /** Both of the above at once, when they are the same page. */
  returnUrl?: string;
  /** The store's own app's id for this buyer, when they came from inside it. */
  externalUserId?: string;
  /**
   * The store app's own signed reference for a signed-in user (letters,
   * digits and . _ ~ -, up to 200). Passed to Stripe untouched; Kurumera
   * never reads it.
   */
  clientReferenceId?: string;
  /**
   * Where the buyer is (0.13.0), when the store taxes plans at its own rates
   * (`tax.how === "rates"` in `plans()`): ISO country code, and the state or
   * province code from `tax.places`. Left out, the store's own country is
   * used, as for orders.
   */
  country?: string;
  province?: string;
}

export type SubscriptionCheckoutAnswer =
  | {
      ok: true;
      /** Stripe's checkout page. Send the browser there. */
      url: string;
      sessionId: string;
      /** The trial this checkout gives; 0 when none. */
      trialDays: number;
      /**
       * Set when the plan has a trial this email already used: show it BEFORE
       * sending the shopper on, so the first charge is no surprise.
       */
      notice: string | null;
      /** The tax this checkout applies (0.13.0); null when none. */
      tax: SubscriptionCheckoutTax | null;
    }
  | {
      ok: false;
      /** HTTP status; 0 when the platform could not be reached. */
      status: number;
      /**
       * already_subscribed, not_taking_new, store_not_ready, plan_not_found,
       * no_price_for_period, return_url_not_allowed, stripe_error, invalid,
       * throttled, unreachable.
       */
      code: string;
      /** The shopper's sentence. Show it as it is. */
      detail: string;
    };

const THROTTLED = "Too many tries just now. Please wait a minute and try again.";
const UNREACHABLE = "We couldn't reach the store. Check your connection and try again.";
const UNKNOWN = "We couldn't start the payment. Please try again in a moment.";

/** A refused checkout as the platform said it: `{code, detail}` (or the error envelope). */
export function readCheckoutRefusal(err: unknown): SubscriptionCheckoutAnswer {
  if (!(err instanceof KurumeraError)) {
    return { ok: false, status: 0, code: "unreachable", detail: UNREACHABLE };
  }
  if (err.status === 429) return { ok: false, status: 429, code: "throttled", detail: THROTTLED };
  const body = (err.body ?? {}) as { code?: unknown; detail?: unknown; error?: { code?: unknown; message?: unknown } };
  const code = typeof body.code === "string" ? body.code : typeof body.error?.code === "string" ? body.error.code : err.code;
  const detail =
    typeof body.detail === "string" && body.detail ? body.detail
      : typeof body.error?.message === "string" && body.error.message ? body.error.message
        : UNKNOWN;
  return { ok: false, status: err.status, code, detail };
}

export function subscriptionsResource(http: Http) {
  return {
    /** GET /storefront/subscriptions/plans/ — the plans a pricing page shows. */
    plans: () => http.get<SubscriptionPlanList>("/storefront/subscriptions/plans/"),

    /**
     * POST /storefront/subscriptions/checkout/ — start a checkout on the
     * store's own Stripe. Never throws for a refusal or a lost connection;
     * read `ok`.
     */
    checkout: async (input: SubscriptionCheckoutInput): Promise<SubscriptionCheckoutAnswer> => {
      const body: Record<string, string> = { plan: input.plan, period: input.period, email: input.email };
      const success = input.successUrl ?? input.returnUrl;
      const cancel = input.cancelUrl ?? input.returnUrl;
      if (success) body.success_url = success;
      if (cancel) body.cancel_url = cancel;
      if (input.externalUserId) body.external_user_id = input.externalUserId;
      if (input.clientReferenceId) body.client_reference_id = input.clientReferenceId;
      if (input.country) body.country = input.country;
      if (input.province) body.province = input.province;
      try {
        const done = await http.post<{
          url: string; session_id: string; trial_days?: number; notice?: string;
          tax?: SubscriptionCheckoutTax;
        }>("/storefront/subscriptions/checkout/", body);
        return {
          ok: true,
          url: done.url,
          sessionId: done.session_id,
          trialDays: done.trial_days ?? 0,
          notice: done.notice || null,
          tax: done.tax ?? null,
        };
      } catch (err) {
        return readCheckoutRefusal(err);
      }
    },
  };
}
