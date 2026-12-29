// Opens Stripe's payment form in a pop-up, for any form with data-pay. Without this file the same form leads to
// Stripe's own payment page, and it's also sent there if anything here can't load.
//
// Someone must never be able to pay in both places, so Stripe's form is always taken away before the browser leaves.
(() => {
  const popup = document.querySelector("[data-pay-popup]");
  if (!popup) return;

  /** How long everything has to load, in milliseconds, before Stripe's own page is used instead. */
  const PATIENCE = 15_000;
  const forms = document.querySelectorAll("form[data-pay]");
  const panel = popup.querySelector("[role=dialog]");
  const closeButton = popup.querySelector("[data-pay-close]");
  const loading = popup.querySelector("[data-pay-loading]");
  const problem = popup.querySelector("[data-pay-problem]");
  const place = popup.querySelector("[data-pay-form]");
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
    const attempt = current = { form, button: form.querySelector("button"), request: new AbortController() };
    attempt.button.disabled = true;
    const plan = form.elements.plan?.value;
    for (const summary of popup.querySelectorAll("[data-pay-plan]")) summary.hidden = summary.dataset.payPlan !== plan;
    loading.hidden = false;
    problem.hidden = true;
    popup.hidden = false;
    panel.focus();
    for (const part of behind) part.inert = true;
    document.documentElement.classList.add("paying");

    attempt.timer = setTimeout(() => useStripesPage(attempt, new Error("The payment form took too long to load")), PATIENCE);
    load(attempt).catch((error) => useStripesPage(attempt, error));
  }

  function close() {
    if (!current || current.paying || current.leaving) return;
    const { button } = current;
    end(current);
    current = null;
    popup.hidden = true;
    for (const part of behind) part.inert = false;
    document.documentElement.classList.remove("paying");
    button.disabled = false;
    button.focus();
  }

  /** Stops a try for good. From here on nobody can pay with it, whatever is still on its way. */
  function end(attempt) {
    attempt.over = true;
    clearTimeout(attempt.timer);
    attempt.request.abort();
    try {
      attempt.stripeForm?.destroy();
    } catch (error) {
      console.error("Stripe's form couldn't be closed:", error);
    }
    place.replaceChildren();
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

  /** Asks Llama for a payment session and shows Stripe's form for it. */
  async function load(attempt) {
    const { form } = attempt;
    const response = await fetch(form.action, {
      method: "POST", headers: { Accept: "application/json" }, body: new URLSearchParams(new FormData(form)),
      signal: attempt.request.signal,
    });
    const { clientSecret, redirect } = (response.ok && await response.json()) || {};
    if (attempt.over) return;
    if (redirect) {
      attempt.leaving = true;
      end(attempt);
      return location.assign(redirect);
    }
    if (!clientSecret) throw new Error(`Llama's answer had no payment session (${response.status})`);

    const stripe = await stripeLoaded;
    if (attempt.over) return;
    await (popup.dataset.mode === "form" ? showForm : showWholePage)(attempt, stripe, clientSecret);
    if (attempt.over) return;
    clearTimeout(attempt.timer);
    loading.hidden = true;
  }

  async function showForm(attempt, stripe, clientSecret) {
    const checkout = stripe.initCheckoutFormSdk({ clientSecret, appearance: appearance() });
    const loaded = await checkout.loadActions();
    if (attempt.over) return;
    if (loaded.type !== "success") throw new Error(loaded.error.message);

    const stripeForm = attempt.stripeForm = checkout.createForm();
    stripeForm.on("confirm", (event) => pay(attempt, loaded.actions, event));
    // Keys pressed inside Stripe's frame don't reach this page.
    stripeForm.on("escape", () => attempt.over || close());
    await new Promise((resolve, reject) => {
      stripeForm.on("ready", resolve);
      stripeForm.on("loaderror", ({ error }) => reject(new Error(error.message)));
      stripeForm.mount(place);
    });
  }

  /** Stripe's whole payment page in a frame. It takes the payment without needing anything from here. */
  async function showWholePage(attempt, stripe, clientSecret) {
    const page = await stripe.createEmbeddedCheckoutPage({ clientSecret });
    if (attempt.over) return page.destroy();
    attempt.stripeForm = page;
    page.mount(place);
  }

  /**
   * Takes the payment. If it works, Stripe goes to the welcome page. If not, its form says why. Stripe can ask for this
   * late, such as from a wallet's window that was still open, so a try that is over takes and changes nothing.
   */
  async function pay(attempt, actions, event) {
    if (attempt.over) return;
    problem.hidden = true;
    setPaying(attempt, true);
    try {
      const result = await actions.confirm({ formConfirmEvent: event });
      if (result.type === "success") return;
    } catch (error) {
      console.error("The payment couldn't be confirmed:", error);
      if (attempt.over) return;
      problem.hidden = false;
      problem.scrollIntoView({ block: "nearest" });
    }
    if (!attempt.over) setPaying(attempt, false);
  }

  /** Closing half way through would hide whether they paid, so it has to wait. */
  function setPaying(attempt, paying) {
    attempt.paying = paying;
    closeButton.disabled = paying;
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
