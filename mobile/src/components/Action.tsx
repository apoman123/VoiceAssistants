import { Pressable, Text } from "react-native";
import { styles } from "./styles";

/** Native action control with a minimum 44-point target.
 * @property title Localized action label.
 * @property onPress Explicit user action callback; no automatic microphone capture.
 * @property primary Optional emphasis for the main connection action.
 * @property testID Optional stable identifier for native system tests.
 */
type ActionProps = {
  title: string;
  onPress: () => void;
  primary?: boolean;
  testID?: string;
};

/** Render accessible native press feedback.
 * @param props Localized label, action callback, and optional emphasis.
 * @returns A focusable button with native pressed feedback.
 */
export function Action({
  title,
  onPress,
  primary = false,
  testID,
}: ActionProps) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        primary && styles.primary,
        pressed && styles.pressed,
      ]}
    >
      <Text style={[styles.actionText, primary && styles.primaryText]}>
        {title}
      </Text>
    </Pressable>
  );
}