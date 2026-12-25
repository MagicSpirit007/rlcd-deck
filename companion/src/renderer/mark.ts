import { fileURLToPath } from "node:url";

// Original 16 × 16 Deck mark. Transparent outside, white shell, black display.
// The same grid is used on the panel and for every Windows / browser icon size.
export const DECK_MARK = [
  "................",
  "..############..",
  ".#WWWWWWWWWWWW#.",
  "#WWWWWWWWWWWWWW#",
  "#WW##########WW#",
  "#W############W#",
  "#W###WW##WW###W#",
  "#W###WW##WW###W#",
  "#W###WW##WW###W#",
  "#W###WW##WW###W#",
  "#W############W#",
  "#WW##########WW#",
  "#WWWWWWWWWWWWWW#",
  ".#WWWWWWWWWWWW#.",
  "..###WWWW#####..",
  "....#####.......",
];

export const DECK_ICON_PATH = fileURLToPath(new URL("../../assets/rlcd-deck.ico", import.meta.url));
