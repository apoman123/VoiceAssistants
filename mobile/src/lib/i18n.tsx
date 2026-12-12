import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

/** Native language preference; desktop page retains its own bilingual control. */
export type Language = "zh" | "en";

/** Shared native label translation context.
 * @property language Active native language.
 * @property setLanguage Switch the native language.
 * @property L Pick the zh or en label for the active language.
 */
export type LanguageContextValue = {
  language: Language;
  setLanguage: (next: Language) => void;
  L: (zh: string, en: string) => string;
};

const LanguageContext = createContext<LanguageContextValue | null>(null);

/** Provide the native language to every routed screen.
 * @param children Routed screens below the provider.
 * @returns Context provider wrapping the app stack.
 */
export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState<Language>("zh");
  const value = useMemo<LanguageContextValue>(
    () => ({
      language,
      setLanguage,
      L: (zh, en) => (language === "zh" ? zh : en),
    }),
    [language],
  );
  return (
    <LanguageContext.Provider value={value}>
      {children}
    </LanguageContext.Provider>
  );
}

/** Read the native language context.
 * @returns Context value with the language, its setter, and the L translator.
 * @throws Error When used outside LanguageProvider.
 */
export function useLanguage(): LanguageContextValue {
  const context = useContext(LanguageContext);
  if (!context) throw new Error("useLanguage requires LanguageProvider.");
  return context;
}