import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ProjectMemory } from './project-memory.js';

const [mode, workdir, homeDir] = process.argv.slice(2);
if (mode !== 'mcp' || !workdir || !homeDir) throw new Error('Project memory runtime requires a bound project directory');

const memory = new ProjectMemory(workdir, homeDir);
const server = new Server({ name: 'luckagent_project_memory', version: '1.0.0' }, { capabilities: { tools: {} } });
const text = { type: 'string' } as const;

server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [
  { name: 'read_note', description: 'Read one private project memory note and return its revision.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { file: text }, required: ['file'], additionalProperties: false } },
  { name: 'save_note', description: 'Save durable project memory. Updating a note requires the revision from read_note.',
    annotations: { readOnlyHint: false, openWorldHint: false },
    inputSchema: { type: 'object', properties: {
      file: text, title: text, description: text, type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'] },
      body: text, revision: text,
    }, required: ['file', 'title', 'description', 'type', 'body'], additionalProperties: false } },
] }));

server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
  try {
    const args = params.arguments ?? {};
    const read = params.name === 'read_note';
    const allowed = read ? ['file'] : ['file', 'title', 'description', 'type', 'body', 'revision'];
    if (Object.keys(args).some(k => !allowed.includes(k))) throw new Error('Unexpected memory tool argument');
    if (read) {
      const result = memory.read(args.file);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { recalledFile: args.file } };
    }
    if (params.name !== 'save_note') throw new Error('Unknown project memory tool');
    return { content: [{ type: 'text', text: JSON.stringify(memory.save(args)) }] };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    return { isError: true, content: [{ type: 'text', text: err.code ? 'Private project memory storage is unavailable or busy' : err.message }] };
  }
});

await server.connect(new StdioServerTransport());
