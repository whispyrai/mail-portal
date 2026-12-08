export type ThemePreference = "system" | "light" | "dark";
export type ThemeMode = "light" | "dark";

const KEY = "mail-portal:theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

export function resolveThemeMode(preference: string | null, systemDark: boolean): ThemeMode {
	return preference === "dark" || (preference !== "light" && systemDark) ? "dark" : "light";
}

// Seam: when the account API serves the person's theme, store it here on sign-in so every device follows it.
export function readThemePreference(): ThemePreference {
	const stored = localStorage.getItem(KEY);
	return stored === "light" || stored === "dark" ? stored : "system";
}

function applyTheme() {
	document.documentElement.dataset.mode = resolveThemeMode(readThemePreference(), matchMedia(DARK_QUERY).matches);
}

export function setThemePreference(preference: ThemePreference) {
	localStorage.setItem(KEY, preference);
	applyTheme();
}

/** Keeps <html data-mode> on the person's choice as the OS flips or another tab changes it. */
export function watchTheme() {
	const media = matchMedia(DARK_QUERY);
	const onStorage = (event: StorageEvent) => event.key === KEY && applyTheme();
	media.addEventListener("change", applyTheme);
	addEventListener("storage", onStorage);
	return () => {
		media.removeEventListener("change", applyTheme);
		removeEventListener("storage", onStorage);
	};
}

/** Inline in <head>, so the first paint is already in the right mode. */
export const themeBootScript = `document.documentElement.dataset.mode=(${resolveThemeMode})(localStorage.getItem(${JSON.stringify(KEY)}),matchMedia(${JSON.stringify(DARK_QUERY)}).matches)`;
