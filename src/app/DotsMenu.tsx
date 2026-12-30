import { useRef, useState, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import type { BoardLocale } from "../shared/ui-model";
import { useStep } from "./page-steps";

/** The button with three dots, and behind it what is seldom done here. */
export function DotsMenu({ label, locale, children }: { label: string; locale: BoardLocale; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  useStep(open, () => setOpen(false));
  const button = useRef<HTMLButtonElement>(null);
  // A menu of a window belongs into that window, which keeps the focus and the keys inside.
  const windowOfIt = button.current?.closest<HTMLElement>('[role="dialog"]');
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button ref={button} type="button" className="cc-round-btn" aria-label={label}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="19" cy="12" r="2" />
          </svg>
        </button>
      </Popover.Trigger>
      <Popover.Portal container={windowOfIt}>
        <Popover.Content className="cc-menu" align="end" sideOffset={8} collisionPadding={8} dir={locale === "ar" ? "rtl" : "ltr"}>
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function MenuRow({
  onPress,
  danger = false,
  stays = false,
  disabled = false,
  children,
}: {
  onPress: () => void;
  danger?: boolean;
  /** The menu stays open: this is pressed several times in a row. */
  stays?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  const row = (
    <button type="button" className={danger ? "cc-menu-row cc-menu-danger" : "cc-menu-row"} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  );
  return stays ? row : <Popover.Close asChild>{row}</Popover.Close>;
}
