import { Dialog as Primitive } from "radix-ui";
import type { ReactNode } from "react";

import { cn } from "../cn.ts";
import { ownKeys } from "../commands.ts";

export function Dialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** For a dialog whose content already says what it is. */
  hideTitle?: boolean;
  /** Slides in from the left and fills the height, as a phone's menu. */
  drawer?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Primitive.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Primitive.Portal>
        <Primitive.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Primitive.Content
          {...ownKeys(props.drawer ? "subscriptions" : "other")}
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
