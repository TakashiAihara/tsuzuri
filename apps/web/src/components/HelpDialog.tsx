import { t } from "../i18n.ts";
import { BINDINGS, type Command, type Section } from "../reading/keys.ts";
import { Dialog } from "../ui/dialog.tsx";

const SECTIONS: readonly Section[] = ["article", "marks", "tree", "go", "view", "other"];

export function HelpDialog(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog {...props} title={t.help} className="md:w-[min(56rem,calc(100vw-4rem))]">
      <div className="gap-8 px-5 pb-5 md:columns-2">
        {SECTIONS.map((section) => (
          <section key={section} className="break-inside-avoid pt-3">
            <h3 className="pb-1 text-muted-foreground text-xs">{t.sections[section]}</h3>
            <dl className="text-sm">
              {BINDINGS.filter((binding) => binding.section === section).map((binding) => (
                <div key={binding.keys.join()} className="flex items-baseline gap-3 py-1">
                  <dt className="flex w-28 shrink-0 flex-wrap gap-1">
                    {binding.keys.map((key) => (
                      <kbd
                        key={key}
                        className="rounded border border-border bg-muted px-1.5 text-xs"
                      >
                        {keyName(key)}
                      </kbd>
                    ))}
                  </dt>
                  <dd>{describe(binding.command)}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}

/** "Shift+a" as it is printed on the keys: Shift+A. */
function keyName(chord: string): string {
  return chord.replace(/\b[a-z]\b/g, (letter) => letter.toUpperCase()).replace("Escape", "Esc");
}

function describe(command: Command): string {
  switch (command.do) {
    case "mode":
      return `${t.commands.mode}: ${t.mode[command.mode]}`;
    case "show":
      return `${t.commands.show}: ${t.show[command.show]}`;
    case "jump":
      return t.jumpTo[command.to];
    default:
      return t.commands[command.do];
  }
}
