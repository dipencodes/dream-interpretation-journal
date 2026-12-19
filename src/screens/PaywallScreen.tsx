import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, Text, View } from "react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import RevenueCatUI from "react-native-purchases-ui";
import type {
  CustomerInfo,
  PurchasesOffering,
  PurchasesPackage,
  PurchasesStoreTransaction,
} from "react-native-purchases";
import type { RootStackParamList } from "../navigation/types";
import { t } from "../i18n";
import { ensureAnonymousAuth } from "../services/auth";
import {
  getIsPremium,
  getPaywallOffering,
  getPlanIntervalFromPackage,
  isPremiumActive,
  isPremiumTrial,
  syncRevenueCatUser,
} from "../services/revenuecat";
import { getFreeCreditStatus } from "../services/paywallGate";
import {
  type PaywallSource,
  trackPaywallCheckoutStarted,
  trackPaywallClosed,
  trackPaywallViewed,
  trackPurchase,
} from "../services/tracking";
import { markPaywallContinuationUnlocked } from "../services/paywallContinuation";

type Props = NativeStackScreenProps<RootStackParamList, "Paywall">;

type LoadState = "loading" | "ready" | "error";

function findPackageForProduct(
  offering: PurchasesOffering | null,
  productIdentifier: string
): PurchasesPackage | null {
  if (!offering) return null;
  // Google Play product ids may carry a ":basePlanId" suffix on one side only.
  const baseId = productIdentifier.split(":")[0];
  return (
    offering.availablePackages.find(
      (pkg) =>
        pkg.product.identifier === productIdentifier ||
        pkg.product.identifier.split(":")[0] === baseId
    ) ?? null
  );
}

function formatDate(unixMs: number): string {
  try {
    return new Date(unixMs).toLocaleDateString(undefined, {
      weekday: "long",
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

export function PaywallScreen({ navigation, route }: Props) {
  const source: PaywallSource = route.params?.source ?? "direct";
  const continuationToken = route.params?.continuationToken;

  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [offering, setOffering] = useState<PurchasesOffering | null>(null);
  const packageBeingPurchasedRef = useRef<PurchasesPackage | null>(null);
  const didCloseRef = useRef(false);
  const didUnlockRef = useRef(false);
  const didTrackPurchaseRef = useRef(false);

  // Idempotent: the paywall can report dismiss and purchase in either order.
  const close = useCallback(() => {
    if (didCloseRef.current) return;
    didCloseRef.current = true;
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }
    navigation.reset({ index: 0, routes: [{ name: "Home" }] });
  }, [navigation]);

  const load = useCallback(async () => {
    setLoadState("loading");
    try {
      const { uid } = await ensureAnonymousAuth();
      await syncRevenueCatUser(uid);

      if (await getIsPremium()) {
        didUnlockRef.current = true;
        if (continuationToken) {
          await markPaywallContinuationUnlocked(continuationToken);
        }
        close();
        return;
      }

      const nextOffering = await getPaywallOffering();
      if (!nextOffering) {
        throw new Error("offering_unavailable");
      }

      setOffering(nextOffering);
      setLoadState("ready");
      await trackPaywallViewed({ source });
    } catch {
      setLoadState("error");
    }
  }, [close, continuationToken, source]);

  useEffect(() => {
    load();
  }, [load]);

  const finishUnlocked = useCallback(
    async (message: string) => {
      if (continuationToken) {
        await markPaywallContinuationUnlocked(continuationToken);
      }
      Alert.alert(
        t.paywall.successTitle,
        message,
        [{ text: t.paywall.successOkCta, onPress: close }],
        { cancelable: false }
      );
    },
    [close, continuationToken]
  );

  const onPurchaseStarted = useCallback(
    ({ packageBeingPurchased }: { packageBeingPurchased: PurchasesPackage }) => {
      packageBeingPurchasedRef.current = packageBeingPurchased;
      trackPaywallCheckoutStarted({
        source,
        plan: getPlanIntervalFromPackage(packageBeingPurchased),
        product_id: packageBeingPurchased.product.identifier,
      });
    },
    [source]
  );

  const onPurchaseCompleted = useCallback(
    async ({
      customerInfo,
      storeTransaction,
    }: {
      customerInfo: CustomerInfo;
      storeTransaction: PurchasesStoreTransaction;
    }) => {
      if (didTrackPurchaseRef.current) return;
      didTrackPurchaseRef.current = true;
      didUnlockRef.current = true;

      const purchasedPackage =
        packageBeingPurchasedRef.current ??
        findPackageForProduct(offering, storeTransaction.productIdentifier);

      await trackPurchase({
        value: purchasedPackage?.product.price ?? 0,
        currency: purchasedPackage?.product.currencyCode ?? "",
        plan: getPlanIntervalFromPackage(purchasedPackage),
        product_id: storeTransaction.productIdentifier,
        transaction_id: storeTransaction.transactionIdentifier,
        is_trial: isPremiumTrial(customerInfo),
        source,
      });

      await finishUnlocked(
        isPremiumActive(customerInfo)
          ? t.paywall.successMessage
          : t.paywall.purchaseNotActiveMessage
      );
    },
    [finishUnlocked, offering, source]
  );

  const onRestoreCompleted = useCallback(
    async ({ customerInfo }: { customerInfo: CustomerInfo }) => {
      if (didUnlockRef.current) return;

      if (!isPremiumActive(customerInfo)) {
        await trackPaywallClosed({ source, result: "restore_no_subscription" });
        Alert.alert(t.paywall.errorTitle, t.paywall.restoreNoActiveSubMessage);
        return;
      }

      didUnlockRef.current = true;
      await trackPaywallClosed({ source, result: "restored" });
      await finishUnlocked(t.paywall.restoreSuccessMessage);
    },
    [finishUnlocked, source]
  );

  const onDismiss = useCallback(async () => {
    if (didUnlockRef.current || didCloseRef.current) {
      close();
      return;
    }
    close();
    await trackPaywallClosed({ source, result: "dismissed" });

    if (source !== "gate") return;

    // The user hit the free limit and declined: tell them when the next free reading unlocks.
    try {
      const { uid } = await ensureAnonymousAuth();
      const status = await getFreeCreditStatus(uid);
      if (status.isPremium || status.totalFreeCreditsAvailable > 0) return;
      Alert.alert(
        t.paywall.nextFreeTitle,
        t.paywall.nextFreeMessage.replace("{date}", formatDate(status.weeklyFreeResetsAt))
      );
    } catch {
      // Informational only.
    }
  }, [close, source]);

  if (loadState === "ready" && offering) {
    return (
      <View className="flex-1 bg-bg-base">
        <RevenueCatUI.Paywall
          style={{ flex: 1 }}
          options={{ offering, displayCloseButton: true }}
          onPurchaseStarted={onPurchaseStarted}
          onPurchaseCompleted={onPurchaseCompleted}
          onRestoreCompleted={onRestoreCompleted}
          onDismiss={onDismiss}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 items-center justify-center bg-bg-base px-6">
      {loadState === "loading" ? (
        <ActivityIndicator />
      ) : (
        <View className="w-full rounded-2xl border border-border-subtle bg-bg-surface px-4 py-4">
          <Text className="text-text-secondary text-sm leading-6">{t.paywall.loadError}</Text>
          <View className="mt-3 flex-row items-center">
            <Pressable onPress={load} className="active:opacity-90">
              <Text className="text-brand-copper text-sm font-semibold">{t.paywall.retryCta}</Text>
            </Pressable>
            <Pressable onPress={close} className="ml-6 active:opacity-90">
              <Text className="text-text-secondary text-sm font-semibold">
                {t.paywall.closeCta}
              </Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}
