const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25"
]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

export function startMcpStdioServer({ serverInfo, tools, onToolCall }) {
  let buffer = Buffer.alloc(0);
  let framingMode = "unknown"; // "content-length" | "ndjson"

  const writeMessage = (obj) => {
    const payload = JSON.stringify(obj);
    if (framingMode === "content-length") {
      const byteLen = Buffer.byteLength(payload, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
    } else {
      process.stdout.write(`${payload}\n`);
    }
  };

  const handleRequest = async (msg) => {
    if (!msg || typeof msg !== "object") return;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }

    if (isNotification && !method) return;

    try {
      if (method === "initialize") {
        const requested = String(params?.protocolVersion || "");
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
              prompts: { listChanged: false }
            },
            serverInfo
          }
        });
        return;
      }

      if (method === "ping") {
        writeMessage({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (method === "tools/list") {
        writeMessage({ jsonrpc: "2.0", id, result: { tools } });
        return;
      }

      if (method === "resources/list") {
        writeMessage({ jsonrpc: "2.0", id, result: { resources: [] } });
        return;
      }

      if (method === "prompts/list") {
        writeMessage({ jsonrpc: "2.0", id, result: { prompts: [] } });
        return;
      }

      if (method === "tools/call") {
        const toolName = String(params?.name || "");
        const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const result = await onToolCall(toolName, toolArgs);
        writeMessage({ jsonrpc: "2.0", id, result });
        return;
      }

      if (!isNotification) {
        writeMessage({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`
          }
        });
      }
    } catch (err) {
      if (!isNotification) {
        writeMessage({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : String(err)
          }
        });
      }
    }
  };

  let processing = Promise.resolve();
  const enqueue = (rawJson) => {
    processing = processing.then(async () => {
      try {
        const parsed = JSON.parse(rawJson);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            await handleRequest(item);
          }
        } else {
          await handleRequest(parsed);
        }
      } catch {
        // Ignore malformed JSON frames cleanly
      }
    });
  };

  const drainBuffer = () => {
    while (buffer.length > 0) {
      const headerStr = buffer.slice(0, Math.min(buffer.length, 128)).toString("utf8");
      if (/^Content-Length:/i.test(headerStr.trimStart())) {
        framingMode = "content-length";
        const sepCrlf = buffer.indexOf("\r\n\r\n");
        const sepLf = buffer.indexOf("\n\n");
        let sepIdx = -1;
        let sepLen = 0;
        if (sepCrlf !== -1 && (sepLf === -1 || sepCrlf < sepLf)) {
          sepIdx = sepCrlf;
          sepLen = 4;
        } else if (sepLf !== -1) {
          sepIdx = sepLf;
          sepLen = 2;
        }
        if (sepIdx === -1) break;

        const headerText = buffer.slice(0, sepIdx).toString("utf8");
        const match = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.slice(sepIdx + sepLen);
          continue;
        }
        const contentLen = Number(match[1]);
        const totalNeed = sepIdx + sepLen + contentLen;
        if (buffer.length < totalNeed) break;

        const body = buffer.slice(sepIdx + sepLen, totalNeed).toString("utf8");
        buffer = buffer.slice(totalNeed);
        enqueue(body);
        continue;
      }

      const nlIdx = buffer.indexOf("\n");
      if (nlIdx === -1) break;
      if (framingMode === "unknown") framingMode = "ndjson";
      const line = buffer.slice(0, nlIdx).toString("utf8").trim();
      buffer = buffer.slice(nlIdx + 1);
      if (line) {
        enqueue(line);
      }
    }
  };

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drainBuffer();
  });

  process.stdin.on("end", () => {
    const rest = buffer.toString("utf8").trim();
    if (rest && framingMode !== "content-length") {
      enqueue(rest);
    }
    processing.finally(() => {
      process.exit(0);
    });
  });

  process.stdin.resume();
}
