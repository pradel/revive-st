import { NativeTabs } from "expo-router/native-tabs";
import { Platform } from "react-native";

import { color } from "@/ui/tokens";

const android = Platform.OS === "android";

/**
 * The current tab is white and the others grey, without the accent, which
 * stays for actions. Android: the Material bar on a raised surface, with the
 * mini player docked on top of it (`NowPlayingBar`) and a neutral selection
 * pill. iOS keeps the system bar, whose glass bubble marks the current tab.
 */
const androidBar = android
  ? {
      indicatorColor: color.surface3,
      rippleColor: color.surface3,
      iconColor: { default: color.textSecondary, selected: color.textPrimary },
      labelStyle: {
        default: { color: color.textSecondary },
        selected: { color: color.textPrimary, fontWeight: "600" as const },
      },
    }
  : {};

export default function TabLayout() {
  return (
    <NativeTabs
      backgroundColor={android ? color.surface1 : color.bg}
      tintColor={color.textPrimary}
      {...androidBar}
    >
      <NativeTabs.Trigger name="(home)">
        <NativeTabs.Trigger.Icon
          sf={{ default: "house", selected: "house.fill" }}
          md="home"
        />
        <NativeTabs.Trigger.Label>Home</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(radio)">
        <NativeTabs.Trigger.Icon
          sf={{ default: "radio", selected: "radio.fill" }}
          md="radio"
        />
        <NativeTabs.Trigger.Label>Radio</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="(settings)">
        <NativeTabs.Trigger.Icon sf="gearshape.fill" md="settings" />
        <NativeTabs.Trigger.Label>Settings</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
