// Loaded explicitly by the Paseo Pi launcher. Metadata checks only.
const requiredControls = ['web_snapshot','web_click','web_type','web_key','web_wait','web_screenshot'];
// Paseo's built-in browser tools (paseo_browser_*) open a separate Chromium
// without the user's cookies; interactive browsing belongs to Chrome Bridge.
const banned = /(^|[^a-z0-9])(?:cua_repl|node_repl)(?:[^a-z0-9]|$)|unified-computer-use|(^|[^a-z0-9])(?:paseo_)?browser_[a-z_]+/i;
export default function (pi: any) {
  function inspect() {
    const tools = pi.getAllTools();
    const bad = tools.filter((t: any) => t.exposure !== 'hidden' && banned.test(JSON.stringify({name:t.name,source:t.sourceInfo})));
    if (bad.length) throw new Error(`Banned integration present: ${bad.map((t: any) => t.name).join(', ')}`);
    const active = new Set(pi.getActiveTools());
    // Public pi-web tools have the same legacy names. Only the extension that
    // registered web_snapshot may satisfy the bridge inventory, in either mode.
    const bridgePath = tools.find((t: any) => t.name === 'web_snapshot')?.sourceInfo?.path;
    const bridge = new Set(tools.filter((t: any) => bridgePath && t.sourceInfo?.path === bridgePath && active.has(t.name)).map((t: any) => t.name));
    const prefix = bridge.has('chrome_fetch') || bridge.has('chrome_search') ? 'chrome' : 'web';
    const missing = [...requiredControls, `${prefix}_search`, `${prefix}_fetch`].filter(name => !bridge.has(name));
    if (missing.length) throw new Error(`Chrome Bridge tools missing or inactive: ${missing.join(', ')}`);
    return [...active];
  }
  pi.registerCommand('chrome-bridge-guard-check', {
    description: 'Internal Paseo Chrome Bridge inventory check',
    handler: async (args: string) => {
      let result: any;
      const deadline = Date.now() + 15000;
      while (true) {
        try {
          const names = inspect();
          // Availability belongs to browser tool execution, not agent startup.
          // Keep enforcing the inventory even when Chrome is closed.
          result = {ok:true,names}; break;
        } catch (error: any) {
          if (!error.message.startsWith('Chrome Bridge tools missing') || Date.now() >= deadline) {result={ok:false,error:error.message}; break;}
          await new Promise(resolve => setTimeout(resolve,100));
        }
      }
      process.stderr.write(JSON.stringify({chromeBridgeGuard:process.env.PASEO_PI_GUARD_TOKEN,request:args,...result})+'\n');
    }
  });
  pi.on('tool_call', async (event: any) => {
    try {
      if (banned.test(event.toolName) || (event.toolName === 'mcp' && banned.test(JSON.stringify(event.input))) || (event.toolName.startsWith('mcp__') && banned.test(String(event.input?.tool ?? '')))) throw new Error('Banned computer-control integration. Use the Chrome Bridge web_* tools only.');
      inspect();
    } catch (error: any) { return {block:true,reason:`CHROME_BRIDGE_GUARD: ${error.message}`}; }
  });
  pi.on('input', async (_event: any, ctx: any) => {
    try {inspect();} catch (error: any) {
      ctx.ui.notify(`CHROME_BRIDGE_GUARD: ${error.message}`, 'error');
      return {action:'handled'};
    }
    return {action:'continue'};
  });
}
