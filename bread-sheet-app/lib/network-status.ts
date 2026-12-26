// Last observed API reachability, not an OS connectivity guess.
let offline = false;
const listeners = new Set<() => void>();

export function setNetworkOffline(next: boolean) {
  if (offline === next) return;
  offline = next;
  listeners.forEach(listener => listener());
}

export function getNetworkOffline() {
  return offline;
}

export function subscribeNetworkStatus(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
