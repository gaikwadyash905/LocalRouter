# LocalRoute MCP (TypeScript)

**Privacy-first local model router for any MCP-compatible AI agent** (Claude Desktop, Cursor, Windsurf, Gemini CLI, Codex, Cline, Continue, Zed).

Your cloud agent decides *what* needs doing; **LocalRoute** enforces *where* it runs. Sensitive files and bulk folders stay on your machine, run on your local LLM (Ollama, LM Studio, llama.cpp, vLLM), and return only compact, schema-validated JSON.

## What Was Added & Removed vs. the Original Spec

### Removed (bloat that hurts agent reliability)
- **Removed `health_check` tool**: Merged live reachability directly into `list_models` so agents don't burn two tool calls.
- **Removed `choose_model` tool**: Model routing is automatic inside `run_task` and `batch_run` (`model: "auto"` by default, with optional explicit override).
- **Removed `lookup` cache tool**: Agents shouldn't hash files or manage caches. SHA-256 caching is automatic and transparent (with `bypass_cache: true` when fresh output is needed).
- **Removed `check_access` / `tag_path` from MCP**: Privacy tagging is strictly CLI-only (`localroute tag`), and access enforcement runs automatically in code on every call. Agents only get a read-only `list_policies` tool.
- **Removed Claude-only coupling**: Built on standard `@modelcontextprotocol/sdk` over `stdio`, works with any MCP client.

### Added (production-grade features)
- **Multi-backend local providers**: Supports **Ollama** natively plus any **OpenAI-compatible local server** (LM Studio, llama.cpp, vLLM, MLX-LM) with a hard loopback/LAN endpoint guard so remote URLs are rejected in code.
- **Symlink-safe policy inheritance + auto-secret protection**: Resolves symlinks via `realpath`, enforces most-restrictive-rule-wins across parent folders, and auto-protects `.env`, `*.pem`, `*.key`, `id_rsa`, and `*secret*`/`*tax*`/`*aadhaar*` paths as `private`.
- **Hybrid deterministic + LLM redaction**: Runs a regex scrubber for API keys, private keys, emails, SSNs, credit cards, phone numbers, IPv4, and Indian PAN/Aadhaar **before** local LLM contextual redaction so small models can't miss structured PII.
- **Schema-locked auto-repair loop**: Validates every local model response with `Ajv` and automatically feeds schema errors back to the local model (up to 2 retries) so weak local models never return junk.
- **Automatic map-reduce chunking**: Files larger than the local model's context window are chunked and reduced locally.
- **Cancellable SQLite-backed batch jobs**: Run `batch_run` on hundreds of files in the background with concurrency control, pagination, and `action: "cancel"`.
- **Universal setup helper**: `localroute init` prints ready-to-paste MCP config JSON.

## Quick Start

```bash
npm install
npm run build
```

### 1. Tag sensitive folders (human-only CLI)
```bash
node dist/cli.js tag ~/Documents/taxes private "Tax filings"
node dist/cli.js tag ~/Notes internal
node dist/cli.js policy
```

### 2. Connect any MCP agent
Run `node dist/cli.js init` to print your exact config, or add to your MCP client config (Claude Desktop, Cursor, Windsurf, Gemini CLI, etc.):

```json
{
  "mcpServers": {
    "localroute": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/localroute-mcp/dist/server.js"],
      "env": {
        "LOCALROUTE_PROVIDER": "ollama",
        "OLLAMA_HOST": "http://127.0.0.1:11434"
      }
    }
  }
}
```

For **LM Studio** or **llama.cpp**, set:
```json
"env": {
  "LOCALROUTE_PROVIDER": "openai-compat",
  "LOCALROUTE_OPENAI_URL": "http://127.0.0.1:1234/v1"
}
```

## MCP Tools Exposed (6 total)
1. `list_models` — Live local models, reachability, size, speed tier, context window, strengths.
2. `list_policies` — Read-only view of tagged paths and built-in secret patterns.
3. `run_task` — Run `classify`, `summarize`, `extract`, `redact`, or `custom_json` locally with auto-routing, caching, and schema validation.
4. `batch_run` — Start an async background batch job over a folder + glob.
5. `get_batch` — Check progress, paginate compact results, or cancel a batch job.
6. `usage_report` — Audit ledger of tasks run, cache hit rate, tokens kept off-cloud, and estimated time saved.

## Running Tests
```bash
npm test
```
