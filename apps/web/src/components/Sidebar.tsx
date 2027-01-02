import { Link } from "@tanstack/react-router";
import { ChevronRight, CircleHelp, Inbox, Settings2, Star, Tag, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { arrive, scopeLink, useCurrentScope, useGo, useReaderSearch } from "../address.ts";
import { cn } from "../cn.ts";
import { run, useCommands } from "../commands.ts";
import { overlay } from "../data/overlay.ts";
import { expandedLabels } from "../data/settings.ts";
import { useStore } from "../data/store.ts";
import { t } from "../i18n.ts";
import { ALL, type Scope, sameScope, scopeKey } from "../reading/scope.ts";
import { type FeedNode, stepLine, type TreeLine, visibleLines } from "../reading/tree.ts";
import { Button } from "../ui/button.tsx";
import { useTree } from "./subscriptions.ts";

const NO_LINES: TreeLine[] = [];

export function Sidebar() {
  const tree = useTree();
  const expanded = new Set(useStore(expandedLabels));
  const lines = tree ? visibleLines(tree, expanded) : NO_LINES;
  const { show } = useReaderSearch();
  const go = useGo();
  const here = useCurrentScope();
  const isStarred = show === "starred";
  /** Where Shift+J and Shift+K are. Starts at the page that is open. */
  const [cursor, setCursor] = useState<string | null>(null);
  const from = cursor ?? lines.find((line) => here && sameScope(line.scope, here))?.key ?? null;

  useEffect(() => {
    if (cursor) {
      document
        .querySelector(`[data-line="${CSS.escape(cursor)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }
  }, [cursor]);

  const toggle = (label: string) =>
    expandedLabels.set((labels) =>
      labels.includes(label) ? labels.filter((other) => other !== label) : [...labels, label],
    );
  const at = lines.find((line) => line.key === from);
  useCommands({
    treeNext: () => setCursor(stepLine(lines, from, 1)?.key ?? null),
    treePrevious: () => setCursor(stepLine(lines, from, -1)?.key ?? null),
    treeOpen: () => {
      if (!at) return;
      go(at.scope);
      setCursor(null);
    },
    treeToggle: () => {
      // From a feed, the label around it.
      const label = at?.scope.kind === "label" ? at.scope.label : at?.parent;
      if (!label) return;
      setCursor(scopeKey({ kind: "label", label }));
      toggle(label);
    },
  });

  const line = (key: string, scope: Scope) => ({
    lineKey: key,
    scope,
    // Starred of everything has a line of its own.
    isHere: here !== null && sameScope(scope, here) && !(isStarred && here.kind === "all"),
    isCursor: cursor === key,
  });
  const feedLine = (node: FeedNode, parent: string | null) => (
    <Line
      key={node.feed.id}
      {...line(`${parent ?? ""}/${scopeKey(node.scope)}`, node.scope)}
      unread={node.unread}
      className={parent === null ? "pl-9" : "pl-14"}
    >
      <span className="truncate">{node.name}</span>
      <Trouble node={node} />
    </Line>
  );

  return (
    <nav aria-label={t.menu} className="flex min-h-full flex-col p-2 text-sm">
      <p className="px-2 pt-1.5 pb-3 font-semibold">tsuzuri</p>
      <ul>
        <Line {...line("all", ALL)} unread={tree?.unread ?? 0} className="pl-2">
          <Inbox className="size-4 shrink-0" />
          <span className="truncate">{t.everything}</span>
        </Line>
        <li>
          <Link
            {...scopeLink(ALL, "starred")}
            aria-current={isStarred && here?.kind === "all" ? "page" : undefined}
            onClick={() => arrive(ALL)}
            className={cn(LINE, "pl-2", isStarred && here?.kind === "all" && HERE)}
          >
            <Star className="size-4 shrink-0" />
            {t.starred}
          </Link>
        </li>
      </ul>

      {tree && tree.tags.length > 0 && (
        <>
          <div className="flex items-end justify-between">
            <Heading>{t.tags}</Heading>
            <Button
              size="icon"
              title={t.manageTags}
              aria-label={t.manageTags}
              onClick={() => overlay.set({ kind: "tags" })}
            >
              <Settings2 />
            </Button>
          </div>
          <ul>
            {tree.tags.map((node) => (
              <Line
                key={node.tag.id}
                {...line(scopeKey(node.scope), node.scope)}
                unread={node.unread}
                className="pl-2"
              >
                <Tag className="size-4 shrink-0" />
                <span className="truncate">{node.name}</span>
              </Line>
            ))}
          </ul>
        </>
      )}
      {tree && tree.labels.length > 0 && (
        <>
          <Heading>{t.labels}</Heading>
          <ul>
            {tree.labels.map((node) => {
              const isOpen = expanded.has(node.label);
              return (
                <Line
                  key={node.label}
                  {...line(scopeKey(node.scope), node.scope)}
                  unread={node.unread}
                  className="pl-9"
                  before={
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      aria-label={`${node.label}: ${t.commands.treeToggle}`}
                      onClick={() => toggle(node.label)}
                      className="absolute top-0 left-0 grid size-8 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-accent"
                    >
                      <ChevronRight
                        className={cn("size-4 transition-transform", isOpen && "rotate-90")}
                      />
                    </button>
                  }
                  after={isOpen && <ul>{node.feeds.map((feed) => feedLine(feed, node.label))}</ul>}
                >
                  <span className="truncate">{node.label}</span>
                </Line>
              );
            })}
          </ul>
        </>
      )}
      {tree && tree.unfiled.length > 0 && (
        <>
          <Heading>{t.unfiled}</Heading>
          <ul>{tree.unfiled.map((feed) => feedLine(feed, null))}</ul>
        </>
      )}
      <Button className="mt-auto justify-start" onClick={() => run({ do: "help" })}>
        <CircleHelp />
        {t.help}
      </Button>
    </nav>
  );
}

const LINE = "flex h-8 items-center gap-2 rounded-md pr-2 hover:bg-accent";
const HERE = "bg-accent font-medium";

function Line(props: {
  lineKey: string;
  scope: Scope;
  unread: number;
  isHere: boolean;
  isCursor: boolean;
  className: string;
  before?: ReactNode;
  after?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="relative">
      <Link
        {...scopeLink(props.scope)}
        data-line={props.lineKey}
        aria-current={props.isHere ? "page" : undefined}
        onClick={() => arrive(props.scope)}
        className={cn(
          LINE,
          props.className,
          props.isHere && HERE,
          props.isCursor && "ring-2 ring-primary ring-inset",
          props.unread === 0 && !props.isHere && "text-muted-foreground",
        )}
      >
        {props.children}
        {props.unread > 0 && (
          <span className="ml-auto text-muted-foreground text-xs tabular-nums">{props.unread}</span>
        )}
      </Link>
      {props.before}
      {props.after}
    </li>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h2 className="px-2 pt-4 pb-1 text-muted-foreground text-xs">{children}</h2>;
}

function Trouble({ node }: { node: FeedNode }) {
  const { status, lastError } = node.feed;
  const text =
    status === "disabled"
      ? t.feedDisabled
      : status === "degraded"
        ? t.feedTrouble(lastError ?? status)
        : null;
  if (!text) return null;
  return (
    <span title={text} className="shrink-0">
      <TriangleAlert
        aria-label={text}
        className={cn("size-3.5", status === "degraded" ? "text-warning" : "text-muted-foreground")}
      />
    </span>
  );
}
