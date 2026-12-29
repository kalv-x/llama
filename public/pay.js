// Opens a payment form in a pop-up, for any form with data-pay: to pay on the Premium page, or to change a card on the
// Account page. Stripe provides the card fields and the buttons for Link and wallets. The rest is Llama's, and its words
// come with the page. Without this file the same form leads to Stripe's own page, and it's also sent there if anything
// here can't load.
//
// Someone must never be able to pay in both places, so all of Stripe's is always taken away before the browser leaves.
(() => {
  const popup = document.querySelector("[data-pay-popup]");
  const part = (name) => popup.querySelector(`[data-pay-${name}]`);
  // Without that button, the page is from before Llama had its own form. Then this leaves it to Stripe's page.
  if (!popup || !part("confirm")) return;

  /** How long everything has to load, in milliseconds, before Stripe's own page is used instead. */
  const PATIENCE = 15_000;
  const forms = document.querySelectorAll("form[data-pay]");
  const panel = popup.querySelector("[role=dialog]");
  const closeButton = part("close"), payButton = part("confirm"), problem = part("problem");
  /** What shows until the card fields are ready, and what screen readers hear. */
  const outline = part("outline"), loading = part("loading");
  /** The card fields with all that goes below them, then the other ways to pay, which are the last part of that. */
  const main = part("form"), others = part("others");
  /** Where Stripe puts its fields and its buttons. */
  const cardPlace = part("card"), expressPlace = part("express");
  const usualProblem = problem.textContent, usualButton = payButton.textContent;
  /** Hides something that Stripe is still working on. It must keep its width, so it can't be `hidden`. */
  const WAITING = "pay-waiting";
  // Llama's own parts of the page, by name. Stripe puts its frames beside them, and a bank's approval step in one of
  // those must still work.
  const behind = document.querySelectorAll("body > :is(.skip, .test-site, header, main, footer)");

  const stripeLoaded = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://js.stripe.com/endive/stripe.js";
    script.onload = resolve;
    script.onerror = () => reject(new Error("Stripe's script didn't load"));
    document.head.append(script);
  }).then(() => Stripe(popup.dataset.key));
  stripeLoaded.catch(() => {}); // Dealt with once someone wants to pay.

  /** The try that the pop-up is open for, or null while it's closed. */
  let current = null;

  function open(form) {
    if (current) return;
    const attempt = current = { form, button: form.querySelector("button"), request: new AbortController(), pieces: [] };
    attempt.button.disabled = true;
    const plan = form.elements.plan?.value;
    payButton.textContent = usualButton;
    for (const summary of popup.querySelectorAll("[data-pay-plan]")) {
      summary.hidden = summary.dataset.payPlan !== plan;
      if (!summary.hidden && summary.dataset.payButton) payButton.textContent = summary.dataset.payButton;
    }
    setReady(false);
    others.classList.add(WAITING);
    problem.hidden = true;
    popup.hidden = false;
    panel.focus();
    for (const area of behind) area.inert = true;
    document.documentElement.classList.add("paying");

    attempt.timer = setTimeout(() => useStripesPage(attempt, new Error("Stripe's form took too long to load")), PATIENCE);
    load(attempt).catch((error) => useStripesPage(attempt, error));
  }

  /** Shows the form, or its outline until then. */
  function setReady(ready) {
    outline.hidden = loading.hidden = ready;
    main.classList.toggle(WAITING, !ready);
  }

  function close() {
    if (!current || current.paying || current.leaving) return;
    const { button } = current;
    end(current);
    current = null;
    popup.hidden = true;
    for (const area of behind) area.inert = false;
    document.documentElement.classList.remove("paying");
    button.disabled = false;
    button.focus();
  }

  /** Stops a try for good. From here on nobody can pay with it, whatever is still on its way. */
  function end(attempt) {
    attempt.over = true;
    clearTimeout(attempt.timer);
    attempt.request.abort();
    for (const piece of attempt.pieces) {
      try {
        piece.destroy();
      } catch (error) {
        console.error("Part of Stripe's form couldn't be closed:", error);
      }
    }
    cardPlace.replaceChildren();
    expressPlace.replaceChildren();
  }

  function useStripesPage(attempt, error) {
    // A payment that has begun may still go through, so it isn't cut off.
    if (attempt.over || attempt.paying) return;
    console.error("Using Stripe's page instead of the pop-up:", error);
    attempt.leaving = true;
    end(attempt);
    // Unlike pressing the button, this doesn't come back here.
    attempt.form.submit();
  }

  /** Asks Llama for a session while Stripe gets started, and shows the form once both are done. */
  function load(attempt) {
    const secret = askForSession(attempt);
    return Promise.all([secret, stripeLoaded.then((stripe) => showForm(attempt, stripe, secret))]);
  }

  /** Gives the session's secret. If there's nothing to pay, or the pop-up has been closed, there's never one to give. */
  async function askForSession(attempt) {
    const { form } = attempt;
    const response = await fetch(form.action, {
      method: "POST", headers: { Accept: "application/json" }, body: new URLSearchParams(new FormData(form)),
      signal: attempt.request.signal,
    });
    const { clientSecret, redirect } = (response.ok && await response.json()) || {};
    if (attempt.over) throw new Error("The pop-up was closed");
    if (redirect) {
      attempt.leaving = true;
      end(attempt);
      location.assign(redirect);
      throw new Error("There's nothing to pay here");
    }
    if (!clientSecret) throw new Error(`Llama's answer had no session (${response.status})`);
    return clientSecret;
  }

  async function showForm(attempt, stripe, secret) {
    if (attempt.over) return;
    const checkout = stripe.initCheckoutElementsSdk({ clientSecret: secret, elementsOptions: { appearance: appearance() } });
    const loaded = await checkout.loadActions();
    if (attempt.over) return;
    if (loaded.type !== "success") throw new Error(loaded.error.message);
    attempt.actions = loaded.actions;
    // Stripe says it won't confirm unless the page has read the total, so that people are shown it. The page has already
    // said the price in Llama's words, and Llama makes no session at any other.
    void loaded.actions.getSession().total?.total?.amount;

    // Llama's button is for the card alone, so nothing here offers to save it to Link.
    const card = addPiece(attempt, checkout.createPaymentElement({
      layout: "tabs", wallets: { link: "never", applePay: "never", googlePay: "never" },
    }));
    const ready = new Promise((resolve, reject) => {
      card.on("ready", resolve);
      card.on("loaderror", ({ error }) => reject(new Error(error.message)));
    });
    card.mount(cardPlace);
    offerOthers(attempt, checkout);
    await ready;
    if (attempt.over) return;
    clearTimeout(attempt.timer);
    setReady(true);
  }

  /** Notes something of Stripe's that goes on the page, to be taken away again. */
  function addPiece(attempt, piece) {
    attempt.pieces.push(piece);
    // Keys pressed inside Stripe's frames don't reach this page.
    piece.on("escape", () => attempt.over || close());
    return piece;
  }

  /** Link, Apple Pay and Google Pay, if any of them works here. Paying by card doesn't wait for them, or need them. */
  function offerOthers(attempt, checkout) {
    const failed = (error) => {
      if (attempt.over) return;
      others.classList.add(WAITING);
      console.error("Link and wallets can't be offered:", error);
    };
    try {
      const express = addPiece(attempt, checkout.createExpressCheckoutElement({
        paymentMethods: { link: "auto", applePay: "auto", googlePay: "auto", amazonPay: "never", klarna: "never", paypal: "never" },
      }));
      express.on("ready", ({ availablePaymentMethods: works }) => {
        if (!attempt.over) others.classList.toggle(WAITING, !Object.values(works ?? {}).some(Boolean));
      });
      express.on("loaderror", ({ error }) => failed(error));
      express.on("confirm", (event) => void pay(attempt, { expressCheckoutConfirmEvent: event }));
      express.mount(expressPlace);
    } catch (error) {
      failed(error);
    }
  }

  /**
   * Takes the payment, or saves the card. `how` is for a way other than the card fields. If it works, Stripe goes to the
   * page that finishes it. If not, Stripe says why. It can be asked for late, such as from a wallet's window that was
   * still open, so a try that is over takes and changes nothing. Nor does one that is already paying, so that a second
   * answer can't let someone close the pop-up while the first is on its way.
   */
  async function pay(attempt, ...how) {
    if (!attempt?.actions || attempt.over || attempt.paying) return;
    problem.hidden = true;
    setPaying(attempt, true);
    let why = usualProblem;
    try {
      const result = await attempt.actions.confirm(...how);
      if (result.type === "success") return;
      why = result.error.message || usualProblem;
    } catch (error) {
      console.error("Stripe couldn't confirm it:", error);
    }
    if (attempt.over) return;
    setPaying(attempt, false);
    problem.textContent = why;
    problem.hidden = false;
    problem.scrollIntoView({ block: "nearest" });
    // Disabling a button takes the focus off it. Stripe may have moved it to the field that's wrong.
    if (document.activeElement === document.body) payButton.focus();
  }

  /** Closing half way through would hide whether they paid, and paying another way could pay twice, so both have to wait. */
  function setPaying(attempt, paying) {
    attempt.paying = paying;
    closeButton.disabled = payButton.disabled = others.inert = paying;
    // Screen readers may skip everything outside a modal, and that's where Stripe opens a bank's approval step.
    if (paying) panel.removeAttribute("aria-modal");
    else panel.setAttribute("aria-modal", "true");
  }

  /** Llama's colours, corners and text size, from styles.css where it has names for them. */
  function appearance() {
    const { fontSize } = getComputedStyle(document.body), styles = getComputedStyle(document.documentElement);
    const colour = (name) => styles.getPropertyValue(name).trim();
    return {
      theme: "stripe", inputs: "spaced", labels: "above",
      variables: {
        colorPrimary: colour("--red"), colorText: colour("--ink"), colorDanger: colour("--red-dark"),
        colorBackground: "#ffffff", borderRadius: "3px", fontSizeBase: fontSize, fontFamily: "system-ui, sans-serif",
      },
    };
  }

  for (const form of forms) {
    // Some browsers remember that it was disabled when someone comes back to the page.
    form.querySelector("button").disabled = false;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      open(form);
    });
  }
  closeButton.addEventListener("click", close);
  payButton.addEventListener("click", () => void pay(current));
  addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
  });

  // They pressed the button before signing in, so it's as if they press it now, but only the first time.
  const address = new URL(location.href);
  if (forms.length > 0 && address.searchParams.get("pay") === "1") {
    address.searchParams.delete("pay");
    history.replaceState(history.state, "", address);
    open(forms[0]);
  }
})();
