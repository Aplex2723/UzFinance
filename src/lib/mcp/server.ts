import { TOOL_SPECS, toolLabel, type ToolOutcome } from "@/lib/chat/tools";
import { MCP_WRITE_TOOLS, WRITE_TOOL_NAMES } from "./write-tools";

/**
 * Servidor MCP (Model Context Protocol) de UzFinance: JSON-RPC 2.0 sin estado. Expone las MISMAS herramientas de lectura de UzChat
 * (consultas de gasto, categorías, comercios, MSI, metas…), así que lo que un cliente externo puede ver es exactamente lo que ya decidió
 * el dueño que ve UzChat. Los clientes autorizados a escribir (MCP_WRITE_CLIENTS, p. ej. el bot Muse) ven además las herramientas de
 * ./write-tools.ts (registrar y deshacer gastos, como el bot de Telegram). Aquí vive el protocolo; la autenticación y los límites
 * están en ./http.ts.
 */

export const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export const SERVER_INSTRUCTIONS =
  "UzFinance: personal finance data of a single owner in Mexico (read-only). All amounts are in Mexican pesos (MXN) and all dates are " +
  "YYYY-MM-DD; field names are in Spanish. Call the tools to get facts and quote them as returned; use `calculate` for any arithmetic " +
  "instead of computing by hand. Periods default to the current month up to today. Tools never return notes, authorization codes or " +
  "account numbers, and nothing can be modified through this server.";

export const SERVER_INSTRUCTIONS_WRITER =
  "UzFinance: personal finance data of a single owner in Mexico. All amounts are in Mexican pesos (MXN) and all dates are YYYY-MM-DD " +
  "(Mexico City time); field names are in Spanish. Read tools answer questions about spending; quote their results as returned and use " +
  "`calculate` for arithmetic. Spending totals only count movements of tipo 'gasto' (never card payments, transfers, savings or income) " +
  "and group by `mes_asignado`; `spending_summary` and `month_overview` already split total_gasto into total_fijos / total_variable / " +
  "total_fuera_de_meta / total_variable_en_meta and add total_ingresos and flujo_neto, so never subtract anything by hand. " +
  "To record an expense the person tells you, call `add_expense` with the TOTAL amount, the merchant and the card (use `list_cards` if " +
  "unsure; ask if anything is missing). If it answers with `necesita`, show the person what it returned (e.g. `posibles_duplicados`) and " +
  "only then call again with that flag set to true. Fix a movement with `update_expense` (ids come from `search_transactions`); undo with " +
  "`delete_expense`. Monthly commitments (loan, rent, tuition, insurance) go to `add_fixed_expense` (it always asks for confirmation first); " +
  "income goes to `add_income`; balances to `add_account` / `update_account_balance`. Use `upcoming_charges` for what is still to be charged, " +
  "and `monthly_history`, `compare_months` and `month_recap` for past months. Tools never return authorization codes or account numbers.";

export type RpcId = string | number | null;
export type RpcResponse = { jsonrpc: "2.0"; id: RpcId; result: unknown } | { jsonrpc: "2.0"; id: RpcId; error: { code: number; message: string } };

const rpcError = (id: RpcId, code: number, message: string): RpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });
const rpcResult = (id: RpcId, result: unknown): RpcResponse => ({ jsonrpc: "2.0", id, result });

export const MCP_TOOLS = TOOL_SPECS.map((t) => ({
  name: t.name,
  title: toolLabel(t.name),
  description: t.description,
  inputSchema: t.parameters,
  annotations: { title: toolLabel(t.name), readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));
const KNOWN = new Set(MCP_TOOLS.map((t) => t.name));

export type McpDeps = {
  /** Ejecuta una herramienta con el contexto (categorías, tarjetas, fecha) ya cargado. Nunca lanza. */
  callTool: (name: string, rawArgs: string) => Promise<ToolOutcome>;
  /** Solo para clientes de MCP_WRITE_CLIENTS: ejecuta una herramienta de escritura. Sin esto, el cliente no las ve ni las puede llamar. */
  callWriteTool?: (name: string, rawArgs: string) => Promise<ToolOutcome>;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Atiende UN mensaje JSON-RPC. Devuelve `null` cuando no se debe responder (notificaciones y respuestas del cliente).
 * Sin estado: no se exige `initialize` antes de `tools/*` (cada petición HTTP es independiente).
 */
export async function handleMessage(msg: unknown, deps: McpDeps): Promise<RpcResponse | null> {
  if (!isObject(msg) || msg.jsonrpc !== "2.0") return rpcError(null, -32600, "Solicitud inválida");
  const hasId = "id" in msg;
  const id = msg.id;
  if (hasId && !(typeof id === "string" || (typeof id === "number" && Number.isFinite(id)))) return rpcError(null, -32600, "Solicitud inválida");
  // Respuesta del cliente a algo que nunca le pedimos: se ignora.
  if (typeof msg.method !== "string") return hasId && ("result" in msg || "error" in msg) ? null : rpcError(hasId ? (id as RpcId) : null, -32600, "Solicitud inválida");
  // Notificación (sin id): nunca lleva respuesta, ni de error.
  if (!hasId) return null;
  const rid = id as RpcId;
  const params = isObject(msg.params) ? msg.params : {};

  switch (msg.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const version = (SUPPORTED_VERSIONS as readonly string[]).includes(asked) ? asked : SUPPORTED_VERSIONS[0];
      return rpcResult(rid, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "uzfinance", title: "UzFinance", version: "1.0.0" },
        instructions: deps.callWriteTool ? SERVER_INSTRUCTIONS_WRITER : SERVER_INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(rid, {});
    case "tools/list":
      return rpcResult(rid, { tools: deps.callWriteTool ? [...MCP_TOOLS, ...MCP_WRITE_TOOLS] : MCP_TOOLS });
    case "tools/call": {
      const name = params.name;
      const write = deps.callWriteTool && typeof name === "string" && WRITE_TOOL_NAMES.has(name) ? deps.callWriteTool : null;
      if (typeof name !== "string" || (!write && !KNOWN.has(name))) return rpcError(rid, -32602, `Herramienta desconocida: ${typeof name === "string" ? name.slice(0, 60) : "(sin nombre)"}`);
      if (params.arguments !== undefined && !isObject(params.arguments)) return rpcError(rid, -32602, "'arguments' debe ser un objeto");
      const out = await (write ?? deps.callTool)(name, JSON.stringify(params.arguments ?? {}));
      // Un fallo de la herramienta NO es un error del protocolo: va como resultado con isError para que el modelo lo lea y corrija.
      return rpcResult(rid, { content: [{ type: "text", text: out.content }], isError: !out.ok });
    }
    default:
      return rpcError(rid, -32601, `Método no soportado: ${msg.method.slice(0, 60)}`);
  }
}
