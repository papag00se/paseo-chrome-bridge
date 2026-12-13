// Loaded explicitly by the Paseo Pi launcher. Metadata checks only.
const requiredControls = ['web_snapshot','web_click','web_type','web_key','web_wait','web_screenshot'];
// Paseo's built-in browser tools (paseo_browser_*) open a separate Chromium
// without the user's cookies; interactive browsing belongs to Chrome Bridge.
const banned = /(^|[^a-z0-9])(?:cua_repl|node_repl)(?:[^a-z0-9]|$)|unified-computer-use|(^|[^a-z0-9])(?:paseo_)?browser_[a-z_]+/i;
export default function (pi: any) {
  // Banned integrations are a policy violation and reject work. A missing or
  // inactive Chrome Bridge is a browser availability problem: it is reported,
  // and only the browser operations themselves can fail. It never blocks turns.
  function rejectBanned() {
    const bad = pi.getAllTools().filter((t: any) => t.exposure !== 'hidden' && banned.test(JSON.stringify({name:t.name,source:t.sourceInfo})));
    if (bad.length) throw new Error(`Banned integration present: ${bad.map((t: any) => t.name).join(', ')}`);
  }
  function missingBridgeTools(): string[] {
    const tools = pi.getAllTools();
    const active = new Set(pi.getActiveTools());
    // Public pi-web tools have the same legacy names. Only the extension that
    // registered web_snapshot may satisfy the bridge inventory, in either mode.
    const bridgePath = tools.find((t: any) => t.name === 'web_snapshot')?.sourceInfo?.path;
    const bridge = new Set(tools.filter((t: any) => bridgePath && t.sourceInfo?.path === bridgePath && active.has(t.name)).map((t: any) => t.name));
    const prefix = bridge.has('chrome_fetch') || bridge.has('chrome_search') ? 'chrome' : 'web';
    return [...requiredControls, `${prefix}_search`, `${prefix}_fetch`].filter(name => !bridge.has(name));
  }
  let settled = false;
  pi.registerCommand('chrome-bridge-guard-check', {
    description: 'Internal Paseo Chrome Bridge inventory check',
    handler: async (args: string) => {
      let result: any;
      try {
        rejectBanned();
        // MCP direct tools register asynchronously; allow one startup settle per
        // process, then proceed with a warning instead of failing the turn.
        const deadline = settled ? 0 : Date.now() + 15000;
        settled = true;
        let missing = missingBridgeTools();
        while (missing.length && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve,100));
          missing = missingBridgeTools();
        }
        result = {ok:true,names:pi.getActiveTools()};
        if (missing.length) result.warning = `Chrome Bridge tools missing or inactive: ${missing.join(', ')}`;
      } catch (error: any) { result = {ok:false,error:error.message}; }
      process.stderr.write(JSON.stringify({chromeBridgeGuard:process.env.PASEO_PI_GUARD_TOKEN,request:args,...result})+'\n');
    }
  });
  pi.on('tool_call', async (event: any) => {
    try {
      if (banned.test(event.toolName) || (event.toolName === 'mcp' && banned.test(JSON.stringify(event.input))) || (event.toolName.startsWith('mcp__') && banned.test(String(event.input?.tool ?? '')))) throw new Error('Banned computer-control integration. Use the Chrome Bridge web_* tools only.');
      rejectBanned();
    } catch (error: any) { return {block:true,reason:`CHROME_BRIDGE_GUARD: ${error.message}`}; }
  });
  pi.on('input', async (_event: any, ctx: any) => {
    try {rejectBanned();} catch (error: any) {
      ctx.ui.notify(`CHROME_BRIDGE_GUARD: ${error.message}`, 'error');
      return {action:'handled'};
    }
    return {action:'continue'};
  });
}
