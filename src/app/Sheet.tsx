import { useId, type ReactNode } from "react";
import type { BoardLocale } from "../shared/ui-model";
import { ModalPortal } from "./ModalPortal";
import { arabic } from "../shared/arabic";

/** A window over the page. On a phone it comes up from below. */
export function Sheet({
  open,
  onClose,
  title,
  locale,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  locale: BoardLocale;
  children: ReactNode;
}) {
  const ar = locale === "ar";
  const id = useId();
  return (
    <ModalPortal open={open} onClose={onClose}>
      <div className="cc-modal-backdrop" dir={ar ? "rtl" : "ltr"}>
        <div className="cc-sheet" role="dialog" aria-modal="true" aria-labelledby={id}>
          <div className="cc-sheet-head">
            <h2 id={id}>{title}</h2>
            <button type="button" className="cc-round-btn" onClick={onClose} aria-label={ar ? arabic`إغلاق` : "Close"}>
              <span aria-hidden="true">×</span>
            </button>
          </div>
          {children}
        </div>
      </div>
    </ModalPortal>
  );
}
