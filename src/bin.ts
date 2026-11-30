import { setDefaultResultOrder } from 'node:dns'
import { createCasitaCli } from './cli.js'

// Home Assistant is typically reached via an mDNS name (homeassistant.local).
// macOS mDNS returns a scope-less link-local IPv6 (fe80::…) FIRST, which Node
// hands to undici/ws verbatim — and a link-local address is unusable without a
// zone index, so the socket fails ("fetch failed" / "WS error"). curl works
// because Apple's resolver discards the scope-less address. Prefer IPv4 so the
// routable LAN address is tried first. Harmless for IP-literal or real-IPv6 hosts.
setDefaultResultOrder('ipv4first')

// `--mcp` is the flag incur itself keys on to serve the commands as MCP tools.
await createCasitaCli({}, { mcp: process.argv.includes('--mcp') }).serve()
