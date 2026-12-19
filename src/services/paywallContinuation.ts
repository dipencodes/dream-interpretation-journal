import AsyncStorage from "@react-native-async-storage/async-storage";

// A screen that sends the user to the paywall stores a token; the paywall marks it once the
// user subscribes (or restores), so the originating screen can resume the interpretation
// the user originally asked for.
const PAYWALL_CONTINUATION_PREFIX = "paywall_continuation_unlocked:";

export function createPaywallContinuationToken(): string {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `${Date.now()}_${randomPart}`;
}

function getContinuationStorageKey(token: string): string {
  return `${PAYWALL_CONTINUATION_PREFIX}${token}`;
}

export async function markPaywallContinuationUnlocked(token: string): Promise<void> {
  if (!token) return;
  await AsyncStorage.setItem(getContinuationStorageKey(token), "unlocked");
}

export async function consumePaywallContinuationUnlocked(token: string): Promise<boolean> {
  if (!token) return false;
  const storageKey = getContinuationStorageKey(token);
  const value = await AsyncStorage.getItem(storageKey);
  if (value !== "unlocked") {
    return false;
  }
  await AsyncStorage.removeItem(storageKey);
  return true;
}
