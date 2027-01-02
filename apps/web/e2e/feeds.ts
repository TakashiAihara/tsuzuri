/**
 * Feeds to read in the tests: made up, a few days of them, in the shapes that
 * real ones come in. Pictures are drawn here, so nothing is fetched from
 * outside.
 */

export type Feed = { path: string; title: string; labels: string[]; items: Entry[] };
type Entry = {
  slug: string;
  title: string;
  minutesAgo: number;
  html: string;
  summary?: string;
  /** The picture that the feed names, as the path of it here. */
  image?: string;
};

const picture = (seed: number) =>
  `<p><img src="/pictures/${seed}.svg" width="960" height="540" alt=""></p>`;

const paragraphs = (texts: readonly string[], count: number, from = 0) =>
  Array.from({ length: count }, (_, n) => `<p>${texts[(from + n) % texts.length]}</p>`).join("\n");

const JA = [
  "港の朝は早い。市場の灯りがともるころ、桟橋にはもう三艘の船が戻ってきていて、かごいっぱいの小魚が秤にかけられていく。",
  "この町では、店を開ける時刻を誰も決めていない。潮が引けば貝の屋台が出て、満ちれば喫茶店に人が集まる。暮らしの時計は海が持っている。",
  "坂の上の図書室には、寄贈された航海日誌が並んでいる。読める文字は少ないが、余白に描かれた小さな絵が、その日の空模様を教えてくれる。",
  "夕方になると、灯台の管理人が階段を上っていく。二百十四段。数えるのをやめたら足が止まる、と笑って話してくれた。",
] as const;
const TECH = [
  "設計で最初に決めたのは、何を正本とするかだった。書き込みは追記だけにして、今の状態はいつでも作り直せるものとして扱う。",
  "速さを疑う前に、まず測る。十万件を入れて実行計画を見ると、遅いのは検索そのものではなく、毎回の準備だった。",
  "名前は後から効いてくる。同じ言葉が二つの意味を持ち始めたら、実装が分かれる前に用語集を直す。",
] as const;
const EN = [
  "The first version was a cron job and a text file. It worked for eleven months, which is longer than most of what replaced it.",
  "What broke was never the fetching. It was the assumption that a feed with no changes would say so.",
  "We kept the queue small on purpose. A queue that can grow without limit is a way of not deciding what matters.",
] as const;

const CODE = `<pre><code>type Scope =
  | { kind: "all" }
  | { kind: "label"; label: string }
  | { kind: "feed"; id: string };

export const describe = (scope: Scope): string => scope.kind === "label" ? \`label \${scope.label}\` : scope.kind; // one long line, wider than a phone
</code></pre>`;
const TABLE = `<table><tr><th>方法</th><th>件数</th><th>時間</th><th>メモリ</th><th>備考</th></tr>
<tr><td>一件ずつ</td><td>100,000</td><td>42.1 秒</td><td>120 MB</td><td>往復の待ち時間がほとんどを占める</td></tr>
<tr><td>まとめて</td><td>100,000</td><td>1.8 秒</td><td>310 MB</td><td>一度に送る量で頭打ちになる</td></tr></table>`;

/** What a feed under someone else's control might try. */
const HOSTILE = `<p>この記事は悪さをしようとします。</p>
<script>window.pwned = "script"</script>
<img src="/missing.png" onerror="window.pwned = 'onerror'">
<a href="javascript:window.pwned='link'">押してはいけないリンク</a>
<style>body { display: none !important }</style>
<div style="position:fixed;inset:0;background:red;z-index:9999" id="root">覆い</div>
<iframe src="https://video.example/embed/1"></iframe>`;

function series(count: number, make: (n: number) => Omit<Entry, "slug">, slug: string): Entry[] {
  return Array.from({ length: count }, (_, n) => ({ slug: `${slug}-${n}`, ...make(n) }));
}

const TOWN_TITLES = [
  "桟橋の朝市、今週は小あじが山盛り",
  "坂の上の図書室で見つけた航海日誌",
  "灯台の二百十四段を上る",
  "潮が引いた日にだけ開く屋台",
  "渡し船の時刻表が手書きに戻った理由",
];
const TECH_TITLES = [
  "追記だけのログから今の状態を作り直す",
  "十万件で測ってわかった、遅さの正体",
  "用語集を先に直すと実装が揃う話",
  "一括 INSERT の件数と時間を表にした",
  "キーボードだけで読み進める画面を作る",
];
const WIRE_TITLES = [
  "架空鉄道、海沿いの区間で始発を早める",
  "北の架空市、図書館の開館を一時間延長",
  "架空湾の水温、平年より高めで推移",
  "山側の道路、点検のため週末は片側通行",
];

const SCENES = [
  "夕凪の入り江",
  "霧の段々畑",
  "岬の灯台",
  "雪の残る稜線",
  "川沿いの並木",
  "砂丘の朝",
];
/** In the order they come, so that no two beside each other are alike. */
const SHAPES = ["600x800", "900x600", "600x1100", "800x800", "1200x500", "640x900", "500x1500"];

export const FEEDS: Feed[] = [
  {
    path: "/town.xml",
    title: "港町さんぽ",
    labels: ["暮らし"],
    items: series(
      12,
      (n) => ({
        title: `${TOWN_TITLES[n % TOWN_TITLES.length]}${n >= TOWN_TITLES.length ? ` (${n})` : ""}`,
        minutesAgo: 12 + n * 340,
        summary: JA[n % JA.length] as string,
        html: picture(n) + paragraphs(JA, 20, n),
      }),
      "town",
    ),
  },
  {
    path: "/tech.xml",
    title: "架空エンジニアリング日誌",
    labels: ["技術", "朝に読む"],
    items: series(
      15,
      (n) => ({
        title: `${TECH_TITLES[n % TECH_TITLES.length]}${n >= TECH_TITLES.length ? ` (${n})` : ""}`,
        minutesAgo: 35 + n * 260,
        summary: TECH[n % TECH.length] as string,
        html: `${paragraphs(TECH, 2, n)}<h2>やってみる</h2>${CODE}${paragraphs(TECH, 2, n + 1)}${TABLE}${n % 2 ? picture(n + 40) : ""}${paragraphs(TECH, 3, n)}`,
      }),
      "tech",
    ),
  },
  {
    path: "/engineering.xml",
    title: "Example Engineering",
    labels: ["技術"],
    items: [
      { slug: "hostile", title: "悪さをする記事", minutesAgo: 90, html: HOSTILE },
      ...series(
        14,
        (n) => ({
          title: [
            "Eleven months on a cron job",
            "A queue you cannot fill",
            "What an unchanged feed looks like",
          ][n % 3] as string,
          minutesAgo: 140 + n * 280,
          summary: EN[n % EN.length] as string,
          html: paragraphs(EN, 6, n) + (n % 3 === 0 ? picture(n + 80) : ""),
        }),
        "engineering",
      ),
    ],
  },
  {
    path: "/wire.xml",
    title: "架空通信",
    labels: ["ニュース", "朝に読む"],
    items: series(
      60,
      (n) => ({
        title: `${WIRE_TITLES[n % WIRE_TITLES.length]} (第 ${60 - n} 報)`,
        minutesAgo: 4 + n * 47,
        html: `<p>${WIRE_TITLES[n % WIRE_TITLES.length]}。関係者が明らかにした。詳しい時刻や場所は、決まり次第あらためて知らせるという。</p>`,
      }),
      "wire",
    ),
  },
  {
    path: "/gallery.xml",
    title: "画像検索: 架空の風景",
    labels: ["画像"],
    // As a picture search has them: a picture, its title, and nothing to read.
    items: series(
      90,
      (n) => ({
        title: `${SCENES[n % SCENES.length]} ${n + 1}`,
        // Older than every article, so that they are at the end of other lists.
        minutesAgo: 9 * 24 * 60 + n * 11,
        html: "",
        image:
          n === 7 ? "/pictures/gone.svg" : `/pictures/${n + 200}-${SHAPES[n % SHAPES.length]}.svg`,
      }),
      "gallery",
    ),
  },
  {
    path: "/links.xml",
    title: "題名だけのリンク集",
    labels: [],
    // No body at all, as link feeds have it.
    items: series(
      6,
      (n) => ({ title: `気になったリンク その ${n + 1}`, minutesAgo: 200 + n * 700, html: "" }),
      "links",
    ),
  },
];

const escapeXml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function rss(feed: Feed, origin: string, now: number): string {
  const items = feed.items.map(
    (item) => `<item>
  <title>${escapeXml(item.title)}</title>
  <link>${origin}/articles/${item.slug}</link>
  <guid>${item.slug}</guid>
  <pubDate>${new Date(now - item.minutesAgo * 60_000).toUTCString()}</pubDate>
  ${item.summary ? `<description>${escapeXml(item.summary)}</description>` : ""}
  ${item.image ? `<media:content url="${origin}${item.image}" medium="image"/>` : ""}
  ${item.html ? `<content:encoded><![CDATA[${item.html}]]></content:encoded>` : ""}
</item>`,
  );
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/">
<channel><title>${escapeXml(feed.title)}</title><link>${origin}</link>
${items.join("\n")}
</channel></rss>`;
}

/** A landscape of sorts, a different one per number. */
export function svg(seed: number, width = 960, height = 540): string {
  const hue = (seed * 47) % 360;
  const far = height * (0.5 + ((seed * 31) % 17) / 100);
  const near = height * (0.68 + ((seed * 13) % 11) / 100);
  const swell = height * 0.16;
  const sun = Math.min(width, height) * 0.1;
  const hill = (y: number, rise: number, color: string) =>
    `<path d="M0 ${y} Q${width / 4} ${y - rise} ${width / 2} ${y} T${width} ${y} V${height} H0Z" fill="${color}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="hsl(${hue} 55% 72%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360} 75% 90%)"/>
</linearGradient></defs>
<rect width="${width}" height="${height}" fill="url(#sky)"/>
<circle cx="${width * (0.2 + ((seed * 113) % 60) / 100)}" cy="${height * 0.24}" r="${sun}" fill="hsl(${(hue + 40) % 360} 85% 94%)"/>
${hill(far, swell, `hsl(${(hue + 170) % 360} 26% 58%)`)}
${hill(near, -swell * 0.7, `hsl(${(hue + 180) % 360} 32% 42%)`)}
${hill(near + swell, swell * 0.5, `hsl(${(hue + 190) % 360} 38% 27%)`)}
</svg>`;
}
