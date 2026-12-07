import { Icon, type IconProps } from "./Icon";

export type { IconProps as AnimatedIconProps } from "./Icon";

/**
 * Icon whose symbol animates when its name changes, for toggles such as
 * play/pause and mute. `AnimatedIcon.ios.tsx` plays the SF Symbol replace
 * transition; other platforms swap the icon instantly.
 */
export function AnimatedIcon(props: IconProps) {
  return <Icon {...props} />;
}
