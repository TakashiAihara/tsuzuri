import { Menu as MenuIcon, Search } from "lucide-react";
import { type ReactNode, useEffect } from "react";

import { run } from "../commands.ts";
import { overlay } from "../data/overlay.ts";
import { t } from "../i18n.ts";
import { Button } from "../ui/button.tsx";

export function TopBar(props: {
  title: string;
  unread?: number | undefined;
  children?: ReactNode;
}) {
  const { title, unread } = props;
  useEffect(() => {
    document.title = `${unread ? `(${unread}) ` : ""}${title} · tsuzuri`;
  }, [title, unread]);
  return (
    <header className="sticky top-0 z-20 flex h-(--bar) items-center gap-1 border-border border-b bg-background px-2 md:px-4">
      <Button
        size="icon"
        aria-label={t.menu}
        className="lg:hidden"
        onClick={() => overlay.set({ kind: "drawer" })}
      >
        <MenuIcon />
      </Button>
      <h1 className="min-w-0 grow truncate font-semibold">
        {title}
        {Boolean(unread) && (
          <span className="ml-2 font-normal text-muted-foreground text-sm tabular-nums">
            {unread}
          </span>
        )}
      </h1>
      {props.children}
      <Button
        size="icon"
        title={`${t.search} (/)`}
        aria-label={t.search}
        onClick={() => run({ do: "search" })}
      >
        <Search />
      </Button>
    </header>
  );
}
