import { isolated } from "./isolated";
import { taskName, type CapabilityInventory, type SignInNeeded, type TaskItem } from "./ui-model";
import { arabic } from "./arabic";

const MOST_NAMES = 3;

const LOST_SIGN_IN = /\b401\b|unauthori[sz]ed|oauth|invalid_(?:grant|token)|\b(?:expired|revoked)\b|\b(?:sign|log)(?:ed|ged)?[ -]?(?:in|out)\b/i;

/** Only the owner can make this service work again: he has not signed in there, or no longer. */
export const lacksSignIn = ({ authKind, status, lastError }: CapabilityInventory["connectors"][number]): boolean =>
  authKind === "oauth" && (status === "pending" || (status === "error" && LOST_SIGN_IN.test(lastError ?? "")));

export const signInTitle = ({ name }: SignInNeeded, ar: boolean): string =>
  ar ? arabic`سجّل الدخول إلى ${isolated(name)}` : `Sign in to ${isolated(name)}`;

/** What stands still until the owner has signed in. */
export function whatWaitsForSignIn(
  { kind, name, stopsAll, taskIds }: SignInNeeded,
  tasks: readonly Pick<TaskItem, "id" | "title" | "ownerTitle">[],
  ar: boolean,
): string {
  if (kind === "provider") {
    if (stopsAll) {
      return ar
        ? arabic`لا يعمل الآن أي نموذج من قائمتك، فالعمل متوقف. سجّل الدخول ليكمل.`
        : "No model of your list can work now, so the work stands still. Sign in and it goes on.";
    }
    return ar
      ? arabic`نماذج ${isolated(name)} متوقفة حتى تسجّل الدخول. فرقك تكمل بنماذجك الأخرى.`
      : `The models of ${isolated(name)} stand still until you sign in. Your teams go on with your other models.`;
  }
  const names = tasks.flatMap((task) => (taskIds.includes(task.id) ? [isolated(taskName(task))] : []));
  if (names.length === 0) {
    return ar ? arabic`عمل فرقك ينتظر تسجيل دخولك، ثم يكمل من نفسه.` : "Work of your teams waits for your sign-in. It goes on by itself after that.";
  }
  const shown = names.slice(0, MOST_NAMES).join(ar ? arabic`، ` : ", ") + (names.length > MOST_NAMES ? (ar ? arabic`، وغيرها` : ", and more") : "");
  return ar
    ? arabic`ينتظر تسجيل دخولك، ثم يكمل من نفسه: ${shown}`
    : `This waits for your sign-in and goes on by itself after that: ${shown}`;
}
