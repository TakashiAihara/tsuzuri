import { Dialog as Primitive } from "radix-ui";
import { type ReactNode, useRef } from "react";

import { cn } from "../cn.ts";
import { ownKeys, type Shows } from "../commands.ts";

export function Dialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** For a dialog whose content already says what it is. */
  hideTitle?: boolean;
  /** Slides in from the left and fills the height, as a phone's menu. */
  drawer?: boolean;
  /** Which of the page's keys work in it, by what it shows. */
  shows?: Shows;
  className?: string;
  children: ReactNode;
}) {
  // Opened by a key, so there is no button that the focus goes back to by itself.
  const before = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  if (props.open && !wasOpen.current) before.current = document.activeElement;
  wasOpen.current = props.open;
  return (
    <Primitive.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Primitive.Portal>
        <Primitive.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Primitive.Content
          {...ownKeys(props.shows ?? (props.drawer ? "subscriptions" : "other"))}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (before.current instanceof HTMLElement)
              before.current.focus({ preventScroll: true });
          }}
          onInteractOutside={(event) => {
            // What it says can be taken back there, and that is no reason to close.
            const { target } = event;
            if (target instanceof Element && target.closest("[data-toaster]")) {
              event.preventDefault();
            }
          }}
          aria-describedby={undefined}
          className={cn(
            "fixed z-50 bg-background text-foreground shadow-xl outline-none",
            props.drawer
              ? "inset-y-0 left-0 w-[min(20rem,85vw)] overflow-y-auto border-r border-border"
              : "top-[12vh] left-1/2 max-h-[76vh] w-[min(40rem,calc(100vw-2rem))] -translate-x-1/2 overflow-y-auto rounded-xl border border-border",
            props.className,
          )}
        >
          <Primitive.Title
            className={props.hideTitle ? "sr-only" : "px-5 pt-5 pb-2 font-semibold text-base"}
          >
            {props.title}
          </Primitive.Title>
          {props.children}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
