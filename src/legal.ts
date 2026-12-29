import {
  COUNTRIES, DAY, FREE_PLANS_PER_MONTH, MAX_TRIP_DAYS, PLANS_PER_USER_PER_DAY, SESSION_LIFETIME, TRIAL_DAYS,
} from "./config";

export type LegalName = "terms" | "privacy" | "refunds";
export type LegalPage = {
  title: string;
  /** Shows a note at the top, and keeps live Stripe keys from selling anything. */
  placeholder: boolean;
  sections: { heading: string; text: string }[];
};

const countries = new Intl.ListFormat("en-AU").format(Object.values(COUNTRIES).map((c) => c.name));

/**
 * What the terms, privacy and refund pages say. This is placeholder text: it describes what Llama does, and has
 * "[To be decided]" wherever the owner has to decide something or get legal advice. A page is final once none of those are
 * left and its `placeholder` is false. Live Stripe keys can't sell Premium until all three are.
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
        text: `On the free plan, you can make as many trips as you like and ask for ${FREE_PLANS_PER_MONTH} AI plans each calendar month. With Premium, you can ask for ${PLANS_PER_USER_PER_DAY} AI plans a day and open any day of a trip in Google Maps. Optimised routes and offline trips are listed as part of Premium, but they aren't built yet.`,
      },
      {
        heading: "When Llama is busy",
        text: "There's a daily limit on AI plans across everyone who uses Llama, including people on Premium. If it's reached, you can ask again the next day.",
      },
      {
        heading: "Buying Premium",
        text: `Premium is sold in ${countries}, by the month or by the year. While it's open to new members, the Premium page shows the price in your country's currency. You pay through Stripe, by card, or with Apple Pay, Google Pay or Link where they're available.`,
      },
      {
        heading: "The free trial",
        text: `Each account gets one free trial of Premium, which lasts ${TRIAL_DAYS} days. You need a card to start it. When the trial ends, you're charged for your first month or year, unless you've cancelled.`,
      },
      {
        heading: "Renewals",
        text: "Premium renews every month or every year, depending on your plan, until you cancel. Your Account page shows your next payment and your receipts. Whether your price can change, and how you'd be told: [To be decided].",
      },
      {
        heading: "If a payment fails",
        text: "You keep Premium while the payment is tried again, and you can change your card on your Account page. If the payment never goes through, Premium ends.",
      },
      {
        heading: "Switching plan",
        text: "You can switch between monthly and yearly on your Account page. Moving to yearly starts a new year straight away, and the unused part of your month comes off the price. Moving to monthly happens when your year ends. If you switch during a free trial, you pay for the new plan when the trial ends.",
      },
      {
        heading: "Cancelling",
        text: "You can cancel Premium at any time. The Refunds and cancellation page explains how, and what happens next.",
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
        text: "When you ask for a code, we store your email address, your IP address and the time, to limit how many codes are sent. We delete that record when someone next asks for a code, once an hour has passed. We store the code in a scrambled form until you use it or ask for another.",
      },
      {
        heading: "Your trips",
        text: "We store each trip's destination, dates and plan, with any changes you make. We also store when you ask for each AI plan, to count it towards your limit. We clear those times after the month ends.",
      },
      {
        heading: "Your Premium membership",
        text: "When you start to buy Premium, we store the country you choose and the customer ID that Stripe gives you. Once you subscribe, we store your subscription's ID, plan, price, status and dates, whether you've had a free trial, and which emails we've sent you about it.",
      },
      {
        heading: "Your card",
        text: "You enter your card details in a form that comes from Stripe, so the full number never reaches Llama. Your Account page shows the type of card, its last four digits, when it expires and your receipts. We ask Stripe for these when you open the page, and don't store them.",
      },
      {
        heading: "Stripe, for payments",
        text: "We send Stripe your email address, your Llama account ID, and the plan and currency you choose. Stripe keeps your card and its country, and your name or address if Apple Pay, Google Pay or Link supplies one. On pages where you can pay or change your card, Stripe also collects information about your device and how you use the page, to help stop fraud.",
      },
      {
        heading: "Resend, for emails",
        text: "Resend sends our sign-in codes and our emails about Premium. It receives your email address and what each email says.",
      },
      {
        heading: "Claude, for writing plans",
        text: "Claude is an AI made by Anthropic. When you ask for a plan, we send it the destination you typed and your dates, but not your email address.",
      },
      {
        heading: "Cloudflare, for hosting",
        text: "Cloudflare runs the site and its database, so what we store is kept there. It tells us which country you seem to be in, so the Premium page can show the right prices. It also keeps logs of visits, which we use to find faults. These can include your IP address and the address of each page you open.",
      },
      {
        heading: "Google Maps",
        text: "If you open a day of a trip in Google Maps, Google receives the names of that day's stops and the place you're visiting.",
      },
      {
        heading: "Cookies",
        text: `Llama sets one cookie, called llama_session. It keeps you signed in for up to ${SESSION_LIFETIME / DAY} days, and is removed when you sign out. Stripe may set its own cookies on pages where you can pay or change your card. Which ones, and how long they last: [To be decided].`,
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
        text: "You can cancel at any time on your Account page. You keep Premium until the end of the month or year you've paid for, and you won't be charged again. Your trips stay in your account.",
      },
      {
        heading: "Cancelling during a free trial",
        text: "If you cancel before the trial ends, you won't be charged. You keep Premium until then.",
      },
      {
        heading: "Cancelling when a payment is due",
        text: "If your latest payment hasn't gone through when you cancel, Premium ends straight away and we don't try your card again.",
      },
      {
        heading: "If you change your mind",
        text: "Until Premium ends, you can choose Keep Premium on your Account page to carry on as before.",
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

/** Whether a page still needs work. Anything unclear counts, because a page that isn't ready must never let a live key sell. */
const isUnfinished = ({ placeholder, sections }: LegalPage): boolean =>
  placeholder !== false || sections.length === 0
  || sections.some(({ heading, text }) => !heading.trim() || !text.trim() || /to\s+be\s+decided/i.test(`${heading}\n${text}`));

/** The pages that must be written before a live Stripe key may sell anything. */
export const unfinishedPages = (): LegalName[] =>
  (Object.keys(LEGAL) as LegalName[]).filter((name) => isUnfinished(LEGAL[name]));
