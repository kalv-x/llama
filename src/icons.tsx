import type { Child } from "hono/jsx";

// Small line drawings. They only decorate the words beside them, so screen readers skip them.

const Icon = ({ children }: { children?: Child }) => (
  <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true">
    {children}
  </svg>
);

export const MapPin = () => (
  <Icon><path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z" /><circle cx="12" cy="10" r="2.5" /></Icon>
);
export const NewPlan = () => <Icon><path d="M4 5h16v15H4zM4 10h16M8 3v4M16 3v4M12 13v4M10 15h4" /></Icon>;
export const Route = () => (
  <Icon><circle cx="6" cy="19" r="2" /><circle cx="18" cy="5" r="2" /><path d="M8 19h7a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h7" /></Icon>
);
export const Phone = () => <Icon><path d="M7 3h10v18H7zM12 7v6M9.5 11l2.5 2.5 2.5-2.5M11 18h2" /></Icon>;

const Word = ({ children, y = 20.5, width, size = 12, fill }: { children: string; y?: number; width: number; size?: number; fill: string }) => (
  <text x="24" y={y} textLength={width} lengthAdjust="spacingAndGlyphs" text-anchor="middle" font-size={size} fill={fill}>{children}</text>
);

/** Simple drawings that bring each brand to mind, by the name Stripe has for it. Link isn't a card, but it's paid with like one. */
const LOGOS = new Map<string, Child>([
  ["amex", <><rect width="48" height="32" fill="#016fd0" /><Word width={36} fill="#fff">AMEX</Word></>],
  ["cartes_bancaires", <><rect width="48" height="32" fill="#15519c" /><rect x="24" width="24" height="32" fill="#2a9a48" /><Word width={24} size={16} y={22} fill="#fff">CB</Word></>],
  ["diners", <><circle cx="24" cy="16" r="10" fill="#0069aa" /><path d="M21.5 9.5a7 7 0 0 0 0 13zM26.5 9.5a7 7 0 0 1 0 13z" fill="#fff" /></>],
  ["discover", <><path d="M48 18v14H16c14-2 25-7 32-14z" fill="#f47216" /><Word width={38} size={9} y={17} fill="#1b2559">DISCOVER</Word></>],
  ["eftpos_au", <><Word width={34} fill="#1b2559">eftpos</Word><path d="M7 25h34" stroke="#e4002b" stroke-width="2" /></>],
  ["jcb", (
    <>
      <rect x="10" y="7" width="8" height="18" rx="2" fill="#0e4c96" /><rect x="20" y="7" width="8" height="18" rx="2" fill="#b80024" />
      <rect x="30" y="7" width="8" height="18" rx="2" fill="#007940" /><Word width={25} size={9} y={19} fill="#fff">JCB</Word>
    </>
  )],
  ["link", <><rect width="48" height="32" fill="#00d66f" /><path d="M20 8h5l5 8-5 8h-5l5-8z" fill="#011e0f" /></>],
  ["mastercard", (
    <>
      <circle cx="20" cy="16" r="8.5" fill="#eb001b" /><circle cx="28" cy="16" r="8.5" fill="#f79e1b" />
      <path d="M24 8.5a8.5 8.5 0 0 1 0 15 8.5 8.5 0 0 1 0-15z" fill="#ff5f00" />
    </>
  )],
  ["unionpay", <><path d="M12 6h9l-4 20H8z" fill="#e21836" /><path d="M21 6h10l-4 20H17z" fill="#00447c" /><path d="M31 6h9l-4 20h-9z" fill="#007b84" /></>],
  ["visa", <Word width={32} size={14} y={21} fill="#1434cb">VISA</Word>],
]);

/** The logo of a card, or a plain card if Llama has none for it. Its name is always beside it in words. */
export const CardLogo = ({ brand }: { brand: string }) => (
  <svg class="card-logo" viewBox="0 0 48 32" aria-hidden="true">
    {LOGOS.get(brand) ?? <><path d="M0 7h48v6H0z" fill="#1b2559" /><path d="M6 20h12M6 25h7" stroke="#8a92ab" stroke-width="2" /></>}
  </svg>
);

/** Every logo, for public/pay.js to copy beside a saved card. The one with no brand is for any other card. */
export const CardLogos = () => (
  <>{["", ...LOGOS.keys()].map((brand) => <template data-pay-logo={brand}><CardLogo brand={brand} /></template>)}</>
);

/** Beside each thing that a plan includes. */
export const Included = () => (
  <svg class="included" viewBox="0 0 20 20" aria-hidden="true"><path d="m4 10.5 4 4 8-9" /></svg>
);

/** Beside something that has just worked. The words say so too, so it's only for looks. */
export const Tick = () => (
  <svg class="tick" viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="12" /><path d="m6.8 12.4 3.5 3.5 7-7.4" />
  </svg>
);
