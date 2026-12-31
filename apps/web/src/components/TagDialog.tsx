import { useQuery } from "@tanstack/react-query";
import { MAX_TAGGED_AT_ONCE } from "@tsuzuri/api/limits";
import { tagKey } from "@tsuzuri/core/tag";
import { Command } from "cmdk";
import { Check, Minus, Plus } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useRef, useState } from "react";

import { overlay, type TagSubject } from "../data/overlay.ts";
import { type ReaderItem, tagsQuery } from "../data/queries.ts";
import { type Choice, putTag, takeTag } from "../data/tags.ts";
import { t } from "../i18n.ts";
import { Dialog } from "../ui/dialog.tsx";

/**
 * Put tags on articles, or take them off, by typing part of a name. Picking one
 * does it and closes; with Shift the box stays for the next one.
 */
export function TagDialog(props: { on: TagSubject | null; onOpenChange: (open: boolean) => void }) {
  const { on } = props;
  const title = on && (on.what === "tag" ? t.tagArticles(on.count) : t.untagArticles(on.count));
  return (
    <Dialog open={on !== null} onOpenChange={props.onOpenChange} title={title ?? ""}>
      {on && <Choices on={on} />}
    </Dialog>
  );
}

type Carried = "all" | "some" | "none";

function Choices({ on }: { on: TagSubject }) {
  const { data: tags = [] } = useQuery(tagsQuery);
  const [text, setText] = useState("");
  /** What was done in this box so far. The articles it was given are from before. */
  const [done, setDone] = useState<ReadonlyMap<string, Carried>>(new Map());
  const withShift = useRef(false);

  if (on.count !== null && on.count > MAX_TAGGED_AT_ONCE) {
    return <p className="px-5 pb-5 text-sm">{t.tooManyToTag(on.count, MAX_TAGGED_AT_ONCE)}</p>;
  }

  const carried = (id: string): Carried => done.get(id) ?? carriedBy(on.items, id);
  const pick = (tag: Choice) => {
    const isOff = on.what === "untag" || (tag.id !== undefined && carried(tag.id) === "all");
    const work = isOff ? takeTag(on.target, tag) : putTag(on.target, tag);
    if (!withShift.current) return overlay.set(null);
    setText("");
    const { id } = tag;
    if (id) setDone((before) => new Map(before).set(id, isOff ? "none" : "all"));
    return work;
  };
  const noteShift = (event: KeyboardEvent | MouseEvent) => {
    withShift.current = event.shiftKey;
  };

  const offered =
    // Of articles nobody has loaded, nobody knows what they carry.
    on.what === "untag" && on.items ? tags.filter(({ id }) => carried(id) !== "none") : tags;
  const name = text.trim();
  const isNew = on.what === "tag" && !tags.some((tag) => tagKey(tag.name) === tagKey(name));
  return (
    <div onKeyDownCapture={noteShift} onClickCapture={noteShift}>
      <Command loop className="flex flex-col">
        <Command.Input
          autoFocus
          value={text}
          onValueChange={setText}
          maxLength={100}
          placeholder={on.what === "tag" ? t.tagPlaceholder : t.untagPlaceholder}
          className="h-12 border-border border-b bg-transparent px-5 outline-none placeholder:text-muted-foreground"
        />
        <Command.List className="max-h-[48vh] overflow-y-auto p-1.5">
          {!(isNew && name) && (
            <Command.Empty className="p-6 text-center text-muted-foreground text-sm">
              {on.what === "tag" && !name ? t.noTags : t.noSuchTag}
            </Command.Empty>
          )}
          {offered.map((tag) => (
            <Line
              key={tag.id}
              value={tag.id}
              keywords={[tag.name]}
              onSelect={() => pick({ id: tag.id, name: tag.name })}
              carried={on.what === "tag" ? carried(tag.id) : undefined}
              name={tag.name}
              hint={String(tag.items)}
            />
          ))}
          {isNew && name && (
            <Command.Item
              // Matches whatever is typed, and stands below what there is.
              value="new"
              keywords={[text]}
              onSelect={() => pick({ name })}
              className={LINE}
            >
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

const LINE =
  "flex h-9 cursor-pointer items-center gap-3 rounded-md px-3 text-sm data-[selected=true]:bg-accent";

function Line(props: {
  value: string;
  keywords: string[];
  onSelect: () => void;
  carried: Carried | undefined;
  name: string;
  hint: string;
}) {
  const { carried } = props;
  const Mark = carried === "all" ? Check : carried === "some" ? Minus : null;
  return (
    <Command.Item
      value={props.value}
      keywords={props.keywords}
      onSelect={props.onSelect}
      className={LINE}
    >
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

function carriedBy(items: readonly ReaderItem[] | null, id: string): Carried {
  if (!items) return "none";
  const count = items.filter((item) => item.tags.some((tag) => tag.id === id)).length;
  return count === 0 ? "none" : count === items.length ? "all" : "some";
}
