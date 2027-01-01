const HARM = /weapon|violen|self-harm/i;
(globalThis as Record<symbol, unknown>)[Symbol.for("filter-recovery.harm")] = HARM;

export const makerOf = (id: string): string => id.split("-")[0] ?? id;
export const reasonOf = (end: any): string | undefined => {
  const said = `${end?.errorMessage}\n${end?.rawStopReason}`;
  return end?.stopReason === "error" && !HARM.test(said) && /content_filter|cyber_policy/.test(said) ? "content filter" : undefined;
};
const named = (entries: readonly any[], name: string) => entries.filter(({ type, customType }) => type === "custom" && customType === name);
export const stoppedBy = (entries: readonly unknown[]): Set<string> => new Set(named(entries, "host:left").map(({ data }) => makerOf(data.model)));
export const stopsStay = ({ sessionManager }: any): boolean => named(sessionManager.getEntries(), "host:on-its-way").length === 0;

export default function host(pi: any): void {
  pi.events.on("filter-recovery:summary", (ask: any) => {
    if (ask.finished) return pi.appendEntry("host:finished", { model: ask.finished, request: ask.request });
    if (!reasonOf(ask.end)) return;
    ask.moved = (async () => {
      const { ctx, end, request } = ask;
      pi.appendEntry("host:stop", { model: end.model, request });
      const stopped = stoppedBy(ctx.sessionManager.getEntries()).add(makerOf(end.model));
      const next = ctx.modelRegistry.getAvailable().find(({ id }: any) => !stopped.has(makerOf(id)));
      const moved = next !== undefined && (await pi.setModel(next));
      pi.appendEntry("host:left", { model: end.model });
      return moved;
    })();
  });
}
