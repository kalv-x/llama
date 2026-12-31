// Opens a payment form in a pop-up, for any form with data-pay: to pay on the Premium page, or to add a card on the Account
// page. Stripe provides the card fields and the buttons for Link and wallets. The rest is Llama's, such as the list of saved
// cards and the box to save one, and its words come with the page. Without this file the same form leads to Stripe's own
// page, and it's also sent there if anything here can't load.
//
// Someone must never be able to pay in both places, so all of Stripe's is always taken away before the browser leaves.
(() => {
  const popup = document.querySelector("[data-pay-popup]");
  const part = (name) => popup.querySelector(`[data-pay-${name}]`);
  // Without that box, the page is from before Llama had this form. Then this leaves it to Stripe's page.
  if (!popup || !part("save")) return;

  /** How long everything has to load, in milliseconds, before Stripe's own page is used instead. */
  const PATIENCE = 15_000;
  /** How long an answer that was asked for before the press can still be used, in milliseconds. */
  const FRESH = 60_000;
  const forms = document.querySelectorAll("form[data-pay]");
  const panel = popup.querySelector("[role=dialog]");
  const closeButton = part("close"), payButton = part("confirm"), problem = part("problem");
  /** What shows until the card fields are ready, and what screen readers hear then and while a payment is on its way. */
  const outline = part("outline"), loading = part("loading"), progress = part("status");
  /** The card fields with all that goes below them, then the other ways to pay, which are the last part of that. */
  const main = part("form"), others = part("others");
  /** The card fields and the box to save the card, which only go with a new one. */
  const fields = part("fields"), saveBox = part("save");
  /** The saved cards to choose from. Only for buying, so null when adding a card. */
  const pick = part("pick"), newChoice = part("new");
  /** Where Stripe puts its fields and its buttons. */
  const cardPlace = part("card"), expressPlace = part("express");
  /** Where Llama is told whether to save the card. Undefined when buying, because then Stripe is told with the payment. */
  const agreeAt = popup.dataset.payAgree;
  /**
   * Where they pay from. When buying, they chose it on the page and it set the price, so Stripe's form doesn't ask again:
   * another answer there couldn't change the price. When adding a card, it's only what that form starts on.
   */
  const country = popup.dataset.payCountry, from = country && { address: { country } };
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
  /** What Llama was last asked for before a press, until a press uses it or asks for something else. */
  let early = null;
  /** The last answer asked for early, until it arrives. Closing the pop-up doesn't stop Llama working on it. */
  let unanswered = null;
  /** The contents that Llama has been asked for early, so that it's only done once for each. */
  const askedEarly = new Set();
  /** Whether the focus is only going back to where it was. */
  let returningFocus = false;

  const contentsOf = (form) => new URLSearchParams(new FormData(form)).toString();

  /**
   * Asks Llama for a session when someone seems about to press the button, which saves most of the wait. Whatever comes
   * of it, nothing happens until they press.
   */
  function askEarly(form) {
    if (current || returningFocus || navigator.connection?.saveData) return;
    const contents = contentsOf(form);
    if (askedEarly.has(contents)) return;
    askedEarly.add(contents);
    const answer = ask(form, contents);
    unanswered = answer;
    // If it failed, it's asked again if they press.
    answer.catch(() => {}).then(() => {
      if (unanswered === answer) unanswered = null;
    });
    early = { form, contents, answer, at: Date.now() };
  }

  /** Asks Llama for a session. Two made at once could each close the other's page, so one asked for early goes first. */
  async function ask(form, contents, signal) {
    if (unanswered) await unanswered.catch(() => {});
    signal?.throwIfAborted(); // They may have closed the pop-up meanwhile.
    const response = await fetch(form.action, {
      method: "POST", headers: { Accept: "application/json" }, body: new URLSearchParams(contents), signal,
    });
    const { clientSecret, redirect, cards } = (response.ok && await response.json()) || {};
    if (!clientSecret && !redirect) throw new Error(`Llama's answer had no session (${response.status})`);
    return { clientSecret, redirect, cards };
  }

  function open(form) {
    if (current) return;
    const attempt = current = {
      form, contents: contentsOf(form), button: form.querySelector("button"), request: new AbortController(), pieces: [],
      /** The saved cards they have, and the ID of the one they've chosen. Null means a new card. */
      cards: [], saved: null,
      /** Whether Stripe's card fields can be used, and why not if they failed while a new card wasn't being entered. */
      fieldsReady: false, fieldsFailed: null,
      /** What Llama has noted about saving the card, and the only answer it can still be given. Null while either will do. */
      agreed: false, fixed: null,
    };
    attempt.button.disabled = true;
    const plan = form.elements.plan?.value;
    attempt.words = usualButton;
    for (const summary of popup.querySelectorAll("[data-pay-plan]")) {
      summary.hidden = summary.dataset.payPlan !== plan;
      if (!summary.hidden && summary.dataset.payButton) attempt.words = summary.dataset.payButton;
    }
    payButton.textContent = attempt.words;
    // Nobody agrees to anything unless they tick it themselves, on this form.
    saveBox.checked = false;
    if (pick) offerSaved(attempt);
    setReady(false);
    fields.classList.remove(WAITING);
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

  /** Lists their saved cards, with the newest chosen. Without any there's nothing to choose. */
  function offerSaved(attempt) {
    for (const row of pick.querySelectorAll("[data-pay-row]")) row.remove();
    const logos = [...pick.querySelectorAll("[data-pay-logo]")];
    for (const { id, title, brand, expires } of attempt.cards) {
      const row = part("saved").content.firstElementChild.cloneNode(true);
      row.dataset.payRow = "";
      const logo = logos.find((l) => l.dataset.payLogo === brand) ?? logos.find((l) => l.dataset.payLogo === "");
      const [choice, name, date] = ["input", ".pay-name", ".pay-expires"].map((each) => row.querySelector(each));
      name.textContent = title;
      name.before(logo.content.cloneNode(true));
      date.textContent = expires;
      choice.checked = id === attempt.cards[0].id;
      choice.addEventListener("change", () => choose(attempt, id));
      part("last").before(row);
    }
    newChoice.checked = attempt.cards.length === 0;
    pick.hidden = attempt.cards.length === 0;
    attempt.saved = attempt.cards[0]?.id ?? null;
  }

  /** Chooses a saved card by its ID, or a new one with null. */
  function choose(attempt, saved) {
    if (attempt.over || attempt.paying) return;
    attempt.saved = saved;
    // It was about the other one.
    problem.hidden = true;
    if (saved === null && attempt.fieldsFailed) useStripesPage(attempt, attempt.fieldsFailed);
    else showChosen(attempt);
  }

  /** A saved card can be used at once. A new one needs the card fields, which show as an outline until they're ready. */
  function showChosen(attempt) {
    const isSaved = attempt.saved !== null;
    // They go on loading, so that they're there when someone wants them.
    fields.classList.toggle(WAITING, isSaved);
    setReady(isSaved || attempt.fieldsReady);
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
    returningFocus = true;
    button.focus();
    returningFocus = false;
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
    if (attempt.over) return;
    if (attempt.paying || attempt.saved !== null) {
      // A payment may still go through, so it isn't cut off. And a saved card can be used without the card fields.
      attempt.fieldsFailed = error;
      clearTimeout(attempt.timer);
      return;
    }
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
    const { form, contents } = attempt, asked = early;
    // Either it's used now, or it's for something else or too old. So it's never used twice.
    early = null;
    let answer = null;
    if (asked && asked.form === form && asked.contents === contents && Date.now() - asked.at < FRESH) {
      answer = await asked.answer.catch(() => null);
      // One that says something went wrong may not be so any more, and nobody was told about it.
      if (/[?&](problem|change)=/.test(answer?.redirect)) answer = null;
    }
    answer ??= await ask(form, contents, attempt.request.signal);
    const { clientSecret, redirect, cards } = answer;
    if (attempt.over) throw new Error("The pop-up was closed");
    if (redirect) {
      attempt.leaving = true;
      end(attempt);
      location.assign(redirect);
      throw new Error("There's nothing to pay here");
    }
    attempt.cards = cards ?? [];
    return clientSecret;
  }

  async function showForm(attempt, stripe, secret) {
    if (attempt.over) return;
    const checkout = stripe.initCheckoutElementsSdk({
      clientSecret: secret,
      // Otherwise Stripe goes by where they are now, and keeps that as their country.
      ...(from && { defaultValues: { billingAddress: from } }),
      elementsOptions: {
        appearance: appearance(),
        // Llama has its own list and box. When adding a card, Stripe has neither.
        ...(pick && { savedPaymentMethod: { enableSave: "never", enableRedisplay: "never" } }),
      },
    });
    const loaded = await checkout.loadActions();
    if (attempt.over) return;
    if (loaded.type !== "success") throw new Error(loaded.error.message);
    attempt.actions = loaded.actions;
    // Stripe says it won't confirm unless the page has read the total, so that people are shown it. The page has already
    // said the price in Llama's words, and Llama makes no session at any other.
    void loaded.actions.getSession().total?.total?.amount;
    if (attempt.cards.length > 0) {
      offerSaved(attempt);
      showChosen(attempt);
    }

    // Llama's button is for the card alone, so nothing here offers to save it to Link.
    const card = addPiece(attempt, checkout.createPaymentElement({
      layout: "tabs", wallets: { link: "never", applePay: "never", googlePay: "never" },
      ...(pick && from && { fields: { billingDetails: { address: { country: "never" } } } }),
    }));
    const ready = new Promise((resolve, reject) => {
      card.on("ready", resolve);
      card.on("loaderror", ({ error }) => reject(new Error(error.message)));
    });
    card.on("change", ({ complete }) => {
      if (attempt.over) return;
      attempt.complete = complete;
      // It was about what they had entered before, unless it's about a saved card.
      if (attempt.saved === null) problem.hidden = true;
    });
    card.mount(cardPlace);
    offerOthers(attempt, checkout);
    await ready;
    if (attempt.over) return;
    clearTimeout(attempt.timer);
    attempt.fieldsReady = true;
    attempt.fieldsFailed = null; // They only took too long.
    showChosen(attempt);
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
        // With "auto", Stripe leaves out Google Pay in Safari and Firefox, and Apple Pay everywhere on a computer but in Safari.
        paymentMethods: { link: "auto", applePay: "always", googlePay: "always", amazonPay: "never", klarna: "never", paypal: "never" },
        // One below another. Otherwise all but the first row would be hidden behind "Show more".
        layout: { maxColumns: 1, overflow: "never" },
      }));
      express.on("ready", ({ availablePaymentMethods: works }) => {
        if (!attempt.over) others.classList.toggle(WAITING, !Object.values(works ?? {}).some(Boolean));
      });
      express.on("loaderror", ({ error }) => failed(error));
      express.on("confirm", (event) => void pay(attempt, event));
      express.mount(expressPlace);
    } catch (error) {
      failed(error);
    }
  }

  /**
   * Takes the payment, or saves the card. `express` is Stripe's event if it's by Link or a wallet, not the card fields.
   * If it works, Stripe goes to the page that finishes it. It can be asked for late, such as from a wallet's window that
   * was still open, so a try that is over takes and changes nothing. Nor does one that is already paying, so that a
   * second answer can't let someone close the pop-up while the first is on its way.
   */
  async function pay(attempt, express) {
    if (!attempt?.actions || attempt.over || attempt.paying) return stopWallet(express);
    const saved = express ? null : attempt.saved, save = saveBox.checked;
    problem.hidden = true;
    setPaying(attempt, true);
    let why = usualProblem;
    try {
      const { actions } = attempt;
      // Adding a card can't be sent the answer about saving it, so Llama has to note that first.
      const refusal = agreeAt && !express && !saved ? await noteChoice(attempt, save) : null;
      if (refusal) why = refusal;
      else {
        const result = await actions.confirm(...(express ? [{ expressCheckoutConfirmEvent: express }]
          : saved ? [{ paymentMethod: saved }] : agreeAt ? [] : [{ savePaymentMethod: save }]));
        if (result.type === "success") return;
        why = whatToSay(attempt, result.error, Boolean(express || saved));
      }
    } catch (error) {
      console.error("Stripe couldn't confirm it:", error);
      stopWallet(express);
    }
    if (attempt.over) return;
    setPaying(attempt, false);
    if (why) {
      problem.textContent = why;
      problem.hidden = false;
      problem.scrollIntoView({ block: "nearest" });
    }
    // Disabling a button takes the focus off it. Stripe may have moved it to the field that's wrong.
    if (document.activeElement === document.body) payButton.focus();
  }

  /**
   * Has Llama note whether they ticked the box, before the card is sent. If it can't be sure, nothing may be sent, because
   * then a card could be saved that they didn't agree to. From then on this session only takes the same answer: the unsure
   * one could still arrive after another, and undo it. Gives what to say if nothing may be sent, or null if it may.
   */
  async function noteChoice(attempt, save) {
    const { payUnsure: unsure, payFixed: fixed, payExpired: expired } = popup.dataset;
    if (attempt.fixed === !save) return fixed;
    if (attempt.agreed === save) return null;
    try {
      const response = await fetch(agreeAt, {
        method: "POST", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(PATIENCE),
        body: new URLSearchParams({ session: attempt.actions.getSession().id, save: save ? "1" : "" }),
      });
      // Another tab may have closed this page, or it ran out of time.
      if (response.status === 410) return expired;
      const answer = response.ok && await response.json();
      if (answer?.save !== save) throw new Error(`Llama's answer didn't say so (${response.status})`);
      attempt.agreed = save;
      return null;
    } catch (error) {
      console.error("Whether to save the card couldn't be noted:", error);
      attempt.agreed = null;
      attempt.fixed = save;
      return unsure;
    }
  }

  /**
   * Why it didn't work, or null if Stripe has already said so beside the card field that's wrong. `noField` is whether it
   * was paid some other way, so that there's none.
   */
  function whatToSay(attempt, error, noField) {
    // Another tab may have closed this page, or it ran out of time. Stripe suggests trying again, but that can't work, and
    // it only says so in words: the status it gives is still from before.
    if (/session is no longer active/i.test(error.message) || attempt.actions.getSession().status?.type === "expired") {
      return popup.dataset.payExpired;
    }
    if (!noField && (error.paymentFailed?.declineCode || attempt.complete === false)) return null;
    return error.message || usualProblem;
  }

  /** Lets a wallet's window say that nothing was paid, instead of waiting. */
  function stopWallet(express) {
    try {
      express?.paymentFailed?.({ reason: "fail" });
    } catch (error) {
      console.error("The wallet couldn't be told:", error);
    }
  }

  /** Closing half way through would hide whether they paid, and paying another way could pay twice, so both have to wait. */
  function setPaying(attempt, paying) {
    attempt.paying = paying;
    closeButton.disabled = payButton.disabled = saveBox.disabled = others.inert = paying;
    if (pick) pick.disabled = paying;
    const busy = payButton.dataset.payBusy;
    payButton.textContent = paying ? busy : attempt.words;
    progress.textContent = paying ? busy : "";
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
    const button = form.querySelector("button");
    // Some browsers remember that it was disabled when someone comes back to the page.
    button.disabled = false;
    // This is for a mouse that moves onto it and for a touch that starts on it.
    button.addEventListener("pointerenter", () => askEarly(form));
    button.addEventListener("focus", () => button.matches(":focus-visible") && askEarly(form));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      open(form);
    });
  }
  newChoice?.addEventListener("change", () => current && choose(current, null));
  saveBox.addEventListener("change", () => {
    if (current) problem.hidden = true;
  });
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
