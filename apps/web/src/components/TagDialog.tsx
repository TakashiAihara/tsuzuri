import { useQuery } from "@tanstack/react-query";
import type { Tag } from "@tsuzuri/api";
import { tagKey } from "@tsuzuri/core/tag";
import { Command } from "cmdk";
import { Check, Minus, Plus } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useRef, useState } from "react";

import { marks, withMarks } from "../data/marks.ts";
import { overlay, type TagSubject } from "../data/overlay.ts";
import { now, type ReaderItem, tagsQuery } from "../data/queries.ts";
import { useStore } from "../data/store.ts";
import { type Choice, putTag, takeTag } from "../data/tags.ts";
import { t } from "../i18n.ts";
import { Dialog } from "../ui/dialog.tsx";

/**
 * Put tags on articles, or take them off, by typing part of a name. Picking one
 * does it and closes; with Shift the box stays for the next one.
 */
export function TagDialog(props: { on: TagSubject | null; onOpenChange: (open: boolean) => void }) {
  const { on } = props;
  const title = on && (on.what === "tag" ? t.tagArticles : t.untagArticles)(on.ids.length);
  return (
    <Dialog open={on !== null} onOpenChange={props.onOpenChange} title={title ?? ""}>
      {on && <Choices on={on} />}
    </Dialog>
  );
}

/** By the reader's own word on every article, or by less than that. */
type Carried = "all" | "some" | "none";

function Choices({ on }: { on: TagSubject }) {
  const { data: tags = [] } = useQuery(tagsQuery);
  const [text, setText] = useState("");
  const withShift = useRef(false);
  // With what was done in this box, and taken back, since it was opened.
  const [opened] = useState(now);
  const marked = useStore(marks);
  const items = on.items && withMarks(on.items, opened, marked);

  const carried = (id: string): Carried => carriedBy(items, id);
  const pick = (tag: Choice) => {
    const isOff = on.what === "untag" || (tag.id !== undefined && carried(tag.id) === "all");
    const target = { ids: on.ids };
    void (isOff ? takeTag(target, tag) : putTag(target, tag));
    if (!withShift.current) return overlay.set(null);
    setText("");
  };
  const noteShift = (event: KeyboardEvent | MouseEvent) => {
    withShift.current = event.shiftKey;
  };

  const name = text.trim();
  /** Null when nothing is left of the name, as of "--". */
  const key = tagKey(name);
  const offered = matching(tags, name).filter(
    // Of articles that are not all on the page, nobody knows here what they carry.
    ({ id }) => on.what === "tag" || !items || carried(id) !== "none",
  );
  const isNew = on.what === "tag" && key !== null && !tags.some((tag) => tagKey(tag.name) === key);
  return (
    <div onKeyDownCapture={noteShift} onClickCapture={noteShift}>
      <Command loop shouldFilter={false} className="flex flex-col">
        <Command.Input
          autoFocus
          value={text}
          onValueChange={setText}
          maxLength={100}
          placeholder={on.what === "tag" ? t.tagPlaceholder : t.untagPlaceholder}
          className="h-12 border-border border-b bg-transparent px-5 outline-none placeholder:text-muted-foreground"
        />
        <Command.List className="max-h-[48vh] overflow-y-auto p-1.5">
          {offered.length === 0 && !isNew && (
            <p className="p-6 text-center text-muted-foreground text-sm">
              {on.what === "tag" && tags.length === 0 ? t.noTags : t.noSuchTag}
            </p>
          )}
          {offered.map((tag) => (
            <Line
              key={tag.id}
              value={tag.id}
              onSelect={() => pick({ id: tag.id, name: tag.name })}
              carried={on.what === "tag" ? carried(tag.id) : "none"}
              name={tag.name}
              hint={String(tag.items)}
            />
          ))}
          {isNew && (
            // Last, so that Enter after part of a name means the tag there is.
            <Command.Item value="new" onSelect={() => pick({ name })} className={LINE}>
              <Plus className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{t.newTag(name)}</span>
            </Command.Item>
          )}
        </Command.List>
      </Command>
      <p className="border-border border-t px-5 py-2 text-muted-foreground text-xs pointer-coarse:hidden">
        {t.tagKeys}
      </p>
    </div>
  );
}

/** Those whose name has the text in it: first the one that is it, then those that begin with it. */
function matching(tags: readonly Tag[], text: string): readonly Tag[] {
  if (text === "") return tags;
  const key = tagKey(text);
  if (key === null) return [];
  const rank = (tag: Tag) => {
    const name = tagKey(tag.name) ?? "";
    return name === key ? 0 : name.startsWith(key) ? 1 : name.includes(key) ? 2 : 3;
  };
  return tags.filter((tag) => rank(tag) < 3).toSorted((a, b) => rank(a) - rank(b));
}

const LINE =
  "flex h-9 cursor-pointer items-center gap-3 rounded-md px-3 text-sm data-[selected=true]:bg-accent";

function Line(props: {
  value: string;
  onSelect: () => void;
  carried: Carried;
  name: string;
  hint: string;
}) {
  const { carried } = props;
  const Mark = carried === "all" ? Check : carried === "some" ? Minus : null;
  return (
    <Command.Item value={props.value} onSelect={props.onSelect} className={LINE}>
      <span className="grid size-4 shrink-0 place-items-center">
        {Mark && (
          <Mark
            aria-label={carried === "all" ? t.tagOnAll : t.tagOnSome}
            className="size-4 text-primary"
          />
        )}
      </span>
      <span className="grow truncate">{props.name}</span>
      <span className="text-muted-foreground text-xs tabular-nums">{props.hint}</span>
    </Command.Item>
  );
}

/** What a model attached is not the reader's word yet, and choosing it makes it that. */
function carriedBy(items: readonly ReaderItem[] | null, id: string): Carried {
  if (!items) return "none";
  const on = items.flatMap((item) => item.tags.filter((tag) => tag.id === id));
  if (on.length === 0) return "none";
  return on.length === items.length && on.every((tag) => tag.by === "person") ? "all" : "some";
}
