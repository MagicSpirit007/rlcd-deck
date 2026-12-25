import { cliCredential, CliError } from "./protocol.js";

export type ReadCredential = (key: string) => string | null;

export async function connect(port: number, read?: ReadCredential) {
  const key = cliCredential(port);
  let token: string | null;
  try {
    if (read) token = read(key);
    else {
      const { WindowsCredentialStore } = await import("../collectors/win32-native.js");
      token = new WindowsCredentialStore().get(key);
    }
  } catch {
    throw new CliError("CREDENTIAL_UNAVAILABLE", "无法访问 Windows 凭据管理器，请用运行伴侣的 Windows 账户调用");
  }
  if (!token) {
    throw new CliError("COMPANION_UNAVAILABLE", "未找到端口 " + port + " 的 CLI 授权，请启动或重启新版 RLCD Deck 伴侣并核对 --port");
  }

  async function request(path: string, method = "GET", body?: object) {
    let response: Response;
    try {
      response = await fetch("http://127.0.0.1:" + port + "/api/" + path, {
        method, redirect: "error", signal: AbortSignal.timeout(path === "device/sync" ? 120000 : 15000),
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
    } catch (error) {
      const timeout = (error as Error).name === "TimeoutError";
      throw new CliError(timeout ? "TIMEOUT" : "COMPANION_UNAVAILABLE",
        (timeout ? "伴侣响应超时" : "无法连接本机伴侣，端口 " + port) +
        (method === "GET" ? "，请检查 RLCD Deck 是否运行" : "，请用 rlcd status 核实操作结果后再试"));
    }
    if (!response.ok) {
      const raw = await response.json().catch(() => null) as { error?: unknown } | null;
      const codes: Record<number, string> = { 401: "AUTH_REQUIRED", 403: "FORBIDDEN", 409: "VERSION_CONFLICT", 413: "TOO_LARGE" };
      const code = codes[response.status] ?? (path === "device/sync" ? "SYNC_FAILED" : "API_ERROR");
      throw new CliError(code, typeof raw?.error === "string" ? raw.error : "HTTP " + response.status);
    }
    return response;
  }

  return {
    async json<T = Record<string, unknown>>(path: string, method?: string, body?: object): Promise<T> {
      const response = await request(path, method, body);
      if (!response.headers.get("content-type")?.includes("application/json")) {
        throw new CliError("INVALID_RESPONSE", "伴侣未返回 JSON，请检查版本和端口");
      }
      return await response.json() as T;
    },
    async preview(params: URLSearchParams) {
      const response = await request("preview.png?" + params);
      if (response.headers.get("content-type") !== "image/png") {
        throw new CliError("INVALID_RESPONSE", "伴侣未返回 PNG");
      }
      const header = (name: string) => decodeURIComponent(response.headers.get(name) ?? "");
      return {
        png: Buffer.from(await response.arrayBuffer()),
        pageInfo: header("x-page-info"), truncated: Number(header("x-truncated-count")),
        missingOfflineChars: header("x-missing-chars"),
      };
    },
  };
}
