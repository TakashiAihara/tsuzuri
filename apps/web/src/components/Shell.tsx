import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { type CSSProperties, type ReactNode, useEffect } from "react";

import { type ReaderSearch, useCurrentScope, useGo } from "../address.ts";
import { run, useCommands, useKeyboard } from "../commands.ts";
import { overlay } from "../data/overlay.ts";
import { sourcesQuery } from "../data/queries.ts";
import { changeText, TEXT_STEPS, textStep } from "../data/settings.ts";
import { useStore } from "../data/store.ts";
import { dismissToast, toast } from "../data/toast.ts";
import { undo } from "../data/undo.ts";
import { t } from "../i18n.ts";
import { ALL } from "../reading/scope.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { useMediaQuery } from "../useMediaQuery.ts";
import { HelpDialog } from "./HelpDialog.tsx";
import { JumpDialog } from "./JumpDialog.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { TagDialog } from "./TagDialog.tsx";
import { TagsDialog } from "./TagsDialog.tsx";

/** What stays while the page changes: the subscriptions, the dialogs and the keys. */
export function Shell({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const go = useGo();
  const here = useCurrentScope();
  const over = useStore(overlay);
  const text = TEXT_STEPS[useStore(textStep)] ?? 1;
  const isWide = useMediaQuery("(min-width: 1024px)");
  const page = useRouterState({
    select: ({ location }) => `${location.pathname} ${(location.search as ReaderSearch).show}`,
  });
  const { error } = useQuery(sourcesQuery);

  useKeyboard();
  useCommands(
    {
      goAll: () => go(ALL),
      goStarred: () => go(ALL, "starred"),
      jump: ({ to }) => overlay.set({ kind: "jump", to }),
      help: () => overlay.set({ kind: "help" }),
      search: () =>
        navigate({
          to: "/search",
          search: {
            ...(here?.kind === "label" ? { label: here.label } : {}),
            ...(here?.kind === "feed" ? { feed: here.id } : {}),
            ...(here?.kind === "tag" ? { tag: here.id } : {}),
          },
        }),
      undo,
      // On a narrow screen the subscriptions are put away, and come out for their keys.
      treeNext: () => overlay.set({ kind: "drawer" }),
      treePrevious: () => overlay.set({ kind: "drawer" }),
      textLarger: () => changeText(1),
      textSmaller: () => changeText(-1),
      textReset: () => changeText("reset"),
    },
    "fallback",
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: the menu that led to a page does not stay over it
  useEffect(() => {
    overlay.set(null);
  }, [page]);

  const closeOverlay = (open: boolean) => !open && overlay.set(null);
  return (
    <div
      style={{ "--text-scale": text } as CSSProperties}
      className="lg:grid lg:grid-cols-[17rem_minmax(0,1fr)]"
    >
      {isWide ? (
        <aside className="sticky top-0 h-dvh overflow-y-auto border-border border-r bg-muted/50">
          <Sidebar />
        </aside>
      ) : (
        <Dialog
          drawer
          hideTitle
          title={t.menu}
          open={over?.kind === "drawer"}
          onOpenChange={closeOverlay}
        >
          <Sidebar />
        </Dialog>
      )}
      <main className="min-w-0">
        {error && (
          <p role="alert" className="bg-warning px-4 py-2 text-background text-sm">
            {t.failedToLoad}: {error.message}{" "}
            <button type="button" className="underline" onClick={() => run({ do: "refresh" })}>
              {t.retry}
            </button>
          </p>
        )}
        {children}
      </main>
      <HelpDialog open={over?.kind === "help"} onOpenChange={closeOverlay} />
      <JumpDialog to={over?.kind === "jump" ? over.to : null} onOpenChange={closeOverlay} />
      <TagDialog on={over?.kind === "tag" ? over.on : null} onOpenChange={closeOverlay} />
      <TagsDialog open={over?.kind === "tags"} onOpenChange={closeOverlay} />
      <Toaster />
    </div>
  );
}

function Toaster() {
  const current = useStore(toast);
  return (
    <output
      aria-live="polite"
      data-toaster=""
      className="pointer-events-none fixed inset-x-0 bottom-16 z-[60] flex justify-center px-4 md:bottom-6"
    >
      {current && (
        <span
          key={current.id}
          className="pointer-events-auto flex items-center gap-3 rounded-lg bg-foreground px-4 py-2 text-background text-sm shadow-lg"
        >
          {current.text}
          {current.action && (
            <Button
              className="-mr-2 h-7 text-background underline hover:bg-background/15 hover:text-background"
              onClick={() => {
                dismissToast();
                current.action?.run();
              }}
            >
              {current.action.label} <kbd className="text-xs">Z</kbd>
            </Button>
          )}
        </span>
      )}
    </output>
  );
}
