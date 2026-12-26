import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Two requests sent at once can reach the bridge swapped, which let a snapshot
// read the page before the click sent ahead of it.
test("calls made together run in order, a cancelled one never runs, and dialog controls do not wait", { timeout: 20000 }, async () => {
  const arrived = [];
  let finishClick;
  let clickArrived;
  const blocked = new Promise(resolve => { clickArrived = resolve; });
  const bridge = http.createServer(async (req, res) => {
    if (req.method === "GET") { res.writeHead(200); res.write("\n"); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method } = JSON.parse(body);
    arrived.push(method);
    const reply = () => res.end(JSON.stringify({ ok: true, result: method === "eval" ? { value: { text: "" } } : {} }));
    if (method !== "click") return reply();
    finishClick = reply;
    clickArrived();
  });
  await new Promise(resolve => bridge.listen(0, "127.0.0.1", resolve));
  const client = new Client({ name: "order-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../server.mjs", import.meta.url))],
      env: { ...process.env, BRIDGE_PORT: String(bridge.address().port) },
    }));
    const click = client.callTool({ name: "web_click", arguments: { selector: "#go" } });
    const snapshot = client.callTool({ name: "web_snapshot", arguments: {} });
    await blocked;
    const cancel = new AbortController();
    const cancelled = assert.rejects(client.callTool({ name: "web_key", arguments: { key: "Enter" } }, undefined, { signal: cancel.signal }));
    await client.callTool({ name: "web_dialog_status", arguments: {} });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(arrived, ["click", "dialog_status"], "the snapshot waits for the click, the dialog check does not");
    cancel.abort();
    await cancelled;
    await new Promise(resolve => setTimeout(resolve, 100));
    finishClick();
    await Promise.all([click, snapshot]);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(arrived, ["click", "dialog_status", "eval"], "the cancelled key press never ran");
  } finally {
    await client.close();
    bridge.closeAllConnections();
    await new Promise(resolve => bridge.close(resolve));
  }
});
