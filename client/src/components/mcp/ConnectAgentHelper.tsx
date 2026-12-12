import { useState } from 'react'
import { Copy } from 'lucide-react'
import { Button } from '../ui/Button'
import { toast } from '../../store/toast.store'

const MCP_AGENTS: { id: string; label: string; file: string; wrap: (url: string, key: string, name: string) => string }[] = [
  {
    id: 'claude-desktop', label: 'Claude Desktop',
    file: 'claude_desktop_config.json — macOS: ~/Library/Application Support/Claude/ · Windows: %APPDATA%\\Claude\\',
    wrap: (url, key, name) => JSON.stringify({ mcpServers: { [name]: { type: 'http', url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'claude-code', label: 'Claude Code',
    file: 'Terminal (one-liner, no JSON needed)',
    wrap: (url, key, name) => `claude mcp add --transport http ${name} ${url} --header "Authorization: Bearer ${key}"`,
  },
  {
    id: 'cursor', label: 'Cursor',
    file: '~/.cursor/mcp.json (global) or .cursor/mcp.json (project)',
    wrap: (url, key, name) => JSON.stringify({ mcpServers: { [name]: { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'windsurf', label: 'Windsurf',
    file: '~/.codeium/windsurf/mcp_config.json',
    wrap: (url, key, name) => JSON.stringify({ mcpServers: { [name]: { serverUrl: url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'vscode', label: 'VS Code (Copilot)',
    file: '.vscode/mcp.json in your workspace',
    wrap: (url, key, name) => JSON.stringify({ servers: { [name]: { type: 'http', url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'cline', label: 'Cline (VS Code)',
    file: 'Cline: MCP Servers → Configure → cline_mcp_settings.json',
    wrap: (url, key, name) => JSON.stringify({ mcpServers: { [name]: { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'zed', label: 'Zed',
    file: 'settings.json (~/.config/zed/settings.json)',
    wrap: (url, key, name) => JSON.stringify({ context_servers: { [name]: { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'zcode', label: 'ZCode',
    file: '~/.zcode/cli/config.json (mcp.servers) — if url-type is unsupported on your build, use the mcp-remote stdio variant in the README',
    wrap: (url, key, name) => JSON.stringify({ mcp: { servers: { [name]: { url, headers: { Authorization: `Bearer ${key}` }, enabled: true } } } }, null, 2),
  },
  {
    id: 'kiro', label: 'Kiro',
    file: '.kiro/settings/mcp.json in your workspace',
    wrap: (url, key, name) => JSON.stringify({ mcpServers: { [name]: { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'codex', label: 'Codex CLI',
    file: '~/.codex/config.toml (TOML, not JSON)',
    wrap: (url, key, name) => `[mcp_servers.${name}]\nurl = "${url}"\nhttp_headers = { "Authorization" = "Bearer ${key}" }`,
  },
  {
    id: 'gemini', label: 'Gemini CLI',
    file: '~/.gemini/settings.json',
    wrap: (url, key, name) => JSON.stringify({ mcpServers: { [name]: { httpUrl: url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'trae', label: 'Trae',
    file: 'Trae: MCP → + Add Server (or mcp.json)',
    wrap: (url, key, name) => JSON.stringify({ mcpServers: { [name]: { url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  },
  {
    id: 'goose', label: 'Goose',
    file: '~/.config/goose/config.yaml',
    wrap: (url, key, name) => `mcpservers:\n  ${name}:\n    url: ${url}\n    headers:\n      Authorization: Bearer ${key}`,
  },
]

/**
 * Setup snippets for AI agents: the MCP endpoint, its token (a placeholder unless given) and the name the agent
 * lists the server under
 */
export function ConnectAgentHelper({ endpoint, token, name = 'dbbackup', placeholder = 'dbbk_mcp_PASTE_YOUR_KEY' }: {
  endpoint: string; token?: string; name?: string; placeholder?: string
}) {
  const [agentId, setAgentId] = useState('claude-desktop')
  const agent = MCP_AGENTS.find((a) => a.id === agentId) ?? MCP_AGENTS[0]
  const snippet = agent.wrap(endpoint, token ?? placeholder, name)

  return (
    <div className="border-t pt-4 space-y-2">
      <p className="text-sm font-medium text-gray-700">Connect your agent</p>
      <div className="flex gap-2 flex-wrap">
        {MCP_AGENTS.map((a) => (
          <button
            key={a.id}
            onClick={() => setAgentId(a.id)}
            className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
              agentId === a.id ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-600 border-gray-200 hover:border-gray-300'
            }`}
          >
            {a.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-gray-400">{agent.file}</p>
      <div className="flex gap-2 items-start">
        <pre className="flex-1 text-xs font-mono bg-gray-900 text-gray-100 rounded-lg p-3 overflow-x-auto">{snippet}</pre>
        <Button variant="outline" size="sm" onClick={() => { navigator.clipboard.writeText(snippet); toast.success('Config copied') }}>
          <Copy className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  )
}
