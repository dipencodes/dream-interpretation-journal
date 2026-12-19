import {
  canRunAiInterpretation,
  consumeGateUse,
  getFreeCreditStatus,
} from "../src/services/paywallGate";
import { getIsPremium, syncRevenueCatUser } from "../src/services/revenuecat";
import { getOrCreateUserGate, setUserGateState } from "../src/services/userGate";
import { ensureAnonymousAuth } from "../src/services/auth";

jest.mock("../src/services/auth", () => ({
  ensureAnonymousAuth: jest.fn(),
}));

jest.mock("../src/services/revenuecat", () => ({
  getIsPremium: jest.fn(),
  syncRevenueCatUser: jest.fn(),
}));

jest.mock("../src/services/userGate", () => ({
  getOrCreateUserGate: jest.fn(),
  setUserGateState: jest.fn(),
}));

const mockEnsureAnonymousAuth = ensureAnonymousAuth as jest.MockedFunction<
  typeof ensureAnonymousAuth
>;
const mockGetIsPremium = getIsPremium as jest.MockedFunction<typeof getIsPremium>;
const mockSyncRevenueCatUser = syncRevenueCatUser as jest.MockedFunction<typeof syncRevenueCatUser>;
const mockGetOrCreateUserGate = getOrCreateUserGate as jest.MockedFunction<
  typeof getOrCreateUserGate
>;
const mockSetUserGateState = setUserGateState as jest.MockedFunction<typeof setUserGateState>;

const NOW = Date.UTC(2026, 3, 12, 12, 0, 0);
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ONE_WEEK_MS = 7 * ONE_DAY_MS;

function gate(overrides: Partial<{
  onboardingFreeUsed: boolean;
  weeklyUsesCount: number;
  weeklyWindowStartedAt: number | null;
}> = {}) {
  return {
    uid: "u1",
    onboardingFreeUsed: false,
    weeklyUsesCount: 0,
    weeklyWindowStartedAt: NOW,
    ...overrides,
  };
}

describe("paywall gate", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Date, "now").mockReturnValue(NOW);
    mockEnsureAnonymousAuth.mockResolvedValue({ uid: "u1" });
    mockSyncRevenueCatUser.mockResolvedValue();
    mockGetIsPremium.mockResolvedValue(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("getFreeCreditStatus", () => {
    it("returns onboarding + weekly as free credits for a new user", async () => {
      mockGetOrCreateUserGate.mockResolvedValue(gate());

      const result = await getFreeCreditStatus("u1");

      expect(result).toEqual({
        isPremium: false,
        totalFreeCreditsAvailable: 2,
        weeklyFreeResetsAt: NOW + ONE_WEEK_MS,
      });
      expect(mockSetUserGateState).not.toHaveBeenCalled();
    });

    it("ignores legacy rewarded-ad credits stored on old user documents", async () => {
      mockGetOrCreateUserGate.mockResolvedValue({
        ...gate({ onboardingFreeUsed: true, weeklyUsesCount: 1 }),
        rewardedCredits: 3,
      } as any);

      const result = await getFreeCreditStatus("u1");

      expect(result.totalFreeCreditsAvailable).toBe(0);
    });

    it("resets an expired weekly window before calculating totals", async () => {
      mockGetOrCreateUserGate.mockResolvedValue(
        gate({
          onboardingFreeUsed: true,
          weeklyUsesCount: 1,
          weeklyWindowStartedAt: NOW - 8 * ONE_DAY_MS,
        })
      );

      const result = await getFreeCreditStatus("u1");

      expect(result.totalFreeCreditsAvailable).toBe(1);
      expect(result.weeklyFreeResetsAt).toBe(NOW + ONE_WEEK_MS);
      expect(mockSetUserGateState).toHaveBeenCalledWith("u1", {
        onboardingFreeUsed: true,
        weeklyUsesCount: 0,
        weeklyWindowStartedAt: NOW,
      });
    });

    it("reports premium users", async () => {
      mockGetIsPremium.mockResolvedValue(true);
      mockGetOrCreateUserGate.mockResolvedValue(gate());

      const result = await getFreeCreditStatus("u1");

      expect(result.isPremium).toBe(true);
    });
  });

  describe("canRunAiInterpretation", () => {
    it("allows premium users without touching the free gate", async () => {
      mockGetIsPremium.mockResolvedValue(true);

      await expect(canRunAiInterpretation()).resolves.toEqual({
        allowed: true,
        reason: "premium",
        uid: "u1",
      });
      expect(mockGetOrCreateUserGate).not.toHaveBeenCalled();
    });

    it("uses the onboarding credit first, then the weekly one", async () => {
      mockGetOrCreateUserGate.mockResolvedValueOnce(gate());
      await expect(canRunAiInterpretation()).resolves.toMatchObject({
        allowed: true,
        freeAccessType: "onboarding",
      });

      mockGetOrCreateUserGate.mockResolvedValueOnce(gate({ onboardingFreeUsed: true }));
      await expect(canRunAiInterpretation()).resolves.toMatchObject({
        allowed: true,
        freeAccessType: "weekly",
      });
    });

    it("blocks once both free credits are used, even with legacy rewarded credits", async () => {
      mockGetOrCreateUserGate.mockResolvedValue({
        ...gate({ onboardingFreeUsed: true, weeklyUsesCount: 1 }),
        rewardedCredits: 2,
      } as any);

      await expect(canRunAiInterpretation()).resolves.toEqual({
        allowed: false,
        reason: "blocked",
        uid: "u1",
      });
    });
  });

  describe("consumeGateUse", () => {
    it("reports onboarding_free when the first free reading is used", async () => {
      mockGetOrCreateUserGate.mockResolvedValue(gate());

      const result = await consumeGateUse({
        allowed: true,
        reason: "free",
        freeAccessType: "onboarding",
        uid: "u1",
      });

      expect(result).toEqual({ kind: "onboarding_free" });
      expect(mockSetUserGateState).toHaveBeenCalledWith("u1", {
        onboardingFreeUsed: true,
        weeklyUsesCount: 0,
        weeklyWindowStartedAt: NOW,
      });
    });

    it("reports premium for subscribers", async () => {
      mockGetIsPremium.mockResolvedValue(true);

      const result = await consumeGateUse({ allowed: true, reason: "premium", uid: "u1" });

      expect(result).toEqual({ kind: "premium" });
      expect(mockSetUserGateState).not.toHaveBeenCalled();
    });
  });
});
