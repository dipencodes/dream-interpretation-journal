import React, { useCallback, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { getApp } from "@react-native-firebase/app";
import { getFunctions, httpsCallable } from "@react-native-firebase/functions";
import type { RootStackParamList } from "../navigation/types";
import { t } from "../i18n";
import { ensureAnonymousAuth } from "../services/auth";
import {
  deleteDream,
  upsertDream,
  type DreamRecord,
  type MethodInterpretation,
} from "../services/dreamStorage";
import {
  deletePlaygroundDream,
  upsertPlaygroundDream,
} from "../services/playgroundStorage";
import type { InterpretMethodKey } from "../services/appPreferences";
import { canRunAiInterpretation, consumeGateUse } from "../services/paywallGate";
import { getIsPremiumForCurrentUser } from "../services/revenuecat";
import { MoodIcon } from "../components/MoodIcon";
import { getMoodOptionById, getMoodOptionByTitle } from "../constants/moods";
import {
  normalizeTrackingErrorCode,
  trackPaywallAutoResumeFailed,
  trackPaywallAutoResumeSucceeded,
  trackInterpretationFailed,
  trackInterpretationStarted,
  trackInterpretationSucceeded,
} from "../services/tracking";
import { maybePromptReviewAfterInterpretation } from "../services/reviewPrompt";
import {
  consumePaywallContinuationUnlocked,
  createPaywallContinuationToken,
} from "../services/paywallContinuation";

type Props = NativeStackScreenProps<RootStackParamList, "DreamSummary">;

const METHOD_LABELS: Record<InterpretMethodKey, string> = {
  hindu: "Hinduism",
  buddhist: "Buddhism",
  christian: "Christianity",
  islamic: "Islam",
  scientific: "Scientific",
};

// Lets the user read the quick meaning before the paywall opens after their first reading.
const FIRST_READING_PAYWALL_DELAY_MS = 1800;

const ALL_METHODS: InterpretMethodKey[] = [
  "hindu",
  "buddhist",
  "christian",
  "islamic",
  "scientific",
];

function setClipboardText(value: string): boolean {
  try {
    // Lazy-load to avoid crashing if native clipboard module is missing in current build.
    const clipboardModule = require("@react-native-clipboard/clipboard");
    const clipboardApi = clipboardModule?.default ?? clipboardModule;
    if (typeof clipboardApi?.setString !== "function") {
      return false;
    }

    clipboardApi.setString(value);
    return true;
  } catch {
    return false;
  }
}

function getExcerpt(text: string, max = 220) {
  if (text.length <= max) return text;
  return `${text.slice(0, max).trim()}...`;
}

function normalizeInterpretationText(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function splitIntoSentences(text: string) {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function buildQuickTake(text: string) {
  const normalized = normalizeInterpretationText(text);
  if (!normalized) return "";

  const sentences = splitIntoSentences(normalized);
  if (sentences.length === 0) return normalized;

  const quickSentences: string[] = [];
  let chars = 0;

  for (const sentence of sentences) {
    if (quickSentences.length >= 2) break;
    if (chars + sentence.length > 240 && quickSentences.length > 0) break;
    quickSentences.push(sentence);
    chars += sentence.length;
  }

  return quickSentences.join(" ");
}

function buildReadableParagraphs(text: string) {
  const normalized = normalizeInterpretationText(text);
  if (!normalized) return [];

  const sentences = splitIntoSentences(normalized);
  if (sentences.length <= 1) return [normalized];

  const paragraphs: string[] = [];
  for (let index = 0; index < sentences.length; index += 2) {
    paragraphs.push(sentences.slice(index, index + 2).join(" "));
  }
  return paragraphs;
}

function getNormalizedInterpretations(dream: DreamRecord) {
  const map: Partial<Record<InterpretMethodKey, MethodInterpretation>> = {
    ...(dream.interpretations ?? {}),
  };
  if (
    dream.sourceKey &&
    dream.sourceKey in METHOD_LABELS &&
    dream.interpretation &&
    !map[dream.sourceKey as InterpretMethodKey]
  ) {
    map[dream.sourceKey as InterpretMethodKey] = {
      summary: dream.interpretationSummary ?? null,
      interpretation: dream.interpretation,
      warning: dream.warning ?? null,
    };
  }
  return map;
}

export function DreamSummaryScreen({ route, navigation }: Props) {
  const context = route.params.context ?? "journal";
  const [dream, setDream] = useState<DreamRecord>(route.params.dream);
  const [dreamDraft, setDreamDraft] = useState(route.params.dream.dreamText);
  const [isEditingDream, setIsEditingDream] = useState(false);
  const [isSavingDream, setIsSavingDream] = useState(false);
  const [regeneratedMethods, setRegeneratedMethods] = useState<Set<InterpretMethodKey>>(
    new Set()
  );
  const [expandedDream, setExpandedDream] = useState(false);
  const [expandedInterpretation, setExpandedInterpretation] = useState(false);
  const [currentMethod, setCurrentMethod] = useState<InterpretMethodKey | null>(null);
  const [isInterpretingMethod, setIsInterpretingMethod] = useState<InterpretMethodKey | null>(null);
  const [pendingContinuationToken, setPendingContinuationToken] = useState<string | null>(null);
  const [pendingContinuationMethod, setPendingContinuationMethod] =
    useState<InterpretMethodKey | null>(null);
  // null while loading; the full reflection is locked only once we know the user is not premium.
  const [isPremium, setIsPremium] = useState<boolean | null>(null);
  const isReflectionLocked = isPremium === false;
  const firstReadingPaywallPendingRef = useRef(
    route.params.showPaywallAfterFirstReading === true
  );
  const firstReadingPaywallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearFirstReadingPaywallTimer = useCallback(() => {
    if (firstReadingPaywallTimerRef.current) {
      clearTimeout(firstReadingPaywallTimerRef.current);
      firstReadingPaywallTimerRef.current = null;
    }
  }, []);

  const scheduleFirstReadingPaywall = useCallback(() => {
    clearFirstReadingPaywallTimer();
    firstReadingPaywallPendingRef.current = true;
    firstReadingPaywallTimerRef.current = setTimeout(() => {
      firstReadingPaywallTimerRef.current = null;
      firstReadingPaywallPendingRef.current = false;
      navigation.navigate("Paywall", { source: "first_reading" });
    }, FIRST_READING_PAYWALL_DELAY_MS);
  }, [clearFirstReadingPaywallTimer, navigation]);

  const onUnlockFullReflection = () => {
    clearFirstReadingPaywallTimer();
    firstReadingPaywallPendingRef.current = false;
    navigation.navigate("Paywall", { source: "locked_reflection" });
  };
  const confirmUseWeeklyFreeInterpretation = () =>
    new Promise<boolean>((resolve) => {
      Alert.alert(t.paywall.weeklyFreeConfirmTitle, t.paywall.weeklyFreeConfirmMessage, [
        {
          text: t.paywall.weeklyFreeConfirmNoCta,
          style: "cancel",
          onPress: () => resolve(false),
        },
        {
          text: t.paywall.weeklyFreeConfirmYesCta,
          onPress: () => resolve(true),
        },
      ]);
    });

  const interpretationsMap = useMemo(() => getNormalizedInterpretations(dream), [dream]);

  const interpretedMethodsList = useMemo(
    () => ALL_METHODS.filter((method) => Boolean(interpretationsMap[method])),
    [interpretationsMap]
  );
  const hasAnyInterpretation = interpretedMethodsList.length > 0;

  const effectiveMethod = useMemo(() => {
    if (currentMethod && interpretationsMap[currentMethod]) return currentMethod;
    if (
      dream.sourceKey &&
      dream.sourceKey in METHOD_LABELS &&
      interpretationsMap[dream.sourceKey as InterpretMethodKey]
    ) {
      return dream.sourceKey as InterpretMethodKey;
    }
    return interpretedMethodsList[0] ?? null;
  }, [currentMethod, dream.sourceKey, interpretedMethodsList, interpretationsMap]);

  const currentInterpretation: MethodInterpretation | null = useMemo(() => {
    if (effectiveMethod && interpretationsMap[effectiveMethod]) {
      return interpretationsMap[effectiveMethod] ?? null;
    }
    return null;
  }, [effectiveMethod, interpretationsMap]);

  const normalizedInterpretationText = useMemo(
    () => normalizeInterpretationText(currentInterpretation?.interpretation ?? ""),
    [currentInterpretation]
  );

  const interpretationQuickTake = useMemo(() => {
    if (!currentInterpretation) return "";
    const summary = currentInterpretation.summary?.trim();
    if (summary) return summary;
    return buildQuickTake(currentInterpretation.interpretation);
  }, [currentInterpretation]);

  const interpretationParagraphs = useMemo(
    () => buildReadableParagraphs(currentInterpretation?.interpretation ?? ""),
    [currentInterpretation]
  );

  const interpretationPreview = useMemo(
    () => getExcerpt(normalizedInterpretationText),
    [normalizedInterpretationText]
  );
  const hasQuickTakeText = interpretationQuickTake.trim().length > 0;
  const hasDetailsText = normalizedInterpretationText.trim().length > 0;

  const interpretedMethods = useMemo(() => {
    const methods = new Set<InterpretMethodKey>();
    Object.keys(interpretationsMap).forEach((key) => {
      if (key in METHOD_LABELS) {
        methods.add(key as InterpretMethodKey);
      }
    });
    return methods;
  }, [interpretationsMap]);

  const remainingMethods = useMemo(
    () => ALL_METHODS.filter((method) => !interpretedMethods.has(method)),
    [interpretedMethods]
  );
  const selectedMood = useMemo(() => {
    const fromId = getMoodOptionById(dream.moodIcon);
    if (fromId) return fromId;
    return getMoodOptionByTitle(dream.moodLabel);
  }, [dream.moodIcon, dream.moodLabel]);

  const onBackPress = () => {
    if (navigation.canGoBack()) {
      navigation.goBack();
      return;
    }

    navigation.reset({
      index: 0,
      routes: [{ name: "Home" }],
    });
  };

  const onStartEditingDream = () => {
    setDreamDraft(dream.dreamText);
    setIsEditingDream(true);
  };

  const onDoneEditingDream = async () => {
    if (!isEditingDream || isSavingDream) return;
    const trimmed = dreamDraft.trim();
    if (!trimmed) {
      Alert.alert("Error", "Dream text cannot be empty.");
      return;
    }
    if (trimmed === dream.dreamText) {
      setIsEditingDream(false);
      return;
    }

    try {
      setIsSavingDream(true);
      const updatedDream: DreamRecord = {
        ...dream,
        dreamText: trimmed,
      };
      if (context === "playground") {
        await upsertPlaygroundDream(updatedDream);
      } else {
        await upsertDream(updatedDream);
      }
      setDream(updatedDream);
      setExpandedDream(false);
      setIsEditingDream(false);
      setRegeneratedMethods(new Set());
    } catch (error: any) {
      Alert.alert("Error", error?.message ?? "Could not save dream text.");
    } finally {
      setIsSavingDream(false);
    }
  };

  const onInterpretWithMethod = async (
    method: InterpretMethodKey,
    options?: { markRegenerated?: boolean; throwOnError?: boolean }
  ) => {
    if (isInterpretingMethod) return;
    let didStartInterpretation = false;
    try {
      const gate = await canRunAiInterpretation();
      if (!gate.allowed) {
        const continuationToken = createPaywallContinuationToken();
        setPendingContinuationToken(continuationToken);
        setPendingContinuationMethod(method);
        navigation.navigate("Paywall", {
          source: "gate",
          continuationToken,
        });
        return;
      }

      if (gate.reason === "free" && gate.freeAccessType === "weekly") {
        const shouldUseWeeklyFree = await confirmUseWeeklyFreeInterpretation();
        if (!shouldUseWeeklyFree) {
          return;
        }
      }

      setIsInterpretingMethod(method);
      await ensureAnonymousAuth();
      await trackInterpretationStarted({
        method,
        source_screen: "dream_summary",
      });
      didStartInterpretation = true;

      const functionsInstance = getFunctions(getApp());
      const callable = httpsCallable(functionsInstance, "interpretDream");
      const result = await callable({
        dreamText: dream.dreamText,
        dreamDate: dream.dreamDate,
        sourceKey: method,
        forceRefresh: options?.markRegenerated === true,
      });
      const data = result.data as {
        summary?: string | null;
        interpretation: string;
        warning: string | null;
      };

      const updatedDream: DreamRecord = {
        ...dream,
        sourceKey: method,
        interpretationSummary: data.summary ?? null,
        interpretation: data.interpretation,
        warning: data.warning ?? null,
        interpretations: {
          ...interpretationsMap,
          [method]: {
            summary: data.summary ?? null,
            interpretation: data.interpretation,
            warning: data.warning ?? null,
          },
        },
      };

      if (context === "playground") {
        await upsertPlaygroundDream(updatedDream);
      } else {
        await upsertDream(updatedDream);
      }
      await trackInterpretationSucceeded({
        method,
        source_screen: "dream_summary",
      });
      const consumption = await consumeGateUse(gate);
      setDream(updatedDream);
      setCurrentMethod(method);
      setExpandedInterpretation(false);
      if (options?.markRegenerated) {
        setRegeneratedMethods((prev) => {
          const next = new Set(prev);
          next.add(method);
          return next;
        });
      }
      if (consumption.kind === "onboarding_free") {
        scheduleFirstReadingPaywall();
      } else {
        await maybePromptReviewAfterInterpretation();
      }
    } catch (error: unknown) {
      if (didStartInterpretation) {
        await trackInterpretationFailed({
          method,
          source_screen: "dream_summary",
          error_code: normalizeTrackingErrorCode(error),
        });
      }
      const errorMessage =
        typeof error === "object" &&
        error !== null &&
        "message" in error &&
        typeof (error as { message?: unknown }).message === "string"
          ? (error as { message: string }).message
          : "Could not interpret with this method.";
      Alert.alert("Error", errorMessage);
      if (options?.throwOnError) {
        throw error;
      }
    } finally {
      setIsInterpretingMethod(null);
    }
  };

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      // Re-check on every focus so returning from a purchase unlocks the reflection.
      getIsPremiumForCurrentUser()
        .then((premium) => {
          if (!cancelled) setIsPremium(premium);
        })
        .catch(() => {
          if (!cancelled) setIsPremium(false);
        });
      return () => {
        cancelled = true;
      };
    }, [])
  );

  useFocusEffect(
    useCallback(() => {
      if (firstReadingPaywallPendingRef.current) {
        scheduleFirstReadingPaywall();
      }
      return clearFirstReadingPaywallTimer;
    }, [clearFirstReadingPaywallTimer, scheduleFirstReadingPaywall])
  );

  useFocusEffect(
    useCallback(() => {
      if (!route.params.promptReviewAfterSuccess) {
        return;
      }

      navigation.setParams({ promptReviewAfterSuccess: false });
      // Never stack the review prompt on top of the first-reading paywall.
      if (firstReadingPaywallPendingRef.current) {
        return;
      }
      maybePromptReviewAfterInterpretation().catch(() => {
        // Keep interpretation flow resilient if review prompt cannot be shown.
      });
    }, [navigation, route.params.promptReviewAfterSuccess])
  );

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;

      if (!pendingContinuationToken || !pendingContinuationMethod) {
        return () => {
          cancelled = true;
        };
      }

      (async () => {
        const shouldAutoResume = await consumePaywallContinuationUnlocked(
          pendingContinuationToken
        );
        const methodToResume = pendingContinuationMethod;
        setPendingContinuationToken(null);
        setPendingContinuationMethod(null);

        if (!shouldAutoResume || cancelled) {
          return;
        }

        try {
          await onInterpretWithMethod(methodToResume, { throwOnError: true });
          await trackPaywallAutoResumeSucceeded({
            source_screen: "dream_summary",
          });
        } catch (error) {
          await trackPaywallAutoResumeFailed({
            source_screen: "dream_summary",
            error_code: normalizeTrackingErrorCode(error),
          });
        }
      })();

      return () => {
        cancelled = true;
      };
    }, [pendingContinuationMethod, pendingContinuationToken])
  );

  const copyText = async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;

    try {
      const copied = setClipboardText(trimmed);
      if (!copied) {
        throw new Error("clipboard_unavailable");
      }
      Alert.alert("Success", t.dreamSummary.copySuccessMessage);
    } catch {
      Alert.alert("Error", t.dreamSummary.copyErrorMessage);
    }
  };

  const onDeleteDream = () => {
    const isPlayground = context === "playground";

    Alert.alert(
      isPlayground ? t.playground.deleteConfirmTitle : t.journal.deleteConfirmTitle,
      isPlayground ? t.playground.deleteConfirmMessage : t.journal.deleteConfirmMessage,
      [
        {
          text: isPlayground ? t.playground.deleteCancelAction : t.journal.deleteCancelAction,
          style: "cancel",
        },
        {
          text: isPlayground ? t.playground.deleteConfirmAction : t.journal.deleteConfirmAction,
          style: "destructive",
          onPress: async () => {
            try {
              if (isPlayground) {
                await deletePlaygroundDream(dream.id);
                navigation.replace("Playground");
                return;
              }

              await deleteDream(dream.id);
              if (navigation.canGoBack()) {
                navigation.goBack();
                return;
              }
              navigation.reset({
                index: 0,
                routes: [{ name: "Home" }],
              });
            } catch {
              Alert.alert("Error", isPlayground ? t.playground.deleteError : t.journal.deleteError);
            }
          },
        },
      ]
    );
  };

  return (
    <View className="flex-1 bg-bg-base">
      <View pointerEvents="none" className="absolute inset-0">
        <View
          style={{
            position: "absolute",
            top: -120,
            left: -90,
            width: 270,
            height: 270,
            borderRadius: 9999,
            backgroundColor: "#F28C28",
            opacity: 0.11,
          }}
        />
        <View
          style={{
            position: "absolute",
            top: 110,
            right: -110,
            width: 270,
            height: 270,
            borderRadius: 9999,
            backgroundColor: "#9CC7FF",
            opacity: 0.14,
          }}
        />
      </View>

      <ScrollView
        className="flex-1 px-6 pt-14"
        contentContainerStyle={{ paddingBottom: 26 }}
        showsVerticalScrollIndicator={false}
      >
        <View className="mb-4 flex-row items-center justify-between">
          <Pressable
            onPress={onBackPress}
            accessibilityRole="button"
            accessibilityLabel="Go back"
            className="h-11 w-11 items-center justify-center rounded-full border border-border-subtle bg-bg-surface active:opacity-90"
          >
            <Text className="text-text-primary text-2xl">‹</Text>
          </Pressable>

          <Pressable
            onPress={onDeleteDream}
            className="rounded-full border border-red-200 bg-red-50 px-4 py-2 active:opacity-90"
          >
            <Text className="text-red-600 text-sm font-semibold">
              {context === "playground" ? t.playground.deleteCta : t.journal.deleteCta}
            </Text>
          </Pressable>
        </View>

        <View className="items-center">
          <Text className="text-text-primary text-center text-3xl font-semibold">
            {t.dreamSummary.title}
          </Text>
          <Text className="text-text-secondary mt-2 text-center text-[15px] leading-6">
            {t.dreamSummary.subtitle}
          </Text>
        </View>

        <View
          className="mt-5 rounded-3xl border border-border-subtle bg-bg-surface p-4"
          style={{
            shadowColor: "#000",
            shadowOpacity: 0.06,
            shadowRadius: 18,
            shadowOffset: { width: 0, height: 10 },
            elevation: 3,
          }}
        >
          <View className="flex-row items-center">
            <Text className="text-text-primary pr-2 text-base font-semibold">
              {t.dreamSummary.yourDream}
            </Text>
            <View className="ml-auto flex-row items-center">
              <View className="rounded-full border border-border-subtle bg-bg-elevated px-3 py-1">
                <Text className="text-text-secondary text-xs font-semibold">{dream.dreamDate}</Text>
              </View>
              {selectedMood ? (
                <View className="ml-2 flex-row items-center rounded-full border border-border-subtle bg-bg-elevated px-3 py-1 max-w-[56%]">
                  <MoodIcon id={selectedMood.id} size={16} />
                  <Text
                    numberOfLines={1}
                    className="text-text-secondary ml-2 text-xs font-semibold"
                  >
                    {selectedMood.title}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
          <View className="mt-2.5 rounded-2xl border border-border-subtle bg-bg-elevated px-4 py-3">
            {isEditingDream ? (
              <>
                <TextInput
                  value={dreamDraft}
                  onChangeText={setDreamDraft}
                  onSubmitEditing={onDoneEditingDream}
                  onEndEditing={onDoneEditingDream}
                  multiline
                  blurOnSubmit
                  returnKeyType="done"
                  textAlignVertical="top"
                  className="min-h-[120px] text-text-secondary text-[15px] leading-6"
                />
                {isSavingDream ? (
                  <View className="mt-3 self-start">
                    <ActivityIndicator />
                  </View>
                ) : null}
              </>
            ) : (
              <>
                <Pressable onPress={onStartEditingDream} className="active:opacity-90">
                  <Text className="text-text-secondary text-[15px] leading-6">
                    {expandedDream ? dream.dreamText : getExcerpt(dream.dreamText, 160)}
                  </Text>
                </Pressable>
                {dream.dreamText.length > 160 ? (
                  <Pressable
                    onPress={() => setExpandedDream((prev) => !prev)}
                    className="mt-3 self-start"
                  >
                    <Text className="text-brand-copper text-sm font-semibold">
                      {expandedDream ? "See less" : "See more"}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            )}
          </View>
        </View>

        <View
          className="mt-5 rounded-3xl border border-border-subtle bg-bg-surface p-5"
          style={{
            shadowColor: "#000",
            shadowOpacity: 0.06,
            shadowRadius: 18,
            shadowOffset: { width: 0, height: 10 },
            elevation: 3,
          }}
        >
          <View className="flex-row items-center justify-between">
            <Text className="text-text-primary text-base font-semibold">
              {t.dreamSummary.interpretation}
            </Text>
            {effectiveMethod ? (
              <View className="rounded-full border border-border-subtle bg-bg-elevated px-3 py-1">
                <Text className="text-text-secondary text-xs font-semibold">
                  {METHOD_LABELS[effectiveMethod]}
                </Text>
              </View>
            ) : null}
          </View>

          {currentInterpretation?.warning ? (
            <View className="mt-3 rounded-2xl border border-yellow-300 bg-yellow-50 px-4 py-3">
              <Text className="text-yellow-800 text-sm leading-5">
                {currentInterpretation.warning}
              </Text>
            </View>
          ) : null}

          {interpretedMethodsList.length > 1 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              className="mt-3"
              contentContainerStyle={{ paddingRight: 8 }}
            >
              {interpretedMethodsList.map((method) => {
                const selected = method === effectiveMethod;
                return (
                  <Pressable
                    key={method}
                    onPress={() => {
                      setCurrentMethod(method);
                      setExpandedInterpretation(false);
                    }}
                    className={[
                      "mr-2 rounded-full border px-4 py-2",
                      selected
                        ? "border-brand-primary bg-brand-primary"
                        : "border-border-default bg-bg-surface",
                    ].join(" ")}
                  >
                    <Text
                      className={
                        selected
                          ? "text-text-inverse text-sm font-semibold"
                          : "text-text-primary text-sm font-semibold"
                      }
                    >
                      {METHOD_LABELS[method]}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          {currentInterpretation ? (
            <>
              <View className="mt-3 rounded-2xl border border-brand-primary/30 bg-brand-primary/10 px-4 py-3">
                <View className="flex-row items-center justify-between">
                  <Text className="text-text-primary text-[11px] font-semibold uppercase tracking-[0.8px]">
                    {t.dreamSummary.quickTakeTitle}
                  </Text>
                  {hasQuickTakeText ? (
                    <Pressable
                      onPress={() => copyText(interpretationQuickTake)}
                      accessibilityRole="button"
                      accessibilityLabel="Copy quick meaning"
                      className="flex-row items-center rounded-full border border-border-subtle bg-bg-surface px-2.5 py-1 active:opacity-90"
                    >
                      <Text className="text-text-secondary mr-1 text-xs">{t.dreamSummary.copyCta}</Text>
                      <Text className="text-text-secondary text-xs">⧉</Text>
                    </Pressable>
                  ) : null}
                </View>
                <Text className="text-text-primary mt-1 text-[15px] leading-6 font-medium">
                  {interpretationQuickTake}
                </Text>
              </View>

              {isReflectionLocked ? (
                <View className="mt-3 rounded-2xl border border-brand-primary/40 bg-bg-elevated px-4 py-4">
                  <View className="flex-row items-center justify-between">
                    <Text className="text-text-primary text-[11px] font-semibold uppercase tracking-[0.8px]">
                      {t.dreamSummary.detailsTitle}
                    </Text>
                    <Text className="text-text-secondary text-xs">🔒</Text>
                  </View>

                  {hasDetailsText ? (
                    <Text
                      numberOfLines={2}
                      className="mt-2 text-text-secondary text-[15px] leading-6"
                      style={{ opacity: 0.35 }}
                    >
                      {interpretationPreview}
                    </Text>
                  ) : null}

                  <Text className="mt-3 text-text-primary text-[15px] font-semibold leading-6">
                    {t.dreamSummary.lockedTitle}
                  </Text>
                  <Text className="mt-1 text-text-secondary text-sm leading-5">
                    {t.dreamSummary.lockedSubtitle}
                  </Text>

                  <Pressable
                    onPress={onUnlockFullReflection}
                    accessibilityRole="button"
                    className="mt-4 items-center rounded-full bg-brand-primary px-5 py-3 active:opacity-90"
                  >
                    <Text className="text-text-inverse text-base font-semibold">
                      {t.dreamSummary.unlockCta}
                    </Text>
                  </Pressable>
                </View>
              ) : isPremium === null ? (
                <View className="mt-3 items-center rounded-2xl border border-border-subtle bg-bg-elevated px-4 py-6">
                  <ActivityIndicator />
                </View>
              ) : (
                <View className="mt-3 rounded-2xl border border-border-subtle bg-bg-elevated px-4 py-3">
                  <View className="flex-row items-center justify-between">
                    <Text className="text-text-primary text-[11px] font-semibold uppercase tracking-[0.8px]">
                      {t.dreamSummary.detailsTitle}
                    </Text>
                    {hasDetailsText ? (
                      <Pressable
                        onPress={() => copyText(normalizedInterpretationText)}
                        accessibilityRole="button"
                        accessibilityLabel="Copy full reflection"
                        className="flex-row items-center rounded-full border border-border-subtle bg-bg-surface px-2.5 py-1 active:opacity-90"
                      >
                        <Text className="text-text-secondary mr-1 text-xs">{t.dreamSummary.copyCta}</Text>
                        <Text className="text-text-secondary text-xs">⧉</Text>
                      </Pressable>
                    ) : null}
                  </View>

                  <View className="mt-2">
                    {expandedInterpretation
                      ? interpretationParagraphs.map((paragraph, index) => (
                          <Text
                            key={`${index}-${paragraph.slice(0, 18)}`}
                            className={[
                              "text-text-secondary text-[15px] leading-6",
                              index === 0 ? "" : "mt-2",
                            ].join(" ")}
                          >
                            {paragraph}
                          </Text>
                        ))
                      : (
                          <Text className="text-text-secondary text-[15px] leading-6">
                            {interpretationPreview}
                          </Text>
                        )}
                  </View>

                  <View className="mt-3 flex-row items-center">
                    {normalizedInterpretationText.length > 220 ? (
                      <Pressable onPress={() => setExpandedInterpretation((prev) => !prev)}>
                        <Text className="text-brand-copper text-sm font-semibold">
                          {expandedInterpretation
                            ? t.dreamSummary.readLessCta
                            : t.dreamSummary.readMoreCta}
                        </Text>
                      </Pressable>
                    ) : null}

                    {effectiveMethod && !regeneratedMethods.has(effectiveMethod) ? (
                      <Pressable
                        onPress={() =>
                          onInterpretWithMethod(effectiveMethod, { markRegenerated: true })
                        }
                        disabled={Boolean(isInterpretingMethod)}
                        className="ml-auto"
                      >
                        <Text className="text-brand-copper text-sm font-semibold">
                          {isInterpretingMethod === effectiveMethod ? "Regenerating..." : "Regenerate"}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              )}
            </>
          ) : (
            <View className="mt-3 rounded-2xl border border-border-subtle bg-bg-elevated px-4 py-3">
              <Text className="text-text-secondary text-[15px] leading-6">
                {t.dreamSummary.noInterpretation}
              </Text>
            </View>
          )}

          {remainingMethods.length > 0 ? (
            <View className="mt-4">
              {hasAnyInterpretation ? (
                <Text className="text-text-primary text-sm font-semibold">
                  {t.dreamSummary.interpretOthers}
                </Text>
              ) : null}
              <View className={[hasAnyInterpretation ? "mt-3" : "", "flex-row flex-wrap"].join(" ")}>
                {remainingMethods.map((method) => (
                  <Pressable
                    key={method}
                    onPress={() => onInterpretWithMethod(method)}
                    disabled={Boolean(isInterpretingMethod)}
                    className={[
                      "mr-2 mb-2 rounded-full border px-4 py-2",
                      isInterpretingMethod === method
                        ? "border-brand-primary bg-brand-primary"
                        : "border-border-default bg-bg-surface",
                    ].join(" ")}
                  >
                    <Text
                      className={
                        isInterpretingMethod === method
                          ? "text-text-inverse text-sm font-semibold"
                          : "text-text-primary text-sm font-semibold"
                      }
                    >
                      {isInterpretingMethod === method ? "Interpreting..." : METHOD_LABELS[method]}
                    </Text>
                  </Pressable>
                ))}
              </View>
              {isInterpretingMethod ? (
                <View className="mt-2">
                  <ActivityIndicator />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}
