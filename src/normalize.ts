export function normalizeInstagramTarget(raw: string): string | undefined {
  const value = String(raw ?? "")
    .trim()
    .replace(/^(instagram|ig|thread):/i, "")
    .trim();
  return /^\d{5,}$/.test(value) ? value : undefined;
}

export function normalizeInstagramAllowEntry(raw: string | number): string {
  return String(raw ?? "")
    .trim()
    .replace(/^(instagram|ig):/i, "")
    .replace(/^@/, "")
    .toLowerCase();
}

export const isNumericInstagramId = (value: string): boolean => /^\d+$/.test(value);
