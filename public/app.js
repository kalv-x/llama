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

// Coming back with the browser's Back button should show the form again, not the waiting screen.
addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
