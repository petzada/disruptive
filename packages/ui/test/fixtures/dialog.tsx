import { createSignal } from "solid-js";
import { Button } from "../../src/button/index.ts";
import { Dialog } from "../../src/dialog/index.ts";
import { mount } from "./mount.tsx";

export function mountDialog() {
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const mounted = mount(() => (
    <div>
      <Button class="opener" destructive onClick={() => setOpen(true)}>
        Apagar bot…
      </Button>
      <Dialog
        open={open()}
        onOpenChange={setOpen}
        dismissible={!busy()}
        title="Descartar a Tess · QA?"
        description="O bot ainda não foi criado."
        actions={
          <>
            <Button class="cancel" disabled={busy()} onClick={() => setOpen(false)}>
              Continuar editando
            </Button>
            <Button class="confirm" variant="danger" loading={busy()}>
              Descartar
            </Button>
          </>
        }
      />
    </div>
  ));
  return { ...mounted, open, setOpen, setBusy };
}
