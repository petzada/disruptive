/**
 * "Revisar (N arquivos)" (spec m1/05 §Para abrir), for the thread header: opens the diff screen and
 * keeps the count current (`diff.get` without patches). It follows the feed like the Context tab
 * (`followChangedFiles`): reloaded on `git.changed`, at the end of each turn and on any
 * `thread.updated`/`thread.archived` of the thread; once archived without a worktree, no count.
 */
import { useI18n } from "@disruptive/i18n";
import { Button } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { onCleanup } from "solid-js";
import { useAde } from "../lib/ade/context.ts";
import { followEvents } from "../lib/ade/events.ts";
import { changedFilesCount, followChangedFiles } from "../lib/context/store.ts";
import { adeDiffApi, createDiffController } from "../lib/diff/store.ts";

export function ReviewButton(props: { readonly threadId: string; readonly onOpen: () => void }): JSX.Element {
  const i18n = useI18n();
  const ade = useAde();
  const client = ade.client;
  const controller = createDiffController(client === undefined ? undefined : adeDiffApi(client), props.threadId);
  const feed = followChangedFiles(controller, props.threadId);
  onCleanup(feed.dispose);
  if (client !== undefined) {
    const follower = followEvents(client, {
      resyncOnReconnect: true,
      resync: controller.load,
      onEvent: (event) => feed.handleEvent(event),
    });
    onCleanup(() => follower.stop());
  }
  onCleanup(controller.dispose);
  const count = () => changedFilesCount(controller, feed.archived());
  return (
    <Button
      variant="secondary"
      size="sm"
      icon="file-diff"
      title={i18n.t("diff.openHint")}
      onClick={() => props.onOpen()}
    >
      {count() === 0 ? i18n.t("diff.openNone") : i18n.t("diff.open", { count: count() })}
    </Button>
  );
}
