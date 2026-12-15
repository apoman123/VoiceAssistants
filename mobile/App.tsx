import "react-native-url-polyfill/auto";
import { useEffect, useState } from "react";
import {
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { router } from "expo-router";
import { resolveDesktopOrigin } from "./src/lib/connection";
import { loadConnection, saveConnection } from "./src/lib/storage";
import { useLanguage } from "./src/lib/i18n";
import { Action } from "./src/components/Action";
import { styles } from "./src/components/styles";

import notices from "./assets/third-party-notices.json";

/** Pair with a private desktop and open the VoiceAssistants Console screens.
 * @returns Native onboarding that validates the desktop origin, stores the
 *   connection in SecureStore, and routes to the console WebView screen.
 * The pairing token stays in the platform secure store and travels to the
 * desktop only as a URL fragment or Bearer header, never as a query string.
 */
export default function App() {
  const [showLicenses, setShowLicenses] = useState(false);
  const [address, setAddress] = useState("");
  const [allowLan, setAllowLan] = useState(false);
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const { setLanguage, L } = useLanguage();

  useEffect(() => {
    let active = true;
    loadConnection()
      .then((saved) => {
        if (!active || !saved) return;
        setAddress(saved.origin);
        setAllowLan(saved.allowLan);
      })
      .catch(() => {
        if (active)
          setError(
            L(
              "無法讀取已儲存的桌機設定，請重新輸入。",
              "Enter your desktop settings again.",
            ),
          );
      });
    return () => {
      active = false;
    };
    // This initial storage read must not re-run on language changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Validate the desktop address and store the connection for the console.
   * @returns Promise that stores the origin, token, and LAN choice, then opens
   *   the console screen.
   */
  async function connect() {
    try {
      const origin = resolveDesktopOrigin(address, { allowLan });
      const cleaned = token.trim();
      if (/\s/.test(cleaned))
        throw new Error(
          L(
            "配對 Token 不能包含空白。",
            "The pairing token cannot contain spaces.",
          ),
        );
      if (cleaned.length > 256)
        throw new Error(
          L("配對 Token 過長。", "The pairing token is too long."),
        );
      await saveConnection({ origin, token: cleaned || null, allowLan });
      setError("");
      router.push("/console");
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : L("無法連線。", "Unable to connect."),
      );
    }
  }

  return (
    <SafeAreaView
      style={styles.screen}
      edges={["top", "bottom", "left", "right"]}
    >
      <StatusBar style="light" />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          contentContainerStyle={styles.onboarding}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.heading}>
            <Image source={require("./assets/icon.png")} style={styles.icon} />
            <View>
              <Text style={styles.brand}>VOICEASSISTANTS CONSOLE</Text>
              <Text style={styles.caption}>HERMES × HARU</Text>
            </View>
          </View>
          <View style={styles.languages}>
            <Action title="中文" onPress={() => setLanguage("zh")} />
            <Action title="English" onPress={() => setLanguage("en")} />
          </View>
          <Text style={styles.title}>
            {L(
              "你的桌機助理，\n隨身連線。",
              "Your desktop assistant.\nWithin reach.",
            )}
          </Text>
          <Text style={styles.description}>
            {L(
              "預設以桌機 HTTPS 網址連線（例如 Tailscale）。手機與桌機在同一個區域網路時，可開啟下方 LAN 選項，改用 http 私人網址。",
              "By default, connect with your desktop HTTPS address (for example Tailscale). When both devices share a local network, enable the LAN option below to use a private http address.",
            )}
          </Text>
          <Text style={styles.label}>{L("桌機網址", "Desktop address")}</Text>
          <TextInput
            testID="desktop-address"
            accessibilityLabel={L("桌機網址", "Desktop address")}
            style={styles.input}
            value={address}
            onChangeText={setAddress}
            placeholder="https://desktop.example.ts.net"
            placeholderTextColor="#7996a8"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            textContentType="URL"
          />
          <View style={styles.switchRow}>
            <Switch
              value={allowLan}
              onValueChange={setAllowLan}
              accessibilityLabel={L("允許 LAN http", "Allow LAN http")}
              trackColor={{ true: "#52d8f0", false: "#294353" }}
              thumbColor={allowLan ? "#070e16" : "#96b3c4"}
            />
            <Text style={styles.switchLabel}>
              {L(
                "允許 LAN http（僅私人網段）",
                "Allow LAN http (private ranges only)",
              )}
            </Text>
          </View>
          <Text style={styles.hint}>
            {L(
              "私人網段：192.168.*、10.*、172.16–31.*。區域網路以外請使用 HTTPS。",
              "Private ranges only: 192.168.*, 10.*, 172.16-31.*. Use HTTPS anywhere off your local network.",
            )}
          </Text>
          <Text style={styles.label}>
            {L("配對 Token（可留空）", "Pairing token (optional)")}
          </Text>
          <TextInput
            accessibilityLabel={L("配對 Token", "Pairing token")}
            style={styles.input}
            value={token}
            onChangeText={setToken}
            placeholder={L(
              "桌機面板產生的 Token",
              "Token from the desktop panel",
            )}
            placeholderTextColor="#7996a8"
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={256}
            secureTextEntry
          />
          {!!error && (
            <Text accessibilityRole="alert" style={styles.error}>
              {error}
            </Text>
          )}
          <Action
            primary
            testID="connect-desktop"
            title={L("連接我的桌機", "Connect my desktop")}
            onPress={() => {
              void connect();
            }}
          />
          <Text style={styles.note}>
            {L(
              "配對 Token 來自桌機面板，會保存在這支手機的系統安全儲存體中，並只以網址片段（#token=…）或 Bearer 標頭傳送，不會出現在伺服器記錄。麥克風只在你授權並啟動通話時開啟；手機背景聆聽不包含在此版本。",
              "The pairing token comes from the desktop panel. It is kept in this phone's secure storage and sent only as a URL fragment (#token=…) or a Bearer header, never in server logs. Microphone capture starts only with permission and an active voice session. Background phone listening is not included.",
            )}
          </Text>
          <Action
            title={L("第三方授權", "Third-party licenses")}
            onPress={() => setShowLicenses(true)}
          />
        </ScrollView>
      </KeyboardAvoidingView>
      <Modal
        visible={showLicenses}
        onRequestClose={() => setShowLicenses(false)}
        animationType="none"
      >
        <SafeAreaView style={styles.screen}>
          <Action
            title={L("關閉", "Close")}
            onPress={() => setShowLicenses(false)}
          />
          <ScrollView contentContainerStyle={styles.onboarding}>
            {notices.map((item, index) => (
              <View key={index}>
                <Text style={styles.description}>
                  {item.name} {item.version} —{" "}
                  {typeof item.license === "string"
                    ? item.license
                    : "See upstream license"}
                </Text>
                <Text style={styles.note}>{item.notices.join("\n\n")}</Text>
              </View>
            ))}
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}