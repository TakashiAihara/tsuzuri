import { expect, type Locator, type Page, test } from "@playwright/test";

/** Pictures of what the tests saw, for whoever wants to look instead of read. */
const picture = (page: Page, name: string) =>
  page.screenshot({ path: `e2e/screenshots/${name}.png` });

const openEntry = (page: Page) => page.locator("li[data-open]");
const row = (page: Page, title: string) =>
  page.getByRole("listitem").filter({ hasText: title }).first();

/** Where an element is on the screen. */
async function top(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("not on the page");
  return box.y;
}

/** Everything unread again, as the tests before left it otherwise. */
async function unreadAll(page: Page): Promise<void> {
  const { items } = await (await page.request.get("/items?unread=false&limit=500")).json();
  await page.request.post("/items/state", {
    data: { read: false, scope: "item", ids: items.map((item: { id: string }) => item.id) },
  });
}

async function fits(page: Page): Promise<void> {
  const [content, screen] = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    document.documentElement.clientWidth,
  ]);
  expect(content).toBeLessThanOrEqual(screen as number);
}

test.beforeEach(async ({ page }) => {
  await unreadAll(page);
  // What the page complains about would otherwise pass unseen.
  page.on("pageerror", (error) => expect(error, "an error on the page").toBeNull());
});

test("a morning's reading without touching the mouse", async ({ page }) => {
  await page.goto("label/暮らし");
  await expect(page.getByRole("heading", { name: "暮らし" })).toBeVisible();
  await expect(page.getByRole("link", { name: /^暮らし/ })).toContainText("12");
  await picture(page, "magazine");

  await page.keyboard.press("j");
  await expect(openEntry(page)).toContainText("桟橋の朝市");
  // The article begins just below the bar, wherever its row was.
  await expect.poll(() => top(openEntry(page))).toBeCloseTo(48, -1);
  await picture(page, "article");

  // Space goes down the article a screen at a time, and from its end to the next.
  const first = await openEntry(page).getAttribute("data-item");
  const heights: number[] = [];
  while ((await openEntry(page).getAttribute("data-item")) === first) {
    heights.push(await page.evaluate(() => window.scrollY));
    expect(heights.length, "Space never came to the next article").toBeLessThan(20);
    await page.keyboard.press("Space");
    await page.waitForTimeout(60);
  }
  expect(heights.length).toBeGreaterThan(2);
  expect(heights).toEqual(heights.toSorted((a, b) => a - b));
  await expect(openEntry(page)).toContainText("坂の上の図書室");
  await expect.poll(() => top(openEntry(page))).toBeCloseTo(48, -1);

  // Two are read, and the sidebar says so.
  await expect(page.getByRole("link", { name: /^暮らし/ })).toContainText("10");

  // On through the rest, each at the top of the screen.
  for (let n = 0; n < 6; n++) {
    await page.keyboard.press("j");
    await expect.poll(() => top(openEntry(page))).toBeCloseTo(48, -1);
  }
  await page.keyboard.press("Escape");
  await expect(openEntry(page)).toHaveCount(0);
  // Closed, its row is still in sight.
  await expect(page.locator("li[aria-current]")).toBeInViewport();
});

test("a finished label leads to the next one", async ({ page }) => {
  await page.goto("label/暮らし");
  await expect(row(page, "桟橋の朝市")).toBeVisible();
  await page.keyboard.press("Shift+A");
  await expect(page.getByText("未読はありません。")).toBeVisible();
  await expect(page.getByText("12 件を既読にしました")).toBeVisible();
  await picture(page, "finished");

  await page.keyboard.press("z");
  await expect(row(page, "桟橋の朝市")).toBeVisible();

  await page.keyboard.press("Shift+A");
  await expect(page.getByRole("button", { name: /続けて/ })).toBeVisible();
  await page.keyboard.press("j");
  await expect(page).not.toHaveURL(/%E6%9A%AE%E3%82%89%E3%81%97/);
  // The address changes before the list is there, and a key on no list does nothing.
  await expect(page.locator("li[data-item]").first()).toBeVisible();
  await page.keyboard.press("j");
  await expect(openEntry(page)).toHaveCount(1);
});

test("a long list goes on by itself", async ({ page }) => {
  await page.goto("label/ニュース");
  await page.keyboard.press("1");
  const rows = page.locator("li[data-item]");
  await expect(rows).toHaveCount(50);
  await page.mouse.move(700, 500);
  await expect(async () => {
    await page.mouse.wheel(0, 4_000);
    await expect(rows).toHaveCount(60, { timeout: 500 });
  }).toPass();
});

const MODES = [
  ["1", "list"],
  ["2", "expanded"],
  ["3", "column"],
  ["4", "card"],
  ["5", "magazine"],
  ["6", "pictures"],
] as const;

test("each display mode opens an article where it can be read", async ({ page }) => {
  await page.goto("");
  await expect(row(page, "桟橋の朝市")).toBeVisible();
  for (const [key, mode] of MODES) {
    await page.keyboard.press(key);
    if (mode === "expanded") await expect(page.locator(".article-body").first()).toBeVisible();
    await picture(page, `mode-${mode}`);
    await fits(page);

    await page.keyboard.press("j");
    await page.keyboard.press("j");
    const article = page.locator("[data-open] [data-article]");
    await expect(article).toHaveCount(1);
    await expect(article.locator(".article-body")).toBeVisible();
    await expect.poll(() => top(article), `where ${mode} shows it`).toBeCloseTo(48, -1);
    if (mode === "column") await picture(page, "mode-column-open");
    await fits(page);
    await page.keyboard.press("Escape");
  }
});

/** Where the pictures are on the wall, by article. */
const places = (page: Page): Promise<Record<string, string>> =>
  page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll<HTMLElement>("li[data-item]")].map((tile) => {
        const { left, top, width, height } = tile.getBoundingClientRect();
        const box = [left, top + window.scrollY, width, height].map(Math.round);
        return [tile.dataset.item ?? "", box.join(" ")];
      }),
    ),
  );
/** What the daemon has as unread under the label of the pictures. */
async function unreadPictures(page: Page): Promise<number> {
  const { labels } = await (await page.request.get("/unread")).json();
  return labels.find((one: { label: string }) => one.label === "画像")?.unread ?? 0;
}

test("a wall of pictures is read by looking at it", async ({ page }) => {
  await page.goto("label/画像");
  await expect(page.getByRole("heading", { name: "画像" })).toBeVisible();
  await page.keyboard.press("6");
  const tiles = page.locator("li[data-item]");
  await expect.poll(() => tiles.count()).toBeGreaterThanOrEqual(30);
  await expect(page.getByRole("button", { name: /件を未読に戻す/ })).toBeVisible();
  await picture(page, "pictures");
  await fits(page);

  // Each in its own shape.
  const distortion = await page.evaluate(() =>
    Math.max(
      ...[...document.querySelectorAll<HTMLImageElement>("li[data-item] img")].map((image) =>
        Math.abs(image.clientHeight / image.clientWidth - image.naturalHeight / image.naturalWidth),
      ),
    ),
  );
  expect(distortion).toBeLessThan(0.02);

  // What was on the screen is read, and what was below it is not.
  await expect.poll(() => unreadPictures(page), { timeout: 8_000 }).toBeLessThan(90);
  const seen = 90 - (await unreadPictures(page));
  expect(seen).toBeGreaterThan(5);
  expect(seen).toBeLessThan(25);
  await expect(page.getByRole("button", { name: `${seen} 件を未読に戻す` })).toBeVisible();

  // More comes in below, and nothing that is there moves.
  const before = await places(page);
  await page.mouse.move(700, 500);
  await expect(async () => {
    await page.mouse.wheel(0, 1_200);
    await expect(tiles).toHaveCount(90, { timeout: 300 });
  }).toPass();
  const after = await places(page);
  expect(Object.keys(after)).toHaveLength(90);
  expect(after).toMatchObject(before);
  await picture(page, "pictures-scrolled");

  // An article lies over the wall, which is where it was when it closes, also
  // when its picture is cut off by the edge of the screen.
  const at = await page.evaluate(() => window.scrollY);
  const middle = await page.evaluate(() => {
    const found = [...document.querySelectorAll<HTMLElement>("li[data-item]")].find((tile) => {
      const { top, bottom } = tile.getBoundingClientRect();
      return top > 60 && top < window.innerHeight - 120 && bottom > window.innerHeight + 20;
    });
    return found?.dataset.item;
  });
  await page.locator(`li[data-item="${middle}"] img`).click({ position: { x: 60, y: 40 } });
  const over = page.locator("[data-over]");
  await expect(over.locator("img")).toBeVisible();
  await expect(over.locator(".article-body")).toBeVisible();
  await picture(page, "pictures-open");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  expect(await page.evaluate(() => window.scrollY)).toBe(at);
  await page.goBack();
  await expect(over).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(at);

  // All of it unread again, but for the one that was opened.
  await page.keyboard.press("z");
  await expect(page.getByText("未読に戻しました")).toBeVisible();
  expect(await unreadPictures(page)).toBe(89);
});

test("a wall of pictures keeps its place when its columns change", async ({ page }) => {
  await page.goto("label/画像");
  await expect(page.locator("li[data-item]").first()).toBeVisible();
  await page.keyboard.press("6");
  await expect.poll(() => page.locator("li[data-item]").count()).toBeGreaterThanOrEqual(30);
  // Nearly to its end: in wider columns the wall is shorter than that.
  await page.mouse.move(700, 500);
  await expect(async () => {
    await page.mouse.wheel(0, 1_200);
    await expect(page.locator("li[data-item]")).toHaveCount(90, { timeout: 300 });
  }).toPass();
  await page.keyboard.press("End");
  await page.evaluate(() => window.scrollBy(0, -2_500));
  const atTop = () =>
    page.evaluate(() => {
      const shown = [...document.querySelectorAll<HTMLElement>("li[data-item]")]
        .map((tile) => ({ id: tile.dataset.item, box: tile.getBoundingClientRect() }))
        .filter(({ box }) => box.bottom > 48);
      const first = shown.toSorted((a, b) => a.box.top - b.box.top)[0];
      return { id: first?.id, top: first?.box.top ?? 0 };
    });
  for (const width of [800, 1900]) {
    // The page tells where it was scrolled to a moment later.
    await page.waitForTimeout(200);
    const { id, top: before } = await atTop();
    await page.setViewportSize({ width, height: 720 });
    await expect
      .poll(async () => {
        const box = await page.locator(`li[data-item="${id}"]`).boundingBox();
        return Math.abs((box?.y ?? 9_999) - before);
      }, `at the same picture in a window of ${width}`)
      .toBeLessThan(2);
  }
});

test("a label keeps its own display mode and order", async ({ page }) => {
  await page.goto("label/技術");
  await page.keyboard.press("1");
  await page.getByRole("button", { name: "表示", exact: true }).click();
  await picture(page, "view-menu");
  await page.getByRole("menuitemradio", { name: "古い順" }).click();
  const first = page.locator("li[data-item]").first();
  await expect(first).toContainText(/Eleven months|A queue|What an|\(1[0-4]\)/);

  await page.reload();
  await expect(first).toContainText(/Eleven months|A queue|What an|\(1[0-4]\)/);
  await page.keyboard.press("g");
  await page.keyboard.press("a");
  await expect(page.getByRole("heading", { name: "すべての記事" })).toBeVisible();
  // The list of everything is as it was.
  await expect(page.locator("li[data-item] img").first()).toBeVisible();
});

test("search finds an article, and it reads like a list", async ({ page }) => {
  await page.goto("");
  await page.keyboard.press("/");
  await page.keyboard.type("航海日誌");
  await page.keyboard.press("Enter");
  await expect(page.locator(".keyword").first()).toHaveText("航海日誌");
  await picture(page, "search");
  await page.keyboard.press("j");
  await expect(openEntry(page).locator(".article-body")).toContainText("航海日誌");
});

test("the jump box and the list of keys open from the keyboard", async ({ page }) => {
  await page.goto("");
  await expect(row(page, "桟橋の朝市")).toBeVisible();
  await page.keyboard.press("?");
  await expect(page.getByRole("dialog")).toBeVisible();
  await picture(page, "help");
  await page.keyboard.press("Escape");
  await page.keyboard.press(".");
  await page.keyboard.type("エンジ");
  await picture(page, "jump");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "架空エンジニアリング日誌" })).toBeVisible();
});

test("articles are tagged by key, by picking them and by the whole search", async ({ page }) => {
  const box = page.getByRole("combobox");
  await page.goto("label/技術");
  await expect(row(page, "追記だけのログ")).toBeVisible();
  await page.keyboard.press("n");
  await page.keyboard.press("t");
  await expect(box).toBeFocused();
  await box.pressSequentially("あとで読む");
  await picture(page, "tag-new");
  await page.keyboard.press("Enter");
  await expect(page.getByText("「あとで読む」を付けました")).toBeVisible();
  const menu = page.getByRole("navigation");
  await expect(menu.getByRole("link", { name: /^あとで読む/ })).toBeVisible();

  // A box shows up under the mouse, and Shift takes everything in between.
  const second = page.locator("li[data-item]").nth(1);
  await second.hover();
  await second.getByRole("checkbox").click();
  await page
    .locator("li[data-item]")
    .nth(3)
    .getByRole("checkbox")
    .click({ modifiers: ["Shift"], force: true });
  await expect(page.getByText("3 件を選択中")).toBeVisible();
  await page.keyboard.press("t");
  await box.fill("読書メモ");
  await page.keyboard.press("Enter");
  await expect(page.getByText("3 件に「読書メモ」を付けました")).toBeVisible();
  await picture(page, "tag-picked");
  // The bar for what is picked does not lie over an article that is opened.
  await page.keyboard.press("j");
  const bar = page.getByRole("region", { name: "選んだ記事" });
  await expect
    .poll(async () => {
      const { y = 0, height = 0 } = (await bar.boundingBox()) ?? {};
      return (await top(openEntry(page))) - (y + height);
    })
    .toBeGreaterThanOrEqual(-1);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);

  await menu.getByRole("link", { name: /^読書メモ/ }).click();
  await expect(page.locator("li[data-item]")).toHaveCount(3);
  await picture(page, "tag-list");

  await page.goto("search?q=ログ");
  await expect(page.locator("li[data-item]").first()).toBeVisible();
  await page.keyboard.press("Shift+S");
  await expect(page.getByText(/^\d+ 件を選択中$/)).toBeVisible();
  await page.keyboard.press("t");
  await box.fill("記録");
  await page.keyboard.press("Enter");
  await expect(page.getByText("「記録」を付けました")).toBeVisible();

  await page.getByRole("button", { name: "タグの整理" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "削除: 記録" }).click();
  await expect(menu.getByRole("link", { name: /^記録/, includeHidden: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "名前を変える: 読書メモ" }).click();
  await dialog.getByRole("textbox").fill("あとで読む");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "「あとで読む」に統合" })).toBeVisible();
  await picture(page, "tag-manage");
  await dialog.getByRole("button", { name: "「あとで読む」に統合" }).click();
  await expect(menu.getByRole("link", { name: /^読書メモ/, includeHidden: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "削除: あとで読む" }).click();
  await expect(dialog.getByText("まだタグがありません")).toBeVisible();
});

test("an article that attacks the page is only text", async ({ page }) => {
  await page.goto("label/技術");
  await row(page, "悪さをする記事").click();
  const body = openEntry(page).locator(".article-body");
  await expect(body).toContainText("この記事は悪さをしようとします");
  await expect(body.locator("script, style, iframe, [style], [id], [onerror]")).toHaveCount(0);
  await expect(body.getByText("video.example の埋め込み")).toBeVisible();
  // The rest of the page is still there and still on top.
  await page.getByRole("link", { name: /^すべての記事/ }).click();
  await expect(page.getByRole("heading", { name: "すべての記事" })).toBeVisible();
  expect(
    await page.evaluate(() => (window as unknown as { pwned?: string }).pwned),
  ).toBeUndefined();
});

test("a script that got past the sanitiser would not run", async ({ page }) => {
  await page.goto("");
  await page.evaluate(() => {
    const image = document.createElement("div");
    image.innerHTML = `<img src="/missing.png" onerror="window.pwned = 'yes'">`;
    document.body.append(image);
  });
  await page.waitForTimeout(300);
  expect(
    await page.evaluate(() => (window as unknown as { pwned?: string }).pwned),
  ).toBeUndefined();
});

test.describe("in the dark", () => {
  test.use({ colorScheme: "dark" });
  test("an article is light on dark", async ({ page }) => {
    await page.goto("label/技術");
    await expect(row(page, "追記だけのログ")).toBeVisible();
    await page.keyboard.press("j");
    await expect(openEntry(page).locator(".article-body")).toBeVisible();
    await picture(page, "dark");
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("reads with a thumb, and Back closes the article", async ({ page }) => {
    await page.goto("");
    await expect(row(page, "桟橋の朝市")).toBeVisible();
    await picture(page, "phone-list");
    await fits(page);

    await page.getByRole("button", { name: "購読" }).tap();
    await expect(page.getByRole("dialog")).toBeVisible();
    await picture(page, "phone-menu");
    await page.getByRole("dialog").getByRole("link", { name: /^技術/ }).tap();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "技術" })).toBeVisible();

    await row(page, "追記だけのログ").getByRole("link").tap();
    await expect(openEntry(page).locator(".article-body")).toBeVisible();
    await expect.poll(() => top(openEntry(page))).toBeCloseTo(48, -1);
    await picture(page, "phone-article");
    // Its code and its table are wider than the screen.
    await fits(page);

    await page.getByRole("button", { name: "次へ" }).tap();
    await expect(openEntry(page)).not.toContainText("追記だけのログから今の状態を作り直す");
    await fits(page);
    await page.goBack();
    await expect(openEntry(page)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "技術" })).toBeVisible();

    // Another view of the same page is somewhere else too: the menu goes away.
    await page.goto("");
    await page.getByRole("button", { name: "購読" }).tap();
    await page.getByRole("dialog").getByRole("link", { name: "スター付き" }).tap();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("articles are picked and tagged with a thumb", async ({ page }) => {
    await page.goto("");
    await expect(row(page, "桟橋の朝市")).toBeVisible();
    await page.getByRole("button", { name: "表示", exact: true }).tap();
    await page.getByRole("menuitem", { name: "記事を選ぶ" }).tap();
    await page.locator("li[data-item]").nth(0).getByRole("checkbox").tap();
    await page.locator("li[data-item]").nth(1).getByRole("checkbox").tap();
    await fits(page);
    await picture(page, "phone-picking");
    await page.getByRole("button", { name: "タグを付ける" }).tap();
    await page.getByRole("combobox").fill("電車で");
    await page.getByRole("option", { name: "「電車で」を新しく作る" }).tap();
    await expect(page.getByText("2 件に「電車で」を付けました")).toBeVisible();
    await fits(page);
    await page.getByRole("button", { name: /元に戻す/ }).tap();
    await expect(page.getByText("元に戻しました。")).toBeVisible();
  });

  test("pictures are looked through with a thumb", async ({ page }) => {
    await page.goto("label/画像");
    await expect(page.locator("li[data-item]").first()).toBeVisible();
    await page.getByRole("button", { name: "表示", exact: true }).tap();
    await page.getByRole("menuitemradio", { name: /^画像\s*6$/ }).tap();
    await expect.poll(() => page.locator("li[data-item]").count()).toBeGreaterThanOrEqual(30);
    await expect(page.getByRole("button", { name: /件を未読に戻す/ })).toBeVisible();
    await fits(page);
    await picture(page, "phone-pictures");

    await page.locator("li[data-item] img").nth(1).tap();
    await expect(page.locator("[data-over] img")).toBeVisible();
    await fits(page);
    await picture(page, "phone-pictures-open");
    await page.goBack();
    await expect(page.locator("[data-over]")).toHaveCount(0);

    await page.getByRole("button", { name: "表示", exact: true }).tap();
    await page.getByRole("menuitemradio", { name: "画像だけ" }).tap();
    await fits(page);
    await picture(page, "phone-pictures-only");
  });

  test("no display mode is wider than the screen", async ({ page }) => {
    for (const [key, mode] of MODES) {
      await page.goto("");
      await expect(page.locator("li[data-item]").first()).toBeVisible();
      await page.keyboard.press(key);
      await page.keyboard.press("j");
      await expect(page.locator("[data-open] .article-body").first()).toBeVisible();
      await fits(page);
      if (mode === "card") {
        await page.goBack();
        await picture(page, "phone-card");
      }
    }
  });
});
