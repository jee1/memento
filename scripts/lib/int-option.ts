/** 정수 옵션. 숫자가 아니거나 최솟값보다 작으면 던진다. */
export function intOption(name: string, value: string | undefined, min: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`--${name} 은 ${min} 이상의 정수여야 합니다: ${value}`);
  }
  return parsed;
}
