import { createHash, timingSafeEqual } from "node:crypto";

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/**
 * Compares a provided token with the expected one in constant time.
 * Both sides are hashed first, so the comparison does not leak the length either.
 */
export function tokenMatches(provided: string | null | undefined, expected: string): boolean {
  if (provided === null || provided === undefined || provided === "") {
    // Still do the work, so a missing token takes as long as a wrong one.
    timingSafeEqual(digest(""), digest(expected));
    return false;
  }
  return timingSafeEqual(digest(provided), digest(expected));
}
