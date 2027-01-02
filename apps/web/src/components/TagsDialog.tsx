import { useQuery } from "@tanstack/react-query";
import type { Tag } from "@tsuzuri/api";
import { Merge, Pencil, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";

import { useChangeSearch, useCurrentScope, useGo, useReaderSearch } from "../address.ts";
import { tagsQuery } from "../data/queries.ts";
import { deleteTag, mergeTag, nameTaken, renameTag } from "../data/tags.ts";
import { t } from "../i18n.ts";
import { ALL } from "../reading/scope.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";

/** Rename, merge and delete tags. Each can be taken back, so none asks first. */
export function TagsDialog(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog {...props} title={t.manageTags} shows="tags">
      <Lines />
    </Dialog>
  );
}

function Lines() {
  const { data: tags = [] } = useQuery(tagsQuery);
  const [editing, setEditing] = useState<{ id: string; what: "rename" | "merge" } | null>(null);
  return (
    <>
      {tags.length === 0 && (
        <p className="px-5 pb-5 text-muted-foreground text-sm">{t.noTagsToManage}</p>
      )}
      <ul className="px-3 pb-3 text-sm">
        {tags.map((tag) =>
          editing?.id !== tag.id ? (
            <Line key={tag.id} tag={tag} edit={(what) => setEditing({ id: tag.id, what })} />
          ) : editing.what === "rename" ? (
            <Rename key={tag.id} tag={tag} close={() => setEditing(null)} />
          ) : (
            <MergeInto key={tag.id} tag={tag} tags={tags} close={() => setEditing(null)} />
          ),
        )}
      </ul>
    </>
  );
}

const LINE = "flex min-h-10 flex-wrap items-center gap-1 px-2 py-1";

/** When a list or a search of a tag that is gone is on the page, go on where its articles are. */
function useLeave() {
  const here = useCurrentScope();
  const go = useGo();
  const { tag: searched } = useReaderSearch();
  const changeSearch = useChangeSearch();
  return (gone: string, to: string | null) => {
    if (searched === gone) changeSearch({ tag: to ?? undefined, item: undefined });
    if (here?.kind === "tag" && here.id === gone) go(to ? { kind: "tag", id: to } : ALL);
  };
}

function Line({ tag, edit }: { tag: Tag; edit: (what: "rename" | "merge") => void }) {
  const leave = useLeave();
  const remove = async () => {
    if (await deleteTag(tag)) leave(tag.id, null);
  };
  return (
    <li className={LINE}>
      <span className="grow truncate">{tag.name}</span>
      <span className="mr-2 text-muted-foreground text-xs tabular-nums">
        {t.articles(tag.items)}
      </span>
      <Button
        size="icon"
        title={t.rename}
        aria-label={`${t.rename}: ${tag.name}`}
        onClick={() => edit("rename")}
      >
        <Pencil />
      </Button>
      <Button
        size="icon"
        title={t.merge}
        aria-label={`${t.merge}: ${tag.name}`}
        onClick={() => edit("merge")}
      >
        <Merge />
      </Button>
      <Button
        size="icon"
        title={t.deleteTag}
        aria-label={`${t.deleteTag}: ${tag.name}`}
        onClick={remove}
      >
        <Trash2 />
      </Button>
    </li>
  );
}

const FIELD = "h-8 min-w-0 grow rounded-md border border-border bg-background px-2 outline-none";

function Rename({ tag, close }: { tag: Tag; close: () => void }) {
  const [taken, setTaken] = useState<{ id: string; name: string } | null>(null);
  const leave = useLeave();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    if (!name || name === tag.name) return close();
    try {
      if (await renameTag(tag.id, name)) close();
    } catch (error) {
      setTaken(nameTaken(error));
    }
  };
  const merge = async () => {
    if (!taken || !(await mergeTag(tag, taken))) return;
    close();
    leave(tag.id, taken.id);
  };
  return (
    <li>
      <form className={LINE} onSubmit={submit}>
        <input
          // biome-ignore lint/a11y/noAutofocus: it takes the place of the button that was just pressed
          autoFocus
          name="name"
          defaultValue={tag.name}
          maxLength={100}
          aria-label={t.tagName}
          onChange={() => setTaken(null)}
          className={FIELD}
        />
        <Button type="submit" variant="primary">
          {t.rename}
        </Button>
        <Button onClick={close}>{t.cancel}</Button>
        {taken && (
          <p role="alert" className="flex w-full flex-wrap items-center gap-2 pt-1">
            {t.nameTaken(taken.name)}
            <Button variant="outline" onClick={merge}>
              {t.mergeInto(taken.name)}
            </Button>
          </p>
        )}
      </form>
    </li>
  );
}

function MergeInto(props: { tag: Tag; tags: readonly Tag[]; close: () => void }) {
  const { tag, close } = props;
  const others = props.tags.filter((other) => other.id !== tag.id);
  const [intoId, setIntoId] = useState(others[0]?.id);
  const into = others.find((other) => other.id === intoId);
  const leave = useLeave();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!into || !(await mergeTag(tag, into))) return;
    close();
    leave(tag.id, into.id);
  };
  return (
    <li>
      <form className={LINE} onSubmit={submit}>
        {into ? (
          <>
            <span className="max-w-40 truncate">{tag.name}</span>→
            <select
              // biome-ignore lint/a11y/noAutofocus: it takes the place of the button that was just pressed
              autoFocus
              value={into.id}
              onChange={(event) => setIntoId(event.currentTarget.value)}
              aria-label={t.mergeTarget}
              className={FIELD}
            >
              {others.map((other) => (
                <option key={other.id} value={other.id}>
                  {other.name}
                </option>
              ))}
            </select>
            <Button type="submit" variant="primary">
              {t.merge}
            </Button>
          </>
        ) : (
          <span className="grow">{t.nothingToMergeInto}</span>
        )}
        <Button onClick={close}>{t.cancel}</Button>
      </form>
    </li>
  );
}
