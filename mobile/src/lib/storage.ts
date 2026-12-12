import * as SecureStore from "expo-secure-store";
import { resolveDesktopOrigin } from "./connection";

/** SecureStore keys; `desktop-origin` is kept from the archived app for continuity. */
const ORIGIN_KEY = "desktop-origin";
const TOKEN_KEY = "desktop-token";
const LAN_KEY = "desktop-lan";

/** Desktop connection chosen on the Connect screen.
 * @property origin Validated desktop origin.
 * @property token Pairing token, or null when the desktop needs no token.
 * @property allowLan User's opt-in to http origins on private LAN ranges.
 */
export type DesktopConnection = {
  origin: string;
  token: string | null;
  allowLan: boolean;
};

/** Persist the desktop connection in the platform secure store.
 * @param connection Validated origin, optional pairing token, and LAN choice.
 * @returns Promise that resolves once every key is written.
 */
export async function saveConnection(
  connection: DesktopConnection,
): Promise<void> {
  await SecureStore.setItemAsync(ORIGIN_KEY, connection.origin);
  await SecureStore.setItemAsync(LAN_KEY, connection.allowLan ? "1" : "0");
  if (connection.token)
    await SecureStore.setItemAsync(TOKEN_KEY, connection.token);
  else await SecureStore.deleteItemAsync(TOKEN_KEY);
}

/** Read the stored desktop connection, revalidating the origin.
 * @returns Promise that resolves to the connection, or null when nothing
 *   valid is stored — including origins that no longer pass the connection
 *   rules for their stored LAN choice.
 */
export async function loadConnection(): Promise<DesktopConnection | null> {
  const [origin, token, lan] = await Promise.all([
    SecureStore.getItemAsync(ORIGIN_KEY),
    SecureStore.getItemAsync(TOKEN_KEY),
    SecureStore.getItemAsync(LAN_KEY),
  ]);
  if (!origin) return null;
  const allowLan = lan === "1";
  try {
    return {
      origin: resolveDesktopOrigin(origin, { allowLan }),
      token: token || null,
      allowLan,
    };
  } catch {
    return null;
  }
}