// Small touches only: every form also works without this file.

const localToday = () => {
  const now = new Date();
  return new Date(now - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};
const addDays = (date, n) => new Date(Date.parse(date) + n * 86_400_000).toISOString().slice(0, 10);

for (const form of document.querySelectorAll("[data-trip-form]")) {
  const { start, end } = form.elements;
  const limitDates = () => {
    start.min = localToday();
    end.min = start.value || start.min;
    end.max = start.value ? addDays(start.value, Number(form.dataset.maxDays) - 1) : "";
    if (end.value && start.value && end.value < start.value) end.value = start.value;
  };
  start.addEventListener("change", limitDates);
  limitDates();

  const planning = document.querySelector("[data-planning]");
  if (!planning) continue;
  form.addEventListener("submit", (event) => {
    if (event.submitter?.name === "blank") return;
    planning.querySelector("[data-planning-place]").textContent = form.elements.to.value.trim() || "your trip";
    document.querySelector("[data-planning-hide]").hidden = true;
    planning.hidden = false;
  });
}

for (const form of document.querySelectorAll("[data-confirm]")) {
  form.addEventListener("submit", (event) => {
    if (!confirm(form.dataset.confirm)) event.preventDefault();
  });
}

// Choosing a country shows its prices straight away, and keeps the plan that's chosen by then.
const countryForm = document.querySelector("[data-country-form]");
if (countryForm) {
  const { country } = countryForm.elements, CHOSEN = "country-chosen";
  country.addEventListener("change", () => {
    const choices = new URLSearchParams(new FormData(countryForm));
    const plan = document.querySelector("input[name=plan]:checked")?.value;
    if (plan) choices.set("plan", plan);
    try {
      sessionStorage.setItem(CHOSEN, "1");
    } catch {} // Some privacy settings block it, and it's only for the focus below.
    // The Back button then leads to where they came from, not through each country they tried.
    location.replace(`${countryForm.action}?${choices}`);
  });
  // With a keyboard, some browsers choose each country on the way to the one that's wanted, so they carry on from here.
  try {
    if (sessionStorage.getItem(CHOSEN)) country.focus();
    sessionStorage.removeItem(CHOSEN);
  } catch {}
}

// The dark bar for testing. Some of its shortcuts take a while, so none can be pressed twice.
const testing = document.querySelector("[data-testing]");
testing?.addEventListener("submit", (event) => {
  event.submitter.textContent = event.submitter.dataset.busy;
  for (const button of testing.querySelectorAll("button")) button.disabled = true;
});

// The Account menu's label opens and closes it. Escape and pressing anywhere else close it too.
const menu = document.querySelector("details.menu");
if (menu) {
  addEventListener("pointerdown", (event) => {
    if (!menu.contains(event.target)) menu.open = false;
  });
  addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    menu.open = false;
    menu.querySelector("summary").focus();
  });
}

// Coming back with the browser's Back button should show the form again, not the waiting screen.
addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
