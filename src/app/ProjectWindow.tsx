import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import { toast } from "./toast";
import type { rpcContract } from "../../server";
import { typedTextDir, type BoardLocale, type BoardSnapshot } from "../shared/ui-model";
import { useKeyboardRoom } from "./keyboard";
import { LimitNote } from "./LimitNote";
import { ModalPortal } from "./ModalPortal";
import { projectErrorText } from "./owner-errors";
import { applySnapshot } from "./store";
import { arabic } from "../shared/arabic";

/**
 * For what he presses in a window about projects. What did not work is said in the window, and over the page
 * once he has closed it.
 */
export function useRun(ar: boolean) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const isOpen = useRef(false);
  useEffect(() => {
    isOpen.current = true;
    return () => void (isOpen.current = false);
  }, []);
  const tell = (text: string | null) => {
    if (isOpen.current) setProblem(text);
    else if (text) toast.error(text);
  };
  const run = async <T extends { snapshot?: BoardSnapshot }>(call: () => Promise<T>): Promise<T | null> => {
    setBusy(true);
    tell(null);
    try {
      const res = await call();
      if (res.snapshot) applySnapshot(res.snapshot);
      return res;
    } catch (err) {
      tell(projectErrorText(err, ar));
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy, problem, tell, isOpen };
}

/** The frame of every window about projects. `name`: what it is called when its heading is a question. */
export function ProjectWindow({
  heading,
  name,
  locale,
  onClose,
  closeDisabled,
  onSubmit,
  children,
}: {
  heading: ReactNode;
  name?: string;
  locale: BoardLocale;
  onClose: () => void;
  /** While something is saved, only its own button closes the window. */
  closeDisabled?: boolean;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const ar = locale === "ar";
  const room = useKeyboardRoom();
  return (
    <ModalPortal open onClose={onClose} closeDisabled={closeDisabled}>
      <div className="cc-modal-backdrop" dir={ar ? "rtl" : "ltr"} style={room}>
        <div className="cc-sheet" role="dialog" aria-modal="true" aria-label={name}>
          <form
            className="cc-modal-form"
            onSubmit={(e) => {
              e.preventDefault();
              onSubmit();
            }}
          >
            <div className="cc-sheet-head">
              {typeof heading === "string" ? <h2>{heading}</h2> : heading}
              <button type="button" className="cc-round-btn" onClick={onClose} aria-label={ar ? arabic`إغلاق` : "Close"}>
                <span aria-hidden="true">×</span>
              </button>
            </div>
            {children}
          </form>
        </div>
      </div>
    </ModalPortal>
  );
}

export function Problem({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p className="cc-ask-text cc-ask-error" role="alert">
      {text}
    </p>
  );
}

type FieldProps = {
  id: string;
  label: string;
  value: string;
  max: number;
  readOnly?: boolean;
  placeholder?: string;
  locale: BoardLocale;
  onChange: (value: string) => void;
};

/** One line with its name above it. `ltr`: a path or an address, which reads from the left in Arabic too. */
export function NamedField({
  id,
  label,
  value,
  max,
  readOnly,
  placeholder,
  locale,
  onChange,
  ltr = false,
  autoFocus,
  beside,
  children,
}: FieldProps & { ltr?: boolean; autoFocus?: boolean; beside?: ReactNode; children?: ReactNode }) {
  const input = (
    <input
      id={id}
      className="cc-field"
      autoFocus={autoFocus}
      value={value}
      maxLength={max}
      readOnly={readOnly}
      dir={ltr ? "ltr" : typedTextDir(value, locale)}
      autoCapitalize={ltr ? "off" : undefined}
      spellCheck={ltr ? false : undefined}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
    />
  );
  return (
    <div className="cc-field-group">
      <label className="cc-form-label" htmlFor={id}>
        {label}
      </label>
      {beside ? (
        <div className="cc-new-project-line">
          {input}
          {beside}
        </div>
      ) : (
        input
      )}
      <LimitNote value={value} max={max} ar={locale === "ar"} field={label} />
      {children}
    </div>
  );
}

/** He chooses a folder in a window that opens on his computer. `says` stands on the page as long as that is open. */
export function useFolderChoice(ar: boolean, onChosen: (path: string) => void, onProblem: (text: string | null) => void) {
  const rpc = useRpc<typeof rpcContract>();
  const [choosing, setChoosing] = useState(false);
  const isShown = useRef(false);
  useEffect(() => {
    isShown.current = true;
    return () => void (isShown.current = false);
  }, []);
  const choose = async () => {
    onProblem(null);
    setChoosing(true);
    try {
      const { path } = await rpc.call("pickProjectFolder", {});
      if (path && isShown.current) onChosen(path);
    } catch (err) {
      onProblem(projectErrorText(err, ar));
    } finally {
      setChoosing(false);
    }
  };
  const says = choosing ? (
    <p className="cc-owner-card-note" role="status">
      {ar ? arabic`اختر المجلد في النافذة التي فُتحت على الكمبيوتر.` : "Choose the folder in the window that opened on your computer."}
    </p>
  ) : null;
  return { choose, choosing, says };
}

/** A folder on his computer: he writes its path, or chooses it. */
export function FolderField({ onProblem, ...field }: Omit<FieldProps, "max"> & { autoFocus?: boolean; onProblem: (text: string | null) => void }) {
  const ar = field.locale === "ar";
  const { choose, choosing, says } = useFolderChoice(ar, field.onChange, onProblem);
  return (
    <NamedField
      {...field}
      max={600}
      ltr
      beside={
        <button type="button" className="cc-other-btn" disabled={choosing || field.readOnly} aria-label={ar ? arabic`اختر مجلداً` : "Choose a folder"} onClick={() => void choose()}>
          {ar ? arabic`اختر` : "Choose"}
        </button>
      }
    >
      {says}
    </NamedField>
  );
}
