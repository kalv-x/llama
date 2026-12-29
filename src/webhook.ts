import Stripe from "stripe";
import { type Billing, idOf, isLive, sayPaidTooLate } from "./billing";
import { findSession } from "./checkout";
import { COUNTRIES, type Env } from "./config";
import { syncAndWelcome } from "./emails";
import { keepToTheirChoice, WITH_CARD } from "./saved-cards";
import { errorForLog, membersOn, RETRIES, salesProblem, stripeFor } from "./stripe";

/** What the webhook in Stripe must send. */
export const WEBHOOK_EVENTS: string[] = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
  "subscription_schedule.created",
  "subscription_schedule.updated",
  "subscription_schedule.released",
  "subscription_schedule.canceled",
  "subscription_schedule.completed",
  "subscription_schedule.aborted",
];

const reply = (status: 200 | 400 | 500 | 503, text: string) => new Response(text, { status });

/**
 * Takes an event from Stripe. Anyone can reach this address, so nothing is done unless the signature checks out.
 * The event only says which customer to ask Stripe about. `later` is given what can be done after Stripe has its answer.
 */
export async function handleWebhook(
  env: Env, body: string, signature: string | undefined, later?: (work: Promise<void>) => void,
): Promise<Response> {
  // Closing new sales doesn't stop this: members' subscriptions still change.
  if (!membersOn(env)) {
    // Without this line, the owner would only see Stripe's deliveries fail. A missing secret is just Premium being off.
    const problem = salesProblem(env);
    if (problem) console.error(`Webhook refused: ${problem}`);
    return reply(503, "Not available");
  }

  let event: Stripe.Event;
  try {
    event = await stripeFor(env).webhooks.constructEventAsync(
      body, signature ?? "", env.STRIPE_WEBHOOK_SECRET!, undefined, Stripe.createSubtleCryptoProvider(),
    );
  } catch (error) {
    // The error can hold the body and signature, so it isn't logged.
    console.error(error instanceof Stripe.errors.StripeSignatureVerificationError
      ? "Webhook refused: the signature didn't check out"
      : "Webhook refused: Stripe signed it, but it isn't an event Llama can read. Choose snapshot events, not thin ones, in Stripe.");
    return reply(400, "Bad request");
  }
  if (!WEBHOOK_EVENTS.includes(event.type)) return reply(200, "Ignored");

  const object = event.data.object as { id: string; customer?: string | { id: string } | null };
  const customerId = typeof object.customer === "string" ? object.customer : object.customer?.id;
  if (event.type === "checkout.session.completed") noteCountry(event.data.object, customerId);
  if (!customerId) {
    console.error(`Webhook ${event.type} ${event.id} has no customer`);
    return reply(200, "Ignored");
  }

  try {
    // It has one quick retry only. If that fails too, Stripe sends the event again.
    const billing = await syncAndWelcome(env, customerId, later);
    if (!billing) console.error(`Webhook ${event.type} ${event.id} is for customer ${customerId}, who isn't here`);
    else if (event.type === "invoice.paid") await notePaidTooLate(env, event.data.object, billing);
    else if (event.type === "checkout.session.completed" && event.data.object.mode === "setup") await correctCard(env, object.id, billing);
  } catch (error) {
    console.error(`Webhook ${event.type} ${event.id} failed for customer ${customerId}:`,
      errorForLog(error));
    return reply(500, "Something went wrong");
  }
  return reply(200, "OK");
}

/**
 * Tells the owner if a bill was paid after its subscription had ended. The event only says which bill to ask Stripe about.
 * If Stripe can't be asked this throws, so that the event is sent again.
 */
async function notePaidTooLate(env: Env, { id, parent }: Stripe.Invoice, billing: Billing): Promise<void> {
  const whose = parent?.subscription_details?.subscription;
  // Nearly always it's for the subscription they have now.
  if (!whose || (idOf(whose) === billing.stripeSubscriptionId && isLive(billing.status))) return;
  const bill = await stripeFor(env, RETRIES).invoices.retrieve(id, { expand: ["parent.subscription_details.subscription"] });
  const subscription = bill.parent?.subscription_details?.subscription, paidAt = bill.status_transitions.paid_at;
  if (!subscription || typeof subscription === "string" || subscription.ended_at === null) return;
  if (bill.status === "paid" && bill.amount_paid > 0 && paidAt !== null && paidAt >= subscription.ended_at) {
    sayPaidTooLate(billing.stripeCustomerId, bill.id);
  }
}

/**
 * Makes sure that a card added on the Account page is only offered again if they agreed. That's also done when they come
 * back, but they may not. If it fails this throws, so that the event is sent again.
 */
async function correctCard(env: Env, sessionId: string, { userId }: Billing): Promise<void> {
  const stripe = stripeFor(env, RETRIES), session = await findSession(stripe, sessionId, WITH_CARD);
  // The owner can also collect a card in other ways, and what was agreed there isn't known here.
  if (session?.client_reference_id === userId) await keepToTheirChoice(stripe, session);
}

/** Tells the owner about a sale to someone outside the countries Premium is sold in. */
function noteCountry(session: Stripe.Checkout.Session, customerId: string | undefined): void {
  const country = session.customer_details?.address?.country;
  if (!country || Object.hasOwn(COUNTRIES, country)) return;
  console.warn(`Checkout ${session.id} by customer ${customerId} is from ${country}, outside the launch countries`);
}
