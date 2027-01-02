import type { Source } from "@tsuzuri/api";
import type { MouseEvent, ReactNode } from "react";
import { useState } from "react";

import { sanitize } from "../article/sanitize.ts";
import { cn } from "../cn.ts";
import type { ReaderItem } from "../data/queries.ts";
import { locale, t } from "../i18n.ts";
import { fullDate, shortAge } from "../reading/dates.ts";
import { feedName } from "../reading/tree.ts";
import type { Mode } from "../reading/view.ts";
import { ReadButton, StarButton, TagNames } from "./Article.tsx";

/** A closed article, in each of the ways a list can look. */

type RowProps = {
  item: ReaderItem;
  feeds: ReadonlyMap<string, Source>;
  onOpen: () => void;
  /** Some articles are picked, so every row has a box for it. */
  isPicking: boolean;
  isPicked: boolean;
  /** With a range, also everything from the row that was picked last. */
  onPick: (isRange: boolean) => void;
};

export function Row({
  mode,
  ...props
}: RowProps & { mode: Exclude<Mode, "expanded" | "pictures"> }) {
  const Shape = SHAPES[mode];
  return <Shape {...props} />;
}

const SHAPES = { list: ListRow, magazine: MagazineRow, card: CardRow, column: ColumnRow };

function ListRow(props: RowProps) {
  const { item, feeds, onOpen } = props;
  return (
    <Clickable {...props} className="flex h-10 items-center gap-3 px-3 text-sm">
      <Dot {...props} />
      <span className="hidden w-36 shrink-0 truncate text-muted-foreground text-xs sm:block">
        {names(item, feeds)}
      </span>
      <span className="min-w-0 grow truncate">
        <Title item={item} onOpen={onOpen} />
        {item.summary && (
          <span className="ml-2 hidden text-muted-foreground md:inline">{item.summary}</span>
        )}
      </span>
      <span className="hidden sm:contents">
        <TagNames item={item} />
      </span>
      <Others item={item} />
      <Age item={item} />
      <Tools item={item} />
    </Clickable>
  );
}

function MagazineRow(props: RowProps) {
  const { item, feeds, onOpen } = props;
  return (
    <Clickable {...props} className="flex gap-3 px-3 py-3 md:gap-4 md:px-4">
      <Dot {...props} className="mt-1" />
      <div className="min-w-0 grow">
        <Title
          item={item}
          onOpen={onOpen}
          className="line-clamp-3 text-[0.95rem] md:line-clamp-2"
        />
        <Meta item={item} feeds={feeds} />
        <Excerpt item={item} className="line-clamp-2" />
      </div>
      <Picture item={item} className="h-16 w-24 rounded-md md:h-24 md:w-40" />
      <Tools item={item} className="flex-col" />
    </Clickable>
  );
}

/**
 * The picture leads: large, in one shape for all, with only the title and where
 * it is from under it. An article without one has its first lines there, so
 * that the rows of cards stay even.
 */
function CardRow(props: RowProps) {
  const { item, feeds, onOpen } = props;
  return (
    <Clickable {...props} className="relative flex h-full flex-col overflow-hidden rounded-lg">
      <div className={cn("aspect-[3/2] w-full overflow-hidden", item.readAt && "opacity-60")}>
        <Picture
          item={item}
          className="size-full transition-transform duration-300 group-hover/row:scale-[1.03] motion-reduce:transition-none"
          otherwise={
            <div className="size-full bg-muted p-4">
              <Excerpt item={item} className="mt-0 line-clamp-6" />
            </div>
          }
        />
      </div>
      <div className="flex gap-2 px-1 pt-2 pb-3">
        <Dot {...props} className="mt-1" />
        <div className="min-w-0 grow">
          <Title item={item} onOpen={onOpen} className="line-clamp-2 leading-snug" />
          <Meta item={item} feeds={feeds} />
        </div>
      </div>
      <Tools
        item={item}
        className="absolute top-2 right-2 gap-1 [&>span]:rounded-lg [&>span]:bg-background/85"
      />
    </Clickable>
  );
}

function ColumnRow(props: RowProps) {
  const { item, feeds, onOpen } = props;
  return (
    <Clickable {...props} className="flex gap-2 px-3 py-2.5 text-sm">
      <Dot {...props} className="mt-0.5" />
      <div className="min-w-0 grow">
        <Title item={item} onOpen={onOpen} className="line-clamp-2" />
        <Meta item={item} feeds={feeds} />
      </div>
      <Picture item={item} className="size-12 rounded" />
    </Clickable>
  );
}

/**
 * A click anywhere on a row opens it. The title inside is a link for whoever
 * does not use a mouse, so the row itself needs no role.
 */
export function Clickable(props: RowProps & { className: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the title is the accessible way in
    // biome-ignore lint/a11y/useKeyWithClickEvents: as above
    <div
      onClick={(event) => {
        if (event.shiftKey && !event.defaultPrevented) {
          // To the browser this selects the text in between.
          window.getSelection()?.removeAllRanges();
          return props.onPick(true);
        }
        // Not when the mouse was selecting text.
        if (!event.defaultPrevented && !window.getSelection()?.toString()) props.onOpen();
      }}
      className={cn("group/row cursor-pointer hover:bg-muted", props.className)}
    >
      {props.children}
    </div>
  );
}

export function Title(props: { item: ReaderItem; onOpen: () => void; className?: string }) {
  const { item } = props;
  return (
    <a
      href={item.url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(item.readAt ? "text-muted-foreground" : "font-semibold", props.className)}
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        // With a modifier it is a link like any other, and leads to the original.
        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault();
        props.onOpen();
      }}
    >
      {item.title ?? item.url}
    </a>
  );
}

/**
 * Whether it is unread, and under the mouse or while articles are being picked
 * a box to pick this one.
 */
function Dot(props: RowProps & { className?: string }) {
  const { item, isPicking, isPicked } = props;
  return (
    <span className={cn("grid size-4 shrink-0 place-items-center", props.className)}>
      <span
        className={cn(
          "col-start-1 row-start-1 size-1.5 rounded-full",
          !item.readAt && "bg-primary",
          isPicking ? "invisible" : "group-hover/row:invisible pointer-coarse:visible!",
        )}
      />
      {!item.readAt && <span className="sr-only">{t.show.unread}</span>}
      <PickBox
        item={item}
        isPicked={isPicked}
        onPick={props.onPick}
        className={cn(
          "col-start-1 row-start-1",
          !isPicking &&
            "opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 pointer-coarse:hidden",
        )}
      />
    </span>
  );
}

export function PickBox(
  props: Pick<RowProps, "item" | "isPicked" | "onPick"> & { className?: string },
) {
  const { item } = props;
  return (
    <input
      type="checkbox"
      checked={props.isPicked}
      aria-label={t.selectArticle(item.title ?? item.url)}
      onClick={(event) => {
        event.stopPropagation();
        props.onPick(event.shiftKey);
        // Space is for reading on, unless someone came here with Tab.
        if (event.detail > 0) event.currentTarget.blur();
      }}
      // The click above says more, namely whether Shift was held.
      onChange={() => {}}
      className={cn(
        "size-4 cursor-pointer accent-primary",
        // A thumb needs more room than the box.
        "relative before:absolute before:-inset-2.5",
        props.className,
      )}
    />
  );
}

function Meta({ item, feeds }: Pick<RowProps, "item" | "feeds">) {
  return (
    <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 text-muted-foreground text-xs">
      <span className="max-w-full truncate">{names(item, feeds)}</span>
      <Age item={item} />
      <Others item={item} />
      {item.exploration && <span>{t.explored}</span>}
      <TagNames item={item} />
    </p>
  );
}

export function Excerpt({ item, className }: { item: ReaderItem; className: string }) {
  const style = cn("mt-1.5 text-muted-foreground text-sm leading-relaxed", className);
  if (item.snippet) {
    const html = sanitize().snippet(item.snippet);
    // biome-ignore lint/security/noDangerouslySetInnerHtml: the marks around the words that matched; sanitize() leaves nothing else
    return <p className={style} dangerouslySetInnerHTML={{ __html: html }} />;
  }
  return item.summary && <p className={style}>{item.summary}</p>;
}

function Age({ item }: { item: ReaderItem }) {
  return (
    <time
      dateTime={item.publishedAt}
      title={item.publishedAtEstimated ? t.estimatedDate : fullDate(item.publishedAt, locale)}
      className="shrink-0 text-muted-foreground text-xs tabular-nums"
    >
      {item.publishedAtEstimated && "≈"}
      {shortAge(item.publishedAt, locale)}
    </time>
  );
}

function Others({ item }: { item: ReaderItem }) {
  const others = (item.clusterSize ?? 1) - 1;
  if (others < 1) return null;
  return (
    <span
      title={t.otherReports(others)}
      className="shrink-0 rounded-full bg-accent px-1.5 text-muted-foreground text-xs"
    >
      +{others}
    </span>
  );
}

/** Decoration beside a title, so nothing is said about it, and nothing is left when it fails. */
function Picture(props: { item: ReaderItem; className: string; otherwise?: ReactNode }) {
  const { item, className, otherwise = null } = props;
  const [failed, setFailed] = useState(false);
  if (!item.imageUrl || failed) return otherwise;
  return (
    <img
      src={item.imageUrl}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className={cn("shrink-0 bg-muted object-cover", className)}
    />
  );
}

/** Shown under the mouse. On a phone an article is marked where it is read. */
export function Tools({ item, className }: { item: ReaderItem; className?: string }) {
  return (
    <span className={cn("flex shrink-0 items-center", className)}>
      <span
        className={cn(
          !item.starredAt &&
            "opacity-0 focus-within:opacity-100 group-hover/row:opacity-100 pointer-coarse:hidden",
        )}
      >
        <StarButton item={item} />
      </span>
      <span className="opacity-0 focus-within:opacity-100 group-hover/row:opacity-100 pointer-coarse:hidden">
        <ReadButton item={item} />
      </span>
    </span>
  );
}

function names(item: ReaderItem, feeds: ReadonlyMap<string, Source>): string {
  return item.sourceIds
    .flatMap((id) => {
      const feed = feeds.get(id);
      return feed ? [feedName(feed)] : [];
    })
    .join(", ");
}
