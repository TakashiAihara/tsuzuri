import { Command } from "cmdk";

import { useGo } from "../address.ts";
import { t } from "../i18n.ts";
import { Dialog } from "../ui/dialog.tsx";
import { useTree } from "./subscriptions.ts";

/** Go to a label, a tag or a feed by typing part of its name. */
export function JumpDialog(props: {
  to: "anything" | "feed" | "label" | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { to } = props;
  const tree = useTree();
  const go = useGo();
  // A feed under two labels is one feed here.
  const feeds = new Map(
    [...(tree?.labels.flatMap((node) => node.feeds) ?? []), ...(tree?.unfiled ?? [])].map(
      (node) => [node.feed.id, node],
    ),
  );
  return (
    <Dialog
      open={to !== null}
      onOpenChange={props.onOpenChange}
      title={t.jumpPlaceholder}
      hideTitle
    >
      <Command loop className="flex flex-col">
        <Command.Input
          autoFocus
          placeholder={t.jumpPlaceholder}
          className="h-12 border-border border-b bg-transparent px-4 outline-none placeholder:text-muted-foreground"
        />
        <Command.List className="max-h-[56vh] overflow-y-auto p-1.5">
          <Command.Empty className="p-6 text-center text-muted-foreground text-sm">
            {t.jumpEmpty}
          </Command.Empty>
          {to !== "feed" &&
            tree?.labels.map((node) => (
              <Choice
                key={node.label}
                value={`label:${node.label}`}
                keywords={[node.label]}
                name={node.label}
                kind={t.labels}
                onSelect={() => go(node.scope)}
              />
            ))}
          {to !== "feed" &&
            tree?.tags.map((node) => (
              <Choice
                key={node.tag.id}
                value={`tag:${node.name}`}
                keywords={[node.name]}
                name={node.name}
                kind={t.tags}
                onSelect={() => go(node.scope)}
              />
            ))}
          {to !== "label" &&
            [...feeds.values()].map((node) => (
              <Choice
                key={node.feed.id}
                value={node.feed.id}
                keywords={[node.name, node.feed.url]}
                name={node.name}
                kind="feed"
                onSelect={() => go(node.scope)}
              />
            ))}
        </Command.List>
      </Command>
    </Dialog>
  );
}

function Choice(props: {
  value: string;
  keywords: string[];
  name: string;
  kind: string;
  onSelect: () => void;
}) {
  return (
    <Command.Item
      value={props.value}
      keywords={props.keywords}
      onSelect={props.onSelect}
      className="flex h-9 cursor-pointer items-center gap-3 rounded-md px-3 text-sm data-[selected=true]:bg-accent"
    >
      <span className="grow truncate">{props.name}</span>
      <span className="text-muted-foreground text-xs">{props.kind}</span>
    </Command.Item>
  );
}
