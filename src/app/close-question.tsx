import { useId, useState } from "react";
import { ModalPortal } from "./ModalPortal";
import { arabic } from "../shared/arabic";

/**
 * For a window with fields: `close` asks first when something typed or chosen would be lost, and
 * `question` is the window that asks. It is drawn after the window it belongs to, so it lies on top.
 */
export function useCloseQuestion(unsaved: boolean, onClose: () => void, locale: "ar" | "en") {
  const ar = locale === "ar";
  const textId = useId();
  const [asks, setAsks] = useState(false);
  const goOn = () => setAsks(false);
  return {
    close: () => (unsaved ? setAsks(true) : onClose()),
    question: (
      <ModalPortal open={asks} onClose={goOn}>
        <div className="cc-modal-backdrop" dir={ar ? "rtl" : "ltr"}>
          <div className="cc-sheet" role="alertdialog" aria-describedby={textId}>
            <h2 className="cc-status-sentence">{ar ? arabic`إغلاق دون حفظ؟` : "Close without saving?"}</h2>
            <p id={textId} className="cc-owner-card-note">
              {ar
                ? arabic`سيضيع ما أدخلته في هذه النافذة.`
                : "What you entered in this window will be lost."}
            </p>
            <div className="cc-answers cc-answers-even">
              <button type="button" className="cc-answer-btn cc-answer-main" onClick={goOn}>
                {ar ? arabic`متابعة التعديل` : "Keep editing"}
              </button>
              <button type="button" className="cc-answer-btn" onClick={onClose}>
                {ar ? arabic`إغلاق دون حفظ` : "Close without saving"}
              </button>
            </div>
          </div>
        </div>
      </ModalPortal>
    ),
  };
}
