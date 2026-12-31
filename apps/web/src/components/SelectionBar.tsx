import { ListChecks, Tag, Tags, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";

import { run } from "../commands.ts";
import { clearSelection, type Selection } from "../data/selection.ts";
import { t } from "../i18n.ts";
import { Button } from "../ui/button.tsx";

/** How many articles are picked, and what can be done with them. */
export function SelectionBar(props: { selection: Selection; allOf: "list" | "search" }) {
  const { ids, isFinding = false } = props.selection;
  const isIdle = isFinding || ids.size === 0;
  const bar = useRef<HTMLElement>(null);
  // An article is scrolled to just below what stays above the list, and that is
  // more while this is there. On a narrow screen it takes two lines.
  useLayoutEffect(() => {
    const { style } = document.documentElement;
    const observer = new ResizeObserver(() => {
      style.setProperty("--picking", `${bar.current?.offsetHeight ?? 0}px`);
    });
    if (bar.current) observer.observe(bar.current);
    return () => {
      observer.disconnect();
      style.removeProperty("--picking");
    };
  }, []);
  return (
    <section
      ref={bar}
      aria-label={t.commands.select}
      className="sticky top-(--bar) z-10 flex flex-wrap items-center gap-1 border-border border-b bg-accent px-3 py-1.5 text-sm md:px-4"
    >
      <output className="mr-2">{isFinding ? t.counting : t.selected(ids.size)}</output>
      <Button disabled={isIdle} title="T" onClick={() => run({ do: "tag" })}>
        <Tag />
        {t.commands.tag}
      </Button>
      <Button disabled={isIdle} title="Shift+T" onClick={() => run({ do: "untag" })}>
        <Tags />
        {t.commands.untag}
      </Button>
      <Button disabled={isFinding} title="Shift+S" onClick={() => run({ do: "selectAll" })}>
        <ListChecks />
        {props.allOf === "search" ? t.selectMatches : t.commands.selectAll}
      </Button>
      <Button className="ml-auto" title="Esc" onClick={clearSelection}>
        <X />
        {t.clearSelection}
      </Button>
    </section>
  );
}
