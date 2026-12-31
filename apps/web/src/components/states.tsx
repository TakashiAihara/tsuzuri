import { t } from "../i18n.ts";
import { Button } from "../ui/button.tsx";

export function LoadError({ error, retry }: { error: Error; retry: () => unknown }) {
  return (
    <div role="alert" className="m-4 rounded-lg bg-muted px-4 py-3 text-sm">
      <p>
        {t.failedToLoad}: {error.message}
      </p>
      <Button variant="outline" className="mt-2" onClick={() => retry()}>
        {t.retry}
      </Button>
    </div>
  );
}
