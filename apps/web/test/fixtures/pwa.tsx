import { createI18n, I18nProvider } from "@disruptive/i18n";
import { mount } from "../../../../packages/ui/test/fixtures/mount.tsx";
import { Pwa } from "../../src/pwa/Pwa.tsx";
export function mountPwa() {
  return mount(() => (
    <I18nProvider i18n={createI18n({ locale: "pt-BR" })}>
      <Pwa />
    </I18nProvider>
  ));
}
