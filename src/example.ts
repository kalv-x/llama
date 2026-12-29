import type { Plan } from "./planner";

/** Shown on the home page, and offered to anyone who has no trips yet. */
export const EXAMPLE_PLACE = "Kyoto";
export const examplePlan: Plan = {
  overview: "Three easy days: the big sights early, food in the middle, and somewhere good to walk each evening.",
  tips: [
    "Go to Fushimi Inari and the bamboo grove early. Both get crowded by mid-morning.",
    "Check temple opening times before you set out, because they change with the season.",
  ],
  days: [
    {
      title: "Gates, then the market",
      morning: { title: "Fushimi Inari", detail: "Climb through the red gates early, before the lower paths fill up." },
      afternoon: { title: "Nishiki Market", detail: "A narrow covered street of food stalls. Go hungry and graze." },
      evening: { title: "Gion", detail: "Walk the old wooden streets to Yasaka Shrine once the lanterns are on." },
    },
    {
      title: "Out west to Arashiyama",
      morning: { title: "Bamboo grove", detail: "Start here, then step into the garden at Tenryu-ji next door." },
      afternoon: { title: "Togetsukyo Bridge", detail: "Follow the river and stop for lunch looking at the hills." },
      evening: { title: "Pontocho", detail: "Back in town, pick a small place for dinner along this lantern-lit alley." },
    },
    {
      title: "A slow last day",
      morning: { title: "Philosopher's Path", detail: "A canal walk lined with cherry trees, from Ginkaku-ji heading south." },
      afternoon: { title: "Nanzen-ji", detail: "Temple grounds with a brick aqueduct running through the middle." },
      evening: { title: "Kyoto Station", detail: "Ride the escalators to the roof for a last look over the city." },
    },
  ],
};
