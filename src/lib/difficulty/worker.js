// Rates takes off the page's thread, for src/services/ratings.js.
import { rate } from "./index.js";

self.onmessage = ({ data: { key, input } }) => {
  let rating = null;
  try {
    rating = rate(input);
  } catch (error) {
    console.warn("Couldn't rate a take", error);
  }
  self.postMessage({ key, rating });
};
