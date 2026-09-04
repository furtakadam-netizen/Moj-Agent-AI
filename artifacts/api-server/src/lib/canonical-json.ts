import { createHash } from "node:crypto";

const normalizeToJson = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value ?? null)) as unknown;

const stringifyCanonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stringifyCanonicalJson).join(",")}]`;
  }
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stringifyCanonicalJson(object[key])}`)
    .join(",")}}`;
};

export const canonicalJson = (value: unknown) =>
  stringifyCanonicalJson(normalizeToJson(value));

export const canonicalDigest = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");