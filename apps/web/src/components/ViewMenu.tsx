import { Settings2 } from "lucide-react";

import { run } from "../commands.ts";
import { startSelecting } from "../data/selection.ts";
import { views } from "../data/settings.ts";
import { useStore } from "../data/store.ts";
import { t } from "../i18n.ts";
import type { Scope, Show } from "../reading/scope.ts";
import {
  changeView,
  followDefault,
  GROUPS,
  hasOwnView,
  MODES,
  sortsOf,
  TITLES,
  type View,
  viewOf,
} from "../reading/view.ts";
import { Button } from "../ui/button.tsx";
import { Menu, MenuChoice, MenuItem, MenuLine } from "../ui/menu.tsx";

/** How this scope looks. A search has no order of its own to choose. */
export function ViewMenu(props: { scope: Scope; show?: Show; modeOnly?: boolean }) {
  const { scope, show = "unread", modeOnly } = props;
  const all = useStore(views);
  const view = viewOf(all, scope, show);
  const change = (part: Partial<View>) => views.set((current) => changeView(current, scope, part));
  return (
    <Menu
      trigger={
        <Button size="icon" title={t.view} aria-label={t.view}>
          <Settings2 />
        </Button>
      }
    >
      <MenuChoice
        title={t.commands.mode}
        value={view.mode}
        options={MODES.map((mode, index) => ({
          value: mode,
          label: t.mode[mode],
          hint: String(index + 1),
        }))}
        onChange={(mode) => change({ mode })}
      />
      {view.mode === "pictures" && (
        <>
          <MenuLine />
          <MenuChoice
            title={t.pictureTitles}
            value={view.titles}
            options={TITLES.map((titles) => ({ value: titles, label: t.titles[titles] }))}
            onChange={(titles) => change({ titles })}
          />
        </>
      )}
      {!modeOnly && (
        <>
          <MenuLine />
          <MenuChoice
            title={t.view}
            value={view.sort}
            options={sortsOf(scope, show).map((sort) => ({ value: sort, label: t.sort[sort] }))}
            onChange={(sort) => change({ sort })}
          />
          <MenuLine />
          <MenuChoice
            title={t.group.date}
            value={view.group}
            options={GROUPS.map((group) => ({ value: group, label: t.group[group] }))}
            onChange={(group) => change({ group })}
          />
        </>
      )}
      {hasOwnView(all, scope) && (
        <>
          <MenuLine />
          <MenuItem onSelect={() => views.set((current) => followDefault(current, scope))}>
            {t.followDefault}
          </MenuItem>
        </>
      )}
      <MenuLine />
      <MenuItem onSelect={startSelecting} hint="X">
        {t.selectArticles}
      </MenuItem>
      <MenuLine />
      <MenuItem onSelect={() => run({ do: "textLarger" })} hint="+">
        {t.commands.textLarger}
      </MenuItem>
      <MenuItem onSelect={() => run({ do: "textSmaller" })} hint="-">
        {t.commands.textSmaller}
      </MenuItem>
      <MenuItem onSelect={() => run({ do: "help" })} hint="?">
        {t.help}
      </MenuItem>
    </Menu>
  );
}
