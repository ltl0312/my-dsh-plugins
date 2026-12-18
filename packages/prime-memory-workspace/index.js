/**
 * dsh-plugin-prime-memory-workspace — host half (intentionally empty).
 *
 * The whole feature lives in client.js: a read-only web panel that mounts on
 * its own sidebar seat ("prime-memory-workspace") and main key of the same
 * name, and talks to the already-served read-only RPC
 *   POST /dsh-memory/rpc/list-records
 * Nothing is registered on the host: no tools, no settings, no config.
 */
export const name = "dsh-plugin-prime-memory-workspace";

export const inject = [];

export function apply() {
  // no host-side behaviour
}
