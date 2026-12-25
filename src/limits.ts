import { MdizeError } from "./errors.js";

export const DEFAULT_LIMITS = Object.freeze({
  maxInputBytes: 128 * 1024 * 1024,
  maxOutputChars: 10_000_000,
  maxPdfPages: 1000,
  maxCharsPerPage: 100_000,
  maxTotalChars: 2_000_000,
  maxArchiveEntries: 10_000,
  maxMemberBytes: 32 * 1024 * 1024,
  maxArchiveBytes: 128 * 1024 * 1024,
  maxCompressionRatio: 100,
  maxImageBytes: 20 * 1024 * 1024,
  maxImagePixels: 40_000_000,
  maxOcrImages: 100,
  maxTableCells: 1_000_000,
});

export type ResourceLimits = { [K in keyof typeof DEFAULT_LIMITS]: number };

export class ResourceLimitError extends MdizeError {
  constructor(
    readonly limit: keyof ResourceLimits,
    readonly maximum: number,
    readonly actual: number,
  ) {
    super(limit + " exceeded (" + actual + " > " + maximum + ")");
    this.name = "ResourceLimitError";
  }
}

export function limitsFor(overrides?: Partial<ResourceLimits>): ResourceLimits {
  if (!overrides) return DEFAULT_LIMITS;
  const limits = { ...DEFAULT_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(name + " must be a non-negative safe integer");
    }
  }
  return limits;
}

export function checkLimit(limits: ResourceLimits, key: keyof ResourceLimits, actual: number) {
  if (!Number.isFinite(actual) || actual > limits[key]) {
    throw new ResourceLimitError(key, limits[key], actual);
  }
}
