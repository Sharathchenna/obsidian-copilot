import {
  App,
  ItemView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  requestUrl,
  TFile,
  WorkspaceLeaf
} from "obsidian";
import http from "node:http";

const VIEW_TYPE_CHAT = "codex-vault-chat-view";
const INDEX_FILE = "index.json";
const INDEX_REPORT_FILE = "index-report.json";
const SUPPORTED_EXTENSIONS = new Set(["md", "txt", "pdf", "docx"]);
const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OAUTH_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
const OAUTH_REDIRECT_URI = "http://localhost:1455/auth/callback";
const OAUTH_SCOPE = "openid profile email offline_access";
const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const JWT_AUTH_CLAIM = "https://api.openai.com/auth";

type ChatMessage = {
  role: "user" | "assistant";
  text: string;
  sources?: Citation[];
};

type Citation = {
  path: string;
  heading?: string;
  page?: number;
};

type Chunk = {
  id: string;
  path: string;
  ext: string;
  heading?: string;
  page?: number;
  mtime: number;
  text: string;
  hash: string;
};

type IndexedFileState = {
  hash: string;
  mtime: number;
  chunkIds: string[];
};

type IndexData = {
  version: number;
  chunks: Chunk[];
  files: Record<string, IndexedFileState>;
};

type FileIndexStatus = "indexed" | "skipped" | "failed";

type FileIndexResult = {
  path: string;
  ext: string;
  status: FileIndexStatus;
  chunkCount: number;
  warnings: string[];
  error?: string;
};

type IndexRunSummary = {
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  discovered: number;
  indexed: number;
  skipped: number;
  failed: number;
  totalChunks: number;
};

type IndexReport = {
  summary: IndexRunSummary;
  results: FileIndexResult[];
  failedFiles: Array<{ path: string; error: string }>;
};

interface PluginSettings {
  consentGiven: boolean;
  allowOutbound: boolean;
  previewContextBeforeSend: boolean;
  activeFileContextOnly: boolean;
  includeFolders: string[];
  excludeFolders: string[];
  model: string;
  maxChunks: number;
  maxChunkChars: number;
  ocrLanguage: string;
  oauthAccessToken: string;
  oauthRefreshToken: string;
  oauthExpiresAt: number;
  oauthAccountId: string;
}

const DEFAULT_SETTINGS: PluginSettings = {
  consentGiven: false,
  allowOutbound: false,
  previewContextBeforeSend: true,
  activeFileContextOnly: true,
  includeFolders: [],
  excludeFolders: [],
  model: "gpt-5-codex",
  maxChunks: 8,
  maxChunkChars: 1400,
  ocrLanguage: "eng",
  oauthAccessToken: "",
  oauthRefreshToken: "",
  oauthExpiresAt: 0,
  oauthAccountId: ""
};

function hashText(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) {
    h = (h * 33) ^ text.charCodeAt(i);
  }
  return (h >>> 0).toString(16);
}

function normalizeFolder(value: string): string {
  return value.replace(/^\/+|\/+$/g, "").trim();
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifierBytes = new Uint8Array(64);
  crypto.getRandomValues(verifierBytes);
  const verifier = toBase64Url(verifierBytes);
  const hashBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = toBase64Url(new Uint8Array(hashBuffer));
  return { verifier, challenge };
}

function decodeJwt(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) {
      return null;
    }
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    return JSON.parse(atob(padded)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseAuthorizationInput(input: string): { code?: string; state?: string } {
  const value = input.trim();
  if (!value) {
    return {};
  }

  try {
    const url = new URL(value);
    return {
      code: url.searchParams.get("code") ?? undefined,
      state: url.searchParams.get("state") ?? undefined
    };
  } catch {
    if (value.includes("#")) {
      const [code, state] = value.split("#", 2);
      return { code, state };
    }
    return { code: value };
  }
}

class ChatView extends ItemView {
  plugin: CodexVaultChatPlugin;
  messages: ChatMessage[] = [];
  private messagesEl!: HTMLDivElement;
  private inputEl!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;

  constructor(leaf: WorkspaceLeaf, plugin: CodexVaultChatPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_CHAT;
  }

  getDisplayText(): string {
    return "Codex Vault Chat";
  }

  async onOpen(): Promise<void> {
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass("codex-vault-chat-root");

    const header = root.createDiv({ cls: "codex-vault-chat-header" });
    header.createEl("h3", { text: "Codex Vault Chat" });

    const status = header.createDiv({ cls: "codex-vault-chat-status" });
    const outbound = this.plugin.settings.allowOutbound ? "outbound on" : "outbound off";
    const auth = this.plugin.isSignedIn() ? "oauth signed in" : "oauth not signed in";
    status.setText(`${outbound} | ${auth}`);

    this.messagesEl = root.createDiv({ cls: "codex-vault-chat-messages" });
    this.inputEl = root.createEl("textarea", {
      cls: "codex-vault-chat-input",
      attr: { rows: "4", placeholder: "Ask about your notes and documents..." }
    });

    const actions = root.createDiv({ cls: "codex-vault-chat-actions" });
    this.sendBtn = actions.createEl("button", { text: "Send" });
    this.sendBtn.addEventListener("click", () => {
      void this.sendMessage();
    });

    const reindexBtn = actions.createEl("button", { text: "Reindex Vault" });
    reindexBtn.addEventListener("click", () => {
      void this.plugin.reindexVault();
    });

    this.renderMessages();
  }

  private renderMessages(): void {
    this.messagesEl.empty();
    for (const message of this.messages) {
      const row = this.messagesEl.createDiv({
        cls: `codex-vault-chat-message codex-vault-chat-${message.role}`
      });
      row.createDiv({ text: message.text });

      if (message.sources && message.sources.length > 0) {
        const sources = row.createDiv({ cls: "codex-vault-chat-sources" });
        sources.createSpan({ text: "Sources:" });
        for (const source of message.sources) {
          const label = [source.path, source.heading ? `# ${source.heading}` : "", source.page ? `p.${source.page}` : ""]
            .filter(Boolean)
            .join(" ");
          const link = sources.createEl("button", {
            text: label,
            cls: "codex-vault-chat-source-link"
          });
          link.addEventListener("click", () => {
            void this.plugin.openCitation(source);
          });
        }
      }
    }
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private async sendMessage(): Promise<void> {
    const prompt = this.inputEl.value.trim();
    if (!prompt) {
      return;
    }

    this.inputEl.value = "";
    this.messages.push({ role: "user", text: prompt });
    this.renderMessages();

    const assistantMessage: ChatMessage = { role: "assistant", text: "" };
    this.messages.push(assistantMessage);
    this.renderMessages();

    this.sendBtn.disabled = true;
    try {
      const result = await this.plugin.ask(prompt, (token) => {
        assistantMessage.text += token;
        this.renderMessages();
      });
      assistantMessage.sources = result.sources;
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      assistantMessage.text = `Error: ${msg}`;
    } finally {
      this.sendBtn.disabled = false;
      this.renderMessages();
    }
  }
}

type LocalOAuthServer = {
  ready: boolean;
  close: () => void;
  waitForCode: () => Promise<string | null>;
};

export default class CodexVaultChatPlugin extends Plugin {
  settings: PluginSettings = DEFAULT_SETTINGS;
  private indexData: IndexData = { version: 1, chunks: [], files: {} };
  private indexWriteInFlight = false;
  private oauthSignInInFlight = false;
  private lastIndexReport: IndexReport | null = null;
  private pdfWorkerBootstrapped = false;

  async onload(): Promise<void> {
    await this.loadSettings();
    await this.loadIndex();
    await this.loadIndexReport();

    this.registerView(VIEW_TYPE_CHAT, (leaf) => new ChatView(leaf, this));

    this.addRibbonIcon("messages-square", "Open Codex Vault Chat", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-chat",
      name: "Open Chat",
      callback: () => {
        void this.activateView();
      }
    });

    this.addCommand({
      id: "reindex-vault",
      name: "Reindex Vault",
      callback: () => {
        void this.reindexVault();
      }
    });

    this.addCommand({
      id: "reindex-current-file",
      name: "Reindex Current File",
      callback: () => {
        void this.reindexCurrentFile();
      }
    });

    this.addCommand({
      id: "clear-index",
      name: "Clear Index",
      callback: () => {
        void this.clearIndex();
      }
    });

    this.addCommand({
      id: "oauth-sign-in",
      name: "Sign in with OpenAI OAuth",
      callback: () => {
        void this.signInWithOpenAI();
      }
    });

    this.addCommand({
      id: "show-last-index-report",
      name: "Show Last Index Report",
      callback: () => {
        this.showLastIndexReport();
      }
    });

    this.addCommand({
      id: "retry-failed-files",
      name: "Retry Failed Files",
      callback: () => {
        void this.retryFailedFiles();
      }
    });

    this.addSettingTab(new CodexVaultSettingTab(this.app, this));

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file instanceof TFile) {
          void this.removeFileFromIndex(file.path);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile) {
          void this.handleRename(oldPath, file);
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) {
          void this.indexFileSafe(file, { save: true, preserveExistingOnFailure: true });
        }
      })
    );

    if (!this.settings.consentGiven) {
      new Notice("Codex Vault Chat: open plugin settings and confirm privacy consent before use.");
    }
  }

  onunload(): void {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_CHAT);
  }

  async activateView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
    const leaf = existing ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) {
      new Notice("Unable to open chat panel.");
      return;
    }

    await leaf.setViewState({ type: VIEW_TYPE_CHAT, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  async ask(
    question: string,
    onData: (text: string) => void
  ): Promise<{ text: string; sources: Citation[] }> {
    this.assertReadyForOutbound();
    await this.ensureValidOAuthTokens();

    const activeFile = this.app.workspace.getActiveFile();
    const retrieved = await this.getContextChunks(question, activeFile);
    if (retrieved.length === 0) {
      throw new Error(
        this.settings.activeFileContextOnly
          ? "No usable content found in the current file. Open a .md, .txt, .pdf, or .docx file and try again."
          : "No indexed content found. Run Reindex Vault after setting include folders."
      );
    }

    const contextText = this.buildContextText(retrieved);
    if (this.settings.previewContextBeforeSend) {
      const preview = contextText.slice(0, 1500);
      const ok = window.confirm(
        `About to send context to model (first 1500 chars):\n\n${preview}\n\nContinue?`
      );
      if (!ok) {
        throw new Error("Request cancelled.");
      }
    }

    const prompt = [
      "You are answering questions about the user's Obsidian vault.",
      "Use only the provided context when possible.",
      "If context is insufficient, clearly say what is missing.",
      "Question:",
      question,
      "",
      "Context:",
      contextText
    ].join("\n");

    const text = await this.queryCodexBackend(prompt, onData);
    const sources: Citation[] = retrieved.map((chunk) => ({
      path: chunk.path,
      heading: chunk.heading,
      page: chunk.page
    }));
    return { text, sources };
  }

  private async getContextChunks(question: string, activeFile: TFile | null): Promise<Chunk[]> {
    if (this.settings.activeFileContextOnly) {
      if (!activeFile) {
        return [];
      }
      const ext = activeFile.extension.toLowerCase();
      if (!SUPPORTED_EXTENSIONS.has(ext)) {
        return [];
      }

      const extraction = await this.extractChunks(activeFile);
      const ephemeral = this.pruneLowValueChunks(
        extraction.chunks.map((chunk, idx) => ({
          id: `active::${activeFile.path}::${String(idx)}`,
          path: activeFile.path,
          ext,
          heading: chunk.heading,
          page: chunk.page,
          mtime: activeFile.stat.mtime,
          text: chunk.text,
          hash: chunk.hash
        }))
      );

      return this.rankChunks(question, ephemeral, activeFile.path);
    }

    return this.retrieveChunks(question, activeFile?.path);
  }

  private rankChunks(question: string, chunks: Chunk[], activePath?: string): Chunk[] {
    const queryTokens = tokenize(question);
    const querySet = new Set(queryTokens);

    const scored = chunks.map((chunk) => {
      const tokens = tokenize(chunk.text);
      let overlap = 0;
      for (const token of tokens) {
        if (querySet.has(token)) {
          overlap++;
        }
      }
      const lexicalScore = overlap / Math.max(tokens.length, 1);
      const qualityScore = this.computeChunkQuality(chunk.text);
      let score = lexicalScore + qualityScore * 0.2;
      if (activePath && chunk.path === activePath) {
        score += 0.25;
      }
      return { chunk, score, lexicalScore, qualityScore };
    });

    const matched = scored
      .filter((item) => item.lexicalScore > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, this.settings.maxChunks)
      .map((item) => item.chunk);

    if (matched.length > 0) {
      return matched;
    }

    return scored
      .sort((a, b) => {
        const aActive = activePath && a.chunk.path === activePath ? 1 : 0;
        const bActive = activePath && b.chunk.path === activePath ? 1 : 0;
        if (a.qualityScore !== b.qualityScore) {
          return b.qualityScore - a.qualityScore;
        }
        if (aActive !== bActive) {
          return bActive - aActive;
        }
        return b.chunk.mtime - a.chunk.mtime;
      })
      .slice(0, this.settings.maxChunks)
      .map((item) => item.chunk);
  }

  async signInWithOpenAI(): Promise<void> {
    if (this.oauthSignInInFlight) {
      new Notice("OAuth sign-in is already in progress.");
      return;
    }

    this.oauthSignInInFlight = true;
    try {
      const { verifier, challenge } = await createPkcePair();
      const state = randomHex(16);
      const authUrl = new URL(OAUTH_AUTHORIZE_URL);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", OAUTH_CLIENT_ID);
      authUrl.searchParams.set("redirect_uri", OAUTH_REDIRECT_URI);
      authUrl.searchParams.set("scope", OAUTH_SCOPE);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("id_token_add_organizations", "true");
      authUrl.searchParams.set("codex_cli_simplified_flow", "true");
      authUrl.searchParams.set("originator", "codex_cli_rs");

      const server = await this.startLocalOAuthServer(state);
      window.open(authUrl.toString(), "_blank");

      let code = await server.waitForCode();
      server.close();

      if (!code) {
        const manual = window.prompt(
          "OAuth callback not captured. Paste the full callback URL or authorization code:"
        );
        if (!manual) {
          throw new Error("Login cancelled.");
        }
        const parsed = parseAuthorizationInput(manual);
        if (!parsed.code) {
          throw new Error("Could not parse authorization code.");
        }
        if (parsed.state && parsed.state !== state) {
          throw new Error("OAuth state mismatch.");
        }
        code = parsed.code;
      }

      const tokenResponse = await this.exchangeAuthorizationCode(code, verifier);
      this.settings.oauthAccessToken = tokenResponse.access;
      this.settings.oauthRefreshToken = tokenResponse.refresh;
      this.settings.oauthExpiresAt = tokenResponse.expiresAt;
      this.settings.oauthAccountId = this.extractAccountId(tokenResponse.access);
      await this.saveSettings();
      new Notice("OpenAI OAuth sign-in successful.");
    } finally {
      this.oauthSignInInFlight = false;
    }
  }

  async signOutOAuth(): Promise<void> {
    this.settings.oauthAccessToken = "";
    this.settings.oauthRefreshToken = "";
    this.settings.oauthExpiresAt = 0;
    this.settings.oauthAccountId = "";
    await this.saveSettings();
    new Notice("Signed out from OpenAI OAuth.");
  }

  isSignedIn(): boolean {
    return Boolean(this.settings.oauthAccessToken && this.settings.oauthRefreshToken);
  }

  getAuthStatusText(): string {
    if (!this.isSignedIn()) {
      return "Not signed in";
    }
    const msLeft = this.settings.oauthExpiresAt - Date.now();
    if (msLeft <= 0) {
      return "Signed in (token expired, refresh needed)";
    }
    const mins = Math.floor(msLeft / 60000);
    return `Signed in (expires in ${String(mins)}m)`;
  }

  private async ensureValidOAuthTokens(): Promise<void> {
    if (!this.settings.oauthAccessToken || !this.settings.oauthRefreshToken) {
      throw new Error("Not signed in. Use OpenAI OAuth login in plugin settings.");
    }

    if (!this.settings.oauthAccountId) {
      this.settings.oauthAccountId = this.extractAccountId(this.settings.oauthAccessToken);
      await this.saveSettings();
    }

    if (Date.now() < this.settings.oauthExpiresAt - 30_000) {
      return;
    }

    const refreshed = await this.refreshAccessToken(this.settings.oauthRefreshToken);
    this.settings.oauthAccessToken = refreshed.access;
    this.settings.oauthRefreshToken = refreshed.refresh;
    this.settings.oauthExpiresAt = refreshed.expiresAt;
    this.settings.oauthAccountId = this.extractAccountId(refreshed.access);
    await this.saveSettings();
  }

  private async queryCodexBackend(prompt: string, onData?: (text: string) => void): Promise<string> {
    const payload = {
      model: this.settings.model,
      instructions:
        "You are an assistant for Obsidian notes. Use the provided context and be explicit when context is incomplete.",
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
      reasoning: {
        effort: "medium",
        summary: "auto"
      },
      text: {
        verbosity: "medium"
      },
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: prompt
            }
          ]
        }
      ]
    };

    const response = await requestUrl({
      url: CODEX_RESPONSES_URL,
      method: "POST",
      contentType: "application/json",
      headers: {
        Authorization: `Bearer ${this.settings.oauthAccessToken}`,
        "chatgpt-account-id": this.settings.oauthAccountId,
        "OpenAI-Beta": "responses=experimental",
        originator: "codex_cli_rs",
        accept: "application/json"
      },
      throw: false,
      body: JSON.stringify(payload)
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Codex request failed (${String(response.status)}): ${response.text.slice(0, 300)}`);
    }

    const text = this.extractStreamedResponseText(response.text, onData) || this.extractResponseText(response.json as Record<string, unknown>);
    if (!text) {
      throw new Error("No answer text found in Codex response.");
    }
    return text;
  }

  private extractStreamedResponseText(raw: string, onData?: (text: string) => void): string {
    if (!raw || !raw.includes("data:")) {
      return "";
    }

    const deltas: string[] = [];
    let sawDeltaEvent = false;
    let assembled = "";
    const lines = raw.split(/\r?\n/);

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) {
        continue;
      }

      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") {
        continue;
      }

      let eventData: Record<string, unknown>;
      try {
        eventData = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        continue;
      }

      const maybeDelta = eventData.delta;
      if (typeof maybeDelta === "string" && maybeDelta.length > 0) {
        if (!assembled.endsWith(maybeDelta)) {
          deltas.push(maybeDelta);
          assembled += maybeDelta;
          if (onData) {
            onData(maybeDelta);
          }
        }
        sawDeltaEvent = true;
        continue;
      }

      const eventType = eventData.type;
      if (typeof eventType === "string" && eventType.includes("delta")) {
        sawDeltaEvent = true;
      }

      if (sawDeltaEvent) {
        continue;
      }

      const maybeText = eventData.text;
      if (typeof maybeText === "string" && maybeText.length > 0) {
        if (!assembled.endsWith(maybeText)) {
          deltas.push(maybeText);
          assembled += maybeText;
          if (onData) {
            onData(maybeText);
          }
        }
      }
    }

    return deltas.join("");
  }

  private extractResponseText(data: Record<string, unknown>): string {
    const maybeOutputText = data.output_text;
    if (typeof maybeOutputText === "string" && maybeOutputText.trim()) {
      return maybeOutputText.trim();
    }

    const output = data.output;
    if (Array.isArray(output)) {
      const lines: string[] = [];
      for (const item of output) {
        if (!item || typeof item !== "object") {
          continue;
        }
        const content = (item as { content?: unknown }).content;
        if (!Array.isArray(content)) {
          continue;
        }
        for (const chunk of content) {
          if (!chunk || typeof chunk !== "object") {
            continue;
          }
          const text = (chunk as { text?: unknown }).text;
          if (typeof text === "string" && text.trim()) {
            lines.push(text.trim());
          }
        }
      }
      if (lines.length > 0) {
        return lines.join("\n\n");
      }
    }

    return "";
  }

  private computeChunkQuality(text: string): number {
    const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
    if (!normalized) {
      return -1;
    }

    if (this.isLikelyNoiseText(normalized)) {
      return -0.8;
    }

    const words = tokenize(normalized);
    const uniqueWords = new Set(words);
    const uniqueRatio = uniqueWords.size / Math.max(words.length, 1);
    const alphaChars = (normalized.match(/[a-z]/g) ?? []).length;
    const alphaRatio = alphaChars / Math.max(normalized.length, 1);
    const lengthScore = Math.min(normalized.length / 500, 1);

    return uniqueRatio * 0.5 + alphaRatio * 0.3 + lengthScore * 0.2;
  }

  private isLikelyNoiseText(normalized: string): boolean {
    if (normalized.length < 25) {
      return true;
    }

    const noisePatterns = [
      "this page intentionally left blank",
      "download at",
      "www.",
      "copyright",
      "all rights reserved"
    ];

    return noisePatterns.some((pattern) => normalized.includes(pattern));
  }

  private pruneLowValueChunks(chunks: Chunk[]): Chunk[] {
    const deduped: Chunk[] = [];
    const seen = new Set<string>();

    for (const chunk of chunks) {
      const normalized = chunk.text.toLowerCase().replace(/\s+/g, " ").trim();
      if (this.isLikelyNoiseText(normalized)) {
        continue;
      }

      const fingerprint = normalized.slice(0, 240);
      if (seen.has(fingerprint)) {
        continue;
      }
      seen.add(fingerprint);
      deduped.push(chunk);
    }

    return deduped;
  }

  private extractAccountId(accessToken: string): string {
    const decoded = decodeJwt(accessToken);
    const authClaim = decoded?.[JWT_AUTH_CLAIM];
    if (!authClaim || typeof authClaim !== "object") {
      throw new Error("Could not extract ChatGPT account id from token.");
    }
    const accountId = (authClaim as { chatgpt_account_id?: unknown }).chatgpt_account_id;
    if (typeof accountId !== "string" || !accountId) {
      throw new Error("Could not extract ChatGPT account id from token.");
    }
    return accountId;
  }

  private async startLocalOAuthServer(expectedState: string): Promise<LocalOAuthServer> {
    const server = http.createServer((req, res) => {
      try {
        const url = new URL(req.url ?? "", "http://localhost");
        if (url.pathname !== "/auth/callback") {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        if (url.searchParams.get("state") !== expectedState) {
          res.statusCode = 400;
          res.end("State mismatch");
          return;
        }
        const code = url.searchParams.get("code");
        if (!code) {
          res.statusCode = 400;
          res.end("Missing authorization code");
          return;
        }
        (server as http.Server & { _code?: string })._code = code;
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end("<html><body><h3>Authentication complete.</h3><p>You can close this tab.</p></body></html>");
      } catch {
        res.statusCode = 500;
        res.end("Internal error");
      }
    });

    const ready = await new Promise<boolean>((resolve) => {
      server
        .listen(1455, "127.0.0.1", () => resolve(true))
        .on("error", () => resolve(false));
    });

    return {
      ready,
      close: () => {
        try {
          server.close();
        } catch {
          return;
        }
      },
      waitForCode: async () => {
        if (!ready) {
          return null;
        }
        for (let i = 0; i < 600; i++) {
          const code = (server as http.Server & { _code?: string })._code;
          if (code) {
            return code;
          }
          await new Promise((resolve) => window.setTimeout(resolve, 250));
        }
        return null;
      }
    };
  }

  private async exchangeAuthorizationCode(
    code: string,
    verifier: string
  ): Promise<{ access: string; refresh: string; expiresAt: number }> {
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: OAUTH_CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: OAUTH_REDIRECT_URI
    });

    const response = await requestUrl({
      url: OAUTH_TOKEN_URL,
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body: tokenBody.toString(),
      throw: false
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`OAuth token exchange failed (${String(response.status)}).`);
    }

    const json = response.json as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!json.access_token || !json.refresh_token || typeof json.expires_in !== "number") {
      throw new Error("OAuth token response is missing required fields.");
    }

    return {
      access: json.access_token,
      refresh: json.refresh_token,
      expiresAt: Date.now() + json.expires_in * 1000
    };
  }

  private async refreshAccessToken(
    refreshToken: string
  ): Promise<{ access: string; refresh: string; expiresAt: number }> {
    const tokenBody = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: OAUTH_CLIENT_ID
    });

    const response = await requestUrl({
      url: OAUTH_TOKEN_URL,
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body: tokenBody.toString(),
      throw: false
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`OAuth token refresh failed (${String(response.status)}). Please sign in again.`);
    }

    const json = response.json as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!json.access_token || !json.refresh_token || typeof json.expires_in !== "number") {
      throw new Error("OAuth refresh response is missing required fields.");
    }

    return {
      access: json.access_token,
      refresh: json.refresh_token,
      expiresAt: Date.now() + json.expires_in * 1000
    };
  }

  async openCitation(citation: Citation): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(citation.path);
    if (!(file instanceof TFile)) {
      new Notice(`File not found: ${citation.path}`);
      return;
    }

    const leaf = this.app.workspace.getMostRecentLeaf();
    await leaf?.openFile(file);
    if (citation.page) {
      new Notice(`Opened ${citation.path} (source page: ${String(citation.page)})`);
    }
  }

  async reindexVault(): Promise<void> {
    if (!this.settings.consentGiven) {
      new Notice("Please confirm consent in plugin settings before indexing.");
      return;
    }

    const files = this.app.vault.getFiles().filter((file) => this.shouldIndexFile(file));
    new Notice(`Indexing ${String(files.length)} files...`);
    const report = await this.runIndexingJob(files);
    new Notice(
      `Index complete: indexed ${String(report.summary.indexed)}, skipped ${String(
        report.summary.skipped
      )}, failed ${String(report.summary.failed)}.`
    );
  }

  async reindexCurrentFile(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("No active file.");
      return;
    }
    if (!this.shouldIndexFile(file)) {
      new Notice("Current file is not in supported/allowed scope.");
      return;
    }
    const result = await this.indexFileSafe(file, {
      save: true,
      preserveExistingOnFailure: true
    });
    if (result.status === "failed") {
      new Notice(`Failed to index ${file.path}: ${result.error ?? "Unknown error"}`);
      return;
    }
    new Notice(`Indexed ${file.path} (${result.status}, chunks: ${String(result.chunkCount)})`);
  }

  async clearIndex(): Promise<void> {
    this.indexData = { version: 1, chunks: [], files: {} };
    await this.saveIndex();
    new Notice("Index cleared.");
  }

  showLastIndexReport(): void {
    if (!this.lastIndexReport) {
      new Notice("No index report available yet.");
      return;
    }

    const { summary, failedFiles } = this.lastIndexReport;
    const lines = [
      `Indexed: ${String(summary.indexed)}`,
      `Skipped: ${String(summary.skipped)}`,
      `Failed: ${String(summary.failed)}`,
      `Discovered: ${String(summary.discovered)}`,
      `Chunks: ${String(summary.totalChunks)}`,
      `Duration: ${String(summary.durationMs)} ms`
    ];
    if (failedFiles.length > 0) {
      lines.push("", "Failed files:");
      for (const file of failedFiles.slice(0, 10)) {
        lines.push(`- ${file.path}: ${file.error}`);
      }
      if (failedFiles.length > 10) {
        lines.push(`...and ${String(failedFiles.length - 10)} more`);
      }
    }
    window.alert(lines.join("\n"));
  }

  async retryFailedFiles(): Promise<void> {
    if (!this.lastIndexReport || this.lastIndexReport.failedFiles.length === 0) {
      new Notice("No failed files to retry.");
      return;
    }

    const files = this.lastIndexReport.failedFiles
      .map((entry) => this.app.vault.getAbstractFileByPath(entry.path))
      .filter((item): item is TFile => item instanceof TFile)
      .filter((file) => this.shouldIndexFile(file));

    if (files.length === 0) {
      new Notice("No retryable failed files found in vault.");
      return;
    }

    new Notice(`Retrying ${String(files.length)} previously failed files...`);
    const report = await this.runIndexingJob(files);
    new Notice(
      `Retry complete: indexed ${String(report.summary.indexed)}, skipped ${String(
        report.summary.skipped
      )}, failed ${String(report.summary.failed)}.`
    );
  }

  private assertReadyForOutbound(): void {
    if (!this.settings.consentGiven) {
      throw new Error("Privacy consent not accepted. Enable in plugin settings.");
    }
    if (!this.settings.allowOutbound) {
      throw new Error("Outbound calls are disabled. Enable in plugin settings.");
    }
  }

  private retrieveChunks(question: string, activePath?: string): Chunk[] {
    return this.rankChunks(question, this.pruneLowValueChunks(this.indexData.chunks), activePath);
  }

  private buildContextText(chunks: Chunk[]): string {
    return chunks
      .map((chunk, idx) => {
        const meta = [
          `source=${chunk.path}`,
          chunk.heading ? `heading=${chunk.heading}` : "",
          chunk.page ? `page=${String(chunk.page)}` : ""
        ]
          .filter(Boolean)
          .join(" | ");
        return `[Chunk ${String(idx + 1)} | ${meta}]\n${chunk.text}`;
      })
      .join("\n\n");
  }

  private shouldIndexFile(file: TFile): boolean {
    if (!SUPPORTED_EXTENSIONS.has(file.extension.toLowerCase())) {
      return false;
    }

    const include = this.settings.includeFolders.map(normalizeFolder).filter(Boolean);
    const exclude = this.settings.excludeFolders.map(normalizeFolder).filter(Boolean);

    if (include.length > 0 && !include.some((folder) => file.path.startsWith(`${folder}/`) || file.path === folder)) {
      return false;
    }

    if (exclude.some((folder) => file.path.startsWith(`${folder}/`) || file.path === folder)) {
      return false;
    }

    return true;
  }

  private async handleRename(oldPath: string, file: TFile): Promise<void> {
    await this.removeFileFromIndex(oldPath, { save: false });
    await this.indexFileSafe(file, { save: false, preserveExistingOnFailure: true });
    await this.saveIndex();
  }

  private async runIndexingJob(files: TFile[]): Promise<IndexReport> {
    const startedAt = Date.now();
    const results: FileIndexResult[] = [];

    for (let i = 0; i < files.length; i++) {
      const result = await this.indexFileSafe(files[i], {
        save: false,
        preserveExistingOnFailure: true
      });
      results.push(result);

      if ((i + 1) % 25 === 0) {
        await this.saveIndex();
      }
    }

    await this.saveIndex();

    const summary: IndexRunSummary = {
      startedAt,
      finishedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      discovered: files.length,
      indexed: results.filter((r) => r.status === "indexed").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      failed: results.filter((r) => r.status === "failed").length,
      totalChunks: this.indexData.chunks.length
    };

    const report: IndexReport = {
      summary,
      results,
      failedFiles: results
        .filter((r) => r.status === "failed")
        .map((r) => ({ path: r.path, error: r.error ?? "Unknown error" }))
    };

    this.lastIndexReport = report;
    await this.saveIndexReport();
    return report;
  }

  private async indexFileSafe(
    file: TFile,
    options: { save: boolean; preserveExistingOnFailure: boolean }
  ): Promise<FileIndexResult> {
    const ext = file.extension.toLowerCase();
    try {
      const result = await this.indexFile(file);
      if (options.save) {
        await this.saveIndex();
      }
      return {
        path: file.path,
        ext,
        status: result.status,
        chunkCount: result.chunkCount,
        warnings: result.warnings
      };
    } catch (error) {
      if (!options.preserveExistingOnFailure) {
        await this.removeFileFromIndex(file.path, { save: false });
      }
      if (options.save) {
        await this.saveIndex();
      }
      const message = error instanceof Error ? error.message : "Unknown indexing error";
      return {
        path: file.path,
        ext,
        status: "failed",
        chunkCount: 0,
        warnings: [],
        error: message
      };
    }
  }

  private async indexFile(file: TFile): Promise<{ status: "indexed" | "skipped"; chunkCount: number; warnings: string[] }> {
    if (!this.shouldIndexFile(file)) {
      return { status: "skipped", chunkCount: 0, warnings: [] };
    }

    const ext = file.extension.toLowerCase();
    const mtime = file.stat.mtime;
    const existing = this.indexData.files[file.path];

    const extraction = await this.extractChunks(file);
    const chunks = extraction.chunks;
    const wholeHash = hashText(chunks.map((chunk) => chunk.text).join("\n"));
    if (existing && existing.hash === wholeHash && existing.mtime === mtime) {
      return { status: "skipped", chunkCount: existing.chunkIds.length, warnings: extraction.warnings };
    }

    await this.removeFileFromIndex(file.path, { save: false });

    const chunkIds: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const id = `${file.path}::${ext}::${String(i)}::${chunk.hash}`;
      this.indexData.chunks.push({
        id,
        path: file.path,
        ext,
        heading: chunk.heading,
        page: chunk.page,
        mtime,
        text: chunk.text,
        hash: chunk.hash
      });
      chunkIds.push(id);
    }

    this.indexData.files[file.path] = {
      hash: wholeHash,
      mtime,
      chunkIds
    };

    return { status: "indexed", chunkCount: chunkIds.length, warnings: extraction.warnings };
  }

  private async removeFileFromIndex(path: string, options: { save: boolean } = { save: true }): Promise<void> {
    const state = this.indexData.files[path];
    if (!state) {
      return;
    }
    const idSet = new Set(state.chunkIds);
    this.indexData.chunks = this.indexData.chunks.filter((chunk) => !idSet.has(chunk.id));
    delete this.indexData.files[path];
    if (options.save) {
      await this.saveIndex();
    }
  }

  private async extractChunks(
    file: TFile
  ): Promise<{ chunks: Array<{ text: string; heading?: string; page?: number; hash: string }>; warnings: string[] }> {
    const ext = file.extension.toLowerCase();
    if (ext === "md") {
      const text = await this.app.vault.cachedRead(file);
      return { chunks: this.chunkMarkdown(text), warnings: [] };
    }

    if (ext === "txt") {
      const text = await this.app.vault.cachedRead(file);
      return { chunks: this.chunkPlainText(text), warnings: [] };
    }

    if (ext === "docx") {
      const data = await this.app.vault.adapter.readBinary(file.path);
      const mammoth = await import("mammoth");
      const result = await mammoth.extractRawText({ arrayBuffer: data });
      const chunks = this.chunkPlainText(result.value || "");
      if (chunks.length === 0) {
        throw new Error("DOCX extraction produced no text.");
      }
      return { chunks, warnings: [] };
    }

    if (ext === "pdf") {
      return await this.chunkPdf(file);
    }

    return { chunks: [], warnings: [] };
  }

  private chunkMarkdown(text: string): Array<{ text: string; heading?: string; hash: string }> {
    const lines = text.split(/\r?\n/);
    const out: Array<{ text: string; heading?: string; hash: string }> = [];

    let currentHeading = "Document";
    let currentBlock: string[] = [];

    const flush = (): void => {
      if (currentBlock.length === 0) {
        return;
      }
      const joined = currentBlock.join("\n").trim();
      if (!joined) {
        currentBlock = [];
        return;
      }

      const segments = this.splitBySize(joined, this.settings.maxChunkChars);
      for (const segment of segments) {
        out.push({
          text: segment,
          heading: currentHeading,
          hash: hashText(`${currentHeading}|${segment}`)
        });
      }
      currentBlock = [];
    };

    for (const line of lines) {
      const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
      if (headingMatch) {
        flush();
        currentHeading = headingMatch[1].trim();
      } else {
        currentBlock.push(line);
      }
    }

    flush();
    return out;
  }

  private chunkPlainText(text: string): Array<{ text: string; heading?: string; hash: string }> {
    const segments = this.splitBySize(text.trim(), this.settings.maxChunkChars);
    return segments.map((segment, index) => ({
      text: segment,
      heading: `Section ${String(index + 1)}`,
      hash: hashText(segment)
    }));
  }

  private splitBySize(text: string, maxChars: number): string[] {
    if (!text) {
      return [];
    }
    if (text.length <= maxChars) {
      return [text];
    }

    const out: string[] = [];
    let current = "";
    const paragraphs = text.split(/\n\n+/);

    for (const paragraph of paragraphs) {
      if (!paragraph.trim()) {
        continue;
      }
      if ((current + "\n\n" + paragraph).trim().length <= maxChars) {
        current = current ? `${current}\n\n${paragraph}` : paragraph;
      } else {
        if (current) {
          out.push(current);
        }
        if (paragraph.length <= maxChars) {
          current = paragraph;
        } else {
          for (let i = 0; i < paragraph.length; i += maxChars) {
            out.push(paragraph.slice(i, i + maxChars));
          }
          current = "";
        }
      }
    }

    if (current) {
      out.push(current);
    }
    return out;
  }

  private async ensurePdfWorkerBootstrapped(): Promise<void> {
    if (this.pdfWorkerBootstrapped) {
      return;
    }

    // @ts-expect-error pdfjs worker module has no bundled typings.
    const workerModule = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
    const globalWithWorker = globalThis as typeof globalThis & {
      pdfjsWorker?: { WorkerMessageHandler?: unknown };
    };

    if (!globalWithWorker.pdfjsWorker?.WorkerMessageHandler && "WorkerMessageHandler" in workerModule) {
      globalWithWorker.pdfjsWorker = {
        WorkerMessageHandler: (workerModule as { WorkerMessageHandler: unknown }).WorkerMessageHandler
      };
    }

    this.pdfWorkerBootstrapped = true;
  }

  private async chunkPdf(
    file: TFile
  ): Promise<{ chunks: Array<{ text: string; heading?: string; page?: number; hash: string }>; warnings: string[] }> {
    const binary = await this.app.vault.adapter.readBinary(file.path);
    await this.ensurePdfWorkerBootstrapped();
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfjsLib = pdfjs as unknown as {
      version?: string;
      GlobalWorkerOptions?: { workerSrc?: string };
      getDocument(options: Record<string, unknown>): {
        promise: Promise<{
          numPages: number;
          getPage(pageNum: number): Promise<{
            getTextContent(): Promise<{ items: Array<{ str?: string }> }>;
            getViewport(args: { scale: number }): { width: number; height: number };
            render(args: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }): {
              promise: Promise<void>;
            };
          }>;
        }>;
      };
    };

    const openDocument = async (options: Record<string, unknown>) =>
      await pdfjsLib.getDocument(options).promise;

    let doc: {
      numPages: number;
      getPage(pageNum: number): Promise<{
        getTextContent(): Promise<{ items: Array<{ str?: string }> }>;
        getViewport(args: { scale: number }): { width: number; height: number };
        render(args: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }): { promise: Promise<void> };
      }>;
    };

    try {
      doc = await openDocument({ data: binary, disableWorker: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('GlobalWorkerOptions.workerSrc')) {
        throw error;
      }

      if (pdfjsLib.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
        const version = pdfjsLib.version ?? "4.10.38";
        pdfjsLib.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${version}/legacy/build/pdf.worker.min.mjs`;
      }

      doc = await openDocument({ data: binary });
    }

    const out: Array<{ text: string; heading?: string; page?: number; hash: string }> = [];
    const warnings: string[] = [];
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
      try {
        const page = await doc.getPage(pageNum);
        const textContent = await page.getTextContent();
        const text = textContent.items
          .map((item) => {
            if ("str" in item) {
              return item.str;
            }
            return "";
          })
          .join(" ")
          .trim();

        let pageText = text;
        if (!pageText) {
          pageText = await this.ocrPdfPage(page);
          if (!pageText) {
            warnings.push(`${file.path} page ${String(pageNum)} had no extractable text.`);
          }
        }

        const segments = this.splitBySize(pageText, this.settings.maxChunkChars);
        for (const segment of segments) {
          if (this.isLikelyNoiseText(segment.toLowerCase().replace(/\s+/g, " ").trim())) {
            continue;
          }
          out.push({
            text: segment,
            heading: "PDF",
            page: pageNum,
            hash: hashText(`${file.path}|${String(pageNum)}|${segment}`)
          });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : "Unknown PDF page error";
        warnings.push(`${file.path} page ${String(pageNum)} failed: ${msg}`);
      }
    }

    if (out.length === 0) {
      throw new Error("PDF extraction produced no chunks.");
    }
    return { chunks: out, warnings };
  }

  private async ocrPdfPage(page: { getViewport(args: { scale: number }): { width: number; height: number }; render(args: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }): { promise: Promise<void> } }): Promise<string> {
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const context = canvas.getContext("2d");
    if (!context) {
      return "";
    }

    await page.render({ canvasContext: context, viewport }).promise;
    const tesseract = await import("tesseract.js");
    const result = await tesseract.recognize(canvas, this.settings.ocrLanguage);
    return result.data.text.trim();
  }

  async loadSettings(): Promise<void> {
    const loaded = await this.loadData();
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(loaded?.settings as Partial<PluginSettings> | undefined)
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData({ settings: this.settings });
  }

  private async loadIndex(): Promise<void> {
    const path = `${this.app.vault.configDir}/plugins/${this.manifest.id}/${INDEX_FILE}`;
    if (!(await this.app.vault.adapter.exists(path))) {
      this.indexData = { version: 1, chunks: [], files: {} };
      return;
    }

    try {
      const text = await this.app.vault.adapter.read(path);
      const parsed = JSON.parse(text) as IndexData;
      this.indexData = parsed;
    } catch {
      this.indexData = { version: 1, chunks: [], files: {} };
    }
  }

  private async loadIndexReport(): Promise<void> {
    const path = `${this.app.vault.configDir}/plugins/${this.manifest.id}/${INDEX_REPORT_FILE}`;
    if (!(await this.app.vault.adapter.exists(path))) {
      this.lastIndexReport = null;
      return;
    }
    try {
      const text = await this.app.vault.adapter.read(path);
      this.lastIndexReport = JSON.parse(text) as IndexReport;
    } catch {
      this.lastIndexReport = null;
    }
  }

  private async saveIndexReport(): Promise<void> {
    if (!this.lastIndexReport) {
      return;
    }
    const path = `${this.app.vault.configDir}/plugins/${this.manifest.id}/${INDEX_REPORT_FILE}`;
    await this.app.vault.adapter.write(path, JSON.stringify(this.lastIndexReport));
  }

  private async saveIndex(): Promise<void> {
    if (this.indexWriteInFlight) {
      return;
    }

    this.indexWriteInFlight = true;
    try {
      const path = `${this.app.vault.configDir}/plugins/${this.manifest.id}/${INDEX_FILE}`;
      const tmpPath = `${path}.tmp`;
      const adapter = this.app.vault.adapter as {
        write(path: string, data: string): Promise<void>;
        exists(path: string): Promise<boolean>;
        rename?(oldPath: string, newPath: string): Promise<void>;
        remove?(path: string): Promise<void>;
      };

      await adapter.write(tmpPath, JSON.stringify(this.indexData));
      if (adapter.rename) {
        if (await adapter.exists(path)) {
          if (adapter.remove) {
            await adapter.remove(path);
          } else {
            await adapter.write(path, JSON.stringify(this.indexData));
            return;
          }
        }
        await adapter.rename(tmpPath, path);
      } else {
        await adapter.write(path, JSON.stringify(this.indexData));
      }
    } finally {
      this.indexWriteInFlight = false;
    }
  }
}

class CodexVaultSettingTab extends PluginSettingTab {
  plugin: CodexVaultChatPlugin;

  constructor(app: App, plugin: CodexVaultChatPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Codex Vault Chat" });

    new Setting(containerEl)
      .setName("Privacy consent")
      .setDesc("Required before indexing or sending context.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.consentGiven).onChange(async (value) => {
          this.plugin.settings.consentGiven = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Enable outbound model calls")
      .setDesc("Strict opt-in. Disabled by default.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.allowOutbound).onChange(async (value) => {
          this.plugin.settings.allowOutbound = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Preview context before send")
      .setDesc("Show confirmation prompt with context excerpt.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.previewContextBeforeSend).onChange(async (value) => {
          this.plugin.settings.previewContextBeforeSend = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Use current file only")
      .setDesc("Recommended: send context only from the currently open file (.md/.txt/.pdf/.docx).")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.activeFileContextOnly).onChange(async (value) => {
          this.plugin.settings.activeFileContextOnly = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Include folders")
      .setDesc("One folder path per line. Empty means include all.")
      .addTextArea((text) =>
        text
          .setValue(this.plugin.settings.includeFolders.join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.includeFolders = value
              .split("\n")
              .map((v) => normalizeFolder(v))
              .filter(Boolean);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Exclude folders")
      .setDesc("One folder path per line.")
      .addTextArea((text) =>
        text
          .setValue(this.plugin.settings.excludeFolders.join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.excludeFolders = value
              .split("\n")
              .map((v) => normalizeFolder(v))
              .filter(Boolean);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Model")
      .setDesc("Codex model identifier.")
      .addText((text) =>
        text.setValue(this.plugin.settings.model).onChange(async (value) => {
          this.plugin.settings.model = value.trim() || DEFAULT_SETTINGS.model;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("OpenAI OAuth")
      .setDesc(this.plugin.getAuthStatusText())
      .addButton((button) =>
        button.setButtonText("Sign in").onClick(() => {
          void this.plugin.signInWithOpenAI().then(() => this.display());
        })
      )
      .addButton((button) =>
        button.setButtonText("Sign out").onClick(() => {
          void this.plugin.signOutOAuth().then(() => this.display());
        })
      );

    new Setting(containerEl)
      .setName("OCR language")
      .setDesc("Tesseract language code. MVP default is eng.")
      .addText((text) =>
        text.setValue(this.plugin.settings.ocrLanguage).onChange(async (value) => {
          this.plugin.settings.ocrLanguage = value.trim() || "eng";
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Max chunks per answer")
      .setDesc("How many retrieved chunks are sent per question.")
      .addSlider((slider) =>
        slider
          .setLimits(1, 20, 1)
          .setValue(this.plugin.settings.maxChunks)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.maxChunks = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max chunk size")
      .setDesc("Maximum characters per chunk.")
      .addSlider((slider) =>
        slider
          .setLimits(400, 3000, 100)
          .setValue(this.plugin.settings.maxChunkChars)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.maxChunkChars = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("OAuth login note")
      .setDesc("Uses official OpenAI OAuth flow similar to Codex/OpenCode authentication.");

    new Setting(containerEl)
      .setName("Open chat")
      .addButton((button) =>
        button.setButtonText("Open").onClick(() => {
          void this.plugin.activateView();
        })
      )
      .addButton((button) =>
        button.setButtonText("Reindex vault").onClick(() => {
          void this.plugin.reindexVault();
        })
      );

    new Setting(containerEl)
      .setName("Index diagnostics")
      .addButton((button) =>
        button.setButtonText("Show last report").onClick(() => {
          this.plugin.showLastIndexReport();
        })
      )
      .addButton((button) =>
        button.setButtonText("Retry failed files").onClick(() => {
          void this.plugin.retryFailedFiles();
        })
      );
  }
}
