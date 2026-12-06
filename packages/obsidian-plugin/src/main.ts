import { Notice, Plugin } from "obsidian";
import { type SmartConnections } from "shared";
import { checkCommandPermission as runCommandPermissionCheck } from "./features/command-permissions/services/checkCommandPermission";
import {
  createBrokerHost,
  startDiscovery,
  type BrokerHost,
  type DiscoveryRuntime,
} from "./features/mcp-client-config/services/discoveryBroker";
import {
  createRouteQueue,
  replaceRoute,
  restartTransport,
  RouteQueueClosed,
} from "./features/mcp-client-config/services/routeLifecycle";
import { BROKER_PORT } from "./features/mcp-transport/constants";
import type { SetupResult } from "./features/mcp-transport/services/setup";
import { SettingsStore } from "./shared/settingsStore";
import {
  disableSettingsReadCache,
  enableSettingsReadCache,
} from "./shared/settingsReadCache";
import { setup as setupCore } from "./features/core";
import { setup as setupDiagnostics } from "./features/diagnostics";
import {
  setup as mcpTransportSetup,
  teardown as mcpTransportTeardown,
  type McpTransportState,
} from "./features/mcp-transport";
import {
  setup as promptsSetup,
  teardown as promptsTeardown,
  type PromptsFeatureState,
} from "./features/prompts";
import {
  refreshAutoProvider,
  teardown as semanticSearchTeardown,
  type SemanticSearchState,
} from "./features/semantic-search";
import { wireSemanticSearch } from "./features/semantic-search/services/productionWiring";
import { createSemanticWiring } from "./features/semantic-search/services/wiringLifecycle";
import {
  startSmartSearchBinding,
  type Dependencies,
  type SmartSearchBinding,
} from "./shared";
import { releaseArkRegistry } from "./shared/arkRegistry";
import { killTrackedChildren } from "./features/mcp-client-config/services/childProcesses";
import { createGuardedApp, isGuardedApp } from "./shared/guardedApp";
import { pathPolicyFor } from "./shared/policyProvider";
import { logger } from "./shared/logger";

export default class McpToolsPlugin extends Plugin {
  mcpTransportState?: McpTransportState;

  /**
   * Hosts the shared broker when this vault wins the port, for as long as
   * the plugin is loaded (ADR-0027). Outlives route restarts, so a retry
   * or move in this vault never takes the broker from the others.
   */
  brokerHost?: BrokerHost;

  /** This vault's broker route, registered for every client. */
  discoveryState?: DiscoveryRuntime;

  /**
   * Runs transport starts and restarts and route changes one at a time.
   * Obsidian awaits neither onload nor onunload, so onunload closes it and
   * an operation that settles afterwards tears down what it created.
   */
  readonly routeQueue = createRouteQueue();

  promptsState?: PromptsFeatureState;

  semanticSearchState?: SemanticSearchState;

  /**
   * Set first thing in onunload. Obsidian awaits neither onload nor
   * onunload, so a step of onload that finishes after it checks this
   * before it installs anything on the instance.
   */
  private unloaded = false;

  /**
   * Tracks the pending semantic-search wiring. Obsidian awaits neither
   * onload nor onunload, so a wiring that finishes after unload tears
   * itself down instead of being assigned, and onunload waits for it.
   */
  private readonly semanticWiring = createSemanticWiring(() =>
    wireSemanticSearch(this),
  );

  /**
   * Resolved Smart Connections search API, populated best-effort at
   * onload by the `startSmartSearchBinding` poll, and later by
   * `refreshSmartSearchBinding` when Smart Connections exposes its API
   * after the poll gave up (#676). The SmartConnectionsProvider +
   * provider factory read this field to decide readiness and to
   * dispatch `search_vault_smart` queries when the user picks the
   * "smart-connections" (or "auto") provider. Undefined until Smart
   * Connections exposes a callable search API (#99).
   */
  smartSearch?: SmartConnections.SmartSearch;

  /**
   * The Smart Connections binding: a detection poll (up to 5s at onload)
   * plus the on-demand `refresh` that `search_vault_smart` runs.
   * Cancelled by onunload — without this, disabling the plugin inside
   * the poll window leaves the timer running against an unloaded plugin
   * instance, and a late `refresh` would bind onto it.
   */
  private smartSearchBinding?: SmartSearchBinding;

  /**
   * Make sure `smartSearch` is bound if Smart Connections has a callable
   * search API by now, whenever it appeared (#676). `search_vault_smart`
   * calls this before it reads the provider. Returns whether the binding
   * is callable; false once the plugin is unloading.
   */
  refreshSmartSearchBinding(): boolean {
    if (this.unloaded || !this.smartSearchBinding) return false;
    try {
      return this.smartSearchBinding.refresh();
    } catch (error) {
      logger.debug("Smart Connections re-check skipped", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * The one bind path for the startup poll and for
   * `refreshSmartSearchBinding`, so a late binding re-runs the `auto`
   * chooser exactly like an early one.
   */
  private bindSmartSearch(dep: Dependencies["smart-connections"]): void {
    this.smartSearch = dep.api;
    // #430: `wireSemanticSearch` already cached a provider choice before
    // this binding could exist, so "auto" was pinned to the native
    // fallback regardless of how fast Smart Connections loaded.
    // Reconsider now that the binding is real. `semanticSearchState` is
    // guaranteed set-or-absent here: the binding is not started until
    // `await wireSemanticSearch(this)` in onload has already resolved.
    if (this.semanticSearchState) {
      refreshAutoProvider(this.semanticSearchState);
    }
  }

  /**
   * In-process permission check for `execute_obsidian_command`,
   * delegated to the testable service. The two-phase decision (Phase A
   * decide + fast-path audit, modal wait, Phase B persist) lives in
   * services/checkCommandPermission.ts.
   */
  async checkCommandPermission(
    rawCommandId: string,
  ): Promise<{ outcome: "allow" | "deny"; reason?: string }> {
    return runCommandPermissionCheck(
      { app: this.app, store: new SettingsStore(this) },
      rawCommandId,
    );
  }

  /**
   * Start or restart the MCP transport and this vault's broker route, see
   * restartTransport. Rejects with RouteQueueClosed after unload.
   */
  restartTransport(): Promise<SetupResult> {
    return restartTransport(this, {
      setup: (stale) => mcpTransportSetup(this, stale),
      teardown: mcpTransportTeardown,
      startRoute: (port) => this.startRoute(port),
    });
  }

  /**
   * Restart this vault's broker route around `update`, a change to its
   * saved identity, see replaceRoute. Resolves whether a route started.
   */
  replaceRoute(update?: () => Promise<void>): Promise<boolean> {
    return replaceRoute(this, {
      update,
      startRoute: (port) => this.startRoute(port),
    });
  }

  private startRoute(transportPort: number): Promise<DiscoveryRuntime> {
    const host = this.brokerHost;
    if (!host) return Promise.reject(new RouteQueueClosed());
    return startDiscovery(this, { host, transportPort });
  }

  async onload() {
    // Every MCP request reads data.json three to four times (auth, tool
    // policy, folder-exclusion policy). Coalesce them before anything
    // else starts reading; writes still go to disk (settingsReadCache.ts).
    enableSettingsReadCache(this);
    // Before the first await, so onunload always has it to close
    this.brokerHost = createBrokerHost({ pluginId: this.manifest.id });

    // The diagnostic log first, so every later feature's lines land in it
    // (ADR-0029). Never throws.
    await setupDiagnostics(this);
    logger.info("MCP Tools Plugin loading", {
      pluginVersion: this.manifest.version,
      platform: process.platform,
    });

    // Initialize features in order
    await setupCore(this);

    // 0.4.0 HTTP transport — in-process MCP server, and its broker route.
    let mcpResult: SetupResult;
    try {
      mcpResult = await this.restartTransport();
    } catch (error) {
      // onunload ran first, and the queue tore down whatever had started
      if (error instanceof RouteQueueClosed) return;
      throw error;
    }
    if (mcpResult.success) {
      if (mcpResult.state.server.port === BROKER_PORT) {
        // A fixed port saved before the broker took this port. It keeps
        // working directly, but no vault can host the broker meanwhile.
        new Notice(
          `MCP Connector: This vault's fixed port ${BROKER_PORT} is reserved for the shared broker, so client configs that use the broker cannot connect to any open vault. Change the fixed port in Access Control`,
        );
      }
      // ADR-0020 D1: prompts are a separate registry that never reaches
      // toolRegistry.dispatch, so this is the second and last place the
      // guarded App has to be installed. `expandEmbeds` transcludes
      // arbitrary `![[...]]` targets vault-wide and would otherwise read
      // straight through an exclusion.
      const promptsPolicy = () => pathPolicyFor(this).current();
      const promptsApp = createGuardedApp(this.app, promptsPolicy);
      if (!isGuardedApp(promptsApp)) {
        throw new Error(
          "onload: refusing to wire prompts against an unguarded App (ADR-0020 D1).",
        );
      }
      // The list-changed baseline runs at load and on vault events, never
      // inside a request, so it reads the vault-wide policy explicitly
      // (ADR-0020 D11) instead of the request-path one above.
      const promptsVaultWideApp = createGuardedApp(
        this.app,
        () => pathPolicyFor(this).vaultWide,
      );
      if (!isGuardedApp(promptsVaultWideApp)) {
        throw new Error(
          "onload: refusing to wire prompts against an unguarded App (ADR-0020 D1).",
        );
      }
      const promptsResult = await promptsSetup(
        mcpResult.state.mcp.promptRegistry,
        promptsApp,
        {
          vaultWideApp: promptsVaultWideApp,
          // #624: the list memo is keyed by the policy promptsApp resolves.
          policySource: promptsPolicy,
          // ADR-0017: the prompts feature decides WHEN the list changed, the
          // transport owns HOW it is published. Wiring it here rather than
          // inside the transport keeps the vault-watching in the feature
          // that already watches the vault.
          notifyPromptsChanged: () =>
            mcpResult.state.mcp.notifyPromptsChanged(),
        },
      );
      if (promptsResult.success) {
        if (this.unloaded) {
          // onunload already ran and found no prompts state: tear this
          // one down here, or its vault listeners outlive the plugin.
          promptsTeardown(promptsResult.state);
        } else {
          this.promptsState = promptsResult.state;
        }
      } else {
        logger.error("Prompts feature setup failed", {
          error: promptsResult.error,
        });
      }
    } else {
      new Notice(`MCP Connector: ${mcpResult.error}`);
      logger.error("MCP transport setup failed", { error: mcpResult.error });
    }

    // 0.4.0 semantic search — Phase 3 production wiring, extracted to
    // services/productionWiring.ts for testability.
    try {
      this.semanticSearchState = await this.semanticWiring.wire();
    } catch (error) {
      logger.error("Semantic search wiring failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // onunload ran while wiring: its state is already torn down, and the
    // Smart Connections poll below must not start.
    if (this.semanticWiring.unloaded) return;

    // 0.4.0: the in-process server has no binary to install.
    // 0.17.0: the 0.3.x migration wizard was removed; users coming
    // from <=0.3.x migrate through any 0.15.x release first.

    // Smart Connections: resolve the search API best-effort and bind
    // it onto the plugin instance. The SmartConnectionsProvider and
    // the provider factory read `this.smartSearch` to decide readiness
    // and dispatch `search_vault_smart` under the "smart-connections" /
    // "auto" provider settings. Without this binding the field stays
    // undefined and the provider can never become ready even with
    // Smart Connections fully loaded (#99). Best-effort, same shape as
    // the Local REST API binding above.
    // The poll gives up after 5s; a Smart Connections that exposes its
    // API later is bound by `refreshSmartSearchBinding` on the next
    // `search_vault_smart` call (#676). onunload cancels both.
    this.smartSearchBinding = startSmartSearchBinding(this, {
      bind: (dep) => this.bindSmartSearch(dep),
      onComplete: () => {
        if (typeof this.smartSearch?.search === "function") {
          logger.info(
            "Smart Connections detected — `search_vault_smart` can use it",
          );
        } else {
          logger.debug(
            "Smart Connections not ready at startup — `search_vault_smart` checks again on every call",
          );
        }
      },
      onError: (error: unknown) => {
        logger.debug("Smart Connections load skipped", {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });

    logger.info("MCP Tools Plugin loaded");
  }

  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Obsidian calls onunload synchronously; the returned Promise is not awaited by the plugin lifecycle
  async onunload() {
    this.unloaded = true;
    try {
      await this.teardown();
    } finally {
      // Last, after every await above: the bundle's arktype registry is a
      // window global that would otherwise keep this evaluation of main.js
      // alive through every reload, and a compiled schema reaches it by
      // name, so nothing of this instance may validate after this point
      // (ADR-0032).
      releaseArkRegistry();
    }
  }

  private async teardown() {
    logger.info("MCP Tools Plugin unloading");
    // First and synchronous: no queued transport or route operation runs
    // after this, and one still running tears down what it creates
    this.routeQueue.close();
    // Also before any await: every stage below can hang or reject, and a
    // rebuild that holds background throttling off must not outlive them.
    this.semanticSearchState?.releaseBackgroundThrottle?.();
    const wiringSettled = this.semanticWiring.unload();
    // A `node --version` probe or an `npx` pre-warm still running would
    // call back into this instance when it exits.
    killTrackedChildren();
    disableSettingsReadCache(this);
    this.smartSearchBinding?.cancel();
    this.smartSearchBinding = undefined;
    if (this.promptsState) {
      promptsTeardown(this.promptsState);
      this.promptsState = undefined;
    }
    // Both calls close their sockets and listener before their first
    // await, so the broker port is released even though Obsidian never
    // awaits this method. Every other vault then re-elects a host.
    const discoveryStopped = this.discoveryState?.stop();
    const brokerClosed = this.brokerHost?.close();
    this.discoveryState = undefined;
    this.brokerHost = undefined;
    await discoveryStopped;
    await brokerClosed;
    // A route still registering is not in discoveryState yet. Its
    // operation stops it on seeing the closed queue; release the
    // transport only after that, or the broker could briefly forward
    // this vault's clients to a port it no longer holds.
    await this.routeQueue.idle();
    if (this.mcpTransportState) {
      await mcpTransportTeardown(this.mcpTransportState);
      this.mcpTransportState = undefined;
    }
    // A wiring still pending tears its own state down once it finishes.
    await wiringSettled;
    if (this.semanticSearchState) {
      await semanticSearchTeardown(this.semanticSearchState);
      this.semanticSearchState = undefined;
    }
    // Last: drains the teardown lines above, best-effort, then detaches.
    // Obsidian never awaits onunload, so this does not block the unload.
    await logger.close();
  }
}
