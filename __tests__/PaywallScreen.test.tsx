import React from "react";
import { Alert } from "react-native";
import ReactTestRenderer, { act } from "react-test-renderer";
import RevenueCatUI from "react-native-purchases-ui";
import { PaywallScreen } from "../src/screens/PaywallScreen";
import { ensureAnonymousAuth } from "../src/services/auth";
import { getFreeCreditStatus } from "../src/services/paywallGate";
import { getIsPremium, getPaywallOffering } from "../src/services/revenuecat";
import { markPaywallContinuationUnlocked } from "../src/services/paywallContinuation";
import {
  trackPaywallCheckoutStarted,
  trackPaywallClosed,
  trackPaywallViewed,
  trackPurchase,
} from "../src/services/tracking";

jest.mock("../src/services/auth", () => ({
  ensureAnonymousAuth: jest.fn(),
}));

jest.mock("../src/services/paywallGate", () => ({
  getFreeCreditStatus: jest.fn(),
}));

jest.mock("../src/services/revenuecat", () => {
  const actual = jest.requireActual("../src/services/revenuecat");
  return {
    ...actual,
    getIsPremium: jest.fn(),
    getPaywallOffering: jest.fn(),
    syncRevenueCatUser: jest.fn(async () => {}),
  };
});

jest.mock("../src/services/paywallContinuation", () => ({
  markPaywallContinuationUnlocked: jest.fn(async () => {}),
}));

jest.mock("../src/services/tracking", () => ({
  trackPaywallCheckoutStarted: jest.fn(async () => {}),
  trackPaywallClosed: jest.fn(async () => {}),
  trackPaywallViewed: jest.fn(async () => {}),
  trackPurchase: jest.fn(async () => {}),
}));

const ENTITLEMENT_ID = "Dream Interpretation Journal Pro";

const YEARLY_PACKAGE = {
  identifier: "$rc_annual",
  packageType: "ANNUAL",
  product: { identifier: "dream_pro_yearly:yearly-base", price: 29.99, currencyCode: "USD" },
};
const WEEKLY_PACKAGE = {
  identifier: "$rc_weekly",
  packageType: "WEEKLY",
  product: { identifier: "dream_pro_weekly", price: 4.99, currencyCode: "USD" },
};
const OFFERING = {
  identifier: "default",
  availablePackages: [YEARLY_PACKAGE, WEEKLY_PACKAGE],
};

function customerInfo(entitlement: { periodType: string } | null) {
  return {
    entitlements: {
      active: entitlement ? { [ENTITLEMENT_ID]: entitlement } : {},
      all: {},
    },
  };
}

const mockEnsureAnonymousAuth = ensureAnonymousAuth as jest.MockedFunction<
  typeof ensureAnonymousAuth
>;
const mockGetIsPremium = getIsPremium as jest.MockedFunction<typeof getIsPremium>;
const mockGetPaywallOffering = getPaywallOffering as jest.MockedFunction<
  typeof getPaywallOffering
>;
const mockGetFreeCreditStatus = getFreeCreditStatus as jest.MockedFunction<
  typeof getFreeCreditStatus
>;
const mockPaywall = RevenueCatUI.Paywall as unknown as jest.Mock;

function lastPaywallProps() {
  const calls = mockPaywall.mock.calls;
  if (calls.length === 0) throw new Error("Paywall was not rendered");
  return calls[calls.length - 1][0];
}

function createNavigation() {
  return {
    navigate: jest.fn(),
    goBack: jest.fn(),
    canGoBack: jest.fn(() => true),
    reset: jest.fn(),
  };
}

async function renderPaywall(params: Record<string, unknown>) {
  const navigation = createNavigation();
  const route = { key: "paywall", name: "Paywall", params };
  let renderer: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = ReactTestRenderer.create(
      <PaywallScreen navigation={navigation as any} route={route as any} />
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { navigation, renderer: renderer! };
}

describe("PaywallScreen", () => {
  let alertSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    mockEnsureAnonymousAuth.mockResolvedValue({ uid: "u1" });
    mockGetIsPremium.mockResolvedValue(false);
    mockGetPaywallOffering.mockResolvedValue(OFFERING as any);
    mockGetFreeCreditStatus.mockResolvedValue({
      isPremium: false,
      totalFreeCreditsAvailable: 0,
      weeklyFreeResetsAt: Date.UTC(2026, 11, 24, 12, 0, 0),
    });
  });

  afterEach(() => {
    alertSpy.mockRestore();
  });

  it("opens the RevenueCat paywall directly (no ad option) and tracks the view with its source", async () => {
    await renderPaywall({ source: "gate" });

    expect(lastPaywallProps().options).toEqual({ offering: OFFERING, displayCloseButton: true });
    expect(trackPaywallViewed).toHaveBeenCalledWith({ source: "gate" });
  });

  it("tracks checkout and a single purchase event with price, currency and trial flag", async () => {
    const { navigation } = await renderPaywall({
      source: "first_reading",
      continuationToken: "tok-1",
    });
    const props = lastPaywallProps();

    await act(async () => {
      props.onPurchaseStarted({ packageBeingPurchased: YEARLY_PACKAGE });
    });
    expect(trackPaywallCheckoutStarted).toHaveBeenCalledWith({
      source: "first_reading",
      plan: "yearly",
      product_id: "dream_pro_yearly:yearly-base",
    });

    await act(async () => {
      await props.onPurchaseCompleted({
        customerInfo: customerInfo({ periodType: "TRIAL" }),
        storeTransaction: {
          transactionIdentifier: "GPA.1234",
          productIdentifier: "dream_pro_yearly",
          purchaseDate: "2026-12-17T10:00:00Z",
        },
      });
    });

    expect(trackPurchase).toHaveBeenCalledTimes(1);
    expect(trackPurchase).toHaveBeenCalledWith({
      value: 29.99,
      currency: "USD",
      plan: "yearly",
      product_id: "dream_pro_yearly",
      transaction_id: "GPA.1234",
      is_trial: true,
      source: "first_reading",
    });
    expect(markPaywallContinuationUnlocked).toHaveBeenCalledWith("tok-1");

    // Success alert closes the paywall exactly once, even if the paywall also reports dismiss.
    const okButton = alertSpy.mock.calls[0][2][0];
    await act(async () => {
      okButton.onPress();
      await lastPaywallProps().onDismiss();
    });
    expect(navigation.goBack).toHaveBeenCalledTimes(1);
    expect(trackPaywallClosed).not.toHaveBeenCalled();
  });

  it("still tracks the purchase when the paywall reports dismiss before purchase completion", async () => {
    await renderPaywall({ source: "locked_reflection" });
    const props = lastPaywallProps();

    await act(async () => {
      props.onPurchaseStarted({ packageBeingPurchased: WEEKLY_PACKAGE });
    });
    await act(async () => {
      await props.onDismiss();
    });
    await act(async () => {
      await props.onPurchaseCompleted({
        customerInfo: customerInfo({ periodType: "NORMAL" }),
        storeTransaction: {
          transactionIdentifier: "2000000123",
          productIdentifier: "dream_pro_weekly",
          purchaseDate: "2026-12-17T10:00:00Z",
        },
      });
    });

    expect(trackPurchase).toHaveBeenCalledWith(
      expect.objectContaining({ value: 4.99, plan: "weekly", is_trial: false })
    );
  });

  it("finds the purchased package by product id when purchase-start was not reported", async () => {
    await renderPaywall({ source: "direct" });

    await act(async () => {
      await lastPaywallProps().onPurchaseCompleted({
        customerInfo: customerInfo({ periodType: "NORMAL" }),
        storeTransaction: {
          transactionIdentifier: "t-2",
          productIdentifier: "dream_pro_yearly",
          purchaseDate: "2026-12-17T10:00:00Z",
        },
      });
    });

    expect(trackPurchase).toHaveBeenCalledWith(
      expect.objectContaining({ value: 29.99, currency: "USD", plan: "yearly" })
    );
  });

  it("on dismiss from the free-limit gate, closes and says when the next free reading unlocks", async () => {
    const { navigation } = await renderPaywall({ source: "gate" });

    await act(async () => {
      await lastPaywallProps().onDismiss();
    });

    expect(navigation.goBack).toHaveBeenCalledTimes(1);
    expect(trackPaywallClosed).toHaveBeenCalledWith({ source: "gate", result: "dismissed" });
    expect(trackPurchase).not.toHaveBeenCalled();
    expect(alertSpy).toHaveBeenCalledWith(
      "Weekly free interpretation used",
      expect.stringContaining("Your next free interpretation unlocks on")
    );
  });

  it("closes straight away for users who are already premium", async () => {
    mockGetIsPremium.mockResolvedValue(true);

    const { navigation } = await renderPaywall({ source: "gate", continuationToken: "tok-3" });

    expect(navigation.goBack).toHaveBeenCalledTimes(1);
    expect(markPaywallContinuationUnlocked).toHaveBeenCalledWith("tok-3");
    expect(mockPaywall).not.toHaveBeenCalled();
    expect(trackPaywallViewed).not.toHaveBeenCalled();
  });
});
