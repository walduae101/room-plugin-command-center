import { heldKey } from "../shared/held-action";
import { EXECUTIVE_SCOPE, orderMatter, type OwnerOrderCard } from "../shared/owner-order";
import type { BoardLocale, BoardSnapshot } from "../shared/ui-model";
import { Fold, isolated, Onward, useKept, OwnDir } from "./ui";
import { arabic } from "../shared/arabic";

/** Every order that waits for his press, of several ways to the same the first one. What he has just pressed is on its way. */
function waitingOrders({ orders = [], heldActions = [], projects }: BoardSnapshot, projectId: string | null): OwnerOrderCard[] {
  const pressed = new Set(heldActions.map(({ key }) => key));
  const busy = new Set(orders.flatMap((o) => (pressed.has(heldKey.order(o.id)) ? [orderMatter(o)] : [])));
  const hidden = new Set(projects.flatMap((p) => (p.hidden ? [p.projectId] : [])));
  const first = new Map<string, OwnerOrderCard>();
  for (const order of orders) if (order.state === "proposed" && !first.has(orderMatter(order))) first.set(orderMatter(order), order);
  return [...first.values()].filter(
    (o) => !o.changeAsked && !busy.has(orderMatter(o)) && !hidden.has(o.projectId ?? "") && (projectId === null || o.projectId === projectId || o.scope === projectId),
  );
}

type Shared = { snapshot: BoardSnapshot; locale: BoardLocale; /** Opens the chat of this scope, where the order stands. */ onOpenOrder: (scope: string) => void };

function ProposedOrder({ order, snapshot, locale, onOpenOrder }: Shared & { order: OwnerOrderCard }) {
  const ar = locale === "ar";
  // He comes for the order, so it stands there open.
  const [, setFolded] = useKept(`order folded ${order.scope}`, false);
  const [, setChosen] = useKept<string | null>(`order chosen ${order.scope}`, null);
  const project = snapshot.projects.find((p) => p.projectId === order.scope);
  const says =
    order.scope === EXECUTIVE_SCOPE || !project
      ? ar ? arabic`يقترح المدير التنفيذي أمراً: ` : "The Executive GM proposes an order: "
      : ar ? arabic`يقترح مدير ${isolated(project.name)} أمراً: ` : `The manager of ${isolated(project.name)} proposes an order: `;
  return (
    <button
      type="button"
      className="cc-quiet-btn cc-why-asked"
      onClick={() => {
        setFolded(() => false);
        setChosen(() => order.id);
        onOpenOrder(order.scope);
      }}
    >
      <span>
        {says}
        <OwnDir>{order.title}</OwnDir>
      </span>
      <Onward />
    </button>
  );
}

/** Orders that his managers propose and that begin only with his press. Nothing stands still because of them, so no number counts them. */
export function ProposedOrders({ projectId = null, ...shared }: Shared & { projectId?: string | null }) {
  const orders = waitingOrders(shared.snapshot, projectId);
  const lines = orders.map((order) => <ProposedOrder key={order.id} {...shared} order={order} />);
  if (lines.length < 2) return lines[0] ?? null;
  return <Fold isStep label={shared.locale === "ar" ? arabic`أوامر يقترحها مديروك (${lines.length})` : `Orders your managers propose (${lines.length})`}>{lines}</Fold>;
}
