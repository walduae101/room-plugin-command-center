import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

type ModalPortalProps = {
  open: boolean;
  onClose?: () => void;
  closeDisabled?: boolean;
  children: ReactNode;
};

/**
 * Renders modal overlays directly into `document.body` so `.cc-shell`
 * (`container-type: inline-size; overflow: hidden`) never clips `position: fixed`
 * dialogs in split views, and restores focus cleanly on close.
 */
export function ModalPortal({
  open,
  onClose,
  closeDisabled = false,
  children,
}: ModalPortalProps) {
  const prevFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !closeDisabled && onClose) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (prevFocusRef.current && prevFocusRef.current.isConnected) {
        prevFocusRef.current.focus();
      }
      prevFocusRef.current = null;
    };
  }, [open, onClose, closeDisabled]);

  if (!open || typeof document === "undefined") return null;
  return createPortal(children, document.body);
}
