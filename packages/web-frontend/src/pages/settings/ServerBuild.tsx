import React, { useEffect } from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { DataRegion } from "@/components/DataRegion";
import { Button } from "@/components/ui/button";
import { useResource } from "@/hooks/useResource";
import { apiClient } from "@/services/api-client";

export function ServerBuild() {
  const { t, i18n } = useTranslation();
  const { data, error, pending, refresh } = useResource("server-build", () =>
    apiClient.getBuildInfo(),
  );
  const refreshLabel = t("pages.settings.build.refresh");
  useEffect(() => {
    // Both events can fire on one return from the browser's back-forward cache.
    let away = document.hidden;
    const leave = () => {
      away = true;
    };
    const check = () => {
      if (document.hidden) leave();
      else if (away) {
        away = false;
        void refresh();
      }
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", check);
    };
  }, [refresh]);

  return (
    <footer
      aria-label={t("pages.settings.build.title")}
      className="border-t pt-4 text-sm text-muted-foreground"
      data-testid="server-build"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium text-foreground">{t("pages.settings.build.title")}</h2>
        {!error && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={refresh}
            aria-label={refreshLabel}
            data-hint={refreshLabel}
            disabled={pending}
          >
            <RefreshCw aria-hidden="true" />
          </Button>
        )}
      </div>
      <DataRegion
        hasResult={!!data}
        pending={pending}
        error={error ? t("pages.settings.build.unavailable") : null}
        onRetry={refresh}
        initialContent={<span role="status">{t("common.dataRegion.loading")}</span>}
      >
        {data && (
          <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1.5 [overflow-wrap:anywhere]">
            <span>
              {data.release
                ? t("pages.settings.build.release", { version: data.release })
                : t("pages.settings.build.unknown")}
            </span>
            {data.dirty && (
              <span className="font-medium text-warning-foreground">
                {t("pages.settings.build.modified")}
              </span>
            )}
            {!data.release && data.packageVersion && (
              <span>{t("pages.settings.build.package", { version: data.packageVersion })}</span>
            )}
            {data.commit && (
              <span>
                {t("pages.settings.build.commit")} <code className="text-xs">{data.commit}</code>
              </span>
            )}
            {data.buildTime && (
              <time dateTime={data.buildTime}>
                {t("pages.settings.build.built", {
                  time: new Date(data.buildTime).toLocaleString(i18n.language, {
                    dateStyle: "medium",
                    timeStyle: "medium",
                    timeZone: "UTC",
                  }),
                })}
              </time>
            )}
          </div>
        )}
      </DataRegion>
    </footer>
  );
}
