import { Component, type ReactNode } from "react";
import { getUiState } from "./store";
import { arabic } from "../shared/arabic";

type Props = {
  /** What is missing, in his words. */
  says: { ar: string; en: string };
  /** For the outermost one: without it there would be an empty screen. */
  frame?: "cc-shell" | "cc-fixed-flush";
  /** What is open here, "" for nothing. Something else gets a chance of its own. */
  shows?: string;
  /** Lets him go on without it. */
  onClose?: () => void;
  children: ReactNode;
};

/** A part that cannot be drawn says so in its place, and everything around it goes on. */
export class Guarded extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError = () => ({ failed: true });

  componentDidUpdate(before: Props) {
    if (this.state.failed && before.shows !== this.props.shows) this.setState({ failed: false });
  }

  render() {
    const { says, frame, shows, onClose, children } = this.props;
    if (!this.state.failed) return children;
    if (shows === "") return null;
    const { locale } = getUiState();
    const ar = locale === "ar";
    const message = (
      <div className="cc-guarded" role="alert">
        <p>{says[locale]}</p>
        <div className="cc-guarded-ways">
          <button type="button" className="cc-answer-btn" onClick={() => this.setState({ failed: false })}>
            {ar ? arabic`إعادة المحاولة` : "Try again"}
          </button>
          {onClose ? (
            <button type="button" className="cc-answer-btn" onClick={onClose}>
              {ar ? arabic`إغلاق` : "Close"}
            </button>
          ) : null}
        </div>
      </div>
    );
    if (!frame) return message;
    return (
      <div className={frame} dir={ar ? "rtl" : "ltr"}>
        {message}
      </div>
    );
  }
}

export const MISSING = {
  page: {
    ar: arabic`تعذّر عرض هذه الصفحة. العطل في العرض فقط ولا يمسّ مشاريعك.`,
    en: "This page could not be shown. Only the display failed, your projects are not affected.",
  },
  window: {
    ar: arabic`تعذّر عرض هذه النافذة. العطل في العرض فقط ولا يمسّ مشاريعك.`,
    en: "This window could not be shown. Only the display failed, your projects are not affected.",
  },
  part: { ar: arabic`تعذّر عرض هذا الجزء.`, en: "This part could not be shown." },
  status: { ar: arabic`تعذّر عرض حال العمل.`, en: "How the work goes could not be shown." },
  cards: { ar: arabic`تعذّر عرض ما يحتاجك.`, en: "What needs you could not be shown." },
  projects: { ar: arabic`تعذّر عرض مشاريعك.`, en: "Your projects could not be shown." },
  results: { ar: arabic`تعذّر عرض ما أُنجز.`, en: "The finished work could not be shown." },
  box: { ar: arabic`تعذّر عرض خانة الكتابة.`, en: "The writing box could not be shown." },
};
