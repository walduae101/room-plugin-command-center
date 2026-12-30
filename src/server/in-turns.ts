import type { RoomPluginApi } from "@cloudroom-dev/plugin-sdk";

/** Runs at most `most` at the same time. The others wait in the order in which they came. */
export function inTurns(most: number) {
  const lanes = new WeakMap<RoomPluginApi, { running: number; waiting: Array<() => void> }>();
  return async <T>(room: RoomPluginApi, run: () => Promise<T>): Promise<T> => {
    const lane = lanes.get(room) ?? { running: 0, waiting: [] };
    lanes.set(room, lane);
    if (lane.running >= most) await new Promise<void>((go) => lane.waiting.push(go));
    else lane.running += 1;
    try {
      return await run();
    } finally {
      const next = lane.waiting.shift();
      if (next) next();
      else lane.running -= 1;
    }
  };
}
