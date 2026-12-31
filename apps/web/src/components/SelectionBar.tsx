import { ListChecks, Tag, Tags, X } from "lucide-react";

import { run } from "../commands.ts";
import type { Selection } from "../data/selection.ts";
import { t } from "../i18n.ts";
import { Button } from "../ui/button.tsx";

/** How many articles are picked, and what can be done with them. */
export function SelectionBar(props: { selection: Selection; allOf: "list" | "search" }) {
  const { selection } = props;
  const isAll = selection.kind === "all";
  const count = isAll ? selection.count : selection.ids.size;
  return (
    <section
      aria-label={t.selected(count)}
      className="sticky top-(--bar) z-10 flex flex-wrap items-center gap-1 border-border border-b bg-accent px-3 py-1.5 text-sm md:px-4"
    >
      <output className="mr-2">
        {isAll && props.allOf === "search" ? t.selectedMatches(count) : t.selected(count)}
      </output>
      <Button disabled={count === 0} title="T" onClick={() => run({ do: "tag" })}>
        <Tag />
        {t.commands.tag}
      </Button>
      <Button disabled={count === 0} title="Shift+T" onClick={() => run({ do: "untag" })}>
        <Tags />
        {t.commands.untag}
      </Button>
      {!isAll && (
        <Button title="Shift+S" onClick={() => run({ do: "selectAll" })}>
          <ListChecks />
          {props.allOf === "search" ? t.selectMatches : t.commands.selectAll}
        </Button>
      )}
      <Button className="ml-auto" title="Esc" onClick={() => run({ do: "close" })}>
        <X />
        {t.clearSelection}
      </Button>
    </section>
  );
}
