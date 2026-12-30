import { arabic } from "../shared/arabic";
/**
 * Says that a text field is full: the browser drops what is typed or pasted beyond `maxLength` without
 * a word. `field` names the field where a form has more than one.
 */
export function LimitNote({
  value,
  max,
  ar,
  field,
}: {
  value: string;
  max: number;
  ar: boolean;
  field?: string;
}) {
  if (value.length < max) return null;
  return (
    <span className="cc-item-notes cc-limit-note" role="alert">
      {ar
        ? arabic`وصلت إلى أقصى طول ${field ? arabic`في «${field}»` : arabic`لهذا النص`} (عدد الأحرف: ${max}). ما يزيد عنه لا يُضاف.`
        : `You reached the longest text ${field ? `for "${field}"` : "allowed here"} (${max} characters). Anything beyond that is not added.`}
    </span>
  );
}
