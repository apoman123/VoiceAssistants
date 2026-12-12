import { useEffect, useRef, useState } from "react";
import { Alert, AppState, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { router } from "expo-router";
import { requestRecordingPermissionsAsync } from "expo-audio";
import { WebView } from "react-native-webview";
import { allowsNavigation, buildConsoleUrl } from "../lib/connection";
import { useLanguage } from "../lib/i18n";
import { loadConnection, type DesktopConnection } from "../lib/storage";
import { Action } from "../components/Action";
import { styles } from "../components/styles";

/** Host the desktop-served console in a navigation-restricted WebView.
 * @returns Toolbar plus a WebView that loads `<origin>/m` with the pairing
 *   token carried as a URL fragment, restricted to the validated origin.
 */
export default function ConsoleScreen() {
  const [connection, setConnection] = useState<DesktopConnection | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [canGoBack, setCanGoBack] = useState(false);
  const [viewKey, setViewKey] = useState(0);
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  const web = useRef<WebView<unknown>>(null);
  const { L } = useLanguage();

  useEffect(() => {
    let active = true;
    loadConnection()
      .then((saved) => {
        if (!active) return;
        if (saved) setConnection(saved);
        else router.replace("/");
      })
      .catch(() => {
        if (active) router.replace("/");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active")
        web.current?.injectJavaScript(
          "window.dispatchEvent(new Event('pagehide'));true;",
        );
      setForeground(state === "active");
    });
    return () => subscription.remove();
  }, []);

  /** Request native microphone permission after an explicit tap.
   * @returns Promise that reports the result; the desktop page starts recording.
   */
  async function microphone() {
    try {
      const permission = await requestRecordingPermissionsAsync();
      Alert.alert(
        L("麥克風", "Microphone"),
        permission.granted
          ? L(
              "已允許。請在控制台按下語音或 Haru 按鈕開始。",
              "Allowed. Start voice or Haru from the console.",
            )
          : L(
              "尚未允許，請在系統設定開啟麥克風權限。",
              "Allow microphone access in system settings.",
            ),
      );
    } catch {
      Alert.alert(L("麥克風無法使用", "Microphone unavailable"));
    }
  }

  /** Remount the console WebView against the same validated origin.
   * @returns void. Clears errors and reloads `<origin>/m` with stored cookies.
   */
  function retry() {
    if (!connection) return;
    setError("");
    setLoading(true);
    setViewKey((value) => value + 1);
  }

  if (!connection) return null;

  const origin = connection.origin;
  const consoleUrl = buildConsoleUrl(origin, connection.token);
  const whitelist = connection.allowLan
    ? ["https://*", `http://${new URL(origin).host}*`]
    : ["https://*"];

  return (
    <SafeAreaView
      style={styles.screen}
      edges={["top", "bottom", "left", "right"]}
    >
      <StatusBar style="light" />
      <View style={styles.toolbar}>
        <Action
          title={L("返回", "Back")}
          onPress={() => {
            if (canGoBack) web.current?.goBack();
          }}
        />
        <Action title={L("重連", "Retry")} onPress={retry} />
        <Action
          title={L("麥克風", "Mic")}
          onPress={() => {
            void microphone();
          }}
        />
        <Action
          title={L("狀態", "Status")}
          onPress={() => {
            router.push("/status");
          }}
        />
      </View>
      <Text style={styles.host} numberOfLines={1}>
        {origin}
      </Text>
      {loading && (
        <Text style={styles.status}>
          {L("正在連接桌機…", "Connecting to your desktop…")}
        </Text>
      )}
      {!!error && (
        <View style={styles.errorBox}>
          <Text style={styles.error}>{error}</Text>
          <Action
            title={L("回到連線設定", "Connection settings")}
            onPress={() => {
              router.replace("/");
            }}
          />
        </View>
      )}
      {foreground ? (
        <WebView<unknown>
          ref={web}
          key={viewKey}
          style={styles.webview}
          source={{ uri: consoleUrl }}
          originWhitelist={whitelist}
          mixedContentMode="never"
          thirdPartyCookiesEnabled={false}
          sharedCookiesEnabled
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          mediaCapturePermissionGrantType="grantIfSameHostElseDeny"
          onShouldStartLoadWithRequest={(request) =>
            allowsNavigation(request.url, origin)
          }
          onLoadStart={() => setLoading(true)}
          onLoadEnd={() => setLoading(false)}
          onNavigationStateChange={(state) => setCanGoBack(state.canGoBack)}
          onError={() => {
            setLoading(false);
            setError(
              L(
                "無法連到桌機。請確認桌機未睡眠且服務已啟動；HTTPS 請確認 Tailscale，LAN http 請確認兩端在同一區域網路。",
                "Check that your desktop is awake with the server running. For HTTPS verify Tailscale; for LAN http verify both devices share the same local network.",
              ),
            );
          }}
          onHttpError={(event) => {
            if (event.nativeEvent.statusCode >= 500)
              setError(
                L(
                  "桌機服務發生錯誤，請稍後重連。",
                  "Desktop service error. Retry shortly.",
                ),
              );
          }}
        />
      ) : (
        <Text style={styles.status}>
          {L(
            "通話已暫停，回到 App 後可重新開始。",
            "Voice paused. Resume from the console when back in the app.",
          )}
        </Text>
      )}
    </SafeAreaView>
  );
}