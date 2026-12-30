import { useState } from "react";
import type { Place } from "../src/app/page-steps";
import { SavedStrip } from "../src/app/saved-setting";
import { ModelListPage, SettingsPage } from "../src/app/SettingsPage";
import type { SettingsPlace } from "../src/app/settings-places";
import { useBoardUi } from "../src/app/store";
import type { BoardLocale } from "../src/shared/ui-model";

/** The settings the way the board shows them: the page, the list of the models behind it, and the header that leads back. */
export function Settings({ locale, at: start }: { locale: BoardLocale; at?: SettingsPlace }) {
  const { snapshot } = useBoardUi();
  const [search, setSearch] = useState<string | null>(null);
  const [at, setAt] = useState(start);
  const back = () => {
    setAt("list");
    setSearch(null);
  };
  const nothing = () => undefined;
  return (
    <>
      {search === null ? (
        <SettingsPage
          projects={snapshot.projects.filter((p) => !p.hidden)}
          locale={locale}
          place={{ top: 0 } as Place}
          at={at}
          onOpenModelList={setSearch}
          onOpenProjectSettings={nothing}
          onChangeLocale={nothing}
          onReadProjects={nothing}
        />
      ) : (
        <>
          <button type="button" onClick={back}>
            {locale === "ar" ? "رجوع إلى الإعدادات" : "Back to the settings"}
          </button>
          <ModelListPage locale={locale} search={search} />
        </>
      )}
      <SavedStrip locale={locale} />
    </>
  );
}
