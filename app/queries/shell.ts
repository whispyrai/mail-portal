import { useQuery } from "@tanstack/react-query";
import { accountApi } from "../../shared/account-api";
export { useCurrentActor } from "./push";

export const accountKey = ["account"] as const;

export function useAccount(enabled = true) {
	return useQuery({ queryKey: accountKey, queryFn: accountApi.get, enabled });
}
