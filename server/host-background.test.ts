import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonClient, type DaemonClientConfig } from "@getpaseo/client/internal/daemon-client";
import type { PaseoAgent } from "@getpaseo/client";
import { openLocalHost, type JanitorHost } from "./host";
import { isBusy } from "../shared/model";

type Info = NonNullable<ReturnType<DaemonClient["getLastServerInfoMessage"]>>;
let home: string;
let host: JanitorHost | undefined;
let version: unknown;
let background: boolean;

function agent(id: string, workspaceId: string, parentId?: string): PaseoAgent {
  return { id, title: id, provider: "test", workspaceId, labels: parentId ? { "paseo.parent-agent-id": parentId } : {}, status: "idle", updatedAt: "2026-01-01T00:00:00Z", lastUserMessageAt: null, archivedAt: parentId ? "2026-01-01T01:00:00Z" : null, activeTurn: id === "background-parent" ? { turnId: "active" } : null, pendingPermissions: [] } as unknown as PaseoAgent;
}
const agents = [agent("public", "public-space"), agent("background-parent", "background-space"), agent("background-child", "background-space", "background-parent")];
const spaces = [{ id: "public-space", pinnedAt: null, archivingAt: null }, { id: "background-space", pinnedAt: "2026-01-01T00:00:00Z", archivingAt: null }];

beforeEach(async () => {
  version = "0.12.0"; background = true;
  home = await mkdtemp(join(tmpdir(), "janitor-background-test-"));
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ pid: process.pid, serverId: "scope-test", listen: "127.0.0.1:6767" }));
  vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue(undefined);
  vi.spyOn(DaemonClient.prototype, "close").mockResolvedValue(undefined);
  vi.spyOn(DaemonClient.prototype, "getConnectionState").mockReturnValue({ status: "connected" });
  vi.spyOn(DaemonClient.prototype, "getLastServerInfoMessage").mockImplementation(() => ({ serverId: "scope-test", version, features: { backgroundWorkspaces: background } }) as Info);
  vi.spyOn(DaemonClient.prototype, "supportsBackgroundWorkspaces").mockImplementation(() => background);
  vi.spyOn(DaemonClient.prototype, "fetchAgentHistory").mockImplementation(async (options) => {
    if (!background && options?.filter?.includeBackground) throw new Error("Background queries require a newer host");
    const selected = agents.filter((a) => (options?.filter?.includeBackground || a.workspaceId === "public-space") && (!options?.filter?.labels || Object.entries(options.filter.labels).every(([k, v]) => a.labels[k] === v)));
    const offset = options?.page?.cursor ? Number(options.page.cursor) : 0;
    return { requestId: "test", entries: selected.slice(offset, offset + 1).map((a) => ({ agent: a })), pageInfo: { hasMore: offset + 1 < selected.length, nextCursor: offset + 1 < selected.length ? String(offset + 1) : null } } as Awaited<ReturnType<DaemonClient["fetchAgentHistory"]>>;
  });
  vi.spyOn(DaemonClient.prototype, "fetchWorkspaces").mockImplementation(async (options) => {
    if (!background && options?.filter?.includeBackground) throw new Error("Background queries require a newer host");
    const selected = spaces.filter((w) => (options?.filter?.includeBackground || w.id === "public-space") && (!options?.filter?.idPrefix || w.id.startsWith(options.filter.idPrefix)));
    const offset = options?.page?.cursor ? Number(options.page.cursor) : 0;
    return { requestId: "test", entries: selected.slice(offset, offset + 1), pageInfo: { hasMore: offset + 1 < selected.length, nextCursor: offset + 1 < selected.length ? String(offset + 1) : null } } as Awaited<ReturnType<DaemonClient["fetchWorkspaces"]>>;
  });
});
afterEach(async () => { await host?.close(); host = undefined; vi.restoreAllMocks(); await rm(home, { recursive: true, force: true }); });

describe("background workspace inventory", () => {
  it.each(["0.12.0", "0.13.0"])("keeps background parents, archived children, and workspace pins across pages on %s", async (value) => {
    version = value;
    host = await openLocalHost(home, process.pid);
    const inventory = await host.list();
    expect(inventory.agents.map((a) => a.id)).toEqual(["public", "background-parent", "background-child"]);
    expect(isBusy(inventory.agents.find((a) => a.id === "background-parent")!)).toBe(true);
    expect(inventory.workspaces).toContainEqual({ id: "background-space", pinned: true, archiving: false });
    expect((await host.children("background-parent")).map((a) => a.id)).toEqual(["background-child"]);
    expect(await host.workspaces(["background-space"])).toEqual([{ id: "background-space", pinned: true, archiving: false }]);
  });
  it("does not send unsupported background flags to 0.11 hosts", async () => {
    version = "0.11.4"; background = false;
    host = await openLocalHost(home, process.pid);
    expect((await host.list()).agents.map((a) => a.id)).toEqual(["public"]);
    expect(await host.workspaces(["public-space"])).toEqual([{ id: "public-space", pinned: false, archiving: false }]);
  });
  it.each([undefined, "0.10.0"])("rejects an unverified host before collecting any inventory: %s", async (value) => {
    version = value;
    await expect(openLocalHost(home, process.pid)).rejects.toThrow(/not supported/);
    expect(DaemonClient.prototype.fetchAgentHistory).not.toHaveBeenCalled();
    await expect(access(join(home, "plugin-data", "paseo-session-janitor", "worker.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("local daemon authentication", () => {
  let config: DaemonClientConfig;
  let lock: { pid: number; serverId: string; listen: string; startedAt: string; ownerEndpoint?: string };

  beforeEach(async () => {
    lock = { pid: process.pid, serverId: "scope-test", listen: "127.0.0.1:6767", startedAt: new Date().toISOString() };
    vi.mocked(DaemonClient.prototype.connect).mockImplementation(async function (this: DaemonClient) {
      config = (this as unknown as { config: DaemonClientConfig }).config;
      await config.localCredential?.();
    });
  });

  async function publishLock() {
    await writeFile(join(home, "paseo.pid"), JSON.stringify(lock));
  }

  async function publishWorker(overrides: Record<string, unknown> = {}) {
    lock.pid = process.ppid;
    await publishLock();
    await writeFile(join(home, "worker-owner-endpoint.json"), JSON.stringify({
      pid: process.pid, supervisorPid: lock.pid, serverId: lock.serverId,
      ownerEndpoint: "/tmp/paseo-owner.sock", startedAt: new Date().toISOString(), ...overrides,
    }));
  }

  it.each(["/tmp/paseo-owner.sock", "\\\\.\\pipe\\paseo-owner"])("uses the owner socket %s without a local credential", async (ownerEndpoint) => {
    version = "0.22.2";
    lock.ownerEndpoint = ownerEndpoint;
    lock.listen = "192.0.2.1:6767";
    await publishLock();
    host = await openLocalHost(home, process.pid);
    expect(config.url).toBe("ws://localhost/ws");
    expect(config.localCredential).toBeUndefined();
    expect(config.capabilities).toMatchObject({ background_agents: true });
    expect((await host.list()).agents).toHaveLength(3);
  });

  it.each(["127.0.0.1:6767", "unix://relative.sock"])("rejects an invalid owner endpoint %s before connecting", async (ownerEndpoint) => {
    lock.ownerEndpoint = ownerEndpoint;
    await publishLock();
    await expect(openLocalHost(home, process.pid)).rejects.toThrow(/local socket/);
    expect(DaemonClient.prototype.connect).not.toHaveBeenCalled();
  });

  it("uses the legacy credential on older daemons", async () => {
    const credential = "a".repeat(43);
    await publishLock();
    await writeFile(join(home, "local-credential"), credential);
    host = await openLocalHost(home, process.pid);
    expect(config.url).toBe("ws://127.0.0.1:6767/ws");
    expect(await config.localCredential?.()).toBe(credential);
  });

  it("accepts the current worker's owner endpoint under an older supervisor", async () => {
    version = "0.22.2";
    await publishWorker();
    host = await openLocalHost(home, process.pid);
    expect(config.url).toBe("ws://localhost/ws");
    expect(config.localCredential).toBeUndefined();
    expect((await host.list()).agents).toHaveLength(3);
    await publishWorker({ ownerEndpoint: "/tmp/replacement.sock" });
    await expect(host.list()).rejects.toThrow(/daemon changed/);
  });

  it.each([{ pid: 1 }, { supervisorPid: 1 }, { serverId: "other" }, { startedAt: "2000-01-01T00:00:00Z" }])("ignores a stale worker record: %j", async (overrides) => {
    await publishWorker(overrides);
    await writeFile(join(home, "local-credential"), "a".repeat(43));
    host = await openLocalHost(home, process.pid);
    expect(config.url).toBe("ws://127.0.0.1:6767/ws");
    expect(config.localCredential).toBeDefined();
  });

  it("stops cleanup when the owner endpoint changes", async () => {
    lock.ownerEndpoint = "/tmp/paseo-owner.sock";
    await publishLock();
    host = await openLocalHost(home, process.pid);
    lock.ownerEndpoint = "/tmp/replacement.sock";
    await publishLock();
    await expect(host.list()).rejects.toThrow(/daemon changed/);
    expect(DaemonClient.prototype.fetchAgentHistory).not.toHaveBeenCalled();
  });
});
