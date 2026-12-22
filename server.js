const http = require('http');
const url = require('url');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');
const transport = () => (MEKO_MCP_URL.startsWith('http://') ? http : https);

const PORT = parseInt(process.env.PORT || '3000', 10);
const MEKO_MCP_URL = process.env.MEKO_MCP_URL || 'https://mcp.mekodata.ai/mcp';
const MEKO_API_KEY = process.env.MEKO_API_KEY;

let demoMode = false;
let mcpSessionId = null;
let mekoHost = MEKO_MCP_URL;
let mcpInitialized = false;

if (!MEKO_API_KEY && MEKO_MCP_URL === 'https://mcp.mekodata.ai/mcp') {
  demoMode = true;
  mekoHost = 'demo';
} else {
  mekoHost = new URL(MEKO_MCP_URL).host;
}

// ----- in-memory stores (demo) -----
let memories = [];
let conversations = {};
let ticketSeq = 1;
let metrics = { solved: 0, reused: 0, mekoTokensSaved: 0 };
let toolsList = ['memory_add','memory_search','context_search','conversation_create','conversation_add_message','datapack_list'];

// lazy shared conversation per agent role
const conversationByAgent = {};

// ----- validation -----
function validateString(str, min, max) {
  if (typeof str !== 'string' || str.length < min || str.length > max) throw new Error(`string length must be ${min}-${max}`);
}
function validateBodySize(body, max) {
  const len = Buffer.byteLength(body);
  if (len > max) throw new Error(`body size exceeds ${max} bytes`);
}

// ----- MCP helpers -----
function parseMcpResult(rawBody) {
  let lines = rawBody.trim().split('\n').filter(l => l.startsWith('data:')).map(l => l.substring(5).trim()).filter(l => l);
  let jsonObj = null;
  for (const line of lines) {
    try { jsonObj = JSON.parse(line); } catch {}
    if (jsonObj) break;
  }
  if (!jsonObj) {
    try { jsonObj = JSON.parse(rawBody); } catch {}
  }
  if (!jsonObj) return null;

  let text = null;
  const contentArr = (jsonObj.result && jsonObj.result.content) || jsonObj.content;
  if (contentArr && Array.isArray(contentArr)) {
    const txt = contentArr.find(c => c.type === 'text');
    if (txt && typeof txt.text === 'string') text = txt.text;
  }
  if (text === null && jsonObj.error) text = JSON.stringify({ error: jsonObj.error });
  if (text === null && typeof jsonObj.text === 'string') text = jsonObj.text;
  if (text === null) text = JSON.stringify(jsonObj);

  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { text, raw: jsonObj, parsed };
}

function extractContent(result) {
  if (!result) return null;
  const { text, raw } = parseMcpResult(result);
  if (text !== null && text !== undefined) {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    if (parsed) {
      if (parsed && typeof parsed === 'object' && parsed.error) {
        throw Error(JSON.stringify(parsed.error));
      }
      return parsed;
    }
    return text;
  }
  if (raw && raw.structuredContent) return raw.structuredContent;
  return null;
}

function scoreResult(item) {
  if (item.score !== undefined) return item.score;
  if (item.raw_similarity_score !== undefined) return item.raw_similarity_score;
  if (item.content) {
    const c = item.content.text || item.content || '';
    return c ? 0.5 : 0;
  }
  return 0;
}

function normalizeMemoryResults(container) {
  if (!container) return [];
  let results = [];
  if (Array.isArray(container)) results = container;
  else if (container.results && Array.isArray(container.results)) results = container.results;
  else if (container.memories && Array.isArray(container.memories)) results = container.memories;
  else if (container.memory) {
    if (Array.isArray(container.memory.results)) results = container.memory.results;
    else if (Array.isArray(container.memory)) results = container.memory;
    else if (container.memory.memory) results = [container.memory];
  }
  return results.map(item => {
    if (typeof item === 'string') return { text: item, score: 0.5 };
    if (item.text || item.memory || item.data || item.content) {
      return { text: item.text || item.memory || item.data || (item.content && typeof item.content === 'object' ? item.content.text : item.content) || '', score: scoreResult(item) };
    }
    return { text: String(item), score: scoreResult(item) };
  });
}

async function mcpPost(payload) {
  const body = JSON.stringify(payload);
  const opts = {
    method: 'POST',
    headers: {
      'User-Agent': 'meko-mcp-installer/1.0',
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    },
  };
  if (MEKO_API_KEY) opts.headers.Authorization = `Bearer ${MEKO_API_KEY}`;
  if (mcpSessionId) opts.headers['mcp-session-id'] = mcpSessionId;

  return new Promise((resolve, reject) => {
    const req = transport().request(MEKO_MCP_URL, opts, (res) => {
      mcpSessionId = res.headers['mcp-session-id'] || mcpSessionId;
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function initializeMcpOnce() {
  if (mcpInitialized) return;
  try {
    const resp = await mcpPost({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'meko-mcp-installer', version: '1.0' } },
    });
    const parsed = parseMcpResult(resp.body);
    mcpInitialized = true;
    if (parsed && parsed.raw && parsed.raw.result && parsed.raw.result.sessionId) {
      mcpSessionId = parsed.raw.result.sessionId;
    }
    await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  } catch (e) {
    mcpInitialized = true;
  }
}

async function callTool(name, args) {
  if (demoMode) {
    switch (name) {
      case 'memory_add':
        return await demoMemoryAdd(args.text, args.agent_id, args.session_id || args.conversation_id);
      case 'memory_search':
        return await demoMemorySearch(args.query);
      case 'context_search':
        return await demoContextSearch(args.query);
      case 'conversation_create':
        return await demoConversationCreate(args.agent_id, args.session_id);
      case 'conversation_add_message':
        return await demoConversationAddMessage(args.session_id || args.conversation_id, 'assistant', args.input || args.content || '');
      case 'datapack_list':
        return await demoDatapackList();
      case 'tools/list':
        return await demoToolsList();
      case 'memory_get_all':
        return await demoMemoryGetAll();
      default:
        return { error: `unknown demo tool ${name}` };
    }
  }

  await initializeMcpOnce();
  const headers = {
    'User-Agent': 'meko-mcp-installer/1.0',
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
  };
  if (MEKO_API_KEY) headers.Authorization = `Bearer ${MEKO_API_KEY}`;
  if (mcpSessionId) headers['mcp-session-id'] = mcpSessionId;

  const body = JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name, arguments: args } });
  const resp = await new Promise((resolve, reject) => {
    const req = transport().request(MEKO_MCP_URL, { method: 'POST', headers }, (res) => {
      mcpSessionId = res.headers['mcp-session-id'] || mcpSessionId;
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
  return extractContent(resp.body);
}

async function ensureConversation(agent) {
  if (conversationByAgent[agent]) return conversationByAgent[agent];
  const sessionId = 'recalldesk-' + agent;
  const result = await callTool('conversation_create', { agent_id: agent, session_id: sessionId, title: 'RecallDesk ' + agent });
  const id = result && (result.id || result.conversation_id || result.conversationId || sessionId);
  conversationByAgent[agent] = id;
  return id;
}

// ----- tool implementations (demo) -----
async function demoMemoryAdd(text, agent_id, session_id) {
  const id = crypto.randomUUID();
  memories.push({ id, text, score: 0.8, agent_id, session_id });
  return { results: [{ id, memory: text, event: 'ADD' }] };
}

function tokenize(text) {
  const stopwords = new Set(['the','a','an','and','or','to','of','in','on','after','before','when','with','from']);
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(t => t && !stopwords.has(t));
}

async function demoMemorySearch(keyword) {
  if (!keyword) return { results: [] };
  const queryTokens = new Set(tokenize(keyword));
  if (queryTokens.size === 0) return { results: [] };
  const results = memories
    .map(m => {
      const docTokens = new Set(tokenize(m.text));
      const matched = [...queryTokens].filter(t => docTokens.has(t));
      const score = matched.length / queryTokens.size;
      return { ...m, score };
    })
    .filter(r => r.score > 0)
    .sort((a, b) => b.score - a.score);
  return { results };
}

async function demoContextSearch(keyword) {
  const searchResult = await demoMemorySearch(keyword);
  if (searchResult && searchResult.results && searchResult.results.length > 0) {
    const best = searchResult.results[0];
    if (best.score >= 0.35) {
      return { results: { knowledge_base: [], memory: [best], conversation: { hits: [], thread: [] } }, token_savings: { tokens_saved: 4200 } };
    }
  }
  return { results: { knowledge_base: [], memory: [], conversation: { hits: [], thread: [] } }, token_savings: { tokens_saved: 0 } };
}

async function demoConversationCreate(agent_id, session_id) {
  if (!conversations[session_id]) conversations[session_id] = [];
  return { id: session_id, agent_id, session_id };
}

async function demoConversationAddMessage(session_id, role, content) {
  if (!conversations[session_id]) conversations[session_id] = [];
  conversations[session_id].push({ role, content });
  return { ok: true };
}

async function demoDatapackList() {
  return { datapacks: [] };
}

async function demoToolsList() {
  return { tools: toolsList.map(t => ({ name: t })) };
}

async function demoMemoryGetAll() {
  return { memories: memories };
}

// ----- API route handlers -----
function handleHealth() {
  return { ok: true, mode: demoMode ? 'demo' : 'meko', mcpHost: mekoHost };
}

async function handleTools() {
  if (demoMode) return { tools: toolsList };
  try {
    await initializeMcpOnce();
    const raw = await mcpPost({ jsonrpc: '2.0', id: Date.now(), method: 'tools/list', params: {} });
    const parsed = JSON.parse(raw.body);
    const tools = (parsed.result && parsed.result.tools) || [];
    return { tools: tools.map(t => t.name).filter(Boolean) };
  } catch (e) {
    return { tools: [], error: e.message };
  }
}

async function handleTicket({ title, body }) {
  validateString(title, 1, 200);
  validateString(body, 1, 10000);
  validateBodySize(body, 65 * 1024);

  let reused = false;
  let score = 0;
  let memory = null;
  let answer = null;

  const query = `${title} ${body}`.trim();

  try {
    const ctx = await callTool('context_search', { query, agent_id: 'intake', conversation_id: await ensureConversation('intake'), limit: 5 });
    const results = normalizeMemoryResults(ctx.results);
    if (ctx.token_savings) {
      metrics.mekoTokensSaved = metrics.mekoTokensSaved + (ctx.token_savings.tokens_saved || 0);
    }
    if (results.length > 0) {
      const best = results[0];
      score = best.score || 0;
      memory = best;
      if (score >= 0.35) {
        reused = true;
        metrics.reused++;
        answer = best.text;
      }
    }
  } catch (e) {
    // fall through to memory_search
  }

  if (!reused) {
    try {
      const ms = await callTool('memory_search', { query, agent_id: 'intake', conversation_id: await ensureConversation('intake'), limit: 5 });
      const results = normalizeMemoryResults(ms.results || ms);
      if (results.length > 0) {
        const best = results[0];
        score = best.score || 0;
        memory = best;
        if (score >= 0.35) {
          reused = true;
          metrics.reused++;
          answer = best.text;
        }
      }
    } catch (e) {
      // keep reused false
    }
  }

  return { reused, score, memory, answer, needsResolution: !reused || score < 0.35, mode: demoMode ? 'demo' : 'meko' };
}

async function handleResolve({ title, body, fix }) {
  validateString(title, 1, 200);
  validateString(body, 1, 10000);
  validateString(fix, 1, 4000);
  validateBodySize(body, 65 * 1024);
  validateBodySize(fix, 4000);

  const memoText = `TICKET: ${title} | ${body} FIX: ${fix}`;

  const conversationId = await ensureConversation('resolver');

  await callTool('conversation_add_message', {
    conversation_id: conversationId,
    input: `${title} ${body}`,
    output: fix,
    agent_id: 'resolver',
  });

  const memoryResult = await callTool('memory_add', {
    text: memoText,
    agent_id: 'resolver',
    conversation_id: conversationId,
  });

  if (memoryResult && memoryResult.error) throw new Error(`memory_add failed: ${JSON.stringify(memoryResult.error).slice(0,200)}`);

  const memoryId = memoryResult && memoryResult.results && memoryResult.results[0] && memoryResult.results[0].id
    ? memoryResult.results[0].id
    : null;

  metrics.solved++;

  return {
    ok: true,
    memoryId,
    conversationId,
  };
}

async function handleMemoriesAsync() {
  if (demoMode) return { memories };
  const result = await callTool('memory_get_all', { agent_id: 'auditor', conversation_id: await ensureConversation('auditor'), page: 1, page_size: 20 });
  const arr = normalizeMemoryResults(result);
  return { memories: arr };
}

function handleMetrics() {
  const reuseRate = metrics.solved > 0 ? (metrics.reused / metrics.solved) * 100 : 0;
  return {
    solved: metrics.solved,
    reused: metrics.reused,
    reuseRate: Math.round(reuseRate * 100) / 100,
    estTokensSaved: metrics.reused * 4200,
    mekoTokensSaved: metrics.mekoTokensSaved,
  };
}

// ----- static UI -----
const uiHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>RecallDesk</title>
  <style>
    :root{--bg:#0a0a0f;--card:#12121f;--text:#e0e0e0;--muted:#666;--accent:#00d4aa;--error:#ff5f5f;--border:#2a2a3a;}
    *{box-sizing:border-box;margin:0;padding:0;}
    body{font-family:system-ui,-apple-sans-serif,Roboto,Arial,sans-serif;background:var(--bg);color:var(--text);min-height:100vh;padding:2rem;}
    .container{max-width:900px;margin:0 auto;}
    h1{font-size:1.8rem;margin-bottom:1rem;letter-spacing:.2px;}
    .badge{display:inline-block;padding:.2rem .6rem;margin-bottom:1rem;font-size:.7rem;background:var(--muted);color:var(--text);border-radius:4px;}
    .section{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:1.5rem;margin-bottom:1.5rem;}
    .section h2{margin-top:0;margin-bottom:1rem;font-size:1.2rem;color:var(--accent);}
    .json{background:#0d0d14;padding:.8rem;margin:.5rem 0;border-radius:4px;overflow-x:auto;font-size:.85rem;color:#aaa;}
    .btn{display:inline-block;padding:.6rem 1.2rem;margin:.3rem;font-size:1rem;background:var(--accent);color:var(--bg);border:none;border-radius:4px;cursor:pointer;text-decoration:none;}
    .btn-secondary{background:#555;color:#fff;}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:1rem;margin-top:1rem;}
    .card{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:1rem;}
    .ticket{margin-top:.5rem;padding:.5rem;border-left:3px solid var(--accent);background:var(--bg);border-radius:4px;}
    input,textarea{width:100%;padding:.6rem;margin:.3rem 0;border:1px solid var(--border);background:var(--bg);color:var(--text);border-radius:4px;font-size:1rem;}
    .small{font-size:.85rem;color:var(--muted);}
    #error{color:var(--error);margin-top:.5rem;}
  </style>
</head>
<body>
  <div class="container">
    <div class="badge" id="modeBadge">mode: loading...</div>
    <h1>RecallDesk</h1>
    
    <div class="section">
      <h2>New Ticket</h2>
      <input id="ticketTitle" placeholder="Ticket title (max 200 chars)" maxlength="200">
      <textarea id="ticketBody" placeholder="Ticket body (max 64KB)" rows="3" maxlength="65536"></textarea>
      <div class="small">Body max 65536 bytes</div>
      <button class="btn" onclick="createTicket()">Resolve & Remember</button>
    </div>
    
    <div class="section" id="ticketSection" style="display:none;">
      <h2>Ticket Result</h2>
      <div id="ticketResult" class="json"></div>
      <button class="btn" onclick="newSimilar()">New Similar Ticket</button>
    </div>
    
    <div class="section" id="similarSection" style="display:none;">
      <h2>Reuse Prior Fix</h2>
      <div id="similarResult" class="json small"></div>
      <button class="btn" onclick="resolveReused()">Use This Fix</button>
    </div>
    
    <div class="section">
      <h2>Auditor: Memories</h2>
      <button class="btn btn-secondary" onclick="listMemories()">List Memories</button>
      <div id="memoriesList" class="json small"></div>
    </div>
    
    <div class="section">
      <h2>Metrics</h2>
      <div id="metrics" class="json small"></div>
    </div>
    
    <div class="section">
      <h2>Tools Available</h2>
      <div id="toolsList" class="json small"></div>
    </div>
  </div>

  <script>
    let mode = '';
    
    async function loadPage() {
      const resp = await fetch('/api/health');
      const health = await resp.json();
      mode = health.mode;
      document.getElementById('modeBadge').textContent = 'mode: ' + mode;
      document.getElementById('ticketSection').style.display = 'block';
      if(mode === 'demo') {
        fetch('/api/tools').then(r=>r.json()).then(d=>{document.getElementById('toolsList').textContent = JSON.stringify(d.tools, null, 2);});
      }
      updateMetrics();
    }
    
    async function updateMetrics() {
      const resp = await fetch('/api/metrics');
      const m = await resp.json();
      document.getElementById('metrics').textContent = JSON.stringify(m, null, 2);
    }
    
    async function listMemories() {
      const resp = await fetch('/api/memories');
      const m = await resp.json();
      document.getElementById('memoriesList').textContent = JSON.stringify(m.memories, null, 2);
    }
    
    async function createTicket() {
      const title = document.getElementById('ticketTitle').value.trim();
      const body = document.getElementById('ticketBody').value.trim();
      if(!title||!body){alert('fill title and body');return;}
      
      const resp = await fetch('/api/ticket', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({title, body})
      });
      const data = await resp.json();
      document.getElementById('ticketResult').textContent = JSON.stringify(data, null, 2);
      
      if(data.needsResolution) {
        document.getElementById('ticketSection').style.display = 'none';
        document.getElementById('similarSection').style.display = 'block';
        document.getElementById('similarResult').textContent = JSON.stringify(data.memory || data, null, 2);
      } else {
        document.getElementById('ticketSection').style.display = 'block';
        document.getElementById('similarSection').style.display = 'none';
        resolveReused();
      }
    }
    
    async function resolveReused() {
      alert('Resolution flow - select memory manually');
    }
    
    async function newSimilar() {
      document.getElementById('ticketSection').style.display = 'block';
      document.getElementById('similarSection').style.display = 'none';
      document.getElementById('ticketTitle').value = '';
      document.getElementById('ticketBody').value = '';
    }
    
    fetch('/api/tools').then(r=>r.json()).then(d=>{document.getElementById('toolsList').textContent = JSON.stringify(d.tools, null, 2);});
    
    loadPage();
  </script>
</body>
</html>`;

function route(req, res) {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');

  if (pathname === '/') {
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end(uiHtml);
    return;
  }

  if (pathname === '/api/health') {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(handleHealth()));
    return;
  }

  if (pathname === '/api/tools') {
    (async () => {
      try {
        const result = await handleTools();
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: e.message}));
      }
    })();
    return;
  }

  if (pathname === '/api/ticket' && req.method === 'POST') {
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(body).toString();
      try {
        validateBodySize(raw, 65 * 1024);
        const parsed = JSON.parse(raw);
        const result = await handleTicket(parsed);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: e.message}));
      }
    });
    return;
  }

  if (pathname === '/api/resolve' && req.method === 'POST') {
    let body = [];
    req.on('data', chunk => body.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(body).toString();
      try {
        validateBodySize(raw, 65 * 1024);
        const parsed = JSON.parse(raw);
        const result = await handleResolve(parsed);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(400, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: e.message}));
      }
    });
    return;
  }

  if (pathname === '/api/memories') {
    (async () => {
      try {
        const result = await handleMemoriesAsync();
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: e.message}));
      }
    })();
    return;
  }

  if (pathname === '/api/metrics') {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(handleMetrics()));
    return;
  }

  res.writeHead(404);
  res.end('Not found');
}

const server = http.createServer(route);

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`RecallDesk listening on http://localhost:${PORT}`);
  });
}

if (typeof exports !== 'undefined') {
  module.exports = { server, createServer: () => http.createServer(route) };}
