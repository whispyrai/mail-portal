import { explainFailedDelivery, type DeliveryFailureExplanation } from "../../shared/delivery-failure.ts";
import { canRetryFailedDelivery, type OutboundDeliveryRecord } from "./outbound-delivery-contract.ts";

/** The plain account of one failed, bounced or unconfirmed delivery. */
export function explainDeliveryFailure(delivery: OutboundDeliveryRecord): DeliveryFailureExplanation {
	return explainFailedDelivery(delivery, canRetryFailedDelivery(delivery.lastErrorCode));
}
