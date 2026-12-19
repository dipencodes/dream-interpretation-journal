import { NativeModules, Platform } from "react-native";
import { AppEventsLogger, Settings } from "react-native-fbsdk-next";
import {
  getTrackingStatus,
  requestTrackingPermission,
} from "react-native-tracking-transparency";
import {
  logMetaFunnelEvent,
  requestTrackingPermissionAndSyncMeta,
} from "../src/services/metaAttribution";

// Simulate iOS with the Meta native modules linked. (Mocking the whole "react-native"
// module with requireActual crashes on the DevMenu TurboModule in this RN version.)
Object.defineProperty(Platform, "OS", { get: () => "ios" });
Object.assign(NativeModules, {
  FBAccessToken: {},
  FBAppEventsLogger: {},
  FBSettings: {},
});

const mockGetTrackingStatus = getTrackingStatus as jest.Mock;
const mockRequestTrackingPermission = requestTrackingPermission as jest.Mock;

describe("meta attribution", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("logs paywall_viewed as ViewedContent with sanitized params", async () => {
    await logMetaFunnelEvent("paywall_viewed", {
      source: "first_reading",
      ignored_boolean: true,
    });

    expect(AppEventsLogger.logEvent).toHaveBeenLastCalledWith(
      AppEventsLogger.AppEvents.ViewedContent,
      {
        content_type: "paywall",
        source: "first_reading",
      }
    );
  });

  it("shows the iOS tracking prompt when undecided and enables advertiser tracking if allowed", async () => {
    mockGetTrackingStatus.mockResolvedValue("not-determined");
    mockRequestTrackingPermission.mockResolvedValue("authorized");

    const result = await requestTrackingPermissionAndSyncMeta();

    expect(result).toEqual({ status: "authorized", prompted: true });
    expect(mockRequestTrackingPermission).toHaveBeenCalledTimes(1);
    expect(Settings.setAdvertiserTrackingEnabled).toHaveBeenLastCalledWith(true);
    expect(Settings.setAdvertiserIDCollectionEnabled).toHaveBeenLastCalledWith(true);
  });

  it("does not prompt again once the user has answered", async () => {
    mockGetTrackingStatus.mockResolvedValue("denied");

    const result = await requestTrackingPermissionAndSyncMeta();

    expect(result).toEqual({ status: "denied", prompted: false });
    expect(mockRequestTrackingPermission).not.toHaveBeenCalled();
    expect(Settings.setAdvertiserTrackingEnabled).toHaveBeenLastCalledWith(false);
  });
});
