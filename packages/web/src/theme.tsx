/**
 * @description: Provides the web theme context, persistence, and DOM synchronization for light and dark mode.
 * @footnote-scope: web
 * @footnote-module: WebThemeProvider
 * @footnote-risk: low - Theme state bugs affect presentation but do not corrupt core application data.
 * @footnote-ethics: low - Theme behavior influences accessibility expectations but does not process sensitive content.
 */

import {
    createContext,
    PropsWithChildren,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useState,
} from 'react';

// The theme toggle only ever switches between "light" and "dark" for now.
export type Theme = 'light' | 'dark';

// Public shape of our theme context so components can inspect or change the active mode.
interface ThemeContextValue {
    theme: Theme;
    toggleTheme: () => void;
    setTheme: (next: Theme) => void;
}

// Dedicate a storage key so the preference persists between visits.
const STORAGE_KEY = 'footnote-theme-preference';

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

const readPreference = (): Theme | null => {
    try {
        const stored = window.localStorage.getItem(STORAGE_KEY);
        return stored === 'light' || stored === 'dark' ? stored : null;
    } catch {
        return null;
    }
};

export const ThemeProvider = ({ children }: PropsWithChildren): JSX.Element => {
    const [preference, setPreference] = useState<Theme | null>(readPreference);
    // Start in light mode for new visitors, then follow system changes.
    const [automaticTheme, setAutomaticTheme] = useState<Theme>('light');
    const theme = preference ?? automaticTheme;

    const setTheme = useCallback((next: Theme) => {
        setPreference(next);
        try {
            window.localStorage.setItem(STORAGE_KEY, next);
        } catch {
            // Keep the choice in memory when the browser blocks storage.
        }
    }, []);

    useEffect(() => {
        document.documentElement.setAttribute('data-theme', theme);
    }, [theme]);

    useEffect(() => {
        if (preference || !window.matchMedia) {
            return;
        }
        const media = window.matchMedia('(prefers-color-scheme: dark)');
        const listener = (event: MediaQueryListEvent) => {
            setAutomaticTheme(event.matches ? 'dark' : 'light');
        };
        media.addEventListener('change', listener);
        return () => media.removeEventListener('change', listener);
    }, [preference]);

    const toggleTheme = useCallback(() => {
        setTheme(theme === 'light' ? 'dark' : 'light');
    }, [setTheme, theme]);

    const value = useMemo<ThemeContextValue>(
        () => ({
            theme,
            toggleTheme,
            setTheme,
        }),
        [setTheme, theme, toggleTheme]
    );

    return (
        <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
    );
};

export const useTheme = (): ThemeContextValue => {
    const context = useContext(ThemeContext);
    if (!context) {
        throw new Error('useTheme must be used inside a ThemeProvider');
    }

    return context;
};
