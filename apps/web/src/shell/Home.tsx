import { useI18n } from "@disruptive/i18n";
import { Icon } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";

/** Center of the empty shell (screen 01, "vazio, primeira vez"): nothing open yet. */
export function Home(): JSX.Element {
  const i18n = useI18n();
  return (
    <div class="scroll">
      <div class="empty">
        <div class="empty-ico">
          <Icon name="folder" />
        </div>
        <h1 class="empty-title">{i18n.t("shell.center.title")}</h1>
        <p class="empty-text">{i18n.t("shell.center.text")}</p>
      </div>
    </div>
  );
}
