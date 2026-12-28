// TaskMatch MCP example for Node.js 18+. Offline unless you pass --demo.
// No keys, environment credentials, customer data or real task creation.
const endpoint = "https://taskmatch.ai/api/v1/protocols/mcp"
const demo = "human_task_demo"

// Keep this cache local to one demonstration. Reset on a new session or
// tools/list_changed in a persistent client. A miss is never cached.
function catalog(listPage) {
  const found = new Map()
  return async function lookup(name) {
    if (found.has(name)) return found.get(name)
    let cursor
    const seen = new Set()
    for (let page = 0; page < 50; page++) {
      const result = await listPage(cursor)
      if (!Array.isArray(result?.tools)) throw Error("Invalid tools/list page")
      for (const item of result.tools) found.set(item.name, item)
      if (found.has(name)) return found.get(name)
      cursor = result.nextCursor
      if (cursor == null) return undefined
      if (typeof cursor !== "string" || seen.has(cursor)) {
        throw Error("Invalid or repeated cursor")
      }
      seen.add(cursor)
    }
    throw Error("Page limit exceeded")
  }
}

function readReply(body, mediaType, id) {
  // TaskMatch's finite replies only. Use a full MCP client for long-lived SSE.
  const packets = mediaType.startsWith("text/event-stream")
    ? body.replace(/\r\n?/g, "\n").split("\n\n").map(event =>
        event.split("\n").filter(s => s.startsWith("data:"))
          .map(s => s.slice(5).trimStart()).join("\n"))
    : [body]
  for (const packet of packets) {
    if (!packet.trim()) continue
    const reply = JSON.parse(packet)
    if (reply.jsonrpc !== "2.0" || reply.id !== id) continue
    if (reply.error) throw Error(reply.error.message || "JSON-RPC error")
    if (reply.result?.isError) throw Error("MCP tool reported an error")
    if (reply.result) return reply.result
  }
  throw Error("Missing matching response")
}

async function taskmatchDemo() {
  let seq = 0
  async function request(method, params) {
    const id = ++seq
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    })
    if (!response.ok) throw Error("HTTP " + response.status)
    return readReply(await response.text(), response.headers.get("content-type") || "", id)
  }
  const lookup = catalog(cursor => request("tools/list", { cursor }))
  if (!await lookup(demo)) throw Error("Demo not listed. No tool called.")
  const output = await request("tools/call", {
    name: demo, arguments: { task_category: "translation_review" },
  })
  console.log(JSON.stringify(output, null, 2))
}

async function offline() {
  let total = 0
  function check(condition, label) {
    if (!condition) throw Error(label)
    console.log("ok", ++total, label)
  }
  async function rejects(work, reason) {
    try { await work() } catch (error) {
      check(error.message === reason, reason)
      return
    }
    throw Error("Expected rejection: " + reason)
  }

  const calls = []
  const pages = new Map([
    [undefined, { tools: [{ name: "a" }], nextCursor: "middle" }],
    ["middle", { tools: [], nextCursor: "last" }],
    ["last", { tools: [{ name: "b", outputSchema: {
      type: "object", properties: { n: { type: "integer" } }, required: ["n"],
    } }] }],
  ])
  const lookup = catalog(async cursor => {
    calls.push(cursor)
    return pages.get(cursor)
  })
  // This deliberately checks just the fixture's integer field, not arbitrary schemas.
  async function fixtureAccepts(value) {
    const tool = await lookup("b")
    return tool?.outputSchema?.properties.n.type === "integer" && Number.isInteger(value?.n)
  }
  check(await fixtureAccepts({ n: 2 }), "find a schema past an empty page")
  check(calls.join("/") === "/middle/last", "follow opaque cursors in order")
  check(!await fixtureAccepts({ n: "2" }) && calls.length === 3, "reuse the schema on an invalid result")
  check(await lookup("absent") === undefined, "stop at the final page")
  const loop = catalog(async () => ({ tools: [], nextCursor: "again" }))
  await rejects(() => loop("b"), "Invalid or repeated cursor")

  const ok = '{"jsonrpc":"2.0","id":9,"result":{"tools":[]}}'
  check(readReply(ok, "application/json", 9).tools.length === 0, "JSON response")
  const event = 'data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\ndata: ' + ok + '\r\n\r\n'
  check(readReply(event, "text/event-stream", 9).tools.length === 0, "skip SSE notifications")
  await rejects(() => readReply(ok, "application/json", 4), "Missing matching response")
  const failed = '{"jsonrpc":"2.0","id":9,"result":{"content":[],"isError":true}}'
  await rejects(() => readReply(failed, "application/json", 9), "MCP tool reported an error")
}

const args = process.argv.slice(2)
if (args.length === 0) await offline()
else if (args.length === 1 && args[0] === "--demo") await taskmatchDemo()
else throw Error("Usage: node mcp-demo.mjs [--demo]")
