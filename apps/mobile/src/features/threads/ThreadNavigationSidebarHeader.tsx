import { isLiquidGlassSupported, LiquidGlassView } from "@callstack/liquid-glass";
import type { MenuAction } from "@react-native-menu/menu";
import type { ReactNode, RefObject } from "react";
import { StyleSheet, TextInput, View, type ColorValue, type LayoutChangeEvent } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { ControlPillMenu } from "../../components/ControlPill";
import type { WorkspaceState } from "../../state/workspaceModel";
import { WorkspaceConnectionStatus } from "../home/WorkspaceConnectionStatus";
import { SidebarFilterButton, type SidebarFilterButtonIcon } from "./sidebar-filter-button";
import { SidebarHeaderActions } from "./sidebar-header-actions";

export const SIDEBAR_STICKY_HEADER_HEIGHT = 106;
const SIDEBAR_STICKY_HEADER_FADE_HEIGHT = 44;
const SIDEBAR_HEADER_WASH_OPACITY = {
  dark: [0.22, 0.14, 0.04],
  light: [0.46, 0.3, 0.08],
} as const;

/**
 * Shared capsule behind the sidebar header buttons — a native liquid-glass
 * surface on iOS 26+, a tinted pill everywhere else.
 */
function SidebarHeaderButtonGroup(props: {
  readonly children: ReactNode;
  readonly colorScheme: "light" | "dark";
}) {
  if (isLiquidGlassSupported) {
    return (
      <LiquidGlassView
        colorScheme={props.colorScheme}
        effect="regular"
        interactive
        style={styles.headerButtonGroup}
      >
        {props.children}
      </LiquidGlassView>
    );
  }

  return (
    <View
      style={[
        styles.headerButtonGroup,
        props.colorScheme === "dark"
          ? { backgroundColor: "rgba(118,118,128,0.24)", borderColor: "rgba(255,255,255,0.08)" }
          : { backgroundColor: "rgba(255,255,255,0.72)", borderColor: "rgba(0,0,0,0.08)" },
        { borderWidth: StyleSheet.hairlineWidth },
      ]}
    >
      {props.children}
    </View>
  );
}

export function ThreadNavigationSidebarStickyHeader(props: {
  readonly topInset: number;
  readonly stickyHeaderHeight: number;
  readonly colorScheme: "light" | "dark";
  readonly headerFadeColor: string;
  readonly headerIsOverContent: boolean;
  readonly mutedColor: ColorValue;
  readonly placeholderColor: ColorValue;
  readonly listMenuActions: MenuAction[];
  readonly filterIcon: SidebarFilterButtonIcon;
  readonly searchInputRef: RefObject<TextInput | null>;
  readonly searchQuery: string;
  readonly showsConnectionStatus: boolean;
  readonly catalogState: WorkspaceState;
  readonly onLayout: (event: LayoutChangeEvent) => void;
  readonly onPressListMenuAction: (event: {
    readonly nativeEvent: { readonly event: string };
  }) => void;
  readonly onOpenSettings: () => void;
  readonly onOpenEnvironmentSettings: () => void;
  readonly onSearchQueryChange: (query: string) => void;
}) {
  const headerWashOpacity = SIDEBAR_HEADER_WASH_OPACITY[props.colorScheme];

  return (
    <View
      className="absolute inset-x-0 top-0 z-[4]"
      onLayout={props.onLayout}
      pointerEvents="box-none"
      style={{ paddingTop: props.topInset }}
    >
      <View
        className="absolute inset-x-0 top-0"
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ height: props.stickyHeaderHeight + SIDEBAR_STICKY_HEADER_FADE_HEIGHT }}
      >
        <Svg width="100%" height="100%">
          <Defs>
            <LinearGradient id="sidebar-header-wash" x1="0%" x2="0%" y1="0%" y2="100%">
              <Stop
                offset="0%"
                stopColor={props.headerFadeColor}
                stopOpacity={props.headerIsOverContent ? headerWashOpacity[0] : 0}
              />
              <Stop
                offset="58%"
                stopColor={props.headerFadeColor}
                stopOpacity={props.headerIsOverContent ? headerWashOpacity[1] : 0}
              />
              <Stop
                offset="88%"
                stopColor={props.headerFadeColor}
                stopOpacity={props.headerIsOverContent ? headerWashOpacity[2] : 0}
              />
              <Stop offset="100%" stopColor={props.headerFadeColor} stopOpacity={0} />
            </LinearGradient>
          </Defs>
          <Rect width="100%" height="100%" fill="url(#sidebar-header-wash)" />
        </Svg>
      </View>
      <View className="h-[50px] flex-row items-end gap-0.5 pr-2 pl-5">
        <Text className="flex-1 text-[34px] font-t3-bold text-foreground" numberOfLines={1}>
          Threads
        </Text>
        <SidebarHeaderButtonGroup colorScheme={props.colorScheme}>
          <ControlPillMenu
            actions={props.listMenuActions}
            onPressAction={props.onPressListMenuAction}
          >
            <SidebarFilterButton
              grouped
              accessibilityLabel="Filter and sort threads"
              icon={props.filterIcon}
            />
          </ControlPillMenu>
          <SidebarHeaderActions grouped onOpenSettings={props.onOpenSettings} />
        </SidebarHeaderButtonGroup>
      </View>

      <View className="mx-4 mt-[9px] h-[38px] flex-row items-center gap-1.5 rounded-xl bg-sidebar-search pr-2.5 pl-[11px]">
        <SymbolView
          name="magnifyingglass"
          size={15}
          tintColor={props.mutedColor}
          type="monochrome"
        />
        <TextInput
          ref={props.searchInputRef}
          accessibilityLabel="Search threads"
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          onChangeText={props.onSearchQueryChange}
          placeholder="Search"
          placeholderTextColor={props.placeholderColor}
          returnKeyType="search"
          className="h-[34px] flex-1 px-0 py-0 font-sans text-base text-foreground"
          value={props.searchQuery}
        />
      </View>

      {props.showsConnectionStatus ? (
        <View className="px-3.5 pt-2.5">
          <WorkspaceConnectionStatus
            onPress={props.onOpenEnvironmentSettings}
            state={props.catalogState}
            variant="sidebar"
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  headerButtonGroup: {
    alignItems: "center",
    borderRadius: 22,
    flexDirection: "row",
    overflow: "hidden",
  },
});
