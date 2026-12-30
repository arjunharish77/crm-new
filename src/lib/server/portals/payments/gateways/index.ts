import type { Gateway } from "@/lib/portals/payments";
import { cashfree } from "./cashfree";
import { juspay } from "./juspay";
import { payu } from "./payu";
import { razorpay } from "./razorpay";
import { stripe } from "./stripe";
import type { GatewayAdapter } from "./types";

export const ADAPTERS: Record<Gateway, GatewayAdapter> = { RAZORPAY: razorpay, CASHFREE: cashfree, PAYU: payu, STRIPE: stripe, JUSPAY: juspay };
export * from "./types";
