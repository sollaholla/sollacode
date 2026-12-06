import type { ReactElement } from "react";
import { ActivityIndicator, Platform, View, type ColorValue } from "react-native";

import { EmptyState } from "../../components/EmptyState";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import type { WorkspaceState } from "../../state/workspaceModel";
import type { HomeEmptyAction } from "./home-empty-state";
import type { HomeListEmptyCopy } from "./homeListEmptyCopy";
import { WorkspaceConnectionStatus } from "./WorkspaceConnectionStatus";

/**
 * Top spacing between the list and the Android custom header. The Android
 * header (AndroidHomeHeader) is rendered in-flow above this screen and
 * already consumes the top safe-area inset, so the list only needs breathing
 * room here.
 */
function HomeTopContentSpacer() {
  return <View className="h-4" />;
}

export function HomeListHeader(props: {
  readonly catalogState: WorkspaceState;
  readonly shouldShowConnectionStatus: boolean;
  readonly onOpenEnvironments: () => void;
}) {
  return (
    <>
      {Platform.OS === "ios" ? null : <HomeTopContentSpacer />}

      {props.shouldShowConnectionStatus && Platform.OS === "ios" ? (
        <View className="pb-4">
          <WorkspaceConnectionStatus
            state={props.catalogState}
            onPress={props.onOpenEnvironments}
            variant="sidebar"
          />
        </View>
      ) : null}
    </>
  );
}

export function HomeFloatingConnectionStatus(props: {
  readonly catalogState: WorkspaceState;
  readonly shouldShowConnectionStatus: boolean;
  readonly bottomInset: number;
  readonly onOpenEnvironments: () => void;
}) {
  if (!props.shouldShowConnectionStatus || Platform.OS === "ios") {
    return null;
  }
  return (
    <View
      className="absolute left-0 right-0 items-center"
      style={{ bottom: Math.max(props.bottomInset, 18) + 76 }}
    >
      <WorkspaceConnectionStatus state={props.catalogState} onPress={props.onOpenEnvironments} />
    </View>
  );
}

export function HomeEmptyWorkspaceView(props: {
  readonly catalogState: WorkspaceState;
  readonly emptyState: {
    readonly title: string;
    readonly detail: string;
    readonly loading: boolean;
    readonly action: HomeEmptyAction | null;
    readonly actionLabel?: string;
  };
  readonly shouldShowConnectionStatus: boolean;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly accentColor: ColorValue;
  readonly onAddConnection: () => void;
  readonly onOpenEnvironments: () => void;
  readonly onAddProject: () => void;
  readonly onStartNewTask: () => void;
}) {
  const onAction =
    props.emptyState.action === "connect"
      ? props.onAddConnection
      : props.emptyState.action === "connections"
        ? props.onOpenEnvironments
        : props.emptyState.action === "project"
          ? props.onAddProject
          : props.emptyState.action === "task"
            ? props.onStartNewTask
            : undefined;

  return (
    <View
      className="flex-1 items-center justify-center bg-screen px-8"
      style={{
        paddingBottom: Math.max(props.bottomInset, 24),
        paddingTop: NATIVE_LIQUID_GLASS_SUPPORTED ? props.topInset + 72 : 0,
      }}
    >
      <View className="w-full max-w-[430px]">
        <EmptyState
          title={props.emptyState.title}
          detail={props.emptyState.detail}
          actionLabel={props.emptyState.actionLabel}
          onAction={onAction}
          variant="plain"
        />
        {props.emptyState.loading && !props.shouldShowConnectionStatus ? (
          <View className="mt-4 items-center">
            <ActivityIndicator color={props.accentColor} />
          </View>
        ) : null}
        {props.shouldShowConnectionStatus && Platform.OS === "ios" ? (
          <View className="mt-4">
            <WorkspaceConnectionStatus
              state={props.catalogState}
              onPress={props.onOpenEnvironments}
              variant="sidebar"
            />
          </View>
        ) : null}
      </View>
      <HomeFloatingConnectionStatus
        catalogState={props.catalogState}
        shouldShowConnectionStatus={props.shouldShowConnectionStatus}
        bottomInset={props.bottomInset}
        onOpenEnvironments={props.onOpenEnvironments}
      />
    </View>
  );
}

export function renderHomeListEmpty(copy: HomeListEmptyCopy | null): ReactElement | null {
  return copy ? <EmptyState title={copy.title} detail={copy.detail} /> : null;
}
