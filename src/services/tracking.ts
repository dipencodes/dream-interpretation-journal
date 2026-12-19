import analytics from "@react-native-firebase/analytics";
import {
  logMetaFunnelEvent,
  type MetaTrackingParams,
  setMetaUserId,
} from "./metaAttribution";

export type TrackingPlanInterval = "weekly" | "monthly" | "yearly" | "unknown";

/** Where the paywall was opened from. Sent with every paywall event. */
export type PaywallSource = "gate" | "direct" | "first_reading" | "locked_reflection";

export type TrackingEventName =
  | "purchase"
  | "onboarding_completed_first_dream_saved"
  | "app_opened_from_notification"
  | "paywall_viewed"
  | "paywall_checkout_started"
  | "paywall_closed"
  | "paywall_auto_resume_succeeded"
  | "paywall_auto_resume_failed"
  | "dream_saved"
  | "interpretation_started"
  | "interpretation_succeeded"
  | "interpretation_failed"
  | "notification_opt_in_changed"
  | "tracking_permission_resolved";

export type TrackingParamValue = string | number | boolean | null | undefined;
export type TrackingParams = Record<string, TrackingParamValue>;

type SanitizedTrackingParams = Record<string, string | number | boolean>;

interface TrackingProvider {
  setUserId(userId: string): Promise<void>;
  logEvent(name: TrackingEventName, params?: TrackingParams): Promise<void>;
}

const firebaseTrackingProvider: TrackingProvider = {
  async setUserId(userId: string): Promise<void> {
    await analytics().setUserId(userId);
  },

  async logEvent(name: TrackingEventName, params?: TrackingParams): Promise<void> {
    const sanitized = sanitizeTrackingParams(params);
    await analytics().logEvent(name, sanitized);
  },
};

// Purchases reach Meta server-side through RevenueCat's Meta integration, so only
// top-of-funnel paywall events are sent from the client.
const metaTrackingProvider: TrackingProvider = {
  async setUserId(userId: string): Promise<void> {
    await setMetaUserId(userId);
  },

  async logEvent(name: TrackingEventName, params?: TrackingParams): Promise<void> {
    if (name !== "paywall_viewed" && name !== "paywall_checkout_started") {
      return;
    }

    await logMetaFunnelEvent(name, params as MetaTrackingParams);
  },
};

const providers: TrackingProvider[] = [firebaseTrackingProvider, metaTrackingProvider];

function sanitizeTrackingParams(params?: TrackingParams): SanitizedTrackingParams {
  if (!params) return {};

  const sanitized: SanitizedTrackingParams = {};

  Object.entries(params).forEach(([key, value]) => {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      sanitized[key] = value;
    }
  });

  return sanitized;
}

async function safeSetUserId(userId: string): Promise<void> {
  await Promise.all(
    providers.map(async (provider) => {
      try {
        await provider.setUserId(userId);
      } catch {
        // Analytics must never block app behavior.
      }
    })
  );
}

async function safeLogEvent(
  name: TrackingEventName,
  params?: TrackingParams
): Promise<void> {
  await Promise.all(
    providers.map(async (provider) => {
      try {
        await provider.logEvent(name, params);
      } catch {
        // Analytics must never block app behavior.
      }
    })
  );
}

export function normalizeTrackingErrorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "unknown_error";

  const maybeCode = (error as { code?: unknown }).code;
  if (typeof maybeCode === "string" && maybeCode.trim()) {
    return maybeCode.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  }

  return "unknown_error";
}

export async function setTrackingUser(uid: string): Promise<void> {
  await safeSetUserId(uid);
}

export type PurchaseTrackingParams = {
  /** Full price of the subscription product (the expected value, also for trials). */
  value: number;
  /** ISO 4217 currency code of `value`. */
  currency: string;
  plan: TrackingPlanInterval;
  product_id: string;
  transaction_id: string;
  is_trial: boolean;
  source: PaywallSource;
};

/**
 * The single conversion event for a new subscription (paid start or free-trial start).
 * Uses GA4's recommended `purchase` event so it can be imported into Google Ads with value.
 */
export async function trackPurchase(params: PurchaseTrackingParams): Promise<void> {
  await safeLogEvent("purchase", params);
}

export async function trackOnboardingCompletedFirstDreamSaved(): Promise<void> {
  await safeLogEvent("onboarding_completed_first_dream_saved");
}

export async function trackAppOpenedFromNotification(params: {
  notification_id?: string | null;
  press_action_id?: string | null;
  open_source: "cold_start" | "foreground_press" | "foreground_action_press";
}): Promise<void> {
  await safeLogEvent("app_opened_from_notification", params);
}

export async function trackPaywallViewed(params: { source: PaywallSource }): Promise<void> {
  await safeLogEvent("paywall_viewed", params);
}

export async function trackPaywallCheckoutStarted(params: {
  source: PaywallSource;
  plan: TrackingPlanInterval;
  product_id: string;
}): Promise<void> {
  await safeLogEvent("paywall_checkout_started", params);
}

export async function trackPaywallClosed(params: {
  source: PaywallSource;
  result: "dismissed" | "restored" | "restore_no_subscription";
}): Promise<void> {
  await safeLogEvent("paywall_closed", params);
}

export async function trackPaywallAutoResumeSucceeded(params: {
  source_screen: "dream_mood" | "dream_interpret_method" | "dream_summary";
}): Promise<void> {
  await safeLogEvent("paywall_auto_resume_succeeded", params);
}

export async function trackPaywallAutoResumeFailed(params: {
  source_screen: "dream_mood" | "dream_interpret_method" | "dream_summary";
  error_code: string;
}): Promise<void> {
  await safeLogEvent("paywall_auto_resume_failed", params);
}

export async function trackDreamSaved(params: {
  has_interpretation: boolean;
  source_key: string;
  has_mood: boolean;
}): Promise<void> {
  await safeLogEvent("dream_saved", params);
}

export async function trackInterpretationStarted(params: {
  method: string;
  source_screen: "dream_mood" | "dream_interpret_method" | "dream_summary";
}): Promise<void> {
  await safeLogEvent("interpretation_started", params);
}

export async function trackInterpretationSucceeded(params: {
  method: string;
  source_screen: "dream_mood" | "dream_interpret_method" | "dream_summary";
}): Promise<void> {
  await safeLogEvent("interpretation_succeeded", params);
}

export async function trackInterpretationFailed(params: {
  method: string;
  source_screen: "dream_mood" | "dream_interpret_method" | "dream_summary";
  error_code: string;
}): Promise<void> {
  await safeLogEvent("interpretation_failed", params);
}

export async function trackNotificationOptInChanged(params: {
  enabled: boolean;
  hour: number;
  minute: number;
}): Promise<void> {
  await safeLogEvent("notification_opt_in_changed", params);
}

export async function trackTrackingPermissionResolved(params: {
  status: string;
}): Promise<void> {
  await safeLogEvent("tracking_permission_resolved", params);
}
