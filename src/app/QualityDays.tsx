import type { BoardLocale, QualityDay } from "../shared/ui-model";
import { arabic } from "../shared/arabic";
import { useBoardUi } from "./store";

const HEADS = {
  ar: [arabic`اليوم`, arabic`أُنجز`, arabic`صحيح من أول محاولة`, arabic`أسئلة وصلتك`],
  en: ["Day", "Finished", "Right at the first attempt", "Questions to you"],
} as const;

/** Noon, so that no time zone moves it to another day. */
const dayName = (day: string, locale: BoardLocale) =>
  new Intl.DateTimeFormat(locale === "ar" ? "ar-u-nu-latn-ca-gregory" : "en-GB", { weekday: "long", day: "numeric" }).format(new Date(`${day}T12:00:00`));

const share = ({ done, firstAttempt }: QualityDay) => (done > 0 ? `${Math.round((firstAttempt / done) * 100)}%` : "–");

/** Whether the team gets better: its last days, one line each. */
export function QualityDays({ locale }: { locale: BoardLocale }) {
  const { snapshot } = useBoardUi();
  const days = snapshot.qualityDays ?? [];
  // One day alone shows no direction.
  if (days.length < 2) return null;
  const [day, ...numbers] = HEADS[locale];
  return (
    <table className="cc-days">
      <caption>{locale === "ar" ? arabic`آخر الأيام` : "The last days"}</caption>
      <thead>
        <tr>
          <th scope="col">{day}</th>
          {numbers.map((head) => (
            <th key={head} scope="col">
              {head}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {days.map((d) => (
          <tr key={d.day}>
            <th scope="row">{dayName(d.day, locale)}</th>
            <td>{d.done}</td>
            <td>{share(d)}</td>
            <td>{d.questions}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
