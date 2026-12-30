export function formatCount(count: number): string {
  return count === 1 ? "1 click" : `${count} clicks`;
}

export function capitalize(text: string): string {
  const first = text.at(0);
  return first === undefined ? "" : first.toUpperCase() + text.slice(1);
}
