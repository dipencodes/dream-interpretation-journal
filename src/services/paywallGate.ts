import { ensureAnonymousAuth } from "./auth";
import { getIsPremium, syncRevenueCatUser } from "./revenuecat";
import { getOrCreateUserGate, setUserGateState, type UserGate } from "./userGate";

type GateBlockedReason = "blocked";
type FreeAccessType = "onboarding" | "weekly";

const WEEKLY_FREE_LIMIT = 1;
const WEEKLY_FREE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type GateCheckResult =
  | { allowed: true; reason: "premium"; uid: string }
  | { allowed: true; reason: "free"; freeAccessType: FreeAccessType; uid: string }
  | { allowed: false; reason: GateBlockedReason; uid: string };

export type GateAllowedResult = Extract<GateCheckResult, { allowed: true }>;

export type GateUseConsumptionResult =
  | { kind: "premium" }
  | { kind: "onboarding_free" }
  | { kind: "weekly_free" }
  | { kind: "none" };

export type FreeCreditStatus = {
  isPremium: boolean;
  totalFreeCreditsAvailable: number;
  /** When the next weekly free interpretation becomes available (unix ms). */
  weeklyFreeResetsAt: number;
};

async function isPremiumForUid(uid: string): Promise<boolean> {
  await syncRevenueCatUser(uid);
  return getIsPremium();
}

type EffectiveGateState = {
  onboardingFreeUsed: boolean;
  weeklyUsesCount: number;
  weeklyWindowStartedAt: number;
  changed: boolean;
};

function getEffectiveGateState(gate: UserGate, nowMs: number): EffectiveGateState {
  const hasValidWeeklyWindowStart =
    typeof gate.weeklyWindowStartedAt === "number" &&
    Number.isFinite(gate.weeklyWindowStartedAt) &&
    gate.weeklyWindowStartedAt > 0;

  let weeklyWindowStartedAt: number = hasValidWeeklyWindowStart
    ? (gate.weeklyWindowStartedAt as number)
    : nowMs;
  let weeklyUsesCount = gate.weeklyUsesCount;
  let changed = !hasValidWeeklyWindowStart;

  const weeklyElapsedMs = nowMs - weeklyWindowStartedAt;
  const shouldResetWeeklyWindow = weeklyElapsedMs >= WEEKLY_FREE_WINDOW_MS || weeklyElapsedMs < 0;
  if (shouldResetWeeklyWindow) {
    weeklyWindowStartedAt = nowMs;
    weeklyUsesCount = 0;
    changed = true;
  }

  return {
    onboardingFreeUsed: gate.onboardingFreeUsed,
    weeklyUsesCount,
    weeklyWindowStartedAt,
    changed,
  };
}

async function persistEffectiveGateStateIfNeeded(
  uid: string,
  effectiveGate: EffectiveGateState
): Promise<void> {
  if (!effectiveGate.changed) return;

  await setUserGateState(uid, {
    onboardingFreeUsed: effectiveGate.onboardingFreeUsed,
    weeklyUsesCount: effectiveGate.weeklyUsesCount,
    weeklyWindowStartedAt: effectiveGate.weeklyWindowStartedAt,
  });
}

async function loadEffectiveGate(uid: string): Promise<EffectiveGateState> {
  const gate = await getOrCreateUserGate(uid);
  const effectiveGate = getEffectiveGateState(gate, Date.now());
  await persistEffectiveGateStateIfNeeded(uid, effectiveGate);
  return effectiveGate;
}

export async function canRunAiInterpretation(): Promise<GateCheckResult> {
  const { uid } = await ensureAnonymousAuth();

  try {
    const isPremium = await isPremiumForUid(uid);
    if (isPremium) {
      return { allowed: true, reason: "premium", uid };
    }
  } catch {
    // Continue with local gate checks if RevenueCat is unavailable.
  }

  const effectiveGate = await loadEffectiveGate(uid);

  if (!effectiveGate.onboardingFreeUsed) {
    return { allowed: true, reason: "free", freeAccessType: "onboarding", uid };
  }

  if (effectiveGate.weeklyUsesCount < WEEKLY_FREE_LIMIT) {
    return { allowed: true, reason: "free", freeAccessType: "weekly", uid };
  }

  return { allowed: false, reason: "blocked", uid };
}

export async function consumeGateUse(gate: GateAllowedResult): Promise<GateUseConsumptionResult> {
  const { uid } = gate;

  try {
    const isPremium = await isPremiumForUid(uid);
    if (isPremium) {
      return { kind: "premium" };
    }
  } catch {
    // Fall through to local gate update.
  }

  const effectiveGate = await loadEffectiveGate(uid);

  if (gate.reason === "free" && gate.freeAccessType === "onboarding") {
    if (!effectiveGate.onboardingFreeUsed) {
      await setUserGateState(uid, {
        onboardingFreeUsed: true,
        weeklyUsesCount: effectiveGate.weeklyUsesCount,
        weeklyWindowStartedAt: effectiveGate.weeklyWindowStartedAt,
      });
      return { kind: "onboarding_free" };
    }
    return { kind: "none" };
  }

  if (gate.reason === "free" && gate.freeAccessType === "weekly") {
    if (effectiveGate.weeklyUsesCount < WEEKLY_FREE_LIMIT) {
      await setUserGateState(uid, {
        weeklyUsesCount: effectiveGate.weeklyUsesCount + 1,
        weeklyWindowStartedAt: effectiveGate.weeklyWindowStartedAt,
      });
      return { kind: "weekly_free" };
    }
    return { kind: "none" };
  }

  return { kind: "premium" };
}

export async function getFreeCreditStatus(uid: string): Promise<FreeCreditStatus> {
  let isPremium = false;

  try {
    isPremium = await isPremiumForUid(uid);
  } catch {
    // Continue with local gate state if RevenueCat is unavailable.
  }

  const effectiveGate = await loadEffectiveGate(uid);

  const onboardingAvailable = effectiveGate.onboardingFreeUsed ? 0 : 1;
  const weeklyAvailable = Math.max(0, WEEKLY_FREE_LIMIT - effectiveGate.weeklyUsesCount);

  return {
    isPremium,
    totalFreeCreditsAvailable: onboardingAvailable + weeklyAvailable,
    weeklyFreeResetsAt: effectiveGate.weeklyWindowStartedAt + WEEKLY_FREE_WINDOW_MS,
  };
}
