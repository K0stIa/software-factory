// Playwright scenario for ticket 001-counter-reset: verifies existing greeting + counter
// journey AND verifies clicking the Reset button returns the counter to "0 clicks".
export default async function verifyReset(page) {
  const h1 = await page.locator("h1").textContent();
  if (h1?.trim() !== "Hello, Factory") {
    throw new Error('Expected h1 "Hello, Factory", got ' + JSON.stringify(h1));
  }
  const counterBtn = page.getByRole("button", { name: /click/i });
  if ((await counterBtn.textContent())?.trim() !== "0 clicks") {
    throw new Error("Expected initial counter 0 clicks");
  }
  await counterBtn.click();
  await counterBtn.click();
  if ((await counterBtn.textContent())?.trim() !== "2 clicks") {
    throw new Error("Expected counter 2 clicks before reset");
  }
  const resetBtn = page.getByRole("button", { name: /reset/i });
  await resetBtn.click();
  const afterReset = (await counterBtn.textContent())?.trim();
  if (afterReset !== "0 clicks") {
    throw new Error('Expected "0 clicks" after Reset, got ' + JSON.stringify(afterReset));
  }
}
