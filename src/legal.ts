/** The owner writes these. Live Stripe keys are refused while any of them is empty. */
export const LEGAL: Record<"terms" | "privacy" | "refunds", { title: string; text: string | null }> = {
  terms: { title: "Terms of service", text: null },
  privacy: { title: "Privacy policy", text: null },
  refunds: { title: "Refunds and cancellation", text: null },
};
