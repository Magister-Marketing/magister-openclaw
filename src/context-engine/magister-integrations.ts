import { readFile } from "node:fs/promises";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { LegacyContextEngine } from "./legacy.js";
import { renderMagisterContextBlock } from "./magister-provenance.js";
import { registerContextEngine } from "./registry.js";
import type {
  AssembleResult,
  CompactResult,
  ContextEngine,
  ContextEngineInfo,
  ContextEngineRuntimeContext,
  IngestResult,
} from "./types.js";

const DEFAULT_INTEGRATIONS_MD_PATH = "/data/.openclaw/workspace/INTEGRATIONS.md";

type Options = {
  filePath?: string;
  inner?: ContextEngine;
};

/**
 * Wraps LegacyContextEngine to fold INTEGRATIONS.md into the system prompt.
 *
 * The Magister gateway rewrites INTEGRATIONS.md on the project machine
 * whenever a project's integrations change (debounced ~10s). The agent reads
 * that file at session start via AGENTS.md, but without this engine,
 * mid-session integration changes stay invisible until the next session.
 * Fold-in here runs on every assemble() call — chat and workflow paths share
 * the call site. On the production slot (magister-memory) the outermost engine
 * freezes the block per session and reports a change as a project state
 * update on the next turn.
 */
export class MagisterIntegrationsContextEngine implements ContextEngine {
  readonly info: ContextEngineInfo = {
    id: "magister-integrations",
    name: "Magister Integrations Context Engine",
    version: "1.0.0",
  };

  private readonly inner: ContextEngine;
  private readonly filePath: string;

  constructor(options: Options = {}) {
    this.inner = options.inner ?? new LegacyContextEngine();
    this.filePath = options.filePath ?? DEFAULT_INTEGRATIONS_MD_PATH;
  }

  async ingest(params: {
    sessionId: string;
    message: AgentMessage;
    isHeartbeat?: boolean;
  }): Promise<IngestResult> {
    return this.inner.ingest(params);
  }

  async assemble(params: {
    sessionId: string;
    messages: AgentMessage[];
    tokenBudget?: number;
  }): Promise<AssembleResult> {
    const [innerResult, content] = await Promise.all([
      this.inner.assemble(params),
      this.readIntegrationsMd(),
    ]);

    if (content === null) {
      return innerResult;
    }

    const block = renderMagisterContextBlock({
      provenance: "trusted_project_state",
      source: "integration_readiness",
      title: "Available Integrations",
      content: content.trimEnd(),
    });

    const previous = innerResult.systemPromptAddition?.trim();
    const merged = previous ? `${previous}\n\n${block}` : block;

    return { ...innerResult, systemPromptAddition: merged };
  }

  async afterTurn(params: {
    sessionId: string;
    sessionFile: string;
    messages: AgentMessage[];
    prePromptMessageCount: number;
    autoCompactionSummary?: string;
    isHeartbeat?: boolean;
    tokenBudget?: number;
    runtimeContext?: ContextEngineRuntimeContext;
  }): Promise<void> {
    if (this.inner.afterTurn) {
      await this.inner.afterTurn(params);
    }
  }

  async compact(params: {
    sessionId: string;
    sessionFile: string;
    tokenBudget?: number;
    force?: boolean;
    currentTokenCount?: number;
    compactionTarget?: "budget" | "threshold";
    customInstructions?: string;
    runtimeContext?: ContextEngineRuntimeContext;
  }): Promise<CompactResult> {
    return this.inner.compact(params);
  }

  async dispose(): Promise<void> {
    if (this.inner.dispose) {
      await this.inner.dispose();
    }
  }

  private async readIntegrationsMd(): Promise<string | null> {
    try {
      return await readFile(this.filePath, "utf8");
    } catch {
      return null;
    }
  }
}

export function registerMagisterIntegrationsContextEngine(): void {
  registerContextEngine("magister-integrations", () => new MagisterIntegrationsContextEngine());
}
