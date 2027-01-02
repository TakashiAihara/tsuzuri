import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  type ParsedLocation,
} from "@tanstack/react-router";

import { type ReaderSearch, validateSearch } from "./address.ts";
import { Reader } from "./components/Reader.tsx";
import { SearchPage } from "./components/SearchPage.tsx";
import { Shell } from "./components/Shell.tsx";

/** The pages. What an address means is in address.ts. */

const root = createRootRoute({
  validateSearch,
  component: () => (
    <Shell>
      <Outlet />
    </Shell>
  ),
  notFoundComponent: () => <Reader scope={{ kind: "all" }} />,
});

const all = createRoute({
  getParentRoute: () => root,
  path: "/",
  component: () => <Reader scope={{ kind: "all" }} />,
});

const label = createRoute({
  getParentRoute: () => root,
  path: "/label/$label",
  component: function LabelPage() {
    return <Reader scope={{ kind: "label", label: label.useParams().label }} />;
  },
});

const feed = createRoute({
  getParentRoute: () => root,
  path: "/feed/$id",
  component: function FeedPage() {
    return <Reader scope={{ kind: "feed", id: feed.useParams().id }} />;
  },
});

const tag = createRoute({
  getParentRoute: () => root,
  path: "/tag/$id",
  component: function TagPage() {
    return <Reader scope={{ kind: "tag", id: tag.useParams().id }} />;
  },
});

const search = createRoute({
  getParentRoute: () => root,
  path: "/search",
  component: SearchPage,
});

/**
 * Another page starts at its top, or where it was left when Back leads to it.
 * An article that opens or closes is not another page: the list knows where to
 * scroll for that.
 */
function isNewPage() {
  let last: string | undefined;
  return ({ location }: { location: ParsedLocation }) => {
    const { item: _, ...rest } = location.search as ReaderSearch;
    const page = JSON.stringify([location.pathname, rest]);
    const changed = page !== last;
    last = page;
    return changed;
  };
}

const routeTree = root.addChildren([all, label, feed, tag, search]);

export const createAppRouter = () =>
  createRouter({
    routeTree,
    basepath: "/ui",
    // Plain text. The default reads a search for 123 or true as a number or a boolean.
    parseSearch: (text) => Object.fromEntries(new URLSearchParams(text)),
    stringifySearch: (values) => {
      const text = new URLSearchParams(
        Object.entries(values).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, String(value)]],
        ),
      ).toString();
      return text ? `?${text}` : "";
    },
    scrollRestoration: isNewPage(),
  });

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
  interface HistoryState {
    /** Opening the article was a step of its own, so closing it is a step back. */
    opened?: boolean;
  }
}
