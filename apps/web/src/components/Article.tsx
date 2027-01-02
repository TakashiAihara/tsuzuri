import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Source, TagOnItem } from "@tsuzuri/api";
import { Circle, CircleDot, ExternalLink, Star, Tag, X } from "lucide-react";
import { useMemo, useState } from "react";

import { arrive, scopeLink } from "../address.ts";
import { sanitize, withoutImage } from "../article/sanitize.ts";
import { cn } from "../cn.ts";
import { mark } from "../data/marks.ts";
import { overlay } from "../data/overlay.ts";
import { itemQuery, type ReaderItem } from "../data/queries.ts";
import { locale, t } from "../i18n.ts";
import { fullDate } from "../reading/dates.ts";
import { feedName } from "../reading/tree.ts";
import { Button, buttonStyle } from "../ui/button.tsx";
import { LoadError } from "./states.tsx";

/** One article in full. The row it came from says enough to draw all but the body. */
export function Article(props: {
  item: ReaderItem;
  feeds: ReadonlyMap<string, Source>;
  onClose?: (() => void) | undefined;
  /** Begin with the picture that stands for it in the list. */
  withPicture?: boolean;
}) {
  const { item, feeds } = props;
  const [hasFailed, setFailed] = useState(false);
  const picture = props.withPicture && !hasFailed ? item.imageUrl : null;
  const others = (item.clusterSize ?? 1) - 1;
  return (
    <article data-article tabIndex={-1} className="px-4 py-5 outline-none md:px-8">
      {picture && (
        <img
          src={picture}
          alt=""
          onError={() => setFailed(true)}
          className="mx-auto mb-5 max-h-[75dvh] max-w-full rounded-lg"
        />
      )}
      <div className="mx-auto max-w-[44rem]">
        <h2 className="font-bold text-xl leading-normal md:text-2xl">
          <a href={item.url} target="_blank" rel="noopener noreferrer" className="hover:underline">
            {item.title ?? item.url}
          </a>
        </h2>
        <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground text-sm">
          {item.sourceIds.map((id) => {
            const feed = feeds.get(id);
            return (
              feed && (
                <Link
                  key={id}
                  {...scopeLink({ kind: "feed", id })}
                  onClick={() => arrive({ kind: "feed", id })}
                  className="font-medium text-foreground hover:underline"
                >
                  {feedName(feed)}
                </Link>
              )
            );
          })}
          {item.author && <span>{item.author}</span>}
          <time
            dateTime={item.publishedAt}
            title={item.publishedAtEstimated ? t.estimatedDate : undefined}
          >
            {item.publishedAtEstimated && "≈ "}
            {fullDate(item.publishedAt, locale)}
          </time>
          {others > 0 && <span>{t.otherReports(others)}</span>}
        </p>
        <div className="mt-3 -ml-2 flex flex-wrap gap-1">
          <StarButton item={item} withText />
          <ReadButton item={item} withText />
          <Button
            title={`${t.commands.tag} (T)`}
            onClick={() =>
              overlay.set({
                kind: "tag",
                on: { what: "tag", ids: [item.id], items: [item] },
              })
            }
          >
            <Tag />
            {t.tag}
          </Button>
          <a href={item.url} target="_blank" rel="noopener noreferrer" className={buttonStyle()}>
            <ExternalLink />
            {t.original}
          </a>
          {props.onClose && (
            <Button className="ml-auto" onClick={props.onClose}>
              <X />
              {t.close}
            </Button>
          )}
        </div>
        {item.tags.length > 0 && (
          <ul aria-label={t.tags} className="mt-3 flex flex-wrap gap-1.5 text-xs">
            {item.tags.map((tag) => (
              <li key={tag.id}>
                <Link
                  {...scopeLink({ kind: "tag", id: tag.id })}
                  onClick={() => arrive({ kind: "tag", id: tag.id })}
                  title={tag.by === "model" ? t.taggedByModel : undefined}
                  className={cn(CHIP, "block px-2.5 py-1 hover:bg-accent", isGuess(tag) && GUESS)}
                >
                  {tag.name}
                </Link>
              </li>
            ))}
          </ul>
        )}
        <Body item={item} shown={picture} />
      </div>
    </article>
  );
}

/** `shown` is a picture that stands above it already. */
function Body({ item, shown }: { item: ReaderItem; shown: string | null }) {
  const { data, error, refetch } = useQuery(itemQuery(item.id));
  const contentHtml = data?.item.contentHtml ?? null;
  const html = useMemo(() => {
    const { article } = sanitize();
    const clean = contentHtml ? article(contentHtml) : "";
    return shown ? article(withoutImage(clean, shown)) : clean;
  }, [contentHtml, shown]);

  if (error) return <LoadError error={error} retry={refetch} />;
  if (!data) {
    return (
      <p data-loading className="mt-6 text-muted-foreground text-sm">
        {t.loading}
      </p>
    );
  }
  const { enrichment } = data;
  const summary = data.item.summary;
  return (
    <>
      {enrichment.summary && <Aside title={t.modelSummary} text={enrichment.summary} />}
      {html ? (
        <div
          className="article-body mt-6"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: the body of an article is markup; sanitize() is what makes it safe
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <div className="article-body mt-6">
          {(summary || !shown) && (
            <p>{summary ?? <span className="text-muted-foreground">{t.noBody}</span>}</p>
          )}
          <p>
            <a href={item.url} target="_blank" rel="noopener noreferrer">
              {t.readOriginal}
            </a>
          </p>
        </div>
      )}
    </>
  );
}

const CHIP = "max-w-48 truncate rounded-full bg-muted";
/** A model put it there, and the reader has not said anything about it. */
const isGuess = (tag: TagOnItem) => tag.by === "model";
const GUESS = "border border-border border-dashed bg-transparent text-muted-foreground";

const NAMES_IN_ROW = 3;

/** The tags of an article, in its row. */
export function TagNames({ item }: { item: ReaderItem }) {
  const more = item.tags.length - NAMES_IN_ROW;
  if (item.tags.length === 0) return null;
  return (
    <span
      className="flex min-w-0 max-w-full flex-wrap gap-1 text-xs"
      title={item.tags.map((tag) => tag.name).join(", ")}
    >
      {item.tags.slice(0, NAMES_IN_ROW).map((tag) => (
        <span key={tag.id} className={cn(CHIP, "px-1.5", isGuess(tag) && GUESS)}>
          {tag.name}
        </span>
      ))}
      {more > 0 && <span>+{more}</span>}
    </span>
  );
}

/** What a model wrote, told apart from what the author did. */
function Aside({ title, text }: { title: string; text: string }) {
  return (
    <section className="mt-5 rounded-lg bg-muted px-4 py-3 text-sm leading-relaxed">
      <h3 className="mb-1 font-medium text-muted-foreground text-xs">{title}</h3>
      <p className="whitespace-pre-line">{text}</p>
    </section>
  );
}

type MarkButton = { item: ReaderItem; withText?: boolean; touch?: boolean };

export function StarButton({ item, withText, touch }: MarkButton) {
  const starred = item.starredAt !== null;
  const label = starred ? t.unstar : t.star;
  return (
    <Button
      size={touch ? "touch" : withText ? "default" : "icon"}
      aria-label={label}
      title={label}
      aria-pressed={starred}
      onClick={(event) => {
        event.stopPropagation();
        mark(item, { starred: !starred });
      }}
    >
      <Star className={cn(starred && "fill-star text-star")} />
      {(withText || touch) && t.commands.toggleStar}
    </Button>
  );
}

export function ReadButton({ item, withText, touch }: MarkButton) {
  const read = item.readAt !== null;
  const label = read ? t.markUnread : t.markRead;
  const Icon = read ? Circle : CircleDot;
  return (
    <Button
      size={touch ? "touch" : withText ? "default" : "icon"}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        mark(item, { read: !read });
      }}
    >
      <Icon className={cn(!read && "text-primary")} />
      {(withText || touch) && label}
    </Button>
  );
}
