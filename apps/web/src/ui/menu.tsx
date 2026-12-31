import { Check } from "lucide-react";
import { DropdownMenu as Primitive } from "radix-ui";
import type { ReactNode } from "react";

import { ownKeys } from "../commands.ts";

export function Menu({ trigger, children }: { trigger: ReactNode; children: ReactNode }) {
  return (
    <Primitive.Root>
      <Primitive.Trigger asChild>{trigger}</Primitive.Trigger>
      <Primitive.Portal>
        <Primitive.Content
          {...ownKeys()}
          align="end"
          sideOffset={4}
          // Focus would go back to the button, and Space would open it again
          // instead of scrolling.
          onCloseAutoFocus={(event) => event.preventDefault()}
          className="z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-56 overflow-y-auto rounded-lg border border-border bg-background p-1 text-foreground text-sm shadow-lg"
        >
          {children}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

const ITEM =
  "relative flex h-8 cursor-pointer select-none items-center gap-2 rounded-md pr-2 pl-7 outline-none data-highlighted:bg-accent";

export function MenuChoice<T extends string>(props: {
  title: string;
  value: T;
  options: readonly { value: T; label: string; hint?: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <>
      <Primitive.Label className="px-2 pt-2 pb-1 text-muted-foreground text-xs">
        {props.title}
      </Primitive.Label>
      <Primitive.RadioGroup
        value={props.value}
        onValueChange={(value) => props.onChange(value as T)}
      >
        {props.options.map((option) => (
          <Primitive.RadioItem key={option.value} value={option.value} className={ITEM}>
            <Primitive.ItemIndicator className="absolute left-2">
              <Check className="size-3.5" />
            </Primitive.ItemIndicator>
            <span className="grow">{option.label}</span>
            {option.hint && <kbd className="text-muted-foreground text-xs">{option.hint}</kbd>}
          </Primitive.RadioItem>
        ))}
      </Primitive.RadioGroup>
    </>
  );
}

export function MenuItem(props: { onSelect: () => void; children: ReactNode; hint?: string }) {
  return (
    <Primitive.Item onSelect={props.onSelect} className={ITEM}>
      <span className="grow">{props.children}</span>
      {props.hint && <kbd className="text-muted-foreground text-xs">{props.hint}</kbd>}
    </Primitive.Item>
  );
}

export function MenuLine() {
  return <Primitive.Separator className="my-1 h-px bg-border" />;
}
