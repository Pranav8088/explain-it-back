// An ES module loaded through the loader hook (the rest of the app is CommonJS).
export function formatTotal(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}
