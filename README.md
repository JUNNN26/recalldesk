# RecallDesk — Never Solve It Twice

RecallDesk is a zero-dependency Node.js service built for ContextCon. It keeps support and engineering tickets from being solved twice by checking incoming issues against previously solved ones before any new work begins.

## What it does and why

Every time a ticket arrives, RecallDesk compares it against tickets that have already been resolved. If a close match exists, the ticket is marked as reused and the team can apply the known fix immediately. If it is new, the ticket is flagged for resolution. Once a fix is submitted, RecallDesk stores it as a reusable memory so the next similar ticket is answered instantly.

Three conceptual agents share one Meko datapack:

* Intake receives the ticket and asks whether anything like it was seen before.
* Resolver fixes new tickets and stores the fix in Meko (memory_add + conversation trace).
* Auditor lists stored memories (memory_get_all) so the team can audit what agents remember.

## Architecture

```
ticket arrives
       |
       v
POST /api/ticket  --->  Intake agent
       |
       v
match found? ---------- yes ---> mark reused, return saved fix
       |
       no
       v
Resolver agent ---> flag needsResolution
       |
fix submitted
       v
POST /api/resolve ---> Resolver agent ---> store in Meko datapack
```

## Meko MCP tools used

| Tool | Purpose |
|------|---------|
| context_search | Look up existing context for a ticket |
| memory_search | Search stored memories for similar fixes |
| memory_add | Save a resolved ticket as reusable memory |
| memory_get_all | List all stored memories |
| conversation_create | Start a case thread in Meko |
| conversation_add_message | Add notes to a case thread |
| datapack_list | List available Meko datapacks |
| tools/list | List available MCP tools |

## Setup with Meko Cloud

1. Create a free account at cloud.mekodata.ai.
2. Create a datapack named `recalldesk`.
3. Go to Settings > API Keys and generate a key starting with `mko_tkn_`.
4. Copy `.env.example` to `.env`.
5. Set `MEKO_API_KEY` to your key and `MEKO_MCP_URL` to `https://mcp.mekodata.ai/mcp`.
6. Run `npm start`.

## Setup with local open-source Meko

1. Run `meko start` locally.
2. Set `MEKO_MCP_URL=http://127.0.0.1:7777/mcp`.
3. Set `MEKO_API_KEY=$(meko token)`.
4. Run `npm start`.

## Demo mode

If `MEKO_API_KEY` is missing or no cloud URL is configured, RecallDesk runs in **demo mode**. Demo mode is a local simulation only: tickets are matched in memory, no calls are made to Meko, and nothing is sent to cloud.mekodata.ai. It is clearly not real Meko integration and is intended for hackathon demos and offline development.

## Demo walkthrough

1. Start the server without a Meko key to run in demo mode.
2. Call `POST /api/ticket` with a VPN issue to confirm it needs resolution.
3. Call `POST /api/resolve` with the same ticket and a fix.
4. Call `POST /api/ticket` again with a similar VPN issue; expect `reused: true`.
5. Call `GET /api/metrics` to see the solved and reused counts plus estimated tokens saved.

## Metrics and token savings

`GET /api/metrics` returns solved, reused, reuseRate, and estTokensSaved. The token saving estimate assumes each reused ticket avoids roughly 450 tokens of context and reasoning that would otherwise be sent to Meko.

## Security

Never commit `.env`. Treat `mko_tkn_` keys like passwords. Rotate any key that is accidentally exposed.

## License

MIT

## Verified against real Meko

Tested 2026-12-23 against open-source Meko 1.20261215.0 running locally (`meko start`, MCP at http://127.0.0.1:7777/mcp): tools/list returned 41 tools, a resolved invoice-PDF ticket was stored with memory_add, and a similar ticket was answered from context_search with score 0.399 and 8,600 tokens saved reported by Meko. The same code path targets Meko Cloud by setting MEKO_MCP_URL=https://mcp.mekodata.ai/mcp and a mko_tkn_ API key.
