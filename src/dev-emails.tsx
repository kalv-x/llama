import { codeEmail } from "./auth";
import { type Billing, isLive } from "./billing";
import { COUNTRIES, DAY, type Env, TRIAL_DAYS } from "./config";
import { yearAfter } from "./dates";
import { compose, type Message, renewalEmail, savedPayment, startedEmail, trialEmail } from "./emails";
import { Layout, type Site } from "./pages";

type Preview = { name: string; when: string; subject: string; text: string; html?: string };

/** What someone without Premium sees: a yearly plan in Australia. */
const SAMPLE = {
  userId: "", stripeCustomerId: "", stripeSubscriptionId: "", status: "trialing", plan: "yearly", amount: COUNTRIES.AU.yearly,
  currency: COUNTRIES.AU.currency, currentPeriodEnd: null, cancelAt: null, nextPlan: null, nextAmount: null, nextChangeAt: null,
  country: "AU", startedEmailFor: null, trialEmailFor: null, renewalEmailFor: null, trialUsedAt: null, updatedAt: 0,
} satisfies Billing;

/**
 * Every email, written by the code that sends them, from what is saved about someone. An email that doesn't fit where
 * they are now, such as one about a trial that is over, is written as if they had just started.
 */
export async function previewEmails(env: Env, billing: Billing | null, now: number): Promise<{ sample: boolean; emails: Preview[] }> {
  const own = billing && isLive(billing.status) && savedPayment(billing, now) ? billing : null;
  const member: Billing = own ?? SAMPLE;

  /** Them on a trial, or on a plan they've paid for. */
  const as = (status: "trialing" | "active", changes: Partial<Billing> = {}): Billing => {
    if (own?.status === status && (!changes.plan || changes.plan === own.plan)) return own;
    const plan = changes.plan ?? member.plan;
    const end = status === "trialing" ? now + TRIAL_DAYS * DAY : plan === "yearly" ? yearAfter(now) : now + 30 * DAY;
    return { ...member, cancelAt: null, nextPlan: null, nextAmount: null, nextChangeAt: null, currentPeriodEnd: end, ...changes, status };
  };
  const trial = as("trialing"), paid = as("active");
  // Only yearly plans get an email before they renew.
  const { yearly, currency } = COUNTRIES[member.country];
  const renewing = as("active", { plan: "yearly", ...(member.plan !== "yearly" && { amount: yearly, currency }) });

  const next = (who: Billing, daysBefore?: number) => savedPayment(who, daysBefore ? who.currentPeriodEnd! - daysBefore * DAY : now)!;
  const write = async (name: string, when: string, message: Message): Promise<Preview> => ({ name, when, ...await compose(env, message) });
  return {
    sample: !own,
    emails: [
      { name: "code", when: "When someone signs in", ...codeEmail("123456") },
      await write("trial-started", "When a free trial starts", startedEmail(trial, { latestBill: null }, next(trial))),
      await write("paid", "When someone pays straight away, because they've had a trial before",
        startedEmail(paid, { latestBill: { id: "", status: "paid", amountDue: paid.amount! } }, next(paid))),
      await write("trial-ending", "The day before a trial ends", trialEmail(next(trial, 1), "tomorrow")),
      await write("renewal", "14 days before a yearly plan renews", renewalEmail(next(renewing, 14))),
    ],
  };
}

/** The same email, except that its button opens a new tab, as it would from a mail app. The site can't be shown in a frame. */
export const forFrame = (html: string): string => html.replace("<head>", '<head>\n<base target="_blank">');

export const EmailsPage = ({ site, sample, emails }: { site: Site; sample: boolean; emails: Preview[] }) => (
  <Layout site={site} title="Emails | Llama">
    <h1>The emails Llama sends</h1>
    <p class="lead">
      {sample ? "These have sample details. Sign in as someone with Premium to see theirs."
        : "These have your own plan, price and dates. Any that don't apply to you now are written as if you'd just started."}
      {" "}Nothing is sent from here. Credit and money owed aren't included.
    </p>
    {emails.map(({ name, when, subject }) => (
      <section class="email">
        <h2>{when}</h2>
        <p>Subject: <strong>{subject}</strong></p>
        <iframe src={`/dev/emails/${name}`} title={`The email: ${subject}`} loading="lazy"></iframe>
      </section>
    ))}
  </Layout>
);
