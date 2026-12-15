import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AccountResponse, UpdatePreferencesRequest } from "../../shared/account";
import { accountApi } from "../../shared/account-api";
import { setThemePreference } from "~/lib/theme";
export { useCurrentActor } from "./push";

export const accountKey = ["account"] as const;

export function useAccount(enabled = true) {
	return useQuery({ queryKey: accountKey, queryFn: accountApi.get, enabled });
}

/** Saves the person's preferences on the account, so every device follows them, and applies the theme here at once. */
export function useSavePreferences() {
	const cache = useQueryClient();
	return useMutation({
		mutationFn: (input: UpdatePreferencesRequest) => accountApi.updatePreferences(input),
		onSuccess: (preferences) => {
			cache.setQueryData<AccountResponse>(accountKey, (previous) => previous && ({ ...previous, preferences }));
			setThemePreference(preferences.theme);
		},
	});
}
