import { extract, always, now, next } from "@antithesishq/bombadil";
export * from "@antithesishq/bombadil/browser/defaults";

const headingText = extract((state) => {
  const h1 = state.document.querySelector("h1");
  return (h1?.textContent ?? "").trim();
});

const buttonText = extract((state) => {
  const btn = state.document.querySelector("button");
  return (btn?.textContent ?? "").trim();
});

const counterValue = extract((state) => {
  const btn = state.document.querySelector("button");
  const m = (btn?.textContent ?? "").trim().match(/^(\d+) clicks?$/);
  return m ? parseInt(m[1], 10) : -1;
});

export const greetingAlwaysFormatted = always(
  () => headingText.current === "Hello, Factory",
);

export const counterFormatValid = always(() => {
  const text = buttonText.current;
  const m = text.match(/^(\d+) (click|clicks)$/);
  if (!m) return false;
  const n = parseInt(m[1], 10);
  return n === 1 ? m[2] === "click" : m[2] === "clicks";
});

const unchanged = now(() => {
  const c = counterValue.current;
  return next(() => counterValue.current === c);
});

const incremented = now(() => {
  const c = counterValue.current;
  return next(() => counterValue.current === c + 1);
});

const resetToZero = now(() => next(() => counterValue.current === 0));

export const counterMonotonic = always(
  unchanged.or(incremented).or(resetToZero),
);
