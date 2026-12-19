const mockFirebaseSetUserId = jest.fn(async () => {});
const mockFirebaseLogEvent = jest.fn(async (..._args: unknown[]) => {});
const mockMetaLogEvent = jest.fn(async (..._args: unknown[]) => {});
const mockMetaSetUserId = jest.fn(async () => {});

jest.mock("@react-native-firebase/analytics", () =>
  jest.fn(() => ({
    setUserId: mockFirebaseSetUserId,
    logEvent: mockFirebaseLogEvent,
  }))
);

// Wrap in functions: the factory runs before the mock consts above are initialized.
jest.mock("../src/services/metaAttribution", () => ({
  logMetaFunnelEvent: (...args: unknown[]) => mockMetaLogEvent(...args),
  setMetaUserId: () => mockMetaSetUserId(),
}));

import {
  trackInterpretationStarted,
  trackPaywallCheckoutStarted,
  trackPaywallViewed,
  trackPurchase,
} from "../src/services/tracking";

describe("tracking provider routing", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("logs one GA4 purchase event with value and currency, to Firebase only", async () => {
    const params = {
      value: 29.99,
      currency: "USD",
      plan: "yearly" as const,
      product_id: "dream_pro_yearly",
      transaction_id: "GPA.1234",
      is_trial: true,
      source: "first_reading" as const,
    };

    await trackPurchase(params);

    expect(mockFirebaseLogEvent).toHaveBeenCalledTimes(1);
    expect(mockFirebaseLogEvent).toHaveBeenCalledWith("purchase", params);
    // Purchases reach Meta through RevenueCat's server-side integration.
    expect(mockMetaLogEvent).not.toHaveBeenCalled();
  });

  it("forwards paywall funnel events to Meta and keeps other events Firebase-only", async () => {
    await trackPaywallViewed({ source: "gate" });
    expect(mockMetaLogEvent).toHaveBeenCalledWith("paywall_viewed", { source: "gate" });

    await trackPaywallCheckoutStarted({
      source: "gate",
      plan: "weekly",
      product_id: "dream_pro_weekly",
    });
    expect(mockMetaLogEvent).toHaveBeenCalledWith("paywall_checkout_started", {
      source: "gate",
      plan: "weekly",
      product_id: "dream_pro_weekly",
    });

    await trackInterpretationStarted({
      method: "hindu",
      source_screen: "dream_summary",
    });

    expect(mockFirebaseLogEvent).toHaveBeenCalledWith("interpretation_started", {
      method: "hindu",
      source_screen: "dream_summary",
    });
    expect(mockMetaLogEvent).toHaveBeenCalledTimes(2);
  });
});
