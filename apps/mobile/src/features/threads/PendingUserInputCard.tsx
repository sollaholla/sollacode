import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import type { ApprovalRequestId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ACTION_APPROVAL_CHOICE, isActionApprovalQuestion } from "@t3tools/shared/actionApproval";
import {
  CONTACT_CHANGE_APPROVE_CHOICE,
  CONTACT_CHANGE_DENY_CHOICE,
  contactChangeDisplayFields,
} from "@t3tools/shared/contactChangeRequest";
import { credentialRequestSiteName } from "@t3tools/shared/credentialRequest";
import {
  isResponseApprovalQuestion,
  RESPONSE_APPROVAL_APPROVE_CHOICE,
  RESPONSE_APPROVAL_DISMISS_CHOICE,
  responseApprovalTitle,
} from "@t3tools/shared/responseApprovalPrompt";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { NotificationPreview } from "../../components/NotificationPreview";
import { cn } from "../../lib/cn";
import { CredentialRequestFields, PasskeyRequestAction } from "./CredentialRequestFields";
import type { PendingUserInput, PendingUserInputDraftAnswer } from "../../lib/threadActivity";
import {
  AgentModeAutoAnswerCountdown,
  useAgentModeAutoAnswer,
  useAgentModeAutoAnswerTouchHold,
} from "./AgentModeAutoAnswerCountdown";

export interface PendingUserInputCardProps {
  readonly pendingUserInput: PendingUserInput;
  readonly drafts: Record<string, PendingUserInputDraftAnswer>;
  readonly answers: Record<string, string> | null;
  readonly respondingUserInputId: ApprovalRequestId | null;
  readonly onSelectOption: (
    requestId: ApprovalRequestId,
    questionId: string,
    label: string,
  ) => void;
  readonly onChangeCustomAnswer: (
    requestId: ApprovalRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: (answersOverride?: Record<string, string>) => Promise<unknown>;
  readonly environmentId: EnvironmentId;
  /** The chat asking, so Agent mode's countdown can be held. */
  readonly threadId?: ThreadId | null;
}

/**
 * An agent asking the person to sign in. The site comes from the tab and is
 * what the login is filed under; the reason is the agent's own words. There is
 * no free-text answer here, since a box beside a password field invites typing
 * the password into something that goes to the chat.
 */
function CredentialRequestCard(props: PendingUserInputCardProps) {
  const request = props.pendingUserInput.credentialRequest;
  const question = props.pendingUserInput.questions[0];
  if (!request || !question) return null;
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  return (
    <View className="gap-2.5 rounded-[20px] border border-neutral-200 bg-neutral-100 p-4 dark:border-white/6 dark:bg-neutral-900">
      <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-sky-700 dark:text-sky-300">
        {isResponding ? "Resolving response…" : "Sign-in needed"}
      </Text>
      {request.origin !== null ? (
        <Text className="font-t3-bold text-lg text-neutral-950 dark:text-neutral-50">
          {credentialRequestSiteName(request.origin)}
        </Text>
      ) : null}
      <NotificationPreview
        text={`The agent says: ${request.mode === "manual" ? notificationDisplayText(request.reason) : request.reason}`}
        expanded
        tone="body"
      />
      {request.mode === "manual" ? (
        <Text className="font-sans text-sm text-neutral-600 dark:text-neutral-400">
          Open the service directly, sign in there, then confirm here.
        </Text>
      ) : request.mode === "person" ? (
        <Text className="font-sans text-sm text-neutral-600 dark:text-neutral-400">
          Sign in on its browser tab on your computer. The agent has stopped and won't touch the
          page.
        </Text>
      ) : request.mode === "passkey" ? (
        <PasskeyRequestAction
          origin={request.origin}
          environmentId={props.environmentId}
          disabled={isResponding}
          onTurnedOn={(answers) => void props.onSubmit(answers)}
        />
      ) : (
        <CredentialRequestFields
          request={{ ...request, mode: request.mode }}
          environmentId={props.environmentId}
          disabled={isResponding}
          onProvided={(answers) => void props.onSubmit(answers)}
        />
      )}
      <View className="flex-row flex-wrap gap-2.5">
        {question.options.map((option) => (
          <Pressable
            key={option.label}
            accessibilityRole="button"
            disabled={isResponding}
            className="min-h-11 justify-center rounded-full border border-neutral-200 bg-white px-3 py-2.5 dark:border-white/6 dark:bg-neutral-950/70"
            onPress={() => void props.onSubmit({ [question.id]: option.label })}
          >
            <Text className="font-t3-bold text-sm text-neutral-600 dark:text-neutral-300">
              {option.label}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function ContactChangeRequestCard(props: PendingUserInputCardProps) {
  const request = props.pendingUserInput.contactChangeRequest;
  const question = props.pendingUserInput.questions[0];
  const [revealed, setRevealed] = useState(false);
  const [confirmingReveal, setConfirmingReveal] = useState(false);
  const [correction, setCorrection] = useState("");
  if (!request || !question) return null;

  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  const fields = contactChangeDisplayFields(request);
  const sensitiveFields = fields.filter((field) => field.sensitive);
  const nameFields = fields.filter((field) => !field.sensitive);
  const isUpdate = request.action === "update";

  const triggerRevealPrompt = () => {
    if (revealed) return;
    setConfirmingReveal(true);
  };

  return (
    <View className="gap-3 rounded-[20px] border border-neutral-200 bg-neutral-100 p-4 dark:border-white/8 dark:bg-neutral-900">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-amber-800 dark:text-amber-300">
          {isResponding ? "Saving contact…" : isUpdate ? "Update Contact" : "New Contact"}
        </Text>
        {sensitiveFields.length > 0 ? (
          revealed ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={{ top: 11, bottom: 11, left: 6, right: 6 }}
              onPress={() => {
                setRevealed(false);
                setConfirmingReveal(false);
              }}
              className="rounded-full border border-neutral-300 px-2.5 py-1 dark:border-white/12"
            >
              <Text className="font-t3-bold text-2xs text-neutral-600 dark:text-neutral-300">
                Hide details
              </Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              hitSlop={{ top: 11, bottom: 11, left: 6, right: 6 }}
              onPress={triggerRevealPrompt}
              className="rounded-full border border-neutral-300 px-2.5 py-1 dark:border-white/12"
            >
              <Text className="font-t3-bold text-2xs text-neutral-700 dark:text-neutral-200">
                Reveal details
              </Text>
            </Pressable>
          )
        ) : null}
      </View>

      <View className="gap-1">
        <Text className="font-t3-bold text-lg text-neutral-950 dark:text-neutral-50">
          {request.displayName}
        </Text>
        {nameFields
          .filter((field) => field.key === "nickname")
          .map((field) => (
            <Text
              key={field.key}
              className="font-sans text-xs text-neutral-600 dark:text-neutral-300"
            >
              {`Nickname: ${field.value}`}
            </Text>
          ))}
        <NotificationPreview text={notificationDisplayText(request.reason)} expanded />
      </View>

      {confirmingReveal && !revealed ? (
        <View className="gap-2 rounded-2xl border border-amber-400/35 bg-amber-500/10 p-3">
          <Text className="font-sans text-xs text-neutral-900 dark:text-neutral-100">
            {`Reveal personal details for ${request.displayName}?`}
          </Text>
          <View className="flex-row gap-2">
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setRevealed(true);
                setConfirmingReveal(false);
              }}
              className="min-h-11 flex-1 items-center justify-center rounded-xl bg-amber-500 px-3 py-1.5"
            >
              <Text className="font-t3-bold text-xs text-neutral-950">Reveal</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setConfirmingReveal(false)}
              className="min-h-11 flex-1 items-center justify-center rounded-xl border border-neutral-300 bg-white px-3 py-1.5 dark:border-white/10 dark:bg-neutral-950/70"
            >
              <Text className="font-t3-bold text-xs text-neutral-700 dark:text-neutral-200">
                Cancel
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {sensitiveFields.length > 0 ? (
        <View className="gap-1.5 rounded-2xl border border-neutral-200 bg-white/80 p-3 dark:border-white/8 dark:bg-neutral-950/60">
          {sensitiveFields.map((field) => (
            <Pressable
              key={field.key}
              accessibilityLabel={
                revealed ? undefined : `Reveal hidden ${field.label.toLowerCase()}`
              }
              accessibilityRole="button"
              disabled={revealed}
              onPress={triggerRevealPrompt}
              className="min-h-11 flex-row items-center justify-between gap-3 py-2"
            >
              <Text className="font-t3-bold text-xs text-neutral-600 dark:text-neutral-300">
                {field.label}
              </Text>
              {revealed ? (
                <View className="flex-1 items-end">
                  {field.previousValue ? (
                    <Text className="font-sans text-xs text-neutral-600 line-through dark:text-neutral-400">
                      {field.previousValue}
                    </Text>
                  ) : null}
                  <Text className="text-right font-sans text-xs text-neutral-950 dark:text-neutral-50">
                    {field.value}
                  </Text>
                </View>
              ) : (
                <View className="rounded-md bg-neutral-200/90 px-2.5 py-0.5 dark:bg-neutral-800">
                  <Text className="font-sans text-xs tracking-widest text-neutral-700 dark:text-neutral-300">
                    ••••••••
                  </Text>
                </View>
              )}
            </Pressable>
          ))}
          {!revealed ? (
            <Text className="pt-1 font-sans text-2xs text-neutral-600 dark:text-neutral-400">
              Personal info is hidden. Tap any field to reveal.
            </Text>
          ) : null}
        </View>
      ) : null}

      <TextInput
        editable={!isResponding}
        value={correction}
        onChangeText={setCorrection}
        placeholder="Optional note or correction for the agent"
        className="min-h-[44px] rounded-2xl border border-neutral-200 bg-white px-3.5 py-2.5 font-sans text-sm text-neutral-950 dark:border-white/8 dark:bg-neutral-950/70 dark:text-neutral-50"
      />

      <View className="flex-row gap-2.5">
        <Pressable
          accessibilityRole="button"
          disabled={isResponding}
          onPress={() =>
            void props.onSubmit({
              [question.id]: correction.trim() || CONTACT_CHANGE_DENY_CHOICE,
            })
          }
          className="min-h-11 flex-1 items-center justify-center rounded-2xl border border-neutral-300 bg-white px-3 py-2.5 dark:border-white/10 dark:bg-neutral-950/70"
        >
          <Text className="font-t3-bold text-sm text-neutral-700 dark:text-neutral-200">
            {correction.trim().length > 0 ? "Send note" : "Decline"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={isResponding}
          onPress={() => void props.onSubmit({ [question.id]: CONTACT_CHANGE_APPROVE_CHOICE })}
          className="min-h-11 flex-1 items-center justify-center rounded-2xl bg-amber-500 px-3 py-2.5"
        >
          <Text className="font-t3-extrabold text-sm text-neutral-950">
            {isResponding ? "Saving…" : isUpdate ? "Approve & Update" : "Approve & Save"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function ResponseApprovalCard(props: PendingUserInputCardProps) {
  const question = props.pendingUserInput.questions[0];
  if (!question) return null;

  const replyText = props.drafts[question.id]?.customAnswer ?? "";
  const context = props.pendingUserInput.responseApproval?.context ?? question.question;
  const waitingOnYou = props.pendingUserInput.responseApproval?.kind === "waiting-on-you";
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  const trimmedReply = replyText.trim();

  return (
    <View className="gap-3 rounded-[20px] border border-amber-400/35 bg-neutral-100 p-4 dark:border-amber-400/25 dark:bg-neutral-900">
      <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-amber-800 dark:text-amber-300">
        {isResponding
          ? "Resolving response…"
          : responseApprovalTitle(props.pendingUserInput.responseApproval)}
      </Text>
      <ScrollView className="max-h-64 rounded-2xl border border-neutral-200 bg-white/85 p-3 dark:border-white/8 dark:bg-neutral-950/70">
        <NotificationPreview text={context} expanded tone="body" />
      </ScrollView>
      <TextInput
        editable={!isResponding}
        value={replyText}
        onChangeText={(value) =>
          props.onChangeCustomAnswer(props.pendingUserInput.requestId, question.id, value)
        }
        multiline
        scrollEnabled
        textAlignVertical="top"
        placeholder={waitingOnYou ? "Reply to the agent…" : "Reply to the agent, or tap Approve…"}
        className="min-h-[44px] max-h-28 rounded-2xl border border-neutral-200 bg-white px-3.5 py-2.5 font-sans text-sm text-neutral-950 dark:border-white/8 dark:bg-neutral-950/70 dark:text-neutral-50"
      />
      <View className="flex-row gap-2.5">
        <Pressable
          accessibilityRole="button"
          disabled={isResponding}
          onPress={() =>
            void props.onSubmit({
              [question.id]: RESPONSE_APPROVAL_DISMISS_CHOICE,
            })
          }
          className="min-h-11 flex-1 items-center justify-center rounded-2xl border border-neutral-300 bg-white px-3 py-2.5 dark:border-white/10 dark:bg-neutral-950/70"
        >
          <Text className="font-t3-bold text-sm text-neutral-700 dark:text-neutral-200">
            Dismiss
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={isResponding || (waitingOnYou && trimmedReply.length === 0)}
          onPress={() =>
            void props.onSubmit({
              [question.id]:
                trimmedReply.length > 0 ? trimmedReply : RESPONSE_APPROVAL_APPROVE_CHOICE,
            })
          }
          className="min-h-11 flex-1 items-center justify-center rounded-2xl bg-amber-500 px-3 py-2.5"
        >
          <Text className="font-t3-extrabold text-sm text-neutral-950">
            {isResponding
              ? "Sending…"
              : waitingOnYou || trimmedReply.length > 0
                ? "Send reply"
                : "Approve"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function PendingUserInputCard(props: PendingUserInputCardProps) {
  if (props.pendingUserInput.contactChangeRequest) {
    return <ContactChangeRequestCard {...props} />;
  }
  if (props.pendingUserInput.credentialRequest) return <CredentialRequestCard {...props} />;
  if (
    props.pendingUserInput.responseApproval ||
    props.pendingUserInput.questions.some(isResponseApprovalQuestion)
  ) {
    return <ResponseApprovalCard {...props} />;
  }
  return <QuestionCard {...props} />;
}

function QuestionCard(props: PendingUserInputCardProps) {
  const autoAnswer = useAgentModeAutoAnswer(props.environmentId, props.pendingUserInput.requestId);
  const touchHold = useAgentModeAutoAnswerTouchHold({
    environmentId: props.environmentId,
    threadId: props.threadId ?? null,
    requestId: props.pendingUserInput.requestId,
    counting: autoAnswer !== null,
  });
  const hasActionApproval = props.pendingUserInput.questions.some(isActionApprovalQuestion);
  const isResponding = props.respondingUserInputId === props.pendingUserInput.requestId;
  // The surface is opaque on purpose: the card floats over the thread feed
  // with no blur behind it, so a translucent background renders the questions
  // on top of whatever message happens to sit underneath.
  return (
    <View
      className="gap-2.5 rounded-[20px] border border-neutral-200 bg-neutral-100 p-4 dark:border-white/6 dark:bg-neutral-900"
      onTouchStart={touchHold.onTouchStart}
    >
      <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-sky-700 dark:text-sky-300">
        {isResponding ? "Resolving response…" : "User input needed"}
      </Text>
      <Text className="font-t3-bold text-lg text-neutral-950 dark:text-neutral-50">
        {hasActionApproval ? "Review the proposed action" : "Fill in the pending answers"}
      </Text>
      <ScrollView
        nestedScrollEnabled
        className="max-h-72"
        contentContainerClassName="gap-2.5"
        showsVerticalScrollIndicator
      >
        {props.pendingUserInput.questions.map((question) => {
          const draft = props.drafts[question.id];
          const isActionApproval = isActionApprovalQuestion(question);
          return (
            <View key={question.id} className="gap-2 pt-1">
              <Text className="font-t3-bold text-xs uppercase tracking-[1px] text-neutral-600 dark:text-neutral-400">
                {isActionApproval ? "Action approval" : question.header}
              </Text>
              {isActionApproval ? (
                <ScrollView className="max-h-64 rounded-2xl border border-neutral-200 bg-white p-3 dark:border-white/8 dark:bg-neutral-950/70">
                  <Text className="font-mono text-sm leading-relaxed text-neutral-950 dark:text-neutral-50">
                    {question.question}
                  </Text>
                </ScrollView>
              ) : (
                <NotificationPreview text={question.question} expanded tone="body" />
              )}
              {question.options.length > 0 ? (
                <View className="flex-row flex-wrap gap-2.5">
                  {question.options.map((option) => {
                    const selected =
                      draft?.selectedOptionLabel === option.label &&
                      !draft.customAnswer?.trim().length;
                    return (
                      <Pressable
                        key={option.label}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        disabled={isResponding}
                        className={cn(
                          "min-h-11 justify-center rounded-full border px-3 py-2.5 ",
                          selected
                            ? "border-blue-300/50 bg-blue-50 dark:border-blue-400/28 dark:bg-blue-400/14"
                            : "border-neutral-200 bg-white dark:border-white/6 dark:bg-neutral-950/70",
                        )}
                        onPress={() => {
                          props.onSelectOption(
                            props.pendingUserInput.requestId,
                            question.id,
                            option.label,
                          );
                          if (isActionApproval && option.label === ACTION_APPROVAL_CHOICE) {
                            void props.onSubmit({ [question.id]: option.label });
                          }
                        }}
                      >
                        <Text
                          className={cn(
                            "font-t3-bold text-sm",
                            selected
                              ? "text-sky-700 dark:text-sky-300"
                              : "text-neutral-600 dark:text-neutral-300",
                          )}
                        >
                          {option.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              <TextInput
                editable={!isResponding}
                onFocus={touchHold.onFocus}
                value={draft?.customAnswer ?? ""}
                onChangeText={(value) => {
                  touchHold.onChangeText();
                  props.onChangeCustomAnswer(props.pendingUserInput.requestId, question.id, value);
                }}
                placeholder={
                  isActionApproval
                    ? "Type corrections for the agent"
                    : question.options.length > 0
                      ? "Or type a custom answer"
                      : "Type your answer"
                }
                className="min-h-[54px] rounded-2xl border border-neutral-200 bg-white px-3.5 py-3 font-sans text-base text-neutral-950 dark:border-white/8 dark:bg-neutral-950/70 dark:text-neutral-50"
              />
            </View>
          );
        })}
      </ScrollView>
      {autoAnswer && !isResponding ? <AgentModeAutoAnswerCountdown countdown={autoAnswer} /> : null}
      <Pressable
        accessibilityRole="button"
        className={cn(
          "min-h-11 items-center justify-center rounded-2xl px-4 py-3.5",
          props.answers ? "bg-blue-600" : "bg-neutral-200 dark:bg-neutral-700/60",
        )}
        disabled={props.answers === null || isResponding}
        onPress={() => void props.onSubmit()}
      >
        <Text
          className={cn(
            "font-t3-extrabold text-sm",
            props.answers ? "text-white" : "text-neutral-600 dark:text-neutral-300",
          )}
        >
          {isResponding ? "Resolving…" : hasActionApproval ? "Request changes" : "Submit answers"}
        </Text>
      </Pressable>
    </View>
  );
}
