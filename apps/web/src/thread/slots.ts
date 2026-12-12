/**
 * Extension points of the timeline for what other issues bring: the images of your messages (loaded
 * by id, 1.4.2) and the approval card: the
 * interactive card (Aprovar, Negar, "Sempre neste projeto", the choices of a question) is the 1.3.3;
 * until then the timeline shows a read-only card. Provide a renderer with
 * `<TimelineSlotsContext value={{ approval: (props) => <ApprovalCard {...props} /> }}>`.
 */
import type { Approval, AttachmentData } from "@disruptive/contracts";
import type { JSX } from "@solidjs/web";
import { createContext, useContext } from "solid-js";

export interface ApprovalSlotProps {
  /** Undefined when the approval did not arrive yet (`approval.requested` after the part). */
  readonly approval: Approval | undefined;
  readonly approvalId: string;
  /** The turn of the card is still running. */
  readonly live: boolean;
}

export interface TimelineSlots {
  /** Renders the approval card of an `approval` part. Absent: the read-only card. */
  readonly approval?: ((props: ApprovalSlotProps) => JSX.Element) | undefined;
  /** Loads an image attached to a message of the thread (`attachment.get`). Absent: only an icon. */
  readonly attachment?: ((attachmentId: string) => Promise<AttachmentData>) | undefined;
}

export const TimelineSlotsContext = createContext<TimelineSlots>({});

export function useTimelineSlots(): TimelineSlots {
  return useContext(TimelineSlotsContext);
}
