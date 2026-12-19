import { requestTrackingPermissionAndSyncMeta } from "./metaAttribution";
import { collectRevenueCatDeviceIdentifiers } from "./revenuecat";
import { trackTrackingPermissionResolved } from "./tracking";

let requestInFlight: Promise<void> | null = null;
let didRunThisLaunch = false;

/**
 * Asks for iOS App Tracking Transparency permission (only if not answered yet) and forwards
 * device identifiers to RevenueCat so ad networks can attribute installs and subscriptions.
 * Safe to call repeatedly: runs at most once per app launch and never throws.
 * No-op on Android.
 */
export async function requestAppTrackingPermission(): Promise<void> {
  if (didRunThisLaunch) return;
  if (requestInFlight) return requestInFlight;

  requestInFlight = (async () => {
    try {
      const result = await requestTrackingPermissionAndSyncMeta();
      didRunThisLaunch = true;
      if (!result) return;

      if (result.status === "authorized") {
        await collectRevenueCatDeviceIdentifiers().catch(() => {
          // Attribution must never block app behavior.
        });
      }

      if (result.prompted) {
        await trackTrackingPermissionResolved({ status: result.status });
      }
    } finally {
      requestInFlight = null;
    }
  })();

  return requestInFlight;
}
