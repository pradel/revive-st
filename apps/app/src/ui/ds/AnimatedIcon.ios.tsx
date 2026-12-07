import { Host, Image } from "@expo/ui/swift-ui";
import {
  accessibilityHidden,
  animation,
  Animation,
  contentTransition,
  frame,
} from "@expo/ui/swift-ui/modifiers";
import { useState } from "react";
import { View } from "react-native";

import { color } from "@/ui/tokens";

import type { IconProps } from "./Icon";

export type { IconProps as AnimatedIconProps } from "./Icon";

/**
 * SwiftUI symbol that plays the SF Symbol replace transition (iOS 17+) when
 * its name changes, such as play turning into pause. It sits in a square the
 * size of the symbol, like `Icon`, and lets touches through to its button.
 */
export function AnimatedIcon({
  name,
  size = 20,
  color: colorName = "textSecondary",
}: IconProps) {
  const systemName = typeof name === "string" ? name : name.ios;
  // SwiftUI's `animation` modifier only takes a number or boolean to watch,
  // so count the name changes.
  const [shown, setShown] = useState(systemName);
  const [swaps, setSwaps] = useState(0);
  if (shown !== systemName) {
    setShown(systemName);
    setSwaps(swaps + 1);
  }
  const square = { width: size, height: size };

  return (
    <View pointerEvents="none" style={square}>
      <Host style={square}>
        <Image
          systemName={systemName}
          size={size}
          color={color[colorName]}
          modifiers={[
            frame(square),
            contentTransition("symbolEffect", {
              symbolEffect: { effect: "replace", direction: "downUp" },
            }),
            animation(Animation.default, swaps),
            accessibilityHidden(true),
          ]}
        />
      </Host>
    </View>
  );
}
