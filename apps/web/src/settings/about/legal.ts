/**
 * What Ajustes › Sobre offers about the license (spec m1/08 §Sobre): the AGPL-3.0 text, the link to
 * the source code (AGPL §13) and the third-party notices. The texts are the repository's own files,
 * bundled with the app and loaded only when opened (they never go through the network).
 */

/** Name of the license, literal (an SPDX id, never translated). */
export const LICENSE_ID = "AGPL-3.0-only";

/** The source code of the app (ADR 0008: the repository becomes public after the rebrand). */
export const SOURCE_URL = "https://github.com/petzada/disruptive";

/** The license text on the FSF site. */
export const LICENSE_URL = "https://www.gnu.org/licenses/agpl-3.0.html";

export type LegalDoc = "license" | "notices";

/** The text of `LICENSE` or `THIRD_PARTY_NOTICES.md`, from the root of the repository. */
export async function loadLegalDoc(doc: LegalDoc): Promise<string> {
  const module =
    doc === "license"
      ? await import("../../../../../LICENSE?raw")
      : await import("../../../../../THIRD_PARTY_NOTICES.md?raw");
  return module.default;
}
