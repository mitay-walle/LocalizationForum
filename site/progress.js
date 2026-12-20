// A current approval and a different proposal can belong to the same string.
export function progress({ total, approved, voting = 0, review = 0 }, locale) {
  const ready = Math.max(0, approved - review);
  const percent = total ? ready * 100 / total : 0;
  const proposals = total ? Math.min(100 - percent, voting * 100 / total) : 0;
  // Keep the last individual strings visible without rounding to 100% early.
  const digits = Math.max(2, Math.ceil(Math.log10(Math.max(1, total))) - 2);
  const label = percent.toLocaleString(locale, { maximumFractionDigits: digits }) + '%';
  return { ready, percent, proposals, label };
}
