import { useQuery } from "@tanstack/react-query";
import { accountApi } from "../../shared/account-api";
export { useCurrentActor } from "./push";

export const accountKey = ["account"] as const;

export function useAccount() {
	return useQuery({ queryKey: accountKey, queryFn: accountApi.get });
}
