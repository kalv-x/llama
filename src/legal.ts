import {
  COUNTRIES, DAY, FREE_PLANS_PER_MONTH, MAX_TRIP_DAYS, PLANS_PER_USER_PER_DAY, SESSION_LIFETIME, TRIAL_DAYS,
} from "./config";

/** Every page there must be. The check for live keys goes through this list, so one that is missing counts too. */
export const LEGAL_NAMES = ["terms", "privacy", "refunds"] as const;
export type LegalName = (typeof LEGAL_NAMES)[number];
export type LegalPage = {
  title: string;
  /** Shows a note at the top, and keeps live Stripe keys from selling anything. */
  placeholder: boolean;
  sections: { heading: string; text: string }[];
};

const countries = new Intl.ListFormat("en-AU").format(Object.values(COUNTRIES).map((c) => c.name));

/**
 * What the terms, privacy and refund pages say. For now this is placeholder text: it describes what Llama does, and has
 * "[To be decided]" wherever the owner has to decide something or get legal advice.
 *
 * To make a page final:
 * 1. Check that every sentence is still true, and replace each "[To be decided]" with your own words. You can change, add
 *    and remove sections.
 * 2. Leave no square brackets anywhere on the page. They are how the site tells that something is still missing.
 * 3. Change `placeholder: true` to `placeholder: false`. The note at the top of the page goes away.
 *
 * Until all three pages are final, nobody can buy Premium with a live Stripe key, and the log says which page is holding it
 * up and why.
 */
export const LEGAL: Record<LegalName, LegalPage> = {
  terms: {
    title: "Terms of service",
    placeholder: true,
    sections: [
      {
        heading: "Who runs Llama",
        text: "The name and address of the business behind Llama: [To be decided].",
      },
      {
        heading: "What Llama does",
        text: `Llama writes a day-by-day plan for a trip of up to ${MAX_TRIP_DAYS} days, once you say where you're going and when. You can edit the plan, or start with a blank trip and fill it in yourself. Llama uses AI to write plans, and it can get things wrong. Check anything you're relying on before you book or travel.`,
      },
      {
        heading: "Your account",
        text: "You sign in with a code we send to your email address, so there's no password. Anyone who can read your email can sign in as you, so keep it secure. How old you must be to have an account: [To be decided].",
      },
      {
        heading: "Your trips",
        text: "Who owns the plans, and what you add to them: [To be decided].",
      },
      {
        heading: "Free and Premium",
        text: `On the free plan, you can make as many trips as you like and ask for up to ${FREE_PLANS_PER_MONTH} AI plans each calendar month. With Premium, you can ask for up to ${PLANS_PER_USER_PER_DAY} in any 24 hours, and open any day of a trip in Google Maps. Optimised routes and offline trips are listed as part of Premium, but they aren't built yet.`,
      },
      {
        heading: "When Llama is busy",
        text: "Everyone who uses Llama shares a limit on AI plans over any 24 hours, including people on Premium. While it's reached, nobody can get a new AI plan. You can still make a blank trip.",
      },
      {
        heading: "Buying Premium",
        text: `When Premium is on sale, people in ${countries} can buy it by the month or by the year. The Premium page then shows the price in your country's currency. You pay through Stripe, by card, or with Apple Pay, Google Pay or Link where they're available.`,
      },
      {
        heading: "The free trial",
        text: `Premium starts with a free trial of ${TRIAL_DAYS} days if your account hasn't had one before. You need a card to start it. When the trial ends, you're charged for your first month or year, unless you've cancelled.`,
      },
      {
        heading: "Renewals",
        text: "Premium renews every month or every year, depending on your plan, until you cancel. If you have Premium, your Account page shows your next payment and your receipts. Whether your price can change, and how you'd be told: [To be decided].",
      },
      {
        heading: "If a payment fails",
        text: "If you have Premium and a payment fails, you keep Premium while the payment is tried again. You can add a new card or use a saved one on your Account page. If the payment never goes through, Premium ends.",
      },
      {
        heading: "Switching plan",
        text: "If you have Premium, you can switch between monthly and yearly on your Account page. Moving to yearly starts a new year straight away, and the unused part of your month comes off the price. Moving to monthly happens when your year ends. If you switch during a free trial, you pay for the new plan when the trial ends.",
      },
      {
        heading: "Cancelling",
        text: "If you have Premium, you can cancel it at any time. The Refunds and cancellation page explains how, and what happens next.",
      },
      {
        heading: "Rules for using Llama",
        text: "What isn't allowed, and when we can close an account: [To be decided].",
      },
      {
        heading: "If something goes wrong",
        text: "What we're responsible for, and any limits on that: [To be decided].",
      },
      {
        heading: "The law that applies",
        text: "Which country's law covers these terms: [To be decided].",
      },
      {
        heading: "Changes to these terms",
        text: "When these terms start, and how you'll hear about changes: [To be decided].",
      },
      {
        heading: "Contact",
        text: "How to get in touch with us: [To be decided].",
      },
    ],
  },
  privacy: {
    title: "Privacy policy",
    placeholder: true,
    sections: [
      {
        heading: "Who looks after your information",
        text: "The business responsible for it, and how to contact us about privacy: [To be decided].",
      },
      {
        heading: "Your account",
        text: "We store your email address and when you first signed in.",
      },
      {
        heading: "Sign-in codes",
        text: "When you ask for a code, we store your email address, your IP address and the time, to limit how many codes are sent. We also store your email address with a scrambled copy of the code, which we delete when you use it. We clear out what's left the next time anyone asks for a code: records of requests over an hour old, and codes that expired over an hour ago.",
      },
      {
        heading: "Staying signed in",
        text: "When you sign in, we store a record that matches a cookie in your browser, so we can recognise you. We delete it when you sign out. If you don't, we delete it the next time anyone signs in after it has expired.",
      },
      {
        heading: "Your trips",
        text: "We store each trip's destination, dates and plan, with any changes you make. We also store when you ask for each AI plan, to count it towards the limits. Once the month has ended, we delete those times the next time anyone asks for an AI plan, apart from any in the last 24 hours.",
      },
      {
        heading: "Your Premium membership",
        text: "When you start to buy Premium, which can be as soon as you point at the button, we store the country you choose and the customer ID that Stripe gives you. Once you subscribe, we store your subscription's ID, plan, price, status and dates, whether you've had a free trial, and which emails we've sent you about it.",
      },
      {
        heading: "Your card",
        text: "You enter your card details in a form that comes from Stripe, so the full number never reaches Llama. If you save a card, Stripe keeps it, not Llama, until you remove it on your Account page. A card you don't save stays with Stripe as part of your payment records, but Llama doesn't offer it again. Your Account page shows the cards you've saved and, if you have Premium, the one you pay with: the type of card, its last four digits and when it expires. It also shows your receipts. We ask Stripe for these when you open the page, and don't store them.",
      },
      {
        heading: "Stripe, for payments",
        text: "When you start to buy Premium, we send Stripe your email address, your Llama account ID, and the plan, country and currency you choose. If you came from a trip, we also send that trip's ID, so you can go back to it after paying. Stripe keeps your card and its country, and your name or address if Apple Pay, Google Pay or Link supplies one. If you pay or add a card on Stripe's own page instead of ours, such as with JavaScript turned off, it also asks for the name on the card. On pages where you can pay or add a card, Stripe also collects information about your device and how you use the page, to help stop fraud.",
      },
      {
        heading: "Resend, for emails",
        text: "Resend sends our sign-in codes and any emails about Premium. It receives your email address and what each email says.",
      },
      {
        heading: "Claude, for writing plans",
        text: "Claude is an AI made by Anthropic. When you ask for a plan, we send it the destination you typed and your dates, but not your email address.",
      },
      {
        heading: "Cloudflare, for hosting",
        text: "Cloudflare runs the site and its database, so what we store is kept there. It tells us which country you seem to be in, which we use to choose the prices to show when Premium is on sale. It also keeps logs of visits, which we use to find faults. These can include your IP address and the address of each page you open.",
      },
      {
        heading: "Google Maps",
        text: "If you open a day of a trip in Google Maps, Google receives the names of that day's stops and the place you're visiting.",
      },
      {
        heading: "Cookies",
        text: `Llama sets one cookie, called llama_session. It keeps you signed in for up to ${SESSION_LIFETIME / DAY} days, or until you sign out. Stripe may set its own cookies on pages where you can pay or add a card. Which ones, and how long they last: [To be decided].`,
      },
      {
        heading: "Deleting your information",
        text: "You can delete a trip yourself. There isn't a way to delete your account on the site yet. How to ask us to delete it, and how long information stays in backups and logs: [To be decided].",
      },
      {
        heading: "Where your information is kept",
        text: "The countries it's stored in or sent to: [To be decided].",
      },
      {
        heading: "Your rights",
        text: "How to see or correct your information, how to make a complaint, and which laws apply: [To be decided].",
      },
      {
        heading: "Changes to this policy",
        text: "When this policy starts, and how you'll hear about changes: [To be decided].",
      },
    ],
  },
  refunds: {
    title: "Refunds and cancellation",
    placeholder: true,
    sections: [
      {
        heading: "Cancelling Premium",
        text: "If you have Premium, you can cancel at any time on your Account page. You keep Premium until the end of the month or year you've paid for, and you won't be charged again. Your trips stay in your account.",
      },
      {
        heading: "Cancelling during a free trial",
        text: "If you cancel before the trial ends, you won't be charged. You keep Premium until then.",
      },
      {
        heading: "Cancelling when a payment is due",
        text: "If any payment hasn't gone through when you cancel, or one is about to be taken, Premium ends straight away and you won't be charged for it.",
      },
      {
        heading: "If you change your mind",
        text: "Until Premium ends, you can choose Keep Premium on your Account page. You stay on the plan you have now. If you had planned a switch to monthly, cancelling called it off, so you need to choose it again.",
      },
      {
        heading: "Refunds",
        text: "Cancelling stops future payments, but doesn't refund earlier ones by itself. When we give a refund, and how long you have to ask for one: [To be decided].",
      },
      {
        heading: "Asking for a refund",
        text: "How to ask, and how long an answer takes: [To be decided].",
      },
      {
        heading: "Premium after a refund",
        text: "Whether you keep Premium once a payment is refunded: [To be decided].",
      },
      {
        heading: "Your legal rights",
        text: "What the law gives you as well as what's on this page: [To be decided].",
      },
    ],
  },
};

/** Why a page isn't final, or null if it is. Anything unclear counts, because an unfinished page must never let a live key sell. */
function whatIsLeft(page: Partial<LegalPage> | undefined): string | null {
  if (!page) return "is missing";
  if (page.placeholder !== false) return "is still marked as a placeholder";
  if (!page.title?.trim()) return "has no title";
  if (!page.sections?.length) return "has no sections";
  if (page.sections.some((s) => !s?.heading?.trim() || !s.text?.trim())) return "has a section with an empty heading or no text";
  const words = [page.title, ...page.sections.flatMap((s) => [s.heading, s.text])];
  return words.some((text) => /[[\]]/.test(text)) ? "still has square brackets" : null;
}

/** Which pages aren't final and why, such as "terms has no sections". Null if they all are. */
export function legalProblem(): string | null {
  const problems = LEGAL_NAMES.flatMap((name) => {
    const left = whatIsLeft(LEGAL[name]);
    return left ? `${name} ${left}` : [];
  });
  return problems.join(", ") || null;
}
