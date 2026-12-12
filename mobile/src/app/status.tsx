import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { router } from "expo-router";
import { useLanguage } from "../lib/i18n";
import { loadConnection, type DesktopConnection } from "../lib/storage";
import { summarizeStatus } from "../lib/status";
import { Action } from "../components/Action";
import { styles } from "../components/styles";

/** One status poll of the desktop link.
 * @property reachable Whether `/api/status` answered with a 2xx response.
 * @property httpStatus Raw HTTP status, or null when the request failed.
 * @property version Desktop version reported by the server, when present.
 * @property lastError Most recent desktop-side error, when reported.
 * @property failed True when the status request itself could not complete.
 */
type StatusReport = {
  reachable: boolean;
  httpStatus: number | null;
  version: string | null;
  lastError: string | null;
  failed: boolean;
};

/** Poll the desktop link status and show version plus last reported error.
 * @returns Status rows for `<origin>/api/status`; the stored pairing token,
 *   when present, is sent as a Bearer header.
 */
export default function StatusScreen() {
  const [connection, setConnection] = useState<DesktopConnection | null>(null);
  const [report, setReport] = useState<StatusReport | null>(null);
  const [checking, setChecking] = useState(false);
  const { L } = useLanguage();

  /** Poll the desktop status endpoint once with a bounded timeout.
   * @param target Stored connection to query.
   * @returns Promise that stores the rendered report; failures never throw.
   */
  const refresh = useCallback(async (target: DesktopConnection) => {
    setChecking(true);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetch(`${target.origin}/api/status`, {
          headers: target.token
            ? { Authorization: `Bearer ${target.token}` }
            : undefined,
          signal: controller.signal,
        });
        const summary = summarizeStatus(
          await response.json().catch(() => null),
        );
        setReport({
          reachable: response.ok,
          httpStatus: response.status,
          version: summary.version,
          lastError: summary.lastError,
          failed: false,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      setReport({
        reachable: false,
        httpStatus: null,
        version: null,
        lastError: null,
        failed: true,
      });
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    loadConnection()
      .then((saved) => {
        if (!active) return;
        if (saved) {
          setConnection(saved);
          void refresh(saved);
        } else router.replace("/");
      })
      .catch(() => {
        if (active) router.replace("/");
      });
    return () => {
      active = false;
    };
  }, [refresh]);

  return (
    <SafeAreaView
      style={styles.screen}
      edges={["top", "bottom", "left", "right"]}
    >
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.onboarding}>
        <Text style={styles.title}>{L("連線狀態", "Link status")}</Text>
        {!!connection && (
          <Text style={styles.host} numberOfLines={1}>
            {connection.origin}
          </Text>
        )}
        {checking && !report && (
          <Text style={styles.status}>
            {L("正在查詢桌機…", "Checking your desktop…")}
          </Text>
        )}
        {!!report && (
          <View>
            <Text style={report.reachable ? styles.ok : styles.bad}>
              {report.reachable
                ? L("桌機連線正常", "Desktop link is healthy")
                : L("無法連到桌機", "Cannot reach the desktop")}
            </Text>
            {report.failed && (
              <Text style={styles.error}>
                {L(
                  "狀態服務沒有回應，請確認桌機服務與網路。",
                  "The status service did not respond. Check the desktop server and network.",
                )}
              </Text>
            )}
            {report.httpStatus !== null && (
              <Text style={styles.value}>HTTP {report.httpStatus}</Text>
            )}
            <Text style={styles.label}>{L("桌機版本", "Desktop version")}</Text>
            <Text style={styles.value}>
              {report.version ?? L("未知", "unknown")}
            </Text>
            <Text style={styles.label}>{L("最近錯誤", "Last error")}</Text>
            <Text style={styles.value}>
              {report.lastError ?? L("無", "none")}
            </Text>
          </View>
        )}
        <View style={styles.row}>
          <Action
            title={L("重新整理", "Refresh")}
            onPress={() => {
              if (connection) void refresh(connection);
            }}
          />
          <Action
            title={L("返回主控台", "Back to console")}
            onPress={() => {
              router.back();
            }}
          />
        </View>
        <Action
          title={L("回到連線設定", "Connection settings")}
          onPress={() => {
            router.replace("/");
          }}
        />
      </ScrollView>
    </SafeAreaView>
  );
}