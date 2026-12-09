import type { Machine } from "./api";

/** How many relays one connection may cross. Mirrors MAX_SSH_HOPS on the server. */
export const MAX_VIA_DEPTH = 2;

type ViaHost = Pick<Machine, "id" | "name"> & { viaMachineId?: number };

/**
 * Relay ids used to reach `id`, outermost last: `[..., id]`. Stops when a chain
 * loops instead of spinning, so a half-broken list cannot hang the picker.
 */
export function viaChain(hosts: ViaHost[], id: number): number[] {
  const byId = new Map(hosts.map((h) => [h.id, h]));
  const chain = [id];
  const seen = new Set([id]);
  let current = byId.get(id);
  while (current?.viaMachineId) {
    const via = current.viaMachineId;
    if (seen.has(via) || !byId.has(via)) break;
    seen.add(via);
    chain.push(via);
    current = byId.get(via);
  }
  return chain;
}

/** Names of the relays above `id`, outermost first, without `id` itself. */
export function viaNames(hosts: ViaHost[], id: number): string[] {
  const byId = new Map(hosts.map((h) => [h.id, h]));
  return viaChain(hosts, id)
    .slice(1)
    .map((hop) => byId.get(hop)?.name ?? `#${hop}`)
    .reverse();
}

/** "经由 A → B" for a badge, or "" when the host is connected directly. */
export function viaLabel(hosts: ViaHost[], id: number): string {
  const names = viaNames(hosts, id);
  return names.length ? `经由 ${names.join(" → ")}` : "";
}

/** Maximum depth of downstream machines currently reaching the network through `id`. */
export function downstreamDepth(hosts: ViaHost[], id: number): number {
  if (!id) return 0;
  const children = new Map<number, number[]>();
  for (const h of hosts) {
    if (!h.viaMachineId) continue;
    const list = children.get(h.viaMachineId);
    if (list) list.push(h.id);
    else children.set(h.viaMachineId, [h.id]);
  }
  let max = 0;
  const visited = new Set<number>([id]);
  const stack: Array<{ node: number; depth: number }> = [{ node: id, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    if (depth > max) max = depth;
    for (const child of children.get(node) ?? []) {
      if (visited.has(child)) continue;
      visited.add(child);
      stack.push({ node: child, depth: depth + 1 });
    }
  }
  return max;
}

/**
 * Hosts that may serve as the relay of `id`. `keep` is the relay already stored
 * on `id`: it stays in the list even if it may no longer be chosen (for example
 * because another machine was later put in front of it), so the picker shows the
 * real setting instead of falling back to "直连".
 */
export function viaCandidates<T extends ViaHost>(
  hosts: T[],
  id: number,
  keep = 0,
): T[] {
  const down = id > 0 ? downstreamDepth(hosts, id) : 0;
  return hosts.filter((host) => {
    if (host.id === id) return false;
    if (host.id === keep) return true;
    // Naming a host that already reaches us would close a loop…
    if (viaChain(hosts, host.id).includes(id)) return false;
    // …and stacking on top of a two-hop chain (including our own children) would exceed MAX_VIA_DEPTH.
    const upstreamAfterLink = viaChain(hosts, host.id).length;
    return upstreamAfterLink + down <= MAX_VIA_DEPTH;
  });
}

/** Hosts that are reached through `id` and can be opened from its terminal. */
export function viaChildren<T extends ViaHost>(hosts: T[], id: number): T[] {
  return hosts.filter((host) => host.viaMachineId === id);
}
