import "react-native-url-polyfill/auto";
import { Stack } from "expo-router";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { LanguageProvider } from "../lib/i18n";

/** Render the native navigation container without a duplicate page header.
 * @returns One stack whose screens host connecting, the console, and status.
 */
export default function RootLayout() {
  return (
    <LanguageProvider>
      <SafeAreaProvider>
        <Stack screenOptions={{ headerShown: false }} />
      </SafeAreaProvider>
    </LanguageProvider>
  );
}